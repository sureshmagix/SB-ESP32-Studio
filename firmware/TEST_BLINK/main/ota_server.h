#pragma once
#include "esp_err.h"
/* Call after GPIO initialization has passed. */
esp_err_t blink_ota_start(void);
