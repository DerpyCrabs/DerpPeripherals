#include "mock_dcd.h"

#include <string.h>

#include "device/dcd.h"
#include "nrf.h"
#include "usb.h"

// -----------------------------------------------------------------------------
// Mocked nRF52840 MMIO & NVIC state
// -----------------------------------------------------------------------------
NRF_POWER_Type g_mock_nrf_power;
NRF_CLOCK_Type g_mock_nrf_clock;
NRF_USBD_Type  g_mock_nrf_usbd;
NRF_FICR_Type  g_mock_nrf_ficr;
NRF_RADIO_Type g_mock_nrf_radio;
uint32_t g_mock_171_lock, g_mock_171_ctrl, g_mock_171_affected;
dp_mock_nvic_t g_mock_nvic;

mock_dcd_state_t g_mock_dcd;

static uint32_t g_mock_now_ms = 1u;

void dp_mock_nrf_reset(void) {
  g_mock_171_lock = g_mock_171_ctrl = g_mock_171_affected = 0;
  g_mock_nrf_radio.STATE = 0;
  memset(&g_mock_nrf_power, 0, sizeof(g_mock_nrf_power));
  memset(&g_mock_nrf_clock, 0, sizeof(g_mock_nrf_clock));
  memset(&g_mock_nrf_usbd, 0, sizeof(g_mock_nrf_usbd));
  memset(&g_mock_nrf_ficr, 0, sizeof(g_mock_nrf_ficr));
  memset(&g_mock_nvic, 0, sizeof(g_mock_nvic));
}

void mock_dcd_reset(void) {
  memset(&g_mock_dcd, 0, sizeof(g_mock_dcd));
  g_mock_now_ms = 1u;
}

void mock_dcd_clear_pwr_log(void) {
  g_mock_dcd.pwr_log_len = 0u;
}

// -----------------------------------------------------------------------------
// External hooks expected by board/usb.c
// -----------------------------------------------------------------------------
void dp_usb_wake(void) {
  g_mock_dcd.wake_calls++;
}

// Exercise the transport only. The ELF suite uses the real DerpL HMAC.
uint32_t dp_boot_challenge(uint8_t *dst) {
  memset(dst, 0xA6, DP_USB_UF2_LEN);
  return 1;
}

uint32_t dp_boot_verify(const uint8_t *challenge, const uint8_t *tag) {
  for (size_t i = 0; i < DP_USB_UF2_LEN; ++i)
    if (challenge[i] != 0xA6 || tag[i] != 0xB7) return 0;
  return 1;
}

uint32_t dp_stack_used(void) {
  g_mock_dcd.stack_used_calls++;
  return g_mock_dcd.stack_used_value;
}

void tusb_hal_nrf_power_event(uint32_t event) {
  if (g_mock_dcd.pwr_log_len < MOCK_PWR_LOG_CAP) {
    g_mock_dcd.pwr_log[g_mock_dcd.pwr_log_len++] = event;
  }

  switch (event) {
    case 0u: // USB_EVT_DETECTED
      if (!NRF_USBD->ENABLE) {
        NRF_USBD->ENABLE = 1u;
      }
      break;

    case 1u: // USB_EVT_REMOVED
      if (NRF_USBD->ENABLE) {
        NRF_USBD->USBPULLUP = 0u;
        NRF_USBD->ENABLE = 0u;
        g_mock_dcd.ep_in_pending = false;
        g_mock_dcd.ep_in_open = false;
        dcd_event_bus_signal(0u, DCD_EVENT_UNPLUGGED, false);
      }
      break;

    case 2u: // USB_EVT_READY
      NRF_USBD->EVENTCAUSE = 0u;
      NRF_USBD->USBPULLUP = 1u;
      break;

    default:
      break;
  }
}

// -----------------------------------------------------------------------------
// TinyUSB DCD implementation
// -----------------------------------------------------------------------------
bool dcd_init(uint8_t rhport, const tusb_rhport_init_t *rh_init) {
  (void)rhport;
  (void)rh_init;
  g_mock_dcd.inited = true;
  return true;
}

bool dcd_deinit(uint8_t rhport) {
  (void)rhport;
  g_mock_dcd.inited = false;
  return true;
}

void dp_usbd_interrupt(void) {
  dcd_int_handler(0u);
}

void dcd_int_handler(uint8_t rhport) {
  (void)rhport;
  g_mock_dcd.int_handler_calls++;
}

void dcd_int_enable(uint8_t rhport) {
  (void)rhport;
  g_mock_dcd.int_enabled = true;
}

void dcd_int_disable(uint8_t rhport) {
  (void)rhport;
  g_mock_dcd.int_enabled = false;
}

void dcd_set_address(uint8_t rhport, uint8_t dev_addr) {
  (void)rhport;
  g_mock_dcd.address = dev_addr;
  g_mock_dcd.ep0_status_done = true;
}

void dcd_remote_wakeup(uint8_t rhport) {
  (void)rhport;
  ++g_mock_dcd.remote_wakes;
}

void dcd_connect(uint8_t rhport) {
  (void)rhport;
  NRF_USBD->USBPULLUP = 1u;
}

