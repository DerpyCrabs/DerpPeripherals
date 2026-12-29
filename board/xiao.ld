/* Seeed XIAO BLE with the S140 7.x UF2 bootloader. Keep MBR, SD, bond
 * storage, two extra DFU pages, bootloader and all UICR outside MEMORY. */
ENTRY(Reset_Handler)
MEMORY {
    FLASH (rx)  : ORIGIN = 0x00027000, LENGTH = 0x000c3000
    RAM   (rw)  : ORIGIN = 0x20008000, LENGTH = 0x00038000
}

/* Explicit segments keep even ELF file headers out of the SoftDevice area.
 * The stack reservation must not turn the entire free RAM gap into .bss. */
PHDRS {
    code PT_LOAD FLAGS(5);
    init PT_LOAD FLAGS(6);
    zero PT_LOAD FLAGS(6);
    retained PT_LOAD FLAGS(6);
    stack PT_LOAD FLAGS(6);
}

__stack_top = ORIGIN(RAM) + LENGTH(RAM);
__stack_limit = __stack_top - 16K;

SECTIONS {
    .vectors ORIGIN(FLASH) : ALIGN(256) {
        KEEP(*(.vectors))
    } > FLASH :code
    .text : ALIGN(4) {
        *(.text .text.*)
        . = ALIGN(4);
    } > FLASH
    /* Keep provisioning data out of executable sections and objdump -d. */
    .rodata : ALIGN(4) {
        *(.rodata .rodata.*)
        . = ALIGN(4);
    } > FLASH
    .ARM.exidx : ALIGN(4) {
        *(.ARM.exidx .ARM.exidx.*)
    } > FLASH
    .data : ALIGN(8) {
        __data_start = .;
        *(.data .data.*)
        . = ALIGN(4);
        __data_end = .;
    } > RAM AT> FLASH :init
    __data_load = LOADADDR(.data);
    /* No trailing load padding if this role has no initialised globals. */
    __flash_end = SIZEOF(.data) ? LOADADDR(.data) + SIZEOF(.data)
                               : ADDR(.ARM.exidx) + SIZEOF(.ARM.exidx);
    .bss (NOLOAD) : ALIGN(8) {
        __bss_start = .;
        *(.bss .bss.* COMMON)
        . = ALIGN(4);
        __bss_end = .;
        . = ALIGN(8);
        __ram_end = .;
    } > RAM :zero
    /* A software reset passes through the UF2 loader, whose .data and .bss
       start at 0x20008000. Keep the fault marker well above that workspace
       and below the 16 KiB reserved for the descending stack. */
    .noinit (__stack_limit - 8) (NOLOAD) : {
        KEEP(*(.noinit .noinit.*))
        . = ALIGN(8);
    } > RAM :retained
    .stack __stack_limit (NOLOAD) : { . += 16K; } > RAM :stack
    .stack_sizes 0 : { *(.stack_sizes) } :NONE
    /DISCARD/ : { *(.comment .note .note.* .ARM.extab .ARM.extab.*) }
}

ASSERT(SIZEOF(.vectors) == 256, "need 64 vectors")
ASSERT(__flash_end <= 0xea000, "application overlaps DFU reservation")
ASSERT(__ram_end <= ADDR(.noinit), "RAM collides with fault marker")
ASSERT(SIZEOF(.noinit) == 8, "Unexpected fault marker reservation")
ASSERT((__stack_top & 7) == 0, "AAPCS stack alignment")
