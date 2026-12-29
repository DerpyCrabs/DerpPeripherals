.syntax unified
.cpu cortex-m4
.thumb
.section .vectors,"a",%progbits
.balign 256
.word __stack_top, Reset_Handler
.word Fault_Handler, Fault_Handler, Fault_Handler, Fault_Handler, Fault_Handler
.word 0, 0, 0, 0
.word Fault_Handler, Fault_Handler, 0, Fault_Handler, Fault_Handler
/* nRF52840 IRQ 0..47. No handlers are forwarded to SoftDevice. */
.word CLOCK_POWER_IRQHandler, RADIO_IRQHandler
.rept 4
.word Fault_Handler
.endr
.word GPIOTE_IRQHandler
.rept 6
.word Fault_Handler
.endr
.word RNG_IRQHandler
.rept 3
.word Fault_Handler
.endr
.word RTC1_IRQHandler
.rept 21
.word Fault_Handler
.endr
#ifdef DP_DONGLE
.word USBD_IRQHandler
#else
.word Fault_Handler
#endif
.rept 8
.word Fault_Handler
.endr

.section .text.Reset_Handler,"ax",%progbits
.global Reset_Handler
.type Reset_Handler,%function
.thumb_func
Reset_Handler:
    cpsid i
    movs r0, #0
    msr basepri, r0
    msr control, r0
    isb
    ldr r1, =__stack_top
    msr msp, r1
    /* Color the reserved stack before the first C or DerpL call. */
    ldr r0, =__stack_limit
    ldr r2, =0xa5a5a5a5
1:  str r2, [r0], #4
    cmp r0, r1
    blo 1b
    b dp_start
.size Reset_Handler, .-Reset_Handler
