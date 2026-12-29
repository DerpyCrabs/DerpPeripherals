#ifndef DP_BOARD_USB_H_
#define DP_BOARD_USB_H_

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

// Bit masks returned by dp_usb_state().
enum {
  DP_USB_STATE_MOUNTED      = (1u << 0),
  DP_USB_STATE_READY        = (1u << 1),
  DP_USB_STATE_BOOT         = (1u << 2),
  DP_USB_STATE_SUSPENDED    = (1u << 3),
  DP_USB_STATE_NEEDS_RESYNC = (1u << 4),
  DP_USB_STATE_PENDING      = (1u << 5),
  DP_USB_STATE_STOP_RADIO   = (1u << 6),
  DP_USB_STATE_WAKE_ALLOWED = (1u << 7),
  DP_USB_STATE_RESUMED      = (1u << 8),
  DP_USB_STATE_ENTER_UF2    = (1u << 9),
};

// Report IDs and payload sizes (excluding the Report ID byte).
enum {
  DP_USB_REPORT_ID_BOOT       = 0u,
  DP_USB_REPORT_ID_KEYBOARD   = 1u,
  DP_USB_REPORT_ID_CONSUMER   = 2u,
  DP_USB_REPORT_ID_DIAGNOSTIC = 3u,
  DP_USB_REPORT_ID_STACK_USED = 4u,
  DP_USB_REPORT_ID_UF2        = 5u,
  DP_USB_REPORT_ID_HALVES     = 6u,

  DP_USB_BOOT_LEN             = 8u,
  DP_USB_KEYBOARD_LEN         = 15u,
  DP_USB_CONSUMER_LEN         = 1u,
  DP_USB_DIAGNOSTIC_LEN       = 36u,
  DP_USB_STACK_USED_LEN       = 4u,
  DP_USB_UF2_LEN              = 32u,
  DP_USB_HALVES_LEN           = 60u,
};

// Initialize TinyUSB device stack and arm nRF52840 POWER USB VBUS events.
// Non-blocking: samples USBREGSTATUS and defers power transitions to dp_usb_task().
void dp_usb_init(void);

// Advance TinyUSB device stack and deferred VBUS power state without blocking.
void dp_usb_task(uint32_t now_ms);
void dp_usb_wake_host(void);

// Return current USB state bitmask (DP_USB_STATE_*).
// NEEDS_RESYNC, RESUMED and ENTER_UF2 are edge flags, cleared on read.
uint32_t dp_usb_state(void);

// Queue an IN HID report.
// Boot protocol accepts id=0, len=8. Report protocol accepts id=1, len=15 or id=2, len=1.
// Returns 1 on success, 0 on failure.
uint32_t dp_usb_send(uint32_t id, const uint8_t *buffer, uint32_t len);

// Copy the complete diagnostic payload served by Feature Report ID 3 (GET_REPORT).
void dp_usb_diagnostic(const uint8_t *data);
void dp_usb_halves(const uint8_t *data);

// Handle POWER USBREG events from the shared POWER_CLOCK_IRQHandler.
void dp_usb_power_irq(void);

// nRF52840 USBD interrupt handler.
void USBD_IRQHandler(void);

#ifdef __cplusplus
}
#endif

#endif /* DP_BOARD_USB_H_ */
