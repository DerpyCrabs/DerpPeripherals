#include "usb.h"

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

#include "nrf.h"
#include "nrf_erratas.h"
#include "tusb.h"

// External TinyUSB nRF5x power-event entry point defined in dcd_nrf5x.c.
extern void tusb_hal_nrf_power_event(uint32_t event);
extern void dp_usbd_interrupt(void);
extern void dp_usb_wake(void);
extern uint32_t dp_stack_used(void);
extern uint32_t dp_boot_challenge(uint8_t *dst);
extern uint32_t dp_boot_verify(const uint8_t *challenge, const uint8_t *response);

// -----------------------------------------------------------------------------
// Local test USB VID/PID
// -----------------------------------------------------------------------------
// VID 0x1209 is the pid.codes Open Source Hardware VID; PIDs 0x0001..0x000F are
// officially reserved by pid.codes for private/local testing and must never be
// shipped in a public release. Replace with an allocated PID before release.
#define DP_USB_VID 0x1209u
#define DP_USB_PID 0x0001u
#define DP_USB_BCD_DEVICE 0x0101u

// USBD IRQ priority: higher than shared POWER_CLOCK (typically 6), below radio/timer.
#define DP_USBD_IRQ_PRIORITY 3u

enum {
  ITF_NUM_HID = 0,
  ITF_NUM_TOTAL = 1,
};

enum {
  EPNUM_HID = 0x81u,
};

enum {
  STRID_LANGID = 0,
  STRID_MANUFACTURER = 1,
  STRID_PRODUCT = 2,
  STRID_SERIAL = 3,
};

// Matches NRFX_POWER_USB_EVT_* / dcd_nrf5x.c tusb_hal_nrf_power_event().
enum {
  DP_NRF_USB_EVT_DETECTED = 0u,
  DP_NRF_USB_EVT_REMOVED  = 1u,
  DP_NRF_USB_EVT_READY    = 2u,
};

// Deferred power-event flags latched by dp_usb_power_irq() and dp_usb_init().
enum {
  PWR_FLAG_REMOVED  = (1u << 0),
  PWR_FLAG_DETECTED = (1u << 1),
  PWR_FLAG_READY    = (1u << 2),
};

// -----------------------------------------------------------------------------
// Adapter state (all static RAM, zero heap, never on ISR stack)
// -----------------------------------------------------------------------------
static uint32_t g_now_ms = 0u;
static volatile uint32_t g_power_events = 0u;
static volatile uint32_t g_link_events = 0u;
static uint32_t g_suspend_ms;
static bool g_host_allowed_wake;
static bool g_wake_pending;
static volatile uint32_t g_wake_workaround;

// Non-blocking power-ready tracking so tusb_hal_nrf_power_event(READY) never spins.
static uint8_t g_pwr_want_ready = 0u;
static uint8_t g_usbd_need_ready_cause = 0u;

// Latest reports cached for GET_REPORT control transfers.
static uint8_t g_last_boot[DP_USB_BOOT_LEN];
static uint8_t g_last_keyboard[DP_USB_KEYBOARD_LEN];
static uint8_t g_last_consumer = 0u;
static uint8_t g_led_state = 0u;
static uint8_t g_protocol;
static uint8_t g_diagnostic[DP_USB_DIAGNOSTIC_LEN];
static uint8_t g_halves[DP_USB_HALVES_LEN];
static uint8_t g_challenge[DP_USB_UF2_LEN];
static uint32_t g_challenge_ms;
static bool g_challenge_live;
enum { DP_CHALLENGE_MS = 2000 };

// Static RAM buffer for UTF-16LE string descriptors (EasyDMA safe).
static uint16_t g_desc_str[32];

// -----------------------------------------------------------------------------
// USB Descriptors
// -----------------------------------------------------------------------------
static tusb_desc_device_t const g_desc_device = {
  .bLength            = sizeof(tusb_desc_device_t),
  .bDescriptorType    = TUSB_DESC_DEVICE,
  .bcdUSB             = 0x0200u,
  .bDeviceClass       = 0x00u,
  .bDeviceSubClass    = 0x00u,
  .bDeviceProtocol    = 0x00u,
  .bMaxPacketSize0    = CFG_TUD_ENDPOINT0_SIZE,
  .idVendor           = DP_USB_VID,
  .idProduct          = DP_USB_PID,
  .bcdDevice          = DP_USB_BCD_DEVICE,
  .iManufacturer      = STRID_MANUFACTURER,
  .iProduct           = STRID_PRODUCT,
  .iSerialNumber      = STRID_SERIAL,
  .bNumConfigurations = 0x01u,
};

