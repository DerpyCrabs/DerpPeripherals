#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "mock_dcd.h"
#include "nrf.h"
#include "tusb.h"
#include "usb.h"

static int g_tests_run = 0;
static int g_tests_failed = 0;

#define CHECK(cond)                                                              \
  do {                                                                           \
    if (!(cond)) {                                                               \
      fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond);            \
      return false;                                                              \
    }                                                                            \
  } while (0)

static tusb_control_request_t make_req(uint8_t bmRequestType, uint8_t bRequest,
                                       uint16_t wValue, uint16_t wIndex, uint16_t wLength) {
  tusb_control_request_t req;
  memset(&req, 0, sizeof(req));
  req.bmRequestType = bmRequestType;
  req.bRequest      = bRequest;
  req.wValue        = wValue;
  req.wIndex        = wIndex;
  req.wLength       = wLength;
  return req;
}

// Helper: bring device from fresh reset through VBUS ready + USB enumeration.
static bool bring_up_enumerated(void) {
  dp_mock_nrf_reset();
  mock_dcd_reset();

  NRF_FICR->DEVICEID[1] = 0xDEADBEEFu;
  NRF_FICR->DEVICEID[0] = 0x01234567u;
  NRF_POWER->USBREGSTATUS = POWER_USBREGSTATUS_VBUSDETECT_Msk | POWER_USBREGSTATUS_OUTPUTRDY_Msk;
  NRF_CLOCK->HFCLKSTAT = CLOCK_HFCLKSTAT_STATE_Msk | CLOCK_HFCLKSTAT_SRC_Msk;
  NRF_USBD->EVENTCAUSE = USBD_EVENTCAUSE_READY_Msk;

  dp_usb_init();
  dp_usb_task(1u);
  dp_usb_task(2u);
  CHECK(NRF_USBD->USBPULLUP == 1u);

  mock_usb_bus_reset(10u);

  tusb_control_request_t set_addr = make_req(0x00u, TUSB_REQ_SET_ADDRESS, 5u, 0u, 0u);
  CHECK(mock_usb_control_no_data(&set_addr));
  CHECK(g_mock_dcd.address == 5u);

  tusb_control_request_t set_cfg = make_req(0x00u, TUSB_REQ_SET_CONFIGURATION, 1u, 0u, 0u);
  CHECK(mock_usb_control_no_data(&set_cfg));

  uint32_t const st = dp_usb_state();
  CHECK((st & DP_USB_STATE_MOUNTED) != 0u);
  CHECK((st & DP_USB_STATE_READY) != 0u);
  CHECK((st & DP_USB_STATE_BOOT) == 0u);
  CHECK((st & DP_USB_STATE_NEEDS_RESYNC) != 0u);

  // NEEDS_RESYNC must be atomically cleared on read.
  CHECK((dp_usb_state() & DP_USB_STATE_NEEDS_RESYNC) == 0u);
  return true;
}

static bool test_power_init_and_nonblocking_ready(void) {
  dp_mock_nrf_reset();
  mock_dcd_reset();

  // Boot with VBUS present, but HFCLK and USBD EVENTCAUSE.READY not yet active.
  NRF_POWER->USBREGSTATUS = POWER_USBREGSTATUS_VBUSDETECT_Msk | POWER_USBREGSTATUS_OUTPUTRDY_Msk;
  dp_usb_init();

  CHECK(g_mock_dcd.inited);
  CHECK(g_mock_nvic.usbd_irq_priority == 3u);
  CHECK(g_mock_nvic.power_irq_enabled == 1u);
  CHECK((NRF_POWER->INTENSET & (POWER_INTENSET_USBDETECTED_Msk |
                                POWER_INTENSET_USBPWRRDY_Msk |
                                POWER_INTENSET_USBREMOVED_Msk)) ==
        (POWER_INTENSET_USBDETECTED_Msk | POWER_INTENSET_USBPWRRDY_Msk |
         POWER_INTENSET_USBREMOVED_Msk));
  CHECK((dp_usb_state() & DP_USB_STATE_PENDING) != 0u);

  // First task enters DETECTED (USBD->ENABLE=1) and defers READY without blocking.
  dp_usb_task(1u);
  CHECK(g_mock_dcd.pwr_log_len == 1u);
  CHECK(g_mock_dcd.pwr_log[0] == 0u); // DETECTED
  CHECK(NRF_USBD->ENABLE == 1u);
  CHECK(NRF_USBD->USBPULLUP == 0u);
  CHECK((dp_usb_state() & DP_USB_STATE_PENDING) != 0u);

  // EVENTCAUSE.READY alone is not enough while HFCLK is off.
  NRF_USBD->EVENTCAUSE = USBD_EVENTCAUSE_READY_Msk;
  dp_usb_task(2u);
  CHECK(g_mock_dcd.pwr_log_len == 1u);
  CHECK(NRF_USBD->USBPULLUP == 0u);

  // Once HFCLK is running, READY executes and clears PENDING.
  NRF_CLOCK->HFCLKSTAT = CLOCK_HFCLKSTAT_STATE_Msk | CLOCK_HFCLKSTAT_SRC_Msk;
  dp_usb_task(3u);
  CHECK(tusb_time_millis_api() == 3u);
  CHECK(g_mock_dcd.pwr_log_len == 2u);
  CHECK(g_mock_dcd.pwr_log[1] == 2u); // READY
  CHECK(NRF_USBD->USBPULLUP == 1u);
  CHECK((dp_usb_state() & DP_USB_STATE_PENDING) == 0u);

  // USBD_IRQHandler forwards to tud_int_handler(0) and dp_usb_wake().
  USBD_IRQHandler();
  CHECK(g_mock_dcd.int_handler_calls == 1u);
  CHECK(g_mock_dcd.wake_calls == 1u);

  // VBUS drop while READY is pending clears PENDING without invoking READY.
  dp_mock_nrf_reset();
  mock_dcd_reset();
  NRF_POWER->USBREGSTATUS = POWER_USBREGSTATUS_VBUSDETECT_Msk | POWER_USBREGSTATUS_OUTPUTRDY_Msk;
  dp_usb_init();
  dp_usb_task(4u);
  CHECK(g_mock_dcd.pwr_log_len == 1u && g_mock_dcd.pwr_log[0] == 0u);
  CHECK((dp_usb_state() & DP_USB_STATE_PENDING) != 0u);
  NRF_POWER->USBREGSTATUS = 0u;
  dp_usb_task(5u);
  CHECK(g_mock_dcd.pwr_log_len == 1u); // READY never called
  CHECK((dp_usb_state() & DP_USB_STATE_PENDING) == 0u);
  return true;
}

