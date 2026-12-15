#pragma once
#include <stdbool.h>
#include "esp_err.h"

/* Call with the result of the board's own bounded startup self-test. */
esp_err_t sb_ota_check_running_app(bool self_test_passed);