// HID Report Descriptor matching src/hid.derp:
// - Report ID 1: 8-bit modifiers (0xE0..0xE7) + 112-bit key bitmap (usages 0..111) = 15 bytes Input,
//                plus 5-bit LED + 3-bit padding Output.
// - Report ID 2: 5-bit Consumer bitmap [0xB5, 0xB6, 0xCD, 0xE9, 0xEA] + 3-bit padding = 1 byte Input.
// - Report ID 3: 36-byte Vendor-defined diagnostic Feature report.
// - Report ID 4: 4-byte Vendor-defined on-demand stack high-watermark Feature report (u32 LE).
static uint8_t const g_desc_hid_report[] = {
  // --- Keyboard NKRO (Report ID 1) ---
  HID_USAGE_PAGE ( HID_USAGE_PAGE_DESKTOP     ),
  HID_USAGE      ( HID_USAGE_DESKTOP_KEYBOARD ),
  HID_COLLECTION ( HID_COLLECTION_APPLICATION ),
    HID_REPORT_ID( DP_USB_REPORT_ID_KEYBOARD  )

    // 8 modifier bits (Left Ctrl .. Right GUI)
    HID_USAGE_PAGE   ( HID_USAGE_PAGE_KEYBOARD ),
    HID_USAGE_MIN    ( 224                     ),
    HID_USAGE_MAX    ( 231                     ),
    HID_LOGICAL_MIN  ( 0                       ),
    HID_LOGICAL_MAX  ( 1                       ),
    HID_REPORT_SIZE  ( 1                       ),
    HID_REPORT_COUNT ( 8                       ),
    HID_INPUT        ( HID_DATA | HID_VARIABLE | HID_ABSOLUTE ),

    // 5 LED bits + 3 padding bits (Output)
    HID_USAGE_PAGE   ( HID_USAGE_PAGE_LED      ),
    HID_USAGE_MIN    ( 1                       ),
    HID_USAGE_MAX    ( 5                       ),
    HID_REPORT_SIZE  ( 1                       ),
    HID_REPORT_COUNT ( 5                       ),
    HID_OUTPUT       ( HID_DATA | HID_VARIABLE | HID_ABSOLUTE ),
    HID_REPORT_SIZE  ( 3                       ),
    HID_REPORT_COUNT ( 1                       ),
    HID_OUTPUT       ( HID_CONSTANT            ),

    // 112-key bitmap covering Keyboard usages 0..111 (14 bytes)
    HID_USAGE_PAGE   ( HID_USAGE_PAGE_KEYBOARD ),
    HID_USAGE_MIN    ( 0                       ),
    HID_USAGE_MAX    ( 111                     ),
    HID_LOGICAL_MIN  ( 0                       ),
    HID_LOGICAL_MAX  ( 1                       ),
    HID_REPORT_SIZE  ( 1                       ),
    HID_REPORT_COUNT ( 112                     ),
    HID_INPUT        ( HID_DATA | HID_VARIABLE | HID_ABSOLUTE ),
  HID_COLLECTION_END,

  // --- Consumer Control (Report ID 2) ---
  HID_USAGE_PAGE ( HID_USAGE_PAGE_CONSUMER    ),
  HID_USAGE      ( HID_USAGE_CONSUMER_CONTROL ),
  HID_COLLECTION ( HID_COLLECTION_APPLICATION ),
    HID_REPORT_ID( DP_USB_REPORT_ID_CONSUMER  )
    HID_LOGICAL_MIN  ( 0                      ),
    HID_LOGICAL_MAX  ( 1                      ),
    HID_REPORT_SIZE  ( 1                      ),
    HID_REPORT_COUNT ( 5                      ),
    HID_USAGE        ( 0xB5                   ), // Scan Next Track
    HID_USAGE        ( 0xB6                   ), // Scan Previous Track
    HID_USAGE        ( 0xCD                   ), // Play/Pause
    HID_USAGE        ( 0xE9                   ), // Volume Increment
    HID_USAGE        ( 0xEA                   ), // Volume Decrement
    HID_INPUT        ( HID_DATA | HID_VARIABLE | HID_ABSOLUTE ),
    HID_REPORT_SIZE  ( 3                      ),
    HID_REPORT_COUNT ( 1                      ),
    HID_INPUT        ( HID_CONSTANT           ),
  HID_COLLECTION_END,

  // Read-only per-side diagnostics. Preserve the existing Feature 5,
  // 3 and 4 suffix so old diagnostics and maintenance tools still work.
  HID_USAGE_PAGE_N ( HID_USAGE_PAGE_VENDOR, 2 ),
  HID_USAGE        ( 0x06 ),
  HID_COLLECTION   ( HID_COLLECTION_APPLICATION ),
    HID_REPORT_ID    ( DP_USB_REPORT_ID_HALVES )
    HID_USAGE        ( 0x07 ),
    HID_LOGICAL_MIN  ( 0 ),
    HID_LOGICAL_MAX_N( 0x00FF, 2 ),
    HID_REPORT_SIZE  ( 8 ),
    HID_REPORT_COUNT ( DP_USB_HALVES_LEN ),
    HID_FEATURE      ( HID_DATA | HID_VARIABLE | HID_ABSOLUTE ),
  HID_COLLECTION_END,

  HID_USAGE_PAGE_N ( HID_USAGE_PAGE_VENDOR, 2 ),
  HID_USAGE        ( 0x04 ),
  HID_COLLECTION   ( HID_COLLECTION_APPLICATION ),
    HID_REPORT_ID    ( DP_USB_REPORT_ID_UF2 )
    HID_USAGE        ( 0x05 ),
    HID_LOGICAL_MIN  ( 0 ),
    HID_LOGICAL_MAX_N( 0x00FF, 2 ),
    HID_REPORT_SIZE  ( 8 ),
    HID_REPORT_COUNT ( DP_USB_UF2_LEN ),
    HID_FEATURE      ( HID_DATA | HID_VARIABLE | HID_ABSOLUTE ),
  HID_COLLECTION_END,

  // --- Diagnostic Feature Reports (Report ID 3: 36 bytes, Report ID 4: 4 bytes) ---
  HID_USAGE_PAGE_N ( HID_USAGE_PAGE_VENDOR, 2 ),
  HID_USAGE        ( 0x01                     ),
  HID_COLLECTION   ( HID_COLLECTION_APPLICATION ),
    HID_REPORT_ID  ( DP_USB_REPORT_ID_DIAGNOSTIC )
    HID_USAGE        ( 0x02                   ),
    HID_LOGICAL_MIN  ( 0                      ),
    HID_LOGICAL_MAX_N( 0x00FF, 2              ),
    HID_REPORT_SIZE  ( 8                      ),
    HID_REPORT_COUNT ( DP_USB_DIAGNOSTIC_LEN  ),
    HID_FEATURE      ( HID_DATA | HID_VARIABLE | HID_ABSOLUTE ),
    HID_REPORT_ID  ( DP_USB_REPORT_ID_STACK_USED )
    HID_USAGE        ( 0x03                   ),
    HID_REPORT_COUNT ( DP_USB_STACK_USED_LEN  ),
    HID_FEATURE      ( HID_DATA | HID_VARIABLE | HID_ABSOLUTE ),
  HID_COLLECTION_END,
};