static bool test_descriptors_and_enumeration(void) {
  CHECK(bring_up_enumerated());

  // 1. Device descriptor
  uint8_t buf[256];
  uint16_t len = 0u;
  tusb_control_request_t get_dev = make_req(0x80u, TUSB_REQ_GET_DESCRIPTOR,
                                            (uint16_t)(TUSB_DESC_DEVICE << 8), 0u, 18u);
  CHECK(mock_usb_control_in(&get_dev, buf, sizeof(buf), &len));
  CHECK(len == sizeof(tusb_desc_device_t));
  tusb_desc_device_t dev;
  memcpy(&dev, buf, sizeof(dev));
  CHECK(dev.bDescriptorType == TUSB_DESC_DEVICE);
  CHECK(dev.bcdUSB == 0x0200u);
  CHECK(dev.bMaxPacketSize0 == 64u);
  CHECK(dev.idVendor == 0x1209u);
  CHECK(dev.idProduct == 0x0001u);
  CHECK(dev.bcdDevice == 0x0101u);
  CHECK(dev.iManufacturer == 1u);
  CHECK(dev.iProduct == 2u);
  CHECK(dev.iSerialNumber == 3u);
  CHECK(dev.bNumConfigurations == 1u);

  // 2. Configuration descriptor (Config + Interface + HID + EP 0x81)
  tusb_control_request_t get_cfg = make_req(0x80u, TUSB_REQ_GET_DESCRIPTOR,
                                            (uint16_t)(TUSB_DESC_CONFIGURATION << 8), 0u, 64u);
  CHECK(mock_usb_control_in(&get_cfg, buf, sizeof(buf), &len));
  CHECK(len == (TUD_CONFIG_DESC_LEN + TUD_HID_DESC_LEN));
  CHECK(buf[1] == TUSB_DESC_CONFIGURATION);
  CHECK((buf[7] & TUSB_DESC_CONFIG_ATT_REMOTE_WAKEUP) != 0u);
  // Interface descriptor at offset 9: Boot Keyboard HID
  CHECK(buf[9 + 1] == TUSB_DESC_INTERFACE);
  CHECK(buf[9 + 5] == TUSB_CLASS_HID);
  CHECK(buf[9 + 6] == HID_SUBCLASS_BOOT);
  CHECK(buf[9 + 7] == HID_ITF_PROTOCOL_KEYBOARD);
  // Opened EP 0x81 verified through DCD
  CHECK(g_mock_dcd.ep_in_open);
  CHECK(g_mock_dcd.ep_in_addr == 0x81u);
  CHECK(g_mock_dcd.ep_in_xfer_type == TUSB_XFER_INTERRUPT);
  CHECK(g_mock_dcd.ep_in_mps == 64u);
  CHECK(g_mock_dcd.ep_in_interval == 1u);

  // 3. String descriptors: LANGID, Manufacturer, Product, Serial (FICR hex), invalid stalls
  tusb_control_request_t get_str0 = make_req(0x80u, TUSB_REQ_GET_DESCRIPTOR,
                                             (uint16_t)((TUSB_DESC_STRING << 8) | 0u), 0u, 64u);
  CHECK(mock_usb_control_in(&get_str0, buf, sizeof(buf), &len));
  CHECK(len == 4u && buf[0] == 4u && buf[1] == TUSB_DESC_STRING && buf[2] == 0x09u && buf[3] == 0x04u);

  tusb_control_request_t get_str1 = make_req(0x80u, TUSB_REQ_GET_DESCRIPTOR,
                                             (uint16_t)((TUSB_DESC_STRING << 8) | 1u), 0x0409u, 64u);
  CHECK(mock_usb_control_in(&get_str1, buf, sizeof(buf), &len));
  char const *mfr = "DerpPeripherals";
  CHECK(len == (uint16_t)(2u + 2u * strlen(mfr)));
  for (size_t i = 0; i < strlen(mfr); i++) {
    CHECK(buf[2u + 2u * i] == (uint8_t)mfr[i] && buf[3u + 2u * i] == 0u);
  }

  tusb_control_request_t get_str2 = make_req(0x80u, TUSB_REQ_GET_DESCRIPTOR,
                                             (uint16_t)((TUSB_DESC_STRING << 8) | 2u), 0x0409u, 64u);
  CHECK(mock_usb_control_in(&get_str2, buf, sizeof(buf), &len));
  char const *prod = "DerpPeripherals Dongle";
  CHECK(len == (uint16_t)(2u + 2u * strlen(prod)));
  for (size_t i = 0; i < strlen(prod); i++) {
    CHECK(buf[2u + 2u * i] == (uint8_t)prod[i] && buf[3u + 2u * i] == 0u);
  }

  tusb_control_request_t get_str3 = make_req(0x80u, TUSB_REQ_GET_DESCRIPTOR,
                                             (uint16_t)((TUSB_DESC_STRING << 8) | 3u), 0x0409u, 64u);
  CHECK(mock_usb_control_in(&get_str3, buf, sizeof(buf), &len));
  char const *serial = "DEADBEEF01234567";
  CHECK(len == 2u + 32u);
  for (size_t i = 0; i < 16u; i++) {
    CHECK(buf[2u + 2u * i] == (uint8_t)serial[i] && buf[3u + 2u * i] == 0u);
  }

  tusb_control_request_t get_str_bad = make_req(0x80u, TUSB_REQ_GET_DESCRIPTOR,
                                                (uint16_t)((TUSB_DESC_STRING << 8) | 4u), 0x0409u, 64u);
  CHECK(!mock_usb_control_in(&get_str_bad, buf, sizeof(buf), &len));

  // 4. HID class descriptor & HID Report Descriptor (interface 0, standard recipient=interface)
  tusb_control_request_t get_hid_desc = make_req(0x81u, TUSB_REQ_GET_DESCRIPTOR,
                                                 (uint16_t)(HID_DESC_TYPE_HID << 8), 0u, 16u);
  CHECK(mock_usb_control_in(&get_hid_desc, buf, sizeof(buf), &len));
  CHECK(len == sizeof(tusb_hid_descriptor_hid_t));
  CHECK(buf[1] == HID_DESC_TYPE_HID);
  uint16_t const declared_report_len = (uint16_t)(buf[7] | ((uint16_t)buf[8] << 8));
  CHECK(declared_report_len <= sizeof(buf));

  tusb_control_request_t get_hid_rep = make_req(0x81u, TUSB_REQ_GET_DESCRIPTOR,
                                                (uint16_t)(HID_DESC_TYPE_REPORT << 8), 0u, declared_report_len);
  CHECK(mock_usb_control_in(&get_hid_rep, buf, sizeof(buf), &len));
  CHECK(len == declared_report_len);
  CHECK(len > 60u && len <= sizeof(buf));
  // Verify presence of Report IDs 1..4
  bool found_id1 = false, found_id2 = false, found_id3 = false, found_id4 = false;
  for (uint16_t i = 0; i + 1u < len; i++) {
    if (buf[i] == 0x85u && buf[i + 1u] == 1u) found_id1 = true;
    if (buf[i] == 0x85u && buf[i + 1u] == 2u) found_id2 = true;
    if (buf[i] == 0x85u && buf[i + 1u] == 3u) found_id3 = true;
    if (buf[i] == 0x85u && buf[i + 1u] == 4u) found_id4 = true;
  }
  CHECK(found_id1 && found_id2 && found_id3 && found_id4);
  // The host-side diagnostics utility matches this complete vendor collection
  // (Report ID 3: 36-byte diagnostic snapshot, Report ID 4: 4-byte stack_used)
  // because the prototype VID/PID is shared by unrelated USB devices.
  static const uint8_t diagnostic[] = {
    0x06, 0x00, 0xff, 0x09, 0x01, 0xa1, 0x01,
    0x85, 0x03, 0x09, 0x02, 0x15, 0x00, 0x26, 0xff, 0x00,
    0x75, 0x08, 0x95, 0x24, 0xb1, 0x02,
    0x85, 0x04, 0x09, 0x03, 0x95, 0x04, 0xb1, 0x02,
    0xc0
  };
  CHECK(len >= sizeof(diagnostic));
  CHECK(memcmp(buf + len - sizeof(diagnostic), diagnostic, sizeof(diagnostic)) == 0);
  static const uint8_t update[] = {
    0x06, 0x00, 0xff, 0x09, 0x04, 0xa1, 0x01, 0x85, 0x05, 0x09, 0x05,
    0x15, 0x00, 0x26, 0xff, 0x00, 0x75, 0x08, 0x95, 0x20, 0xb1, 0x02, 0xc0
  };
  CHECK(len >= sizeof(diagnostic) + sizeof(update));
  CHECK(!memcmp(buf + len - sizeof(diagnostic) - sizeof(update), update, sizeof(update)));
  static const uint8_t halves[] = {
    0x06, 0x00, 0xff, 0x09, 0x06, 0xa1, 0x01, 0x85, 0x06, 0x09, 0x07,
    0x15, 0x00, 0x26, 0xff, 0x00, 0x75, 0x08, 0x95, 0x3c, 0xb1, 0x02, 0xc0
  };
  size_t const suffix = sizeof(diagnostic) + sizeof(update) + sizeof(halves);
  CHECK(len >= suffix && !memcmp(buf + len - suffix, halves, sizeof(halves)));
  CHECK(g_mock_dcd.stack_used_calls == 0u);
  return true;
}

