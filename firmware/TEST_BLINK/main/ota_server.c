#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "freertos/semphr.h"
#include "esp_event.h"
#include "esp_http_server.h"
#include "esp_https_ota.h"
#include "esp_netif.h"
#include "esp_netif_sntp.h"
#include "esp_ota_ops.h"
#include "esp_app_desc.h"
#include "esp_crt_bundle.h"
#include "esp_log.h"
#include "esp_random.h"
#include "esp_system.h"
#include "esp_wifi.h"
#include "esp_chip_info.h"
#include "esp_flash.h"
#include "esp_mac.h"
#include "nvs_flash.h"
#include "nvs.h"
#include <ctype.h>
#include "sdkconfig.h"
#include "ota_server.h"

#define URL_LIMIT 1024
static const char *TAG = "blink_ota";
static SemaphoreHandle_t lock;
static char job_id[17], job_state[20] = "idle", job_target[17], job_url[URL_LIMIT];
static int progress = -1;
static bool busy;

/* Call with lock held. Persist only changes needed across reboot. */
static esp_err_t persist(void)
{
    nvs_handle_t n;
    esp_err_t err = nvs_open("sb_ota", NVS_READWRITE, &n);
    if (err != ESP_OK) return err;
    if ((err = nvs_set_str(n, "id", job_id)) == ESP_OK &&
        (err = nvs_set_str(n, "state", job_state)) == ESP_OK &&
        (err = nvs_set_str(n, "target", job_target)) == ESP_OK) err = nvs_commit(n);
    nvs_close(n);
    return err;
}
static void failed(void)
{
    xSemaphoreTake(lock, portMAX_DELAY);
    strlcpy(job_state, "failed", sizeof(job_state));
    progress = -1;
    busy = false;
    if (persist() != ESP_OK) ESP_LOGE(TAG, "Could not persist failure status");
    xSemaphoreGive(lock);
}
static void update_task(void *unused)
{
    (void)unused;
    esp_http_client_config_t http = { .url = job_url, .crt_bundle_attach = esp_crt_bundle_attach,
        .timeout_ms = 15000, .disable_auto_redirect = true };
    esp_https_ota_config_t config = { .http_config = &http };
    esp_https_ota_handle_t handle = NULL;
    esp_err_t err = esp_https_ota_begin(&config, &handle);
    if (err != ESP_OK) { ESP_LOGE(TAG, "OTA begin: %s", esp_err_to_name(err)); failed(); vTaskDelete(NULL); return; }
    int total = esp_https_ota_get_image_size(handle);
    do {
        err = esp_https_ota_perform(handle);
        int read = esp_https_ota_get_image_len_read(handle);
        xSemaphoreTake(lock, portMAX_DELAY);
        strlcpy(job_state, "downloading", sizeof(job_state));
        progress = (total > 0 && read >= 0 && read <= total) ? (int)((int64_t)read * 100 / total) : -1;
        xSemaphoreGive(lock);
    } while (err == ESP_ERR_HTTPS_OTA_IN_PROGRESS);
    if (err != ESP_OK || !esp_https_ota_is_complete_data_received(handle)) {
        esp_https_ota_abort(handle); failed(); vTaskDelete(NULL); return;
    }
    xSemaphoreTake(lock, portMAX_DELAY);
    strlcpy(job_state, "installing", sizeof(job_state));
    progress = -1;
    xSemaphoreGive(lock);
    err = esp_https_ota_finish(handle);
    if (err != ESP_OK) { ESP_LOGE(TAG, "OTA finish: %s", esp_err_to_name(err)); failed(); vTaskDelete(NULL); return; }
    xSemaphoreTake(lock, portMAX_DELAY);
    strlcpy(job_state, "rebooting", sizeof(job_state));
    err = persist();
    xSemaphoreGive(lock);
    if (err != ESP_OK) ESP_LOGE(TAG, "Could not persist reboot status");
    vTaskDelay(pdMS_TO_TICKS(1000));
    esp_restart();
}