#define CONFIG_TOTAL_LEN (TUD_CONFIG_DESC_LEN + TUD_HID_DESC_LEN)

static uint8_t const g_desc_configuration[] = {
  // Config number, interface count, string index, total length, attributes, power in mA.
  TUD_CONFIG_DESCRIPTOR(1, ITF_NUM_TOTAL, 0, CONFIG_TOTAL_LEN,
                        TUSB_DESC_CONFIG_ATT_REMOTE_WAKEUP, 100),

  // Boot-capable keyboard HID interface, 1 ms polling interval (1000 Hz), IN-only EP 0x81.
  TUD_HID_DESCRIPTOR(ITF_NUM_HID, 0, HID_ITF_PROTOCOL_KEYBOARD,
                     sizeof(g_desc_hid_report), EPNUM_HID,
                     CFG_TUD_HID_EP_BUFSIZE, 1),
};

static char const *const g_string_desc_arr[] = {
  (const char[]){ 0x09, 0x04 }, // 0: English (United States)
  "DerpPeripherals",            // 1: Manufacturer
  "DerpPeripherals Dongle",     // 2: Product
};

// -----------------------------------------------------------------------------
// Internal helpers
// -----------------------------------------------------------------------------
static inline bool dp_hfclk_running(void) {
  uint32_t const mask = CLOCK_HFCLKSTAT_STATE_Msk | CLOCK_HFCLKSTAT_SRC_Msk;
  return (NRF_CLOCK->HFCLKSTAT & mask) == mask;
}