static bool test_report_mode_keyboard_media_and_leds(void) {
  CHECK(bring_up_enumerated());

  // Keyboard NKRO report (ID 1, 15 bytes payload -> 16 bytes on wire with ID prefix)
  uint8_t kbd[DP_USB_KEYBOARD_LEN];
  memset(kbd, 0, sizeof(kbd));
  kbd[0] = 0x02u; // Left Shift
  kbd[1] = 0x10u; // Usage 4 ('a')
  kbd[14] = 0x80u;
  CHECK(dp_usb_send(DP_USB_REPORT_ID_KEYBOARD, kbd, sizeof(kbd)) == 1u);
  CHECK(g_mock_dcd.ep_in_pending);
  CHECK(g_mock_dcd.ep_in_len == 16u);
  CHECK(g_mock_dcd.ep_in_buf[0] == DP_USB_REPORT_ID_KEYBOARD);
  CHECK(memcmp(&g_mock_dcd.ep_in_buf[1], kbd, sizeof(kbd)) == 0);
  mock_usb_complete_in(XFER_RESULT_SUCCESS, 20u);

  // GET_REPORT(INPUT, id=1) returns [0x01, kbd[0..14]]
  uint8_t buf[64];
  uint16_t len = 0u;
  tusb_control_request_t get_kbd = make_req(0xA1u, HID_REQ_CONTROL_GET_REPORT,
                                            (uint16_t)((HID_REPORT_TYPE_INPUT << 8) | 1u), 0u, 16u);
  CHECK(mock_usb_control_in(&get_kbd, buf, sizeof(buf), &len));
  CHECK(len == 16u && buf[0] == 1u && memcmp(&buf[1], kbd, sizeof(kbd)) == 0);

  // Consumer/Media report (ID 2, 1 byte masked to 5 bits -> 2 bytes on wire)
  uint8_t media_raw = 0xFFu;
  CHECK(dp_usb_send(DP_USB_REPORT_ID_CONSUMER, &media_raw, 1u) == 1u);
  CHECK(g_mock_dcd.ep_in_pending);
  CHECK(g_mock_dcd.ep_in_len == 2u);
  CHECK(g_mock_dcd.ep_in_buf[0] == DP_USB_REPORT_ID_CONSUMER);
  CHECK(g_mock_dcd.ep_in_buf[1] == 0x1Fu);
  mock_usb_complete_in(XFER_RESULT_SUCCESS, 21u);

  tusb_control_request_t get_media = make_req(0xA1u, HID_REQ_CONTROL_GET_REPORT,
                                              (uint16_t)((HID_REPORT_TYPE_INPUT << 8) | 2u), 0u, 2u);
  CHECK(mock_usb_control_in(&get_media, buf, sizeof(buf), &len));
  CHECK(len == 2u && buf[0] == 2u && buf[1] == 0x1Fu);

  // Invalid IDs/lengths rejected in Report mode
  uint8_t boot8[DP_USB_BOOT_LEN] = {0};
  CHECK(dp_usb_send(DP_USB_REPORT_ID_BOOT, boot8, sizeof(boot8)) == 0u);
  CHECK(dp_usb_send(DP_USB_REPORT_ID_KEYBOARD, kbd, 8u) == 0u);
  CHECK(dp_usb_send(DP_USB_REPORT_ID_CONSUMER, kbd, 2u) == 0u);
  CHECK(dp_usb_send(DP_USB_REPORT_ID_DIAGNOSTIC, kbd, 15u) == 0u);
  CHECK(dp_usb_send(DP_USB_REPORT_ID_STACK_USED, kbd, 4u) == 0u);

  // GET_REPORT(INPUT, id=0) stalls in Report mode
  tusb_control_request_t get_boot_bad = make_req(0xA1u, HID_REQ_CONTROL_GET_REPORT,
                                                 (uint16_t)((HID_REPORT_TYPE_INPUT << 8) | 0u), 0u, 8u);
  CHECK(!mock_usb_control_in(&get_boot_bad, buf, sizeof(buf), &len));

  // SET_REPORT(OUTPUT, id=1) masks LED bits to 0x1F; GET_REPORT(OUTPUT) reads it back
  uint8_t led_out[2] = { 1u, 0xE5u };
  tusb_control_request_t set_led = make_req(0x21u, HID_REQ_CONTROL_SET_REPORT,
                                            (uint16_t)((HID_REPORT_TYPE_OUTPUT << 8) | 1u), 0u, 2u);
  CHECK(mock_usb_control_out(&set_led, led_out, sizeof(led_out)));

  tusb_control_request_t get_led = make_req(0xA1u, HID_REQ_CONTROL_GET_REPORT,
                                            (uint16_t)((HID_REPORT_TYPE_OUTPUT << 8) | 1u), 0u, 2u);
  CHECK(mock_usb_control_in(&get_led, buf, sizeof(buf), &len));
  CHECK(len == 2u && buf[0] == 1u && buf[1] == 0x05u);
  return true;
}

