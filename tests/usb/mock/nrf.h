#ifndef DP_TEST_MOCK_NRF_H_
#define DP_TEST_MOCK_NRF_H_

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef enum {
  POWER_CLOCK_IRQn = 0,
  USBD_IRQn        = 39,
} IRQn_Type;

typedef struct {
  volatile uint32_t EVENTS_USBDETECTED;
  volatile uint32_t EVENTS_USBREMOVED;
  volatile uint32_t EVENTS_USBPWRRDY;
  volatile uint32_t INTENSET;
  volatile uint32_t USBREGSTATUS;
} NRF_POWER_Type;

typedef struct {
  volatile uint32_t HFCLKSTAT;
} NRF_CLOCK_Type;

typedef struct {
  volatile uint32_t ENABLE;
  volatile uint32_t EVENTCAUSE;
  volatile uint32_t USBPULLUP;
  volatile uint32_t INTEN;
  volatile uint32_t INTENCLR;
} NRF_USBD_Type;

typedef struct {
  volatile uint32_t DEVICEID[2];
} NRF_FICR_Type;
typedef struct { volatile uint32_t STATE; } NRF_RADIO_Type;
extern NRF_RADIO_Type g_mock_nrf_radio;
#define NRF_RADIO (&g_mock_nrf_radio)

#define POWER_INTENSET_USBDETECTED_Msk     (1u << 7)
#define POWER_INTENSET_USBREMOVED_Msk      (1u << 8)
#define POWER_INTENSET_USBPWRRDY_Msk       (1u << 9)

#define POWER_USBREGSTATUS_VBUSDETECT_Msk  (1u << 0)
#define POWER_USBREGSTATUS_OUTPUTRDY_Msk   (1u << 1)

#define CLOCK_HFCLKSTAT_SRC_Msk            (1u << 0)
#define CLOCK_HFCLKSTAT_STATE_Msk          (1u << 16)

#define USBD_EVENTCAUSE_READY_Msk          (1u << 11)
#define USBD_EVENTCAUSE_USBWUALLOWED_Msk   (1u << 10)
extern uint32_t g_mock_171_lock;
extern uint32_t g_mock_171_ctrl;
extern uint32_t g_mock_171_affected;
#define DP_USBD_171_LOCK g_mock_171_lock
#define DP_USBD_171_CTRL g_mock_171_ctrl

extern NRF_POWER_Type g_mock_nrf_power;
extern NRF_CLOCK_Type g_mock_nrf_clock;
extern NRF_USBD_Type  g_mock_nrf_usbd;
extern NRF_FICR_Type  g_mock_nrf_ficr;

#define NRF_POWER (&g_mock_nrf_power)
#define NRF_CLOCK (&g_mock_nrf_clock)
#define NRF_USBD  (&g_mock_nrf_usbd)
#define NRF_FICR  (&g_mock_nrf_ficr)

typedef struct {
  uint32_t usbd_irq_priority;
  uint32_t set_priority_calls;
  uint32_t power_irq_enabled;
  uint32_t usbd_irq_enabled;
} dp_mock_nvic_t;

extern dp_mock_nvic_t g_mock_nvic;

static inline void NVIC_SetPriority(IRQn_Type irq, uint32_t priority) {
  g_mock_nvic.set_priority_calls++;
  if (irq == USBD_IRQn) {
    g_mock_nvic.usbd_irq_priority = priority;
  }
}

static inline void NVIC_EnableIRQ(IRQn_Type irq) {
  if (irq == POWER_CLOCK_IRQn) {
    g_mock_nvic.power_irq_enabled = 1u;
  } else if (irq == USBD_IRQn) {
    g_mock_nvic.usbd_irq_enabled = 1u;
  }
}

static inline void NVIC_DisableIRQ(IRQn_Type irq) {
  if (irq == POWER_CLOCK_IRQn) {
    g_mock_nvic.power_irq_enabled = 0u;
  } else if (irq == USBD_IRQn) {
    g_mock_nvic.usbd_irq_enabled = 0u;
  }
}

void dp_mock_nrf_reset(void);

#ifdef __cplusplus
}
#endif

#endif /* DP_TEST_MOCK_NRF_H_ */