void dcd_disconnect(uint8_t rhport) {
  (void)rhport;
  NRF_USBD->USBPULLUP = 0u;
}

void dcd_sof_enable(uint8_t rhport, bool en) {
  (void)rhport;
  (void)en;
}

void dcd_edpt0_status_complete(uint8_t rhport, tusb_control_request_t const *request) {
  (void)rhport;
  (void)request;
  g_mock_dcd.ep0_status_done = true;
}

bool dcd_edpt_open(uint8_t rhport, tusb_desc_endpoint_t const *desc_ep) {
  (void)rhport;
  g_mock_dcd.ep_in_open      = true;
  g_mock_dcd.ep_in_addr      = desc_ep->bEndpointAddress;
  g_mock_dcd.ep_in_xfer_type = desc_ep->bmAttributes.xfer;
  g_mock_dcd.ep_in_mps       = tu_edpt_packet_size(desc_ep);
  g_mock_dcd.ep_in_interval  = desc_ep->bInterval;
  return true;
}

void dcd_edpt_close_all(uint8_t rhport) {
  (void)rhport;
  g_mock_dcd.ep_in_open = false;
  g_mock_dcd.ep_in_pending = false;
}

bool dcd_edpt_xfer(uint8_t rhport, uint8_t ep_addr, uint8_t *buffer, uint16_t total_bytes, bool is_isr) {
  (void)rhport;
  (void)is_isr;

  if (ep_addr == 0x80u) {
    g_mock_dcd.ep0_in_armed = true;
    g_mock_dcd.ep0_in_ptr = buffer;
    g_mock_dcd.ep0_in_len = total_bytes;
    return true;
  }

  if (ep_addr == 0x00u) {
    g_mock_dcd.ep0_out_armed = true;
    g_mock_dcd.ep0_out_ptr = buffer;
    g_mock_dcd.ep0_out_len = total_bytes;
    return true;
  }

  if (g_mock_dcd.fail_next_ep_in_xfer) {
    g_mock_dcd.fail_next_ep_in_xfer = false;
    return false;
  }

  if ((ep_addr != g_mock_dcd.ep_in_addr) || !g_mock_dcd.ep_in_open ||
      (total_bytes > MOCK_EP_BUF_CAP)) {
    return false;
  }

  if ((total_bytes > 0u) && (buffer != NULL)) {
    memcpy(g_mock_dcd.ep_in_buf, buffer, total_bytes);
  }
  g_mock_dcd.ep_in_len = total_bytes;
  g_mock_dcd.ep_in_pending = true;
  g_mock_dcd.ep_in_xfer_count++;
  return true;
}

void dcd_edpt_stall(uint8_t rhport, uint8_t ep_addr) {
  (void)rhport;
  if ((ep_addr == 0x00u) || (ep_addr == 0x80u)) {
    g_mock_dcd.ep0_stalled = true;
  }
}

void dcd_edpt_clear_stall(uint8_t rhport, uint8_t ep_addr) {
  (void)rhport;
  if ((ep_addr == 0x00u) || (ep_addr == 0x80u)) {
    g_mock_dcd.ep0_stalled = false;
  }
}

bool dcd_edpt_iso_alloc(uint8_t rhport, uint8_t ep_addr, uint16_t largest_packet_size) {
  (void)rhport;
  (void)ep_addr;
  (void)largest_packet_size;
  return false;
}

bool dcd_edpt_iso_activate(uint8_t rhport, tusb_desc_endpoint_t const *desc_ep) {
  (void)rhport;
  (void)desc_ep;
  return false;
}

// -----------------------------------------------------------------------------
// Host-side simulation helpers
// -----------------------------------------------------------------------------
void mock_usb_pump(uint32_t now_ms) {
  g_mock_now_ms = now_ms;
  for (int i = 0; i < 8; i++) {
    dp_usb_task(g_mock_now_ms);
  }
}

void mock_usb_bus_reset(uint32_t now_ms) {
  g_mock_dcd.ep_in_open = false;
  g_mock_dcd.ep_in_pending = false;
  g_mock_dcd.ep0_stalled = false;
  g_mock_dcd.ep0_in_armed = false;
  g_mock_dcd.ep0_out_armed = false;
  dcd_event_bus_reset(0u, TUSB_SPEED_FULL, true);
  mock_usb_pump(now_ms);
}

void mock_usb_suspend(uint32_t now_ms) {
  dcd_event_bus_signal(0u, DCD_EVENT_SUSPEND, true);
  mock_usb_pump(now_ms);
}

void mock_usb_resume(uint32_t now_ms) {
  dcd_event_bus_signal(0u, DCD_EVENT_RESUME, true);
  mock_usb_pump(now_ms);
}

static void mock_setup_to_wire(tusb_control_request_t const *req, uint8_t wire[8]) {
  wire[0] = req->bmRequestType;
  wire[1] = req->bRequest;
  wire[2] = (uint8_t)(req->wValue & 0xFFu);
  wire[3] = (uint8_t)((req->wValue >> 8) & 0xFFu);
  wire[4] = (uint8_t)(req->wIndex & 0xFFu);
  wire[5] = (uint8_t)((req->wIndex >> 8) & 0xFFu);
  wire[6] = (uint8_t)(req->wLength & 0xFFu);
  wire[7] = (uint8_t)((req->wLength >> 8) & 0xFFu);
}