static bool test_feature_id3_diagnostic(void) {
  CHECK(bring_up_enumerated());

  uint8_t diag[DP_USB_DIAGNOSTIC_LEN];
  for (uint8_t i = 0; i < DP_USB_DIAGNOSTIC_LEN; i++) {
    diag[i] = (uint8_t)(0xA0u + i);
  }
  dp_usb_diagnostic(diag);

  // Full 37-byte read with the reset flags after the counters.
  uint8_t buf[64];
  uint16_t len = 0u;
  tusb_control_request_t get_feat = make_req(0xA1u, HID_REQ_CONTROL_GET_REPORT,
                                             (uint16_t)((HID_REPORT_TYPE_FEATURE << 8) | 3u), 0u, 37u);
  CHECK(mock_usb_control_in(&get_feat, buf, sizeof(buf), &len));
  CHECK(len == 37u);
  CHECK(buf[0] == DP_USB_REPORT_ID_DIAGNOSTIC);
  CHECK(memcmp(&buf[1], diag, DP_USB_DIAGNOSTIC_LEN) == 0);

  // Short read respects wLength
  tusb_control_request_t get_short = make_req(0xA1u, HID_REQ_CONTROL_GET_REPORT,
                                              (uint16_t)((HID_REPORT_TYPE_FEATURE << 8) | 3u), 0u, 10u);
  CHECK(mock_usb_control_in(&get_short, buf, sizeof(buf), &len));
  CHECK(len == 10u && buf[0] == 3u && memcmp(&buf[1], diag, 9u) == 0);

  uint8_t halves[DP_USB_HALVES_LEN] = {1};
  halves[59] = 0x5a;
  dp_usb_halves(halves);
  tusb_control_request_t get_halves = make_req(0xA1, HID_REQ_CONTROL_GET_REPORT, 0x0306, 0, 61);
  CHECK(mock_usb_control_in(&get_halves, buf, sizeof(buf), &len));
  CHECK(len == 61 && buf[0] == 6 && !memcmp(buf + 1, halves, sizeof halves));
  // A short per-side report stalls instead of appearing valid.
  tusb_control_request_t get_bad = make_req(0xA1u, HID_REQ_CONTROL_GET_REPORT,
                                            (uint16_t)((HID_REPORT_TYPE_FEATURE << 8) | 6u), 0u, 37u);
  CHECK(!mock_usb_control_in(&get_bad, buf, sizeof(buf), &len));
  get_bad.wValue = 0x0307;
  CHECK(!mock_usb_control_in(&get_bad, buf, sizeof(buf), &len));
  // Reading Report ID 3 or unknown IDs must never trigger a stack watermark scan.
  CHECK(g_mock_dcd.stack_used_calls == 0u);
  return true;
}

static bool test_feature_id5_bootloader(void) {
  CHECK(bring_up_enumerated());
  uint8_t buf[64], response[33];
  uint16_t len = 0;
  memset(response, 0xB7, sizeof(response));
  response[0] = 5;
  tusb_control_request_t get = make_req(0xA1, HID_REQ_CONTROL_GET_REPORT, 0x0305, 0, 33);
  tusb_control_request_t set = make_req(0x21, HID_REQ_CONTROL_SET_REPORT, 0x0305, 0, 33);
  CHECK(mock_usb_control_out(&set, response, sizeof(response)));
  CHECK(!(dp_usb_state() & DP_USB_STATE_ENTER_UF2));
  CHECK(mock_usb_control_in(&get, buf, sizeof(buf), &len));
  CHECK(len == 33 && buf[0] == 5 && buf[32] == 0xA6);
  response[1] ^= 1;
  CHECK(mock_usb_control_out(&set, response, sizeof(response)));
  response[1] ^= 1;
  CHECK(mock_usb_control_out(&set, response, sizeof(response)));
  CHECK(!(dp_usb_state() & DP_USB_STATE_ENTER_UF2));
  CHECK(mock_usb_control_in(&get, buf, sizeof(buf), &len));
  CHECK(mock_usb_control_out(&set, response, sizeof(response)));
  CHECK(dp_usb_state() & DP_USB_STATE_ENTER_UF2);
  CHECK(!(dp_usb_state() & DP_USB_STATE_ENTER_UF2));
  return true;
}

