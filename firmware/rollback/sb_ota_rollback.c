#include "sb_ota_rollback.h"
#include <stddef.h>
#include "esp_ota_ops.h"
#include "esp_partition.h"

esp_err_t sb_ota_check_running_app(bool self_test_passed)
{
    const esp_partition_t *running = esp_ota_get_running_partition();
    if (running == NULL) return ESP_ERR_NOT_FOUND;
    esp_ota_img_states_t state;
    esp_err_t error = esp_ota_get_state_partition(running, &state);
    if (error != ESP_OK) return error;
    if (state != ESP_OTA_IMG_PENDING_VERIFY) return ESP_OK;
    if (self_test_passed) return esp_ota_mark_app_valid_cancel_rollback();
    /* A successful rollback request reboots. Handle errors in the caller. */
    return esp_ota_mark_app_invalid_rollback_and_reboot();
}