// nRF52840 anomaly 171. The pinned TinyUSB DCD handles ENABLE/READY,
// but dcd_remote_wakeup() only clears LOWPOWER. Bracket that operation
// until USBWUALLOWED, following Nordic's affected-revision check.
#ifndef DP_USBD_171_LOCK
#define DP_USBD_171_LOCK (*(volatile uint32_t *)0x4006EC00u)
#define DP_USBD_171_CTRL (*(volatile uint32_t *)0x4006EC14u)
#endif

static void dp_wake_workaround(uint32_t value) {
  if (DP_USBD_171_LOCK == 0u) {
    DP_USBD_171_LOCK = 0x9375u;
    DP_USBD_171_CTRL = value;
    DP_USBD_171_LOCK = 0x9375u;
  } else {
    DP_USBD_171_CTRL = value;
  }
}

static void dp_finish_wake(void) {
  if (__atomic_exchange_n(&g_wake_workaround, 0u, __ATOMIC_ACQ_REL))
    dp_wake_workaround(0u);
}

static void dp_process_power_events(void) {
  uint32_t const ev = __atomic_exchange_n(&g_power_events, 0u, __ATOMIC_ACQ_REL);

  if (ev & PWR_FLAG_REMOVED) {
    g_host_allowed_wake = g_wake_pending = false;
    dp_finish_wake();
    // TinyUSB releases the shared HFXO on removal. Have the DerpL main
    // loop finish or cancel RADIO first, even on a rapid unplug/replug.
    if (NRF_RADIO->STATE != 0u) {
      __atomic_fetch_or(&g_power_events, ev, __ATOMIC_RELEASE);
      return;
    }
    g_pwr_want_ready = 0u;
    g_usbd_need_ready_cause = 0u;
    g_challenge_live = false;
    tusb_hal_nrf_power_event(DP_NRF_USB_EVT_REMOVED);

    // If VBUS returned before we processed REMOVED (rapid hot-replug), re-enter DETECTED/READY.
    uint32_t const reg = NRF_POWER->USBREGSTATUS;
    if (reg & POWER_USBREGSTATUS_VBUSDETECT_Msk) {
      bool const was_enabled = (NRF_USBD->ENABLE != 0u);
      tusb_hal_nrf_power_event(DP_NRF_USB_EVT_DETECTED);
      g_usbd_need_ready_cause = was_enabled ? 0u : 1u;
      if (reg & POWER_USBREGSTATUS_OUTPUTRDY_Msk) {
        g_pwr_want_ready = 1u;
      }
    }
  } else {
    if (ev & PWR_FLAG_DETECTED) {
      if (NRF_POWER->USBREGSTATUS & POWER_USBREGSTATUS_VBUSDETECT_Msk) {
        bool const was_enabled = (NRF_USBD->ENABLE != 0u);
        tusb_hal_nrf_power_event(DP_NRF_USB_EVT_DETECTED);
        if (!was_enabled) {
          g_usbd_need_ready_cause = 1u;
        }
      }
    }
    if (ev & PWR_FLAG_READY) {
      g_pwr_want_ready = 1u;
    }
  }

  if (g_pwr_want_ready) {
    if ((NRF_POWER->USBREGSTATUS & POWER_USBREGSTATUS_VBUSDETECT_Msk) == 0u) {
      g_pwr_want_ready = 0u;
      g_usbd_need_ready_cause = 0u;
      return;
    }

    // Ensure DETECTED has enabled USBD before completing READY.
    if (NRF_USBD->ENABLE == 0u) {
      tusb_hal_nrf_power_event(DP_NRF_USB_EVT_DETECTED);
      g_usbd_need_ready_cause = 1u;
    }

    // Only invoke USB_EVT_READY once both USBD EVENTCAUSE.READY and HFXO are active,
    // so the while-loops inside dcd_nrf5x.c execute zero iterations (non-blocking).
    bool const cause_ready = (g_usbd_need_ready_cause == 0u) ||
                             ((NRF_USBD->EVENTCAUSE & USBD_EVENTCAUSE_READY_Msk) != 0u);
    if (cause_ready && dp_hfclk_running()) {
      tusb_hal_nrf_power_event(DP_NRF_USB_EVT_READY);
      g_pwr_want_ready = 0u;
      g_usbd_need_ready_cause = 0u;
    }
  }
}