static bool test_feature_id4_stack_used(void) {
  CHECK(bring_up_enumerated());

  // No background watermark scans during init, enumeration, task ticks, or Report ID 3 updates.
  uint8_t diag[DP_USB_DIAGNOSTIC_LEN] = {0};
  dp_usb_diagnostic(diag);
  dp_usb_task(20u);
  CHECK(g_mock_dcd.stack_used_calls == 0u);

  uint8_t buf[64];
  uint16_t len = 0u;
  g_mock_dcd.stack_used_value = 0x00001234u;

  // Full 5-byte read: [0x04, little-endian u32]
  tusb_control_request_t get_stack = make_req(0xA1u, HID_REQ_CONTROL_GET_REPORT,
                                              (uint16_t)((HID_REPORT_TYPE_FEATURE << 8) | 4u), 0u, 5u);
  CHECK(mock_usb_control_in(&get_stack, buf, sizeof(buf), &len));
  CHECK(len == 5u);
  CHECK(buf[0] == DP_USB_REPORT_ID_STACK_USED);
  CHECK(buf[1] == 0x34u && buf[2] == 0x12u && buf[3] == 0x00u && buf[4] == 0x00u);
  CHECK(g_mock_dcd.stack_used_calls == 1u);

  // Subsequent GET_REPORT scans on demand and reflects updated value in little-endian.
  g_mock_dcd.stack_used_value = 0x04030201u;
  CHECK(mock_usb_control_in(&get_stack, buf, sizeof(buf), &len));
  CHECK(len == 5u);
  CHECK(buf[0] == DP_USB_REPORT_ID_STACK_USED);
  CHECK(buf[1] == 0x01u && buf[2] == 0x02u && buf[3] == 0x03u && buf[4] == 0x04u);
  CHECK(g_mock_dcd.stack_used_calls == 2u);

  // Short read respects wLength (1 byte ID + 2 bytes payload).
  tusb_control_request_t get_short = make_req(0xA1u, HID_REQ_CONTROL_GET_REPORT,
                                              (uint16_t)((HID_REPORT_TYPE_FEATURE << 8) | 4u), 0u, 3u);
  CHECK(mock_usb_control_in(&get_short, buf, sizeof(buf), &len));
  CHECK(len == 3u && buf[0] == 4u && buf[1] == 0x01u && buf[2] == 0x02u);
  CHECK(g_mock_dcd.stack_used_calls == 3u);

  // Non-feature report types for ID 4 stall without calling dp_stack_used().
  tusb_control_request_t get_input4 = make_req(0xA1u, HID_REQ_CONTROL_GET_REPORT,
                                               (uint16_t)((HID_REPORT_TYPE_INPUT << 8) | 4u), 0u, 5u);
  CHECK(!mock_usb_control_in(&get_input4, buf, sizeof(buf), &len));
  tusb_control_request_t get_output4 = make_req(0xA1u, HID_REQ_CONTROL_GET_REPORT,
                                                (uint16_t)((HID_REPORT_TYPE_OUTPUT << 8) | 4u), 0u, 5u);
  CHECK(!mock_usb_control_in(&get_output4, buf, sizeof(buf), &len));
  CHECK(g_mock_dcd.stack_used_calls == 3u);

  // Boot protocol blocks Feature Report ID 4 (and ID 3) without scanning the stack.
  tusb_control_request_t set_boot = make_req(0x21u, HID_REQ_CONTROL_SET_PROTOCOL, HID_PROTOCOL_BOOT, 0u, 0u);
  CHECK(mock_usb_control_no_data(&set_boot));
  CHECK(!mock_usb_control_in(&get_stack, buf, sizeof(buf), &len));
  tusb_control_request_t get_diag = make_req(0xA1u, HID_REQ_CONTROL_GET_REPORT,
                                             (uint16_t)((HID_REPORT_TYPE_FEATURE << 8) | 3u), 0u, 37u);
  CHECK(!mock_usb_control_in(&get_diag, buf, sizeof(buf), &len));
  CHECK(g_mock_dcd.stack_used_calls == 3u);

  // Switching back to Report protocol re-enables Feature Report ID 4.
  tusb_control_request_t set_rep = make_req(0x21u, HID_REQ_CONTROL_SET_PROTOCOL, HID_PROTOCOL_REPORT, 0u, 0u);
  CHECK(mock_usb_control_no_data(&set_rep));
  g_mock_dcd.stack_used_value = 16384u;
  CHECK(mock_usb_control_in(&get_stack, buf, sizeof(buf), &len));
  CHECK(len == 5u && buf[0] == 4u && buf[1] == 0x00u && buf[2] == 0x40u && buf[3] == 0x00u && buf[4] == 0x00u);
  CHECK(g_mock_dcd.stack_used_calls == 4u);
  return true;
}

