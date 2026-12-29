// Keep the pinned TinyUSB driver intact. The status task and the endpoint
// retirement helper are private to this translation unit.
#include "portable/nordic/nrf5x/dcd_nrf5x.c"
#include "tusb.h"

static bool status_with_pending_input(void) {
  return (_dcd.dma_pending & DMA_REQ_EP0STATUS) && get_td(1, TUSB_DIR_IN)->started &&
         !NRF_USBD->EVENTS_USBRESET && !ep0_superseded();
}

static bool switching_protocol(void) {
  return NRF_USBD->BMREQUESTTYPE == 0x21 && NRF_USBD->BREQUEST == HID_REQ_CONTROL_SET_PROTOCOL &&
         NRF_USBD->WINDEXL == 0 && NRF_USBD->WINDEXH == 0 &&
         NRF_USBD->WVALUEL != tud_hid_get_protocol();
}

void dp_usbd_interrupt(void) {
  if (status_with_pending_input()) {
    // As in the DCD's handle_setup_isr, SETUP registers can read as zero
    // during EasyDMA. Defer the status stage before inspecting the request.
    if (_dcd.dma_running && !dma_end_latched(false)) {
      _dcd.dma_pending &= ~DMA_REQ_EP0STATUS;
      dcd_int_handler(0);
      if (!ep0_superseded()) {
        dma_request(DMA_REQ_EP0STATUS);
        if (!_dcd.dma_running) NVIC_SetPendingIRQ(USBD_IRQn);
      }
      return;
    }
    if (!switching_protocol()) {
      dcd_int_handler(0);
      return;
    }
    // Same IN1 disarm as nrfx usbd_ep_abort() and the pinned Nordic DCD.
    // Preserve the host's data toggle. STALL/CLEAR_FEATURE would reset it.
    volatile uint32_t *test = (volatile uint32_t *)(NRF_USBD_BASE + 0x800);
    test[0] = 0x7b6;
    uint8_t disarm = (uint8_t)(test[1] | 2u);
    test[1] |= disarm;
    (void)test[1];
    retire_xfer(1, TUSB_DIR_IN);
    dcd_event_xfer_complete(0, 0x81, 0, XFER_RESULT_FAILED, true);
  }
  dcd_int_handler(0);
}
