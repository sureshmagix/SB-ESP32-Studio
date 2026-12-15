#include <stdio.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "driver/gpio.h"
#include "esp_log.h"
#include "ota_server.h"

// Define the GPIO pin connected to the LED.
// GPIO 2 is standard for many ESP32 development boards (like NodeMCU / DevKitC).
// Change this number if your board uses a different GPIO for its onboard LED.
#define BLINK_GPIO 2

static const char *TAG = "blink";

void app_main(void)
{
    ESP_LOGI(TAG, "Starting blink example...");

    /* Configure the I/O multiplexer and set the GPIO direction */
    ESP_ERROR_CHECK(gpio_reset_pin(BLINK_GPIO));
    ESP_ERROR_CHECK(gpio_set_direction(BLINK_GPIO, GPIO_MODE_OUTPUT));
    ESP_ERROR_CHECK(blink_ota_start());

    int led_state = 0;

    while (1) {
        ESP_LOGI(TAG, "Turning the LED %s!", led_state == 1 ? "ON" : "OFF");
        
        /* Set the GPIO level (0 or 1) */
        gpio_set_level(BLINK_GPIO, led_state);
        
        /* Toggle state */
        led_state = !led_state;
        
        /* Delay for 1000 milliseconds (1 second) */
        vTaskDelay(pdMS_TO_TICKS(1000));
    }
}