static esp_err_t post_ota(httpd_req_t *req)
{
    if (req->content_len <= 0 || req->content_len > URL_LIMIT + 128) return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Invalid body size");
    char *body = calloc(1, req->content_len + 1);
    if (!body) return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "Out of memory");
    int got = 0;
    while (got < req->content_len) {
        int n = httpd_req_recv(req, body + got, req->content_len - got);
        if (n <= 0) { free(body); return ESP_FAIL; }
        got += n;
    }
    /* Studio sends one JSON URL string. URLs from its URL parser are ASCII
       and percent-encoded; reject extra fields or escaped JSON syntax. */
    char *p = body;
    while (isspace((unsigned char)*p)) p++;
    if (strncmp(p, "{\"url\":\"", 8)) { free(body); return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Expected URL JSON"); }
    p += 8;
    char *url = p;
    while (*p && *p != '"' && (unsigned char)*p >= 0x21 && *p != '\\') p++;
    if (*p != '"') { free(body); return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Invalid URL JSON"); }
    *p++ = 0;
    if (*p++ != '}' || *p || strncmp(url, "https://", 8) || strlen(url) >= URL_LIMIT) {
        free(body); return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "HTTPS URL required");
    }
    const esp_partition_t *target = esp_ota_get_next_update_partition(NULL);
    if (!target) { free(body); return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "No OTA partition"); }
    xSemaphoreTake(lock, portMAX_DELAY);
    if (busy) { xSemaphoreGive(lock); free(body); httpd_resp_set_status(req, "409 Conflict"); return httpd_resp_sendstr(req, "Update already running"); }
    snprintf(job_id, sizeof(job_id), "%08lx%08lx", (unsigned long)esp_random(), (unsigned long)esp_random());
    strlcpy(job_target, target->label, sizeof(job_target));
    strlcpy(job_url, url, sizeof(job_url));
    strlcpy(job_state, "queued", sizeof(job_state));
    progress = -1; busy = true;
    esp_err_t err = persist();
    if (err == ESP_OK && xTaskCreate(update_task, "ota", 8192, NULL, 5, NULL) != pdPASS) err = ESP_ERR_NO_MEM;
    if (err != ESP_OK) { busy = false; strlcpy(job_state, "failed", sizeof(job_state)); persist(); }
    char id[sizeof(job_id)]; strlcpy(id, job_id, sizeof(id));
    xSemaphoreGive(lock);
    free(body);
    if (err != ESP_OK) return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "Unable to start update");
    httpd_resp_set_status(req, "202 Accepted");
    httpd_resp_set_hdr(req, "X-OTA-ID", id);
    return httpd_resp_sendstr(req, "Accepted");
}
static esp_err_t get_status(httpd_req_t *req)
{
    char query[128], id[32], state[20];
    if (httpd_req_get_url_query_str(req, query, sizeof(query)) != ESP_OK ||
        httpd_query_key_value(query, "id", id, sizeof(id)) != ESP_OK) return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Missing ID");
    xSemaphoreTake(lock, portMAX_DELAY);
    bool match = job_id[0] && !strcmp(id, job_id);
    int pct = progress;
    strlcpy(state, job_state, sizeof(state));
    xSemaphoreGive(lock);
    if (!match) return httpd_resp_send_err(req, HTTPD_404_NOT_FOUND, "Unknown ID");
    char text[220], version[33];
    strlcpy(version, esp_app_get_description()->version, sizeof(version));
    for (char *v = version; *v; ++v) {
        if (!isalnum((unsigned char)*v) && *v != '.' && *v != '-' && *v != '_') *v = '_';
    }
    /* Only protocol-controlled fields are echoed into JSON. */
    if (pct >= 0) snprintf(text, sizeof(text), "{\"id\":\"%s\",\"state\":\"%s\",\"version\":\"%s\",\"percent\":%d}", id, state, version, pct);
    else snprintf(text, sizeof(text), "{\"id\":\"%s\",\"state\":\"%s\",\"version\":\"%s\"}", id, state, version);
    httpd_resp_set_type(req, "application/json");
    httpd_resp_set_hdr(req, "Cache-Control", "no-store");
    return httpd_resp_sendstr(req, text);
}
static void wifi_event(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    (void)arg;
    if (base == WIFI_EVENT && (id == WIFI_EVENT_STA_START || id == WIFI_EVENT_STA_DISCONNECTED)) esp_wifi_connect();
    if (base == IP_EVENT && id == IP_EVENT_STA_GOT_IP) {
        ip_event_got_ip_t *event = data;
        ESP_LOGI(TAG, "OTA endpoint: http://" IPSTR "/ota", IP2STR(&event->ip_info.ip));
    }
}
static esp_err_t get_device(httpd_req_t *req)
{
    esp_chip_info_t chip;
    esp_chip_info(&chip);
    uint8_t mac[6];
    uint32_t flash = 0;
    esp_netif_ip_info_t ip;
    esp_netif_t *netif = esp_netif_get_handle_from_ifkey("WIFI_STA_DEF");
    if (esp_read_mac(mac, ESP_MAC_WIFI_STA) != ESP_OK || !netif ||
        esp_netif_get_ip_info(netif, &ip) != ESP_OK || esp_flash_get_size(NULL, &flash) != ESP_OK)
        return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "Device information unavailable");
    char version[33], text[256];
    strlcpy(version, esp_app_get_description()->version, sizeof(version));
    for (char *v = version; *v; ++v) if (!isalnum((unsigned char)*v) && *v != '.' && *v != '-' && *v != '_') *v = '_';
    snprintf(text, sizeof(text), "{\"chip\":\"%s rev %d.%d\",\"mac\":\"" MACSTR "\",\"ip\":\"" IPSTR "\",\"version\":\"%s\",\"flashSize\":%lu}",
             CONFIG_IDF_TARGET, chip.revision / 100, chip.revision % 100, MAC2STR(mac), IP2STR(&ip.ip), version, (unsigned long)flash);
    httpd_resp_set_type(req, "application/json");
    httpd_resp_set_hdr(req, "Cache-Control", "no-store");
    return httpd_resp_sendstr(req, text);
}
esp_err_t blink_ota_start(void)
{
    esp_err_t err = nvs_flash_init();
    /* Never erase NVS automatically: it may contain user data. */
    if (err != ESP_OK) return err;
    lock = xSemaphoreCreateMutex();
    if (!lock) return ESP_ERR_NO_MEM;
    nvs_handle_t n;
    if (nvs_open("sb_ota", NVS_READONLY, &n) == ESP_OK) {
        size_t a = sizeof(job_id), b = sizeof(job_state), c = sizeof(job_target);
        if (nvs_get_str(n, "id", job_id, &a) == ESP_OK && nvs_get_str(n, "state", job_state, &b) == ESP_OK && nvs_get_str(n, "target", job_target, &c) == ESP_OK &&
            (!strcmp(job_state, "queued") || !strcmp(job_state, "rebooting"))) {
            const esp_partition_t *running = esp_ota_get_running_partition();
            strlcpy(job_state, running && !strcmp(running->label, job_target) ? "confirmed" : "failed", sizeof(job_state));
        }
        nvs_close(n);
        if (persist() != ESP_OK) ESP_LOGE(TAG, "Could not persist boot status");
    }
#if !CONFIG_SB_ENABLE_UNAUTH_OTA
    ESP_LOGW(TAG, "OTA test endpoint is disabled in menuconfig");
    return ESP_OK;
#endif
    if (!strlen(CONFIG_SB_WIFI_SSID)) { ESP_LOGW(TAG, "Set Wi-Fi credentials via menuconfig; OTA is disabled"); return ESP_OK; }
    ESP_ERROR_CHECK(esp_netif_init());
    ESP_ERROR_CHECK(esp_event_loop_create_default());
    esp_netif_create_default_wifi_sta();
    wifi_init_config_t cfg = WIFI_INIT_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(esp_wifi_init(&cfg));
    ESP_ERROR_CHECK(esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, wifi_event, NULL));
    ESP_ERROR_CHECK(esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, wifi_event, NULL));
    wifi_config_t wifi = { 0 };
    strlcpy((char *)wifi.sta.ssid, CONFIG_SB_WIFI_SSID, sizeof(wifi.sta.ssid));
    strlcpy((char *)wifi.sta.password, CONFIG_SB_WIFI_PASSWORD, sizeof(wifi.sta.password));
    ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_STA));
    ESP_ERROR_CHECK(esp_wifi_set_config(WIFI_IF_STA, &wifi));
    esp_sntp_config_t sntp = ESP_NETIF_SNTP_DEFAULT_CONFIG("pool.ntp.org");
    ESP_ERROR_CHECK(esp_netif_sntp_init(&sntp));
    ESP_ERROR_CHECK(esp_wifi_start());
    httpd_config_t server_config = HTTPD_DEFAULT_CONFIG();
    httpd_handle_t server = NULL;
    ESP_ERROR_CHECK(httpd_start(&server, &server_config));
    httpd_uri_t post = { .uri = "/ota", .method = HTTP_POST, .handler = post_ota };
    httpd_uri_t status = { .uri = "/ota/status", .method = HTTP_GET, .handler = get_status };
    httpd_uri_t device = { .uri = "/device", .method = HTTP_GET, .handler = get_device };
    ESP_ERROR_CHECK(httpd_register_uri_handler(server, &post));
    ESP_ERROR_CHECK(httpd_register_uri_handler(server, &status));
    ESP_ERROR_CHECK(httpd_register_uri_handler(server, &device));
    return ESP_OK;
}
