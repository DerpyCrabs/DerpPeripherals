#pragma once
#include <stdbool.h>
#include "nrf.h"

static inline bool nrf52_errata_171(void) {
  return g_mock_171_affected != 0u;
}