static void mock_ep0_begin(tusb_control_request_t const *setup) {
  g_mock_dcd.ep0_stalled = false;
  g_mock_dcd.ep0_in_armed = false;
  g_mock_dcd.ep0_out_armed = false;
  g_mock_dcd.ep0_status_done = false;

  uint8_t wire[8];
  mock_setup_to_wire(setup, wire);
  dcd_event_setup_received(0u, wire, true);
  dp_usb_task(++g_mock_now_ms);
}

bool mock_usb_control_in(tusb_control_request_t const *setup,
                         uint8_t *out_buf, uint16_t out_cap, uint16_t *out_len) {
  uint16_t received = 0u;
  mock_ep0_begin(setup);

  for (int step = 0; step < 32; step++) {
    if (g_mock_dcd.ep0_stalled) {
      if (out_len != NULL) {
        *out_len = received;
      }
      return false;
    }
    if (g_mock_dcd.ep0_status_done) {
      if (out_len != NULL) {
        *out_len = received;
      }
      return true;
    }

    if (g_mock_dcd.ep0_in_armed) {
      uint16_t const n = g_mock_dcd.ep0_in_len;
      uint8_t const *src = g_mock_dcd.ep0_in_ptr;
      g_mock_dcd.ep0_in_armed = false;

      if ((n > 0u) && (src != NULL) && (out_buf != NULL)) {
        uint16_t const avail = (received < out_cap) ? (uint16_t)(out_cap - received) : 0u;
        uint16_t const copy = (n < avail) ? n : avail;
        if (copy > 0u) {
          memcpy(out_buf + received, src, copy);
        }
      }
      received = (uint16_t)(received + n);
      dcd_event_xfer_complete(0u, 0x80u, n, XFER_RESULT_SUCCESS, true);
      dp_usb_task(++g_mock_now_ms);
      continue;
    }

    if (g_mock_dcd.ep0_out_armed) {
      uint16_t const n = g_mock_dcd.ep0_out_len;
      g_mock_dcd.ep0_out_armed = false;
      dcd_event_xfer_complete(0u, 0x00u, n, XFER_RESULT_SUCCESS, true);
      dp_usb_task(++g_mock_now_ms);
      continue;
    }

    dp_usb_task(++g_mock_now_ms);
  }

  if (out_len != NULL) {
    *out_len = received;
  }
  return g_mock_dcd.ep0_status_done && !g_mock_dcd.ep0_stalled;
}

bool mock_usb_control_out(tusb_control_request_t const *setup,
                          uint8_t const *in_buf, uint16_t in_len) {
  uint16_t sent = 0u;
  mock_ep0_begin(setup);

  for (int step = 0; step < 32; step++) {
    if (g_mock_dcd.ep0_stalled) {
      return false;
    }
    if (g_mock_dcd.ep0_status_done) {
      return true;
    }

    if (g_mock_dcd.ep0_out_armed) {
      uint16_t const cap = g_mock_dcd.ep0_out_len;
      uint8_t *dst = g_mock_dcd.ep0_out_ptr;
      g_mock_dcd.ep0_out_armed = false;

      uint16_t const rem = (sent < in_len) ? (uint16_t)(in_len - sent) : 0u;
      uint16_t const chunk = (rem < cap) ? rem : cap;
      if ((chunk > 0u) && (dst != NULL) && (in_buf != NULL)) {
        memcpy(dst, in_buf + sent, chunk);
      }
      sent = (uint16_t)(sent + chunk);
      dcd_event_xfer_complete(0u, 0x00u, chunk, XFER_RESULT_SUCCESS, true);
      dp_usb_task(++g_mock_now_ms);
      continue;
    }

    if (g_mock_dcd.ep0_in_armed) {
      uint16_t const n = g_mock_dcd.ep0_in_len;
      g_mock_dcd.ep0_in_armed = false;
      dcd_event_xfer_complete(0u, 0x80u, n, XFER_RESULT_SUCCESS, true);
      dp_usb_task(++g_mock_now_ms);
      continue;
    }

    dp_usb_task(++g_mock_now_ms);
  }

  return g_mock_dcd.ep0_status_done && !g_mock_dcd.ep0_stalled;
}

bool mock_usb_control_no_data(tusb_control_request_t const *setup) {
  return mock_usb_control_out(setup, NULL, 0u);
}

void mock_usb_complete_in(xfer_result_t result, uint32_t now_ms) {
  if (!g_mock_dcd.ep_in_pending) {
    return;
  }
  uint16_t const len = (result == XFER_RESULT_SUCCESS) ? g_mock_dcd.ep_in_len : 0u;
  g_mock_dcd.ep_in_pending = false;
  dcd_event_xfer_complete(0u, g_mock_dcd.ep_in_addr, len, result, true);
  mock_usb_pump(now_ms);
}