static bool test_boot_and_report_protocol_switches(void) {
  CHECK(bring_up_enumerated());

  // Default protocol is Report (1)
  uint8_t proto = 0xFFu;
  uint16_t len = 0u;
  tusb_control_request_t get_proto = make_req(0xA1u, HID_REQ_CONTROL_GET_PROTOCOL, 0u, 0u, 1u);
  CHECK(mock_usb_control_in(&get_proto, &proto, 1u, &len));
  CHECK(len == 1u && proto == HID_PROTOCOL_REPORT);

  // Switch to Boot protocol (0) -> sets BOOT and NEEDS_RESYNC
  tusb_control_request_t set_boot = make_req(0x21u, HID_REQ_CONTROL_SET_PROTOCOL, HID_PROTOCOL_BOOT, 0u, 0u);
  CHECK(mock_usb_control_no_data(&set_boot));
  uint32_t st = dp_usb_state();
  CHECK((st & DP_USB_STATE_BOOT) != 0u);
  CHECK((st & DP_USB_STATE_NEEDS_RESYNC) != 0u);
  CHECK((dp_usb_state() & DP_USB_STATE_NEEDS_RESYNC) == 0u);

  CHECK(mock_usb_control_in(&get_proto, &proto, 1u, &len));
  CHECK(len == 1u && proto == HID_PROTOCOL_BOOT);

  // In Boot mode: Report IDs 1 and 2 are rejected; ID 0 (8 bytes) succeeds with no ID prefix.
  uint8_t kbd15[DP_USB_KEYBOARD_LEN] = {1};
  uint8_t media1 = 0x04u;
  CHECK(dp_usb_send(DP_USB_REPORT_ID_KEYBOARD, kbd15, sizeof(kbd15)) == 0u);
  CHECK(dp_usb_send(DP_USB_REPORT_ID_CONSUMER, &media1, 1u) == 0u);

  uint8_t boot8[DP_USB_BOOT_LEN] = { 0x01u, 0x00u, 0x04u, 0x05u, 0u, 0u, 0u, 0u };
  CHECK(dp_usb_send(DP_USB_REPORT_ID_BOOT, boot8, sizeof(boot8)) == 1u);
  CHECK(g_mock_dcd.ep_in_pending);
  CHECK(g_mock_dcd.ep_in_len == 8u);
  CHECK(memcmp(g_mock_dcd.ep_in_buf, boot8, sizeof(boot8)) == 0);
  mock_usb_complete_in(XFER_RESULT_SUCCESS, 30u);

  // GET_REPORT(INPUT, id=0) in Boot mode returns the 8-byte boot report
  uint8_t buf[16];
  tusb_control_request_t get_boot = make_req(0xA1u, HID_REQ_CONTROL_GET_REPORT,
                                             (uint16_t)((HID_REPORT_TYPE_INPUT << 8) | 0u), 0u, 8u);
  CHECK(mock_usb_control_in(&get_boot, buf, sizeof(buf), &len));
  CHECK(len == 8u && memcmp(buf, boot8, sizeof(boot8)) == 0);
  tusb_control_request_t numbered = make_req(0xA1u, HID_REQ_CONTROL_GET_REPORT,
                                              (HID_REPORT_TYPE_INPUT << 8) | 1u, 0u, 16u);
  CHECK(!mock_usb_control_in(&numbered, buf, sizeof(buf), &len));

  // Boot-mode SET_REPORT / GET_REPORT(OUTPUT, id=0) for LEDs
  uint8_t boot_led = 0xE3u;
  tusb_control_request_t set_boot_led = make_req(0x21u, HID_REQ_CONTROL_SET_REPORT,
                                                 (uint16_t)((HID_REPORT_TYPE_OUTPUT << 8) | 0u), 0u, 1u);
  CHECK(mock_usb_control_out(&set_boot_led, &boot_led, 1u));
  tusb_control_request_t get_boot_led = make_req(0xA1u, HID_REQ_CONTROL_GET_REPORT,
                                                 (uint16_t)((HID_REPORT_TYPE_OUTPUT << 8) | 0u), 0u, 1u);
  CHECK(mock_usb_control_in(&get_boot_led, buf, sizeof(buf), &len));
  CHECK(len == 1u && buf[0] == 0x03u);

  // Switch back to Report protocol (1) -> clears BOOT and sets NEEDS_RESYNC
  tusb_control_request_t set_rep = make_req(0x21u, HID_REQ_CONTROL_SET_PROTOCOL, HID_PROTOCOL_REPORT, 0u, 0u);
  CHECK(mock_usb_control_no_data(&set_rep));
  st = dp_usb_state();
  CHECK((st & DP_USB_STATE_BOOT) == 0u);
  CHECK((st & DP_USB_STATE_NEEDS_RESYNC) != 0u);

  CHECK(mock_usb_control_in(&get_proto, &proto, 1u, &len));
  CHECK(len == 1u && proto == HID_PROTOCOL_REPORT);

  // Report mode sends succeed again
  CHECK(dp_usb_send(DP_USB_REPORT_ID_KEYBOARD, kbd15, sizeof(kbd15)) == 1u);
  CHECK(g_mock_dcd.ep_in_len == 16u && g_mock_dcd.ep_in_buf[0] == 1u);
  mock_usb_complete_in(XFER_RESULT_SUCCESS, 31u);
  return true;
}

static bool test_busy_retry_and_xfer_failure_resync(void) {
  CHECK(bring_up_enumerated());

  uint8_t repA[DP_USB_KEYBOARD_LEN] = { 0x01u, 0x10u };
  uint8_t repB[DP_USB_KEYBOARD_LEN] = { 0x02u, 0x20u };

  // Send A -> EP 0x81 is now BUSY until host completes it
  CHECK(dp_usb_send(DP_USB_REPORT_ID_KEYBOARD, repA, sizeof(repA)) == 1u);
  CHECK(g_mock_dcd.ep_in_pending);
  uint32_t st = dp_usb_state();
  CHECK((st & DP_USB_STATE_MOUNTED) != 0u);
  CHECK((st & DP_USB_STATE_READY) == 0u);

  // Sending B while busy returns 0 and leaves cached report A intact
  uint32_t const count_before = g_mock_dcd.ep_in_xfer_count;
  CHECK(dp_usb_send(DP_USB_REPORT_ID_KEYBOARD, repB, sizeof(repB)) == 0u);
  CHECK(g_mock_dcd.ep_in_xfer_count == count_before);

  uint8_t buf[32];
  uint16_t len = 0u;
  tusb_control_request_t get_kbd = make_req(0xA1u, HID_REQ_CONTROL_GET_REPORT,
                                            (uint16_t)((HID_REPORT_TYPE_INPUT << 8) | 1u), 0u, 16u);
  CHECK(mock_usb_control_in(&get_kbd, buf, sizeof(buf), &len));
  CHECK(len == 16u && memcmp(&buf[1], repA, sizeof(repA)) == 0);

  // Complete A -> READY returns, retry B succeeds
  mock_usb_complete_in(XFER_RESULT_SUCCESS, 40u);
  CHECK((dp_usb_state() & DP_USB_STATE_READY) != 0u);
  CHECK(dp_usb_send(DP_USB_REPORT_ID_KEYBOARD, repB, sizeof(repB)) == 1u);
  CHECK(g_mock_dcd.ep_in_len == 16u && memcmp(&g_mock_dcd.ep_in_buf[1], repB, sizeof(repB)) == 0);

  // Complete B with XFER_RESULT_FAILED -> tud_hid_report_failed_cb sets NEEDS_RESYNC
  mock_usb_complete_in(XFER_RESULT_FAILED, 41u);
  CHECK((dp_usb_state() & DP_USB_STATE_NEEDS_RESYNC) != 0u);

  // Immediate DCD rejection -> dp_usb_send returns 0, retry succeeds once DCD accepts
  g_mock_dcd.fail_next_ep_in_xfer = true;
  CHECK(dp_usb_send(DP_USB_REPORT_ID_KEYBOARD, repA, sizeof(repA)) == 0u);
  CHECK(dp_usb_send(DP_USB_REPORT_ID_KEYBOARD, repA, sizeof(repA)) == 1u);
  mock_usb_complete_in(XFER_RESULT_SUCCESS, 42u);
  return true;
}

