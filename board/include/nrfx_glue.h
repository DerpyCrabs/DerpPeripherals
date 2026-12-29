#pragma once
#define NRFX_ASSERT(expr) ((void)sizeof(expr))
#define NRFX_STATIC_ASSERT(expr) _Static_assert(expr, #expr)
#define NRFX_CRITICAL_SECTION_ENTER() do { uint32_t saved_mask = __get_PRIMASK(); __disable_irq();
#define NRFX_CRITICAL_SECTION_EXIT() __set_PRIMASK(saved_mask); } while (0)
#define NRFX_IRQ_PRIORITY_SET(irq, priority) NVIC_SetPriority((irq), (priority))
#define NRFX_IRQ_ENABLE(irq) NVIC_EnableIRQ(irq)
#define NRFX_IRQ_DISABLE(irq) NVIC_DisableIRQ(irq)
#define NRFX_IRQ_IS_ENABLED(irq) NVIC_GetEnableIRQ(irq)
#define NRFX_IRQ_PENDING_CLEAR(irq) NVIC_ClearPendingIRQ(irq)
#define NRFX_IRQ_PENDING_SET(irq) NVIC_SetPendingIRQ(irq)
#define NRFX_IRQ_IS_PENDING(irq) NVIC_GetPendingIRQ(irq)