static size_t dp_format_serial_utf16(uint16_t *dst) {
  static char const hex[] = "0123456789ABCDEF";
  uint32_t const id_hi = NRF_FICR->DEVICEID[1];
  uint32_t const id_lo = NRF_FICR->DEVICEID[0];

  for (unsigned i = 0u; i < 8u; i++) {
    unsigned const shift = (7u - i) * 4u;
    dst[i]      = (uint16_t)hex[(id_hi >> shift) & 0x0Fu];
    dst[8u + i] = (uint16_t)hex[(id_lo >> shift) & 0x0Fu];
  }
  return 16u;
}

// -----------------------------------------------------------------------------
// TinyUSB callbacks
// -----------------------------------------------------------------------------
uint32_t tusb_time_millis_api(void) {
  return g_now_ms;
}

uint8_t const *tud_descriptor_device_cb(void) {
  return (uint8_t const *)&g_desc_device;
}

uint8_t const *tud_descriptor_configuration_cb(uint8_t index) {
  (void)index;
  return g_desc_configuration;
}

uint8_t const *tud_hid_descriptor_report_cb(uint8_t instance) {
  (void)instance;
  return g_desc_hid_report;
}

uint16_t const *tud_descriptor_string_cb(uint8_t index, uint16_t langid) {
  (void)langid;
  size_t chr_count = 0u;

  if (index == STRID_LANGID) {
    g_desc_str[1] = 0x0409u;
    chr_count = 1u;
  } else if (index == STRID_SERIAL) {
    chr_count = dp_format_serial_utf16(&g_desc_str[1]);
  } else if (index < (sizeof(g_string_desc_arr) / sizeof(g_string_desc_arr[0]))) {
    char const *str = g_string_desc_arr[index];
    size_t const max_chars = (sizeof(g_desc_str) / sizeof(g_desc_str[0])) - 1u;
    while ((chr_count < max_chars) && (str[chr_count] != '\0')) {
      g_desc_str[1u + chr_count] = (uint16_t)(uint8_t)str[chr_count];
      chr_count++;
    }
  } else {
    return NULL;
  }

  // First 16-bit word: bLength (low byte), bDescriptorType = STRING (high byte).
  g_desc_str[0] = (uint16_t)(((uint16_t)TUSB_DESC_STRING << 8) | ((2u * chr_count) + 2u));
  return g_desc_str;
}

uint16_t tud_hid_get_report_cb(uint8_t instance, uint8_t report_id,
                               hid_report_type_t report_type,
                               uint8_t *buffer, uint16_t reqlen) {
  if ((instance != 0u) || (buffer == NULL) || (reqlen == 0u)) {
    return 0u;
  }

  const bool boot = tud_hid_n_get_protocol(instance) == HID_PROTOCOL_BOOT;
  if (boot != (report_id == DP_USB_REPORT_ID_BOOT)) return 0u;
  if (report_type == HID_REPORT_TYPE_INPUT) {
    if (boot) {
      uint16_t const n = (reqlen < DP_USB_BOOT_LEN) ? reqlen : (uint16_t)DP_USB_BOOT_LEN;
      memcpy(buffer, g_last_boot, n);
      return n;
    }
    if (report_id == DP_USB_REPORT_ID_KEYBOARD) {
      uint16_t const n = (reqlen < DP_USB_KEYBOARD_LEN) ? reqlen : (uint16_t)DP_USB_KEYBOARD_LEN;
      memcpy(buffer, g_last_keyboard, n);
      return n;
    }
    if (report_id == DP_USB_REPORT_ID_CONSUMER) {
      buffer[0] = g_last_consumer;
      return DP_USB_CONSUMER_LEN;
    }
    return 0u;
  }

  if (report_type == HID_REPORT_TYPE_FEATURE) {
    if (report_id == DP_USB_REPORT_ID_HALVES) {
      if (reqlen != DP_USB_HALVES_LEN || g_halves[0] != 1u) return 0u;
      memcpy(buffer, g_halves, sizeof g_halves);
      return DP_USB_HALVES_LEN;
    }
    if (report_id == DP_USB_REPORT_ID_UF2) {
      g_challenge_live = false;
      if (reqlen != DP_USB_UF2_LEN || !tud_mounted() || tud_suspended() ||
          !dp_boot_challenge(g_challenge)) return 0u;
      memcpy(buffer, g_challenge, sizeof g_challenge);
      g_challenge_ms = g_now_ms;
      g_challenge_live = true;
      return DP_USB_UF2_LEN;
    }
    if (report_id == DP_USB_REPORT_ID_DIAGNOSTIC) {
      uint16_t const n = (reqlen < DP_USB_DIAGNOSTIC_LEN) ? reqlen : (uint16_t)DP_USB_DIAGNOSTIC_LEN;
      memcpy(buffer, g_diagnostic, n);
      return n;
    }
    if (report_id == DP_USB_REPORT_ID_STACK_USED) {
      uint32_t const used = dp_stack_used();
      uint8_t const payload[DP_USB_STACK_USED_LEN] = {
        (uint8_t)(used & 0xFFu),
        (uint8_t)((used >> 8) & 0xFFu),
        (uint8_t)((used >> 16) & 0xFFu),
        (uint8_t)((used >> 24) & 0xFFu),
      };
      uint16_t const n = (reqlen < DP_USB_STACK_USED_LEN) ? reqlen : (uint16_t)DP_USB_STACK_USED_LEN;
      memcpy(buffer, payload, n);
      return n;
    }
    return 0u;
  }

  if (report_type == HID_REPORT_TYPE_OUTPUT) {
    if ((report_id == DP_USB_REPORT_ID_BOOT) || (report_id == DP_USB_REPORT_ID_KEYBOARD)) {
      buffer[0] = g_led_state;
      return 1u;
    }
    return 0u;
  }

  return 0u;
}