static bool test_wake_clock_wrap_and_hard_resync(void) {
  CHECK(bring_up_enumerated());
  tusb_control_request_t permit = make_req(0x00u, TUSB_REQ_SET_FEATURE,
    TUSB_REQ_FEATURE_REMOTE_WAKEUP, 0u, 0u);
  CHECK(mock_usb_control_no_data(&permit));
  mock_usb_suspend(UINT32_MAX - 2u);
  dp_usb_wake_host();
  dp_usb_task(2u);  // elapsed 5 ms
  CHECK(g_mock_dcd.remote_wakes == 0u);
  NRF_CLOCK->HFCLKSTAT = CLOCK_HFCLKSTAT_STATE_Msk;
  dp_usb_task(3u);
  CHECK(g_mock_dcd.remote_wakes == 0u);
  NRF_CLOCK->HFCLKSTAT |= CLOCK_HFCLKSTAT_SRC_Msk;
  dp_usb_task(4u);
  CHECK(g_mock_dcd.remote_wakes == 1u);
  CHECK(g_mock_171_ctrl == 0u && g_mock_171_lock == 0u);
  mock_usb_resume(20u);
  tusb_control_request_t change = make_req(0x21u, HID_REQ_CONTROL_SET_PROTOCOL, HID_PROTOCOL_BOOT, 0u, 0u);
  CHECK(mock_usb_control_no_data(&change));
  uint32_t const mask = DP_USB_STATE_NEEDS_RESYNC | DP_USB_STATE_RESUMED;
  CHECK((dp_usb_state() & mask) == mask);
  CHECK((dp_usb_state() & mask) == 0u);

  // Host-initiated wake before the idle guard expires cancels our request.
  mock_usb_suspend(100u);
  dp_usb_wake_host();
  mock_usb_resume(102u);
  dp_usb_task(107u);
  CHECK(g_mock_dcd.remote_wakes == 1u);
  permit.bRequest = TUSB_REQ_CLEAR_FEATURE;
  CHECK(mock_usb_control_no_data(&permit));
  mock_usb_suspend(120u);
  CHECK((dp_usb_state() & DP_USB_STATE_WAKE_ALLOWED) == 0u);
  dp_usb_wake_host();
  dp_usb_task(129u);
  CHECK(g_mock_dcd.remote_wakes == 1u);
  mock_usb_resume(131u);
  return true;
}

