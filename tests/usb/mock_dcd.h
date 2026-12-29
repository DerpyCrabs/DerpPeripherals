#ifndef DP_TEST_MOCK_DCD_H_
#define DP_TEST_MOCK_DCD_H_

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "tusb.h"

#ifdef __cplusplus
extern "C" {
#endif

enum {
  MOCK_PWR_LOG_CAP = 32,
  MOCK_EP_BUF_CAP  = 128,
};

typedef struct {
  bool     inited;
  bool     int_enabled;
  uint8_t  address;
  uint32_t int_handler_calls;
  uint32_t wake_calls;
  uint32_t remote_wakes;
  uint32_t stack_used_value;
  uint32_t stack_used_calls;

  // Power event log from tusb_hal_nrf_power_event()
  uint32_t pwr_log[MOCK_PWR_LOG_CAP];
  size_t   pwr_log_len;

  // Opened non-EP0 IN endpoint (0x81)
  bool     ep_in_open;
  uint8_t  ep_in_addr;
  uint8_t  ep_in_xfer_type;
  uint16_t ep_in_mps;
  uint8_t  ep_in_interval;

  // In-flight interrupt IN transfer on EP 0x81
  bool     ep_in_pending;
  uint8_t  ep_in_buf[MOCK_EP_BUF_CAP];
  uint16_t ep_in_len;
  uint32_t ep_in_xfer_count;
  bool     fail_next_ep_in_xfer;

  // EP0 control transfer tracking
  bool     ep0_stalled;
  bool     ep0_in_armed;
  uint8_t *ep0_in_ptr;
  uint16_t ep0_in_len;
  bool     ep0_out_armed;
  uint8_t *ep0_out_ptr;
  uint16_t ep0_out_len;
  bool     ep0_status_done;
} mock_dcd_state_t;

extern mock_dcd_state_t g_mock_dcd;

void mock_dcd_reset(void);
void mock_dcd_clear_pwr_log(void);

// Host-side simulation helpers (drive real TinyUSB via dcd_event_* + dp_usb_task).
void mock_usb_pump(uint32_t now_ms);
void mock_usb_bus_reset(uint32_t now_ms);
void mock_usb_suspend(uint32_t now_ms);
void mock_usb_resume(uint32_t now_ms);

// Control transfers: return true on ACK, false on EP0 STALL.
bool mock_usb_control_in(tusb_control_request_t const *setup,
                         uint8_t *out_buf, uint16_t out_cap, uint16_t *out_len);
bool mock_usb_control_out(tusb_control_request_t const *setup,
                          uint8_t const *in_buf, uint16_t in_len);
bool mock_usb_control_no_data(tusb_control_request_t const *setup);

// Complete an in-flight interrupt IN transfer on EP 0x81.
void mock_usb_complete_in(xfer_result_t result, uint32_t now_ms);

#ifdef __cplusplus
}
#endif

#endif /* DP_TEST_MOCK_DCD_H_ */