void tud_hid_set_report_cb(uint8_t instance, uint8_t report_id,
                           hid_report_type_t report_type,
                           uint8_t const *buffer, uint16_t bufsize) {
  // TinyUSB invokes this callback after EP0's status stage. A response
  // consumes its challenge even on bad length or failed authentication.
  if (instance == 0u && report_type == HID_REPORT_TYPE_FEATURE && report_id == DP_USB_REPORT_ID_UF2) {
    bool const live = g_challenge_live;
    g_challenge_live = false;
    if (live && buffer && bufsize == DP_USB_UF2_LEN && tud_mounted() && !tud_suspended() &&
        tud_hid_n_get_protocol(instance) == HID_PROTOCOL_REPORT &&
        (uint32_t)(g_now_ms - g_challenge_ms) < DP_CHALLENGE_MS &&
        dp_boot_verify(g_challenge, buffer)) {
      __atomic_fetch_or(&g_link_events, DP_USB_STATE_ENTER_UF2, __ATOMIC_RELEASE);
    }
    return;
  }
  if ((instance != 0u) || (buffer == NULL) || (bufsize == 0u)) {
    return;
  }

  const bool boot = tud_hid_n_get_protocol(instance) == HID_PROTOCOL_BOOT;
  if ((report_type == HID_REPORT_TYPE_OUTPUT) &&
      report_id == (boot ? DP_USB_REPORT_ID_BOOT : DP_USB_REPORT_ID_KEYBOARD)) {
    g_led_state = buffer[0] & 0x1Fu;
  }
}

void tud_mount_cb(void) {
  g_challenge_live = false;
  dp_finish_wake();
  g_protocol = tud_hid_get_protocol();
  g_host_allowed_wake = g_wake_pending = false;
  __atomic_fetch_or(&g_link_events, DP_USB_STATE_NEEDS_RESYNC, __ATOMIC_RELEASE);
}

void tud_umount_cb(void) {
  g_challenge_live = false;
  dp_finish_wake();
  g_host_allowed_wake = g_wake_pending = false;
  memset(g_last_boot, 0, sizeof(g_last_boot));
  memset(g_last_keyboard, 0, sizeof(g_last_keyboard));
  g_last_consumer = 0u;
  g_led_state = 0u;
}

void tud_suspend_cb(bool remote_wakeup_en) {
  g_challenge_live = false;
  g_suspend_ms = g_now_ms;
  g_host_allowed_wake = remote_wakeup_en;
  g_wake_pending = false;
}

void tud_resume_cb(void) {
  dp_finish_wake();
  g_host_allowed_wake = g_wake_pending = false;
  // Preserve a separate edge. A bus reset, failed transfer or protocol
  // switch in the same service pass must still win over a soft resume.
  __atomic_fetch_or(&g_link_events, DP_USB_STATE_RESUMED, __ATOMIC_RELEASE);
}

void tud_hid_report_failed_cb(uint8_t instance, hid_report_type_t type, uint8_t const *data, uint16_t sent) {
  (void)instance;
  (void)data;
  (void)sent;
  if (type == HID_REPORT_TYPE_INPUT) {
    __atomic_fetch_or(&g_link_events, DP_USB_STATE_NEEDS_RESYNC, __ATOMIC_RELEASE);
  }
}