static bool test_suspend_resume_and_reconnect_resync(void) {
  CHECK(bring_up_enumerated());

  // Seed non-zero keyboard, media, and LED state before disconnect
  uint8_t kbd[DP_USB_KEYBOARD_LEN] = { 0x04u, 0x08u };
  CHECK(dp_usb_send(DP_USB_REPORT_ID_KEYBOARD, kbd, sizeof(kbd)) == 1u);
  mock_usb_complete_in(XFER_RESULT_SUCCESS, 50u);

  uint8_t media = 0x08u;
  CHECK(dp_usb_send(DP_USB_REPORT_ID_CONSUMER, &media, 1u) == 1u);
  mock_usb_complete_in(XFER_RESULT_SUCCESS, 51u);

  // A soft resume must not discard a short tap queued while suspended.
  mock_usb_suspend(52u);
  CHECK((dp_usb_state() & (DP_USB_STATE_SUSPENDED | DP_USB_STATE_WAKE_ALLOWED)) == DP_USB_STATE_SUSPENDED);
  dp_usb_wake_host();
  dp_usb_task(58u);
  CHECK(g_mock_dcd.remote_wakes == 0u);
  mock_usb_resume(59u);
  uint32_t st = dp_usb_state();
  CHECK((st & DP_USB_STATE_SUSPENDED) == 0u);
  CHECK((st & DP_USB_STATE_NEEDS_RESYNC) == 0u);
  CHECK((st & DP_USB_STATE_RESUMED) != 0u);
  CHECK((dp_usb_state() & DP_USB_STATE_RESUMED) == 0u);

  tusb_control_request_t permit = make_req(0x00u, TUSB_REQ_SET_FEATURE,
    TUSB_REQ_FEATURE_REMOTE_WAKEUP, 0u, 0u);
  CHECK(mock_usb_control_no_data(&permit));
  mock_usb_suspend(60u);
  g_mock_171_affected = 1u;
  CHECK((dp_usb_state() & DP_USB_STATE_WAKE_ALLOWED) != 0u);
  dp_usb_wake_host();
  CHECK((dp_usb_state() & DP_USB_STATE_PENDING) != 0u);
  dp_usb_task(65u);
  CHECK(g_mock_dcd.remote_wakes == 0u);
  CHECK(g_mock_171_ctrl == 0u);
  dp_usb_task(66u);
  dp_usb_wake_host();
  dp_usb_task(67u);
  CHECK(g_mock_dcd.remote_wakes == 1u);
  CHECK(g_mock_171_ctrl == 0xc0u);
  USBD_IRQHandler();
  CHECK(g_mock_171_ctrl == 0xc0u);
  NRF_USBD->EVENTCAUSE = USBD_EVENTCAUSE_USBWUALLOWED_Msk;
  USBD_IRQHandler();
  CHECK(g_mock_171_ctrl == 0u);
  NRF_USBD->EVENTCAUSE = 0u;
  mock_usb_resume(68u);
  CHECK((dp_usb_state() & (DP_USB_STATE_RESUMED | DP_USB_STATE_NEEDS_RESYNC | DP_USB_STATE_WAKE_ALLOWED)) == DP_USB_STATE_RESUMED);

  // VBUS removal while receiving must not turn off the shared crystal.
  NRF_RADIO->STATE = 3u;
  NRF_POWER->USBREGSTATUS = 0;
  NRF_POWER->EVENTS_USBREMOVED = 1u;
  dp_usb_power_irq();
  dp_usb_task(69u);
  CHECK((dp_usb_state() & DP_USB_STATE_STOP_RADIO) != 0);
  CHECK(NRF_USBD->ENABLE != 0);
  NRF_RADIO->STATE = 0u;
  // VBUS unplug via POWER IRQ -> umount clears cached reports & drops MOUNTED/READY
  mock_dcd_clear_pwr_log();
  NRF_POWER->USBREGSTATUS = 0u;
  NRF_POWER->EVENTS_USBREMOVED = 1u;
  dp_usb_power_irq();
  CHECK(NRF_POWER->EVENTS_USBREMOVED == 0u);
  mock_usb_pump(60u);

  CHECK(g_mock_dcd.pwr_log_len == 1u && g_mock_dcd.pwr_log[0] == 1u); // REMOVED
  CHECK(NRF_USBD->ENABLE == 0u && NRF_USBD->USBPULLUP == 0u);
  st = dp_usb_state();
  CHECK((st & DP_USB_STATE_MOUNTED) == 0u);
  CHECK((st & DP_USB_STATE_READY) == 0u);
  CHECK(dp_usb_send(DP_USB_REPORT_ID_KEYBOARD, kbd, sizeof(kbd)) == 0u);

  // Reconnect via POWER IRQ (DETECTED + READY) -> re-enumerate -> NEEDS_RESYNC set
  mock_dcd_clear_pwr_log();
  NRF_POWER->USBREGSTATUS = POWER_USBREGSTATUS_VBUSDETECT_Msk | POWER_USBREGSTATUS_OUTPUTRDY_Msk;
  NRF_USBD->EVENTCAUSE = USBD_EVENTCAUSE_READY_Msk;
  NRF_POWER->EVENTS_USBDETECTED = 1u;
  NRF_POWER->EVENTS_USBPWRRDY = 1u;
  dp_usb_power_irq();
  mock_usb_pump(70u);

  CHECK(g_mock_dcd.pwr_log_len == 2u);
  CHECK(g_mock_dcd.pwr_log[0] == 0u && g_mock_dcd.pwr_log[1] == 2u);
  CHECK(NRF_USBD->USBPULLUP == 1u);

  mock_usb_bus_reset(75u);
  tusb_control_request_t set_addr = make_req(0x00u, TUSB_REQ_SET_ADDRESS, 6u, 0u, 0u);
  CHECK(mock_usb_control_no_data(&set_addr));
  tusb_control_request_t set_cfg = make_req(0x00u, TUSB_REQ_SET_CONFIGURATION, 1u, 0u, 0u);
  CHECK(mock_usb_control_no_data(&set_cfg));

  st = dp_usb_state();
  CHECK((st & DP_USB_STATE_MOUNTED) != 0u);
  CHECK((st & DP_USB_STATE_READY) != 0u);
  CHECK((st & DP_USB_STATE_NEEDS_RESYNC) != 0u);

  // Cached reports were cleared on umount
  uint8_t buf[32];
  uint16_t len = 0u;
  uint8_t zeros[DP_USB_KEYBOARD_LEN] = {0};
  tusb_control_request_t get_kbd = make_req(0xA1u, HID_REQ_CONTROL_GET_REPORT,
                                            (uint16_t)((HID_REPORT_TYPE_INPUT << 8) | 1u), 0u, 16u);
  CHECK(mock_usb_control_in(&get_kbd, buf, sizeof(buf), &len));
  CHECK(len == 16u && buf[0] == 1u && memcmp(&buf[1], zeros, sizeof(zeros)) == 0);

  tusb_control_request_t get_media = make_req(0xA1u, HID_REQ_CONTROL_GET_REPORT,
                                              (uint16_t)((HID_REPORT_TYPE_INPUT << 8) | 2u), 0u, 2u);
  CHECK(mock_usb_control_in(&get_media, buf, sizeof(buf), &len));
  CHECK(len == 2u && buf[0] == 2u && buf[1] == 0u);

  // Rapid hot-replug: EVENTS_USBREMOVED fires while VBUS is already back high
  mock_dcd_clear_pwr_log();
  NRF_USBD->EVENTCAUSE = USBD_EVENTCAUSE_READY_Msk;
  NRF_POWER->EVENTS_USBREMOVED = 1u;
  dp_usb_power_irq();
  dp_usb_task(80u);
  CHECK(g_mock_dcd.pwr_log_len == 3u);
  CHECK(g_mock_dcd.pwr_log[0] == 1u); // REMOVED
  CHECK(g_mock_dcd.pwr_log[1] == 0u); // DETECTED
  CHECK(g_mock_dcd.pwr_log[2] == 2u); // READY
  CHECK(NRF_USBD->USBPULLUP == 1u);
  return true;
}

typedef bool (*test_fn_t)(void);

static void run_test(char const *name, test_fn_t fn) {
  g_tests_run++;
  if (fn()) {
    printf("PASS %s\n", name);
  } else {
    g_tests_failed++;
    printf("FAIL %s\n", name);
  }
}

int main(void) {
  run_test("power_init_and_nonblocking_ready", test_power_init_and_nonblocking_ready);
  run_test("descriptors_and_enumeration", test_descriptors_and_enumeration);
  run_test("report_mode_keyboard_media_and_leds", test_report_mode_keyboard_media_and_leds);
  run_test("feature_id3_diagnostic", test_feature_id3_diagnostic);
  run_test("feature_id4_stack_used", test_feature_id4_stack_used);
  run_test("feature_id5_bootloader", test_feature_id5_bootloader);
  run_test("boot_and_report_protocol_switches", test_boot_and_report_protocol_switches);
  run_test("busy_retry_and_xfer_failure_resync", test_busy_retry_and_xfer_failure_resync);
  run_test("wake_clock_wrap_and_hard_resync", test_wake_clock_wrap_and_hard_resync);
  run_test("suspend_resume_and_reconnect_resync", test_suspend_resume_and_reconnect_resync);

  printf("\n%d/%d tests passed\n", g_tests_run - g_tests_failed, g_tests_run);
  return (g_tests_failed == 0) ? EXIT_SUCCESS : EXIT_FAILURE;
}
