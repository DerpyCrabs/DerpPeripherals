#include "nrf.h"
#include <stddef.h>
#include <stdint.h>

extern uint32_t __data_start[], __data_end[], __data_load[], __bss_start[], __bss_end[];
extern const uint32_t __stack_limit[], __stack_top[];
extern void firmware(void);
extern void dp_fault_off(void);

// Retained across a software reset, with no writes to nonvolatile storage.
static volatile uint32_t fault __attribute__((section(".noinit")));
static const uint32_t fault_tag = 0xd3f10000;
static const uint32_t park_tag = 0xd3f10100;
static uint32_t previous_fault;

static _Noreturn void fail(uint32_t cause) {
    __disable_irq();
    fault = fault_tag | (cause & 0xff);
    if (previous_fault) {
        if (NRF_POWER->USBREGSTATUS & POWER_USBREGSTATUS_VBUSDETECT_Msk) {
            NRF_POWER->GPREGRET = 0x57;  // UF2 instead of an endless reset cycle
        } else {
            // Reset first. A fault may have interrupted EasyDMA or left
            // GPIO DETECT asserted. Neither is safe for immediate System OFF.
            fault = park_tag | (cause & 0xff);
        }
    }
    NVIC_SystemReset();
    __builtin_unreachable();
}

_Noreturn void Fault_Handler(void) { fail(__get_IPSR()); }

_Noreturn void derp_trap(const uint8_t *message, size_t length) {
    (void) message;
    (void) length;
    fail(0xff);
}

uint32_t dp_fault_reason(void) { return previous_fault; }

uint32_t dp_stack_used(void) {
    const uint32_t *p = __stack_limit;
    while (p < __stack_top && *p == 0xa5a5a5a5) ++p;
    return (uint32_t)((uintptr_t)__stack_top - (uintptr_t)p);
}

_Noreturn void dp_start(void) {
    SysTick->CTRL = 0;
    for (unsigned i = 0; i < 2; ++i) {
        NVIC->ICER[i] = UINT32_MAX;
        NVIC->ICPR[i] = UINT32_MAX;
    }
    SCB->ICSR = SCB_ICSR_PENDSTCLR_Msk | SCB_ICSR_PENDSVCLR_Msk;
    SCB->VTOR = 0x27000;
    __DSB();
    __ISB();
    const uint32_t *src = __data_load;
    for (uint32_t *p = __data_start; p < __data_end; ++p) *p = *src++;
    for (uint32_t *p = __bss_start; p < __bss_end; ++p) *p = 0;
    const uint32_t retained = fault;
    fault = 0; // a physical reset must always be able to resume operation
    SystemInit(); // Nordic silicon workarounds and CPACR, no UICR configuration
    const uint32_t reasons = NRF_POWER->RESETREAS;
    if ((reasons & POWER_RESETREAS_SREQ_Msk) && !(reasons & POWER_RESETREAS_RESETPIN_Msk)) {
        const uint32_t tag = retained & 0xffffff00;
        if (tag == fault_tag || tag == park_tag) previous_fault = retained & 0xff;
        if (tag == park_tag) dp_fault_off();
    }
    firmware();
    fail(0xfe);
}