void tud_hid_set_protocol_cb(uint8_t instance, uint8_t protocol) {
  (void)instance;
  // TinyUSB has already changed its own protocol field when we get here.
  // Reasserting the current format must not discard queued key transitions.
  if (g_protocol == protocol) return;
  g_challenge_live = false;
  g_protocol = protocol;
  __atomic_fetch_or(&g_link_events, DP_USB_STATE_NEEDS_RESYNC, __ATOMIC_RELEASE);
}

// -----------------------------------------------------------------------------
// Public C FFI
// -----------------------------------------------------------------------------
void dp_usb_init(void) {
  g_challenge_live = false;
  g_now_ms = 0u;
  g_host_allowed_wake = g_wake_pending = false;
  g_pwr_want_ready = 0u;
  g_usbd_need_ready_cause = 0u;
  __atomic_store_n(&g_power_events, 0u, __ATOMIC_RELAXED);
  __atomic_store_n(&g_link_events, 0u, __ATOMIC_RELAXED);

  memset(g_last_boot, 0, sizeof(g_last_boot));
  memset(g_last_keyboard, 0, sizeof(g_last_keyboard));
  g_last_consumer = 0u;
  g_led_state = 0u;
  memset(g_diagnostic, 0, sizeof(g_diagnostic));

  // Clear stale USB power events without touching unrelated POWER/CLOCK interrupts.
  NRF_POWER->EVENTS_USBDETECTED = 0u;
  NRF_POWER->EVENTS_USBPWRRDY   = 0u;
  NRF_POWER->EVENTS_USBREMOVED  = 0u;
  (void)NRF_POWER->EVENTS_USBREMOVED;

  NVIC_SetPriority(USBD_IRQn, DP_USBD_IRQ_PRIORITY);

  // Normally the UF2 loader has already detached. If it left USBD live,
  // mask its events before TinyUSB enables the NVIC line. An inherited
  // pull-up would otherwise make the Nordic READY path skip USBRESET.
  if (NRF_USBD->ENABLE) {
    NRF_USBD->INTENCLR = NRF_USBD->INTEN;
    NRF_USBD->USBPULLUP = 0u;
  }
  tusb_rhport_init_t const rh_init = {
    .role  = TUSB_ROLE_DEVICE,
    .speed = TUSB_SPEED_FULL,
  };
  (void)tud_rhport_init(0u, &rh_init);
  if (NRF_USBD->ENABLE) tusb_hal_nrf_power_event(DP_NRF_USB_EVT_REMOVED);

  // Enable only the three USBREG interrupt sources; leave shared POWER_CLOCK priority to board/radio.
  NRF_POWER->INTENSET = POWER_INTENSET_USBDETECTED_Msk
                      | POWER_INTENSET_USBPWRRDY_Msk
                      | POWER_INTENSET_USBREMOVED_Msk;
  NVIC_EnableIRQ(POWER_CLOCK_IRQn);

  // Sample USBREGSTATUS after arming interrupts so VBUS already present at boot is latched.
  uint32_t const reg = NRF_POWER->USBREGSTATUS;
  if (reg & POWER_USBREGSTATUS_VBUSDETECT_Msk) {
    uint32_t ev = PWR_FLAG_DETECTED;
    if (reg & POWER_USBREGSTATUS_OUTPUTRDY_Msk) {
      ev |= PWR_FLAG_READY;
    }
    __atomic_fetch_or(&g_power_events, ev, __ATOMIC_RELEASE);
  }
}

void dp_usb_task(uint32_t now_ms) {
  g_now_ms = now_ms;
  if (g_challenge_live && (uint32_t)(now_ms - g_challenge_ms) >= DP_CHALLENGE_MS)
    g_challenge_live = false;
  dp_process_power_events();
  (void)tud_task_ext(0u, false);
  // Keep the bus idle at least 5 ms, including millisecond quantization.
  if (g_wake_pending && (uint32_t)(now_ms - g_suspend_ms) >= 6u && dp_hfclk_running()) {
    g_host_allowed_wake = g_wake_pending = false;
    if (nrf52_errata_171()) {
      dp_wake_workaround(0xc0u);
      __atomic_store_n(&g_wake_workaround, 1u, __ATOMIC_RELEASE);
    }
    // TinyUSB checks current host authorization again.
    if (!tud_remote_wakeup()) dp_finish_wake();
  }
}

