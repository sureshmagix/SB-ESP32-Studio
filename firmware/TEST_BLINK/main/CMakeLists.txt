idf_component_register(SRCS "main.c" "ota_server.c"
    INCLUDE_DIRS "."
    REQUIRES esp_wifi esp_event esp_netif nvs_flash esp_http_server esp_https_ota esp_http_client app_update mbedtls esp_driver_gpio esp_app_format spi_flash)