void dp_usb_wake_host(void) {
  if (g_host_allowed_wake && tud_suspended()) g_wake_pending = true;
}

uint32_t dp_usb_state(void) {
  uint32_t state = 0u;

  if (tud_mounted()) {
    state |= DP_USB_STATE_MOUNTED;
  }
  if (tud_hid_ready()) {
    state |= DP_USB_STATE_READY;
  }
  if (tud_hid_get_protocol() == HID_PROTOCOL_BOOT) {
    state |= DP_USB_STATE_BOOT;
  }
  if (tud_suspended()) {
    state |= DP_USB_STATE_SUSPENDED;
    if (g_host_allowed_wake) state |= DP_USB_STATE_WAKE_ALLOWED;
  }
  state |= __atomic_exchange_n(&g_link_events, 0u, __ATOMIC_ACQ_REL);
  const uint32_t power = __atomic_load_n(&g_power_events, __ATOMIC_ACQUIRE);
  if (power & PWR_FLAG_REMOVED) state |= DP_USB_STATE_STOP_RADIO;
  if (tud_task_event_ready() || power || g_pwr_want_ready || g_wake_pending) {
    state |= DP_USB_STATE_PENDING;
  }

  return state;
}

uint32_t dp_usb_send(uint32_t id, const uint8_t *buffer, uint32_t len) {
  if ((buffer == NULL) || !tud_hid_ready()) {
    return 0u;
  }

  if (tud_hid_get_protocol() == HID_PROTOCOL_BOOT) {
    if ((id != DP_USB_REPORT_ID_BOOT) || (len != DP_USB_BOOT_LEN)) {
      return 0u;
    }
    if (!tud_hid_report(DP_USB_REPORT_ID_BOOT, buffer, DP_USB_BOOT_LEN)) {
      return 0u;
    }
    memcpy(g_last_boot, buffer, DP_USB_BOOT_LEN);
    return 1u;
  }

  if (id == DP_USB_REPORT_ID_KEYBOARD) {
    if (len != DP_USB_KEYBOARD_LEN) {
      return 0u;
    }
    if (!tud_hid_report(DP_USB_REPORT_ID_KEYBOARD, buffer, DP_USB_KEYBOARD_LEN)) {
      return 0u;
    }
    memcpy(g_last_keyboard, buffer, DP_USB_KEYBOARD_LEN);
    return 1u;
  }

  if (id == DP_USB_REPORT_ID_CONSUMER) {
    if (len != DP_USB_CONSUMER_LEN) {
      return 0u;
    }
    uint8_t const consumer = buffer[0] & 0x1Fu;
    if (!tud_hid_report(DP_USB_REPORT_ID_CONSUMER, &consumer, DP_USB_CONSUMER_LEN)) {
      return 0u;
    }
    g_last_consumer = consumer;
    return 1u;
  }

  return 0u;
}

void dp_usb_diagnostic(const uint8_t *data) {
  if (data == NULL) {
    return;
  }
  memcpy(g_diagnostic, data, DP_USB_DIAGNOSTIC_LEN);
}

void dp_usb_halves(const uint8_t *data) {
  if (data) memcpy(g_halves, data, sizeof g_halves);
}

void dp_usb_power_irq(void) {
  uint32_t ev = 0u;

  if (NRF_POWER->EVENTS_USBREMOVED) {
    NRF_POWER->EVENTS_USBREMOVED = 0u;
    ev |= PWR_FLAG_REMOVED;
  }
  if (NRF_POWER->EVENTS_USBDETECTED) {
    NRF_POWER->EVENTS_USBDETECTED = 0u;
    ev |= PWR_FLAG_DETECTED;
  }
  if (NRF_POWER->EVENTS_USBPWRRDY) {
    NRF_POWER->EVENTS_USBPWRRDY = 0u;
    ev |= PWR_FLAG_READY;
  }

  if (ev != 0u) {
    // Readback flush to prevent spurious re-entry on Cortex-M4 buffered stores.
    (void)NRF_POWER->EVENTS_USBPWRRDY;
    __atomic_fetch_or(&g_power_events, ev, __ATOMIC_RELEASE);
  }
}

void USBD_IRQHandler(void) {
  if (__atomic_load_n(&g_wake_workaround, __ATOMIC_ACQUIRE) &&
      (NRF_USBD->EVENTCAUSE & USBD_EVENTCAUSE_USBWUALLOWED_Msk)) dp_finish_wake();
  dp_usbd_interrupt();
  dp_usb_wake();
}
