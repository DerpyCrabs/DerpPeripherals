# /// script
# requires-python = ">=3.11"
# dependencies = ["unicorn==2.1.4", "pyelftools==0.32"]
# ///
"""Execute the built Cortex-M4 ELFs. Only peripheral boundaries are modeled.

Use 'uv run tools/emulate.py' after a build. No path to physical IO. Interrupt
handlers run at the firmware's WFI boundaries. Instruction time, exception
preemption and analog phenomena are outside this model. The USBD test runs the
linked TinyUSB controller driver. Other tests use an immediate USB sink.
"""
from __future__ import annotations

import heapq
import itertools
import argparse
from pathlib import Path
import re
import struct
import subprocess
from collections import Counter
from collections.abc import Callable
from dataclasses import dataclass

from usbd import Controller, exercise_usb, inherited_usb

from elftools.elf.elffile import ELFFile
from unicorn import (Uc, UcError, UC_ARCH_ARM, UC_HOOK_BLOCK, UC_HOOK_CODE,
                     UC_MODE_MCLASS, UC_MODE_THUMB,
                     UC_PROT_EXEC, UC_PROT_READ, UC_PROT_WRITE)
from unicorn.arm_const import (UC_ARM_REG_R0, UC_ARM_REG_R1, UC_ARM_REG_R2, UC_ARM_REG_R3,
                               UC_ARM_REG_LR, UC_ARM_REG_MSP, UC_ARM_REG_PC,
                               UC_ARM_REG_PRIMASK, UC_ARM_REG_SP, UC_CPU_ARM_CORTEX_M4)

ROOT = Path(__file__).resolve().parents[1]
APP, END = 0x27000, 0xEA000
RAM, STACK, TOP = 0x20008000, 0x2003C000, 0x20040000
RETURN = END - 16
CLOCK, RADIO, GPIOTE, RNG, RTC = 0x40000000, 0x40001000, 0x40006000, 0x4000D000, 0x40011000
P0, P1, SYST = 0x50000000, 0x50000300, 0xE000E010
QSPI_ENABLE = 0x40029500
SAADC = 0x40007000
CS, SCK, MOSI, MISO = 1 << 25, 1 << 21, 1 << 20, 1 << 24
GPIO = (3, 28, 29, 4, 5, 43)
COLUMNS = sum(1 << pin for pin in GPIO)
ROLES = ("left", "right", "dongle")
EMPTY = bytes(15)


class PowerTransition(Exception):
    """A deliberate SYSRESETREQ or entry into SYSTEMOFF stops this CPU."""


@dataclass(eq=False)
class OnAir:
    frequency: int
    end: int
    collided: bool = False


class Bench:
    def __init__(self, profile=False, usbd=False, lfclk=0x10000):
        self.profile = profile
        self.usbd = usbd
        self.lfclk = lfclk
        self.now = 0
        self.queue = []
        self.order = itertools.count()
        self.cpus = []
        self.reports = []
        self.frames = Counter()
        self.work = {}
        self.rng_work = []
        self.scan_work = []
        self.max_stack = Counter()
        self.irq_totals = Counter()
        self.drop = Counter()
        self.tx_power = Counter()
        self.minimum_power = {}
        self.blackout = False
        self.medium: list[OnAir] = []
        self.collisions = 0
        self.usb_before_reply = 0
        self.rssi = {}
        for role in ROLES:
            self.cpus.append(Board(self, role))
        for cpu in self.cpus:
            cpu.run()

    def schedule(self, us: int, callback: Callable[[], None]):
        heapq.heappush(self.queue, (self.now + us, next(self.order), callback))

    def advance(self, us: int):
        end = self.now + us
        for _ in range(100_000):
            if not self.queue or self.queue[0][0] > end:
                self.now = end
                return
            self.now, _, call = heapq.heappop(self.queue)
            call()
        raise RuntimeError("unbounded events")

    def reboot(self, index: int, reason: int = 0x100004):
        old = self.cpus[index]
        self.max_stack[old.role] = max(self.max_stack[old.role], old.stack_used())
        self.irq_totals[old.role] += sum(old.interrupts.values())
        old.active = False
        cpu = self.cpus[index] = Board(self, ROLES[index], reason=reason)
        # A soft reset retains SRAM, then the XIAO loader initializes its
        # own .data/.bss at 0x20008000 (including a 4 KiB flash page buffer).
        cpu.uc.mem_write(RAM, bytes(old.uc.mem_read(RAM, TOP - RAM)))
        cpu.uc.mem_write(RAM, bytes(4096))
        cpu.put(CLOCK + 0x438, old.word(CLOCK + 0x438))
        cpu.contacts = old.contacts
        cpu.run()

    def transmit(self, source: Board):
        payload = source.dma()
        assert len(payload) == 34 and payload[0] == 32 and payload[1] < 8
        pipe = source.word(RADIO + 0x52C)
        assert pipe in (0, 1, 2)
        assert source.word(RADIO + 0x514) == 0x01030006
        assert source.word(RADIO + 0x518) == 0x01040020
        assert source.word(RADIO + 0x534) == 2 and source.word(RADIO + 0x538) == 0x11021
        assert source.word(RADIO + 0x53C) == 0xFFFF
        dbm = source.word(RADIO + 0x50C)
        assert dbm == 8, (source.role, pipe, dbm)
        self.tx_power[source.role, pipe, dbm] += 1
        kind = payload[2]
        assert bool(payload[1] & 1) == (kind == 0x15), "unexpected NO_ACK policy"
        if kind == 0x15:
            assert pipe == 0 and source.role != "dongle"
        if kind in (0x10, 0x11):
            client = payload[3]
            body = payload[2:]
            if source.last_hello.get(client) != body:
                # Only test-pattern RNG bytes enter the emulator. Never
                # print DMA contents or derive them from firmware secrets.
                assert len(source.rng_bytes) >= 12, "handshake before fresh entropy"
                assert body[4:16] == source.rng_bytes[:12], "skipped or reused byte"
                del source.rng_bytes[:12]
                source.last_hello[client] = body
        self.frames[kind] += 1
        lost = self.blackout or self.drop[kind] > 0 or dbm < self.minimum_power.get((source.role, pipe), 0)
        if self.drop[kind] > 0:
            self.drop[kind] -= 1
        frequency = source.word(RADIO + 0x508)
        if source.role == "dongle":
            self.usb_before_reply += source.usb_since_rx
        frame = OnAir(frequency, self.now + 209)
        for other in self.medium:
            if other.frequency == frequency and self.now + 40 < other.end:
                self.collisions += 1
                frame.collided = other.collided = True
        self.medium.append(frame)
        receivers = [(cpu, cpu.transaction) for cpu in self.cpus if cpu.active and
                     cpu.state == 3 and cpu.word(RADIO + 0x530) & (1 << pipe) and
                     cpu.address(pipe) == source.address(pipe) and cpu.word(RADIO + 0x508) == frequency]
        tx = source.transaction

        def finish():
            self.medium.remove(frame)
            if not source.active or source.transaction != tx:
                return
            assert source.dma() == payload, "TX buffer changed under EasyDMA"
            source.disabled(True)
            for cpu, epoch in receivers:
                if cpu.active and cpu.transaction == epoch and not lost and not frame.collided:
                    assert cpu.state == 3 and cpu.rx_since + 40 <= self.now - 169
                    cpu.uc.mem_write(cpu.ptr(), payload)
                    cpu.put(RADIO + 0x400, 1)
                    cpu.usb_since_rx = 0
                    cpu.disabled(True)

        self.schedule(209, finish)


class Board:
    def __init__(self, bench: Bench, role: str, reason: int = 1):
        self.bench, self.role = bench, role
        self.active = True
        self.out = 0
        self.nor_id = 0x856015 if role == "left" else 0xc84015
        self.nor_bits = None
        self.nor_miso = 0
        self.nor_commands = []
        self.driven = 0
        self.samples = 0
        self.adc_count = 0
        self.adc_raw = 1460
        self.adc_stall = None
        self.contacts = set()
        self.nvic = 0
        self.interrupts = Counter()
        self.gpio_enabled = False
        self.latch0 = 1 << 17
        self.latch = 1 << 7
        self.make_during_arm = None
        self.rtc_epoch = bench.now
        self.compare = self.transaction = self.state = self.rx_since = 0
        self.mmio = {}
        self.timer_on = False
        self.race_compare = False
        self.race_disabled = False
        self.duplicate_irq = False
        self.raced = False
        self.rng = 19 + 71 * ROLES.index(role) + bench.now % 77
        self.rng_starts = self.rng_epoch = 0
        self.rng_running = False
        self.rng_bytes = bytearray()
        self.last_hello = {}
        self.usb_ready, self.sync = True, True
        self.usb_attached = True
        self.suspended = self.allow_wake = self.resumed = False
        self.suspend_on_ack = False
        self.wake_times = []
        self.rx_total = 0
        self.usb_since_rx = 0
        self.boot_mode = False
        self.pc = 0
        self.inject_trap = False
        self.min_sp = TOP
        self.blocks = {}
        self.instructions = 0
        self.uc = uc = Uc(UC_ARCH_ARM, UC_MODE_THUMB | UC_MODE_MCLASS)
        uc.ctl_set_cpu_model(UC_CPU_ARM_CORTEX_M4)
        rw = UC_PROT_READ | UC_PROT_WRITE
        uc.mem_map(APP, END - APP, UC_PROT_READ | UC_PROT_EXEC)
        uc.mem_map(RAM, TOP - RAM, rw)
        uc.mem_write(RAM, b"\xcc" * (TOP - RAM))
        uc.mem_map(0x10000000, 0x2000, UC_PROT_READ)
        self.put(0x10000100, 0x52840)
        self.put(0x10001208, 0xFFFFFFFF)
        self.controller = Controller(self) if bench.usbd and role == "dongle" else None
        if self.controller:
            uc.mmio_map(0x4006E000, 4096, self.read, 0x4006E000, self.write, 0x4006E000)
        for start, size in [(CLOCK, 0x30000), (P0, 4096), (0xE000E000, 4096)]:
            # Keep MMIO separate from CPU memory. Ordinary write hooks may
            # leave stale Thumb ITSTATE after a conditional store in Unicorn.
            uc.mmio_map(start, size, self.read, start, self.write, start)
        self.put(CLOCK + 0x418, bench.lfclk)
        self.reason = reason
        self.put(CLOCK + 0x400, reason)  # sticky POWER.RESETREAS
        self.put(RTC + 0x508, 31)  # simulate inherited prescaler
        self.put(RTC + 0x340, 1)  # do not leave TICK enabled
        # Unrelated loader pin with SENSE_LOW and stale latches on both ports.
        self.put(P0 + 0x700 + 17 * 4, 0x30004)
        self.put(P0 + 0x524, 1)
        self.put(P1 + 0x524, 1)
        path = ROOT / "build" / f"slimboard_{role}.elf"
        with path.open("rb") as f:
            elf = ELFFile(f)
            self.symbols = {s.name: s["st_value"] & ~1 for s in elf.get_section_by_name(".symtab").iter_symbols()}
            for seg in elf.iter_segments():
                if seg["p_type"] == "PT_LOAD" and seg["p_filesz"]:
                    addr = seg["p_paddr"]
                    assert APP <= addr < addr + seg["p_filesz"] <= END
                    uc.mem_write(addr, seg.data())
        output = subprocess.check_output(["llvm-objdump", "-d", "--no-show-raw-insn", path], text=True)
        # Even without --profile, count startup instructions through RTC
        # initialization. WFI does not clock SysTick on a standalone nRF52.
        self.startup_hook = uc.hook_add(UC_HOOK_BLOCK, self.count)
        for m in re.finditer(r"^\s*([0-9a-f]+):\s+wfi\b", output, re.M):
            pc = int(m[1], 16)
            uc.hook_add(UC_HOOK_CODE, self.sleep, begin=pc, end=pc)
        for name in ("Fault_Handler", "derp_trap", "fail"):
            if name in self.symbols:
                pc = self.symbols[name]
                uc.hook_add(UC_HOOK_CODE, self.failure, name, begin=pc, end=pc)
        if role == "dongle" and not self.controller:
            for name in ("init", "task", "state", "send", "power_irq", "wake_host"):
                pc = self.symbols["dp_usb_" + name]
                uc.hook_add(UC_HOOK_CODE, self.usb, name, begin=pc, end=pc)
        uc.reg_write(UC_ARM_REG_MSP, self.word(APP))
        self.pc = self.word(APP + 4)

    def put(self, addr: int, value: int):
        if addr >= CLOCK:
            self.mmio[addr] = value
        else:
            self.uc.mem_write(addr, struct.pack("<I", value))

    def word(self, addr: int) -> int:
        if addr >= CLOCK:
            return self.mmio.get(addr, 0)
        return struct.unpack("<I", self.uc.mem_read(addr, 4))[0]

    def count(self, uc, pc, size, _data):
        # Count instructions in visited Thumb blocks, including predicated
        # instructions. This is a work estimate, not a Cortex-M cycle model.
        index = (pc, size)
        if index not in self.blocks:
            code = uc.mem_read(pc, size)
            offset = steps = 0
            while offset < size:
                steps += 1
                offset += 4 if code[offset + 1] >= 0xe8 else 2
            self.blocks[index] = steps
        self.instructions += self.blocks[index]

    def sleep(self, uc, pc, _size, _data):
        self.pc = pc + 2
        assert not self.word(SYST) & 1, "nRF52840 SysTick stops in WFI without a debugger"
        assert uc.reg_read(UC_ARM_REG_PRIMASK) == 1, "WFI without race protection"
        self.min_sp = min(self.min_sp, uc.reg_read(UC_ARM_REG_SP))
        uc.emu_stop()

    def failure(self, uc, pc, _size, name):
        if self.inject_trap and name in ("derp_trap", "fail"):
            return
        raise AssertionError(f"{self.role} entered {name} at {pc:#x}, LR={uc.reg_read(UC_ARM_REG_LR):#x}")

    def execute(self, pc: int):
        try:
            self.uc.emu_start(pc | 1, RETURN, timeout=1_000_000)
        except UcError as error:
            raise RuntimeError(f"{self.role} pc={self.uc.reg_read(UC_ARM_REG_PC):#x} at {self.bench.now}") from error

    def run(self):
        pc, self.pc = self.pc, 0
        self.execute(pc)
        assert self.pc, (f"{self.role} did not sleep at PC {self.uc.reg_read(UC_ARM_REG_PC):#x} "
                         f"t={self.bench.now}, compare={self.compare}, timer={self.timer_on}, "
                         f"radio={self.state}, gpio={self.gpio_enabled}, latch={self.latch}, rows={self.rows()}, "
                         f"clock={self.word(CLOCK + 0x40c)}, interrupts={self.interrupts}")

    def irq(self, irq: int):
        if not self.active:
            return
        assert self.word(0xE000ED08) == APP
        if irq >= 0:
            assert self.nvic & (1 << irq), f"disabled IRQ {irq}"
        self.interrupts[irq] += 1
        begin = self.instructions
        refill = irq == 13 and self.word(RNG + 0x100)
        scan = irq == 17 and self.role != "dongle" and self.contacts and self.state == 0
        tx_count = sum(self.bench.frames.values()) if scan else 0
        # Run the actual handler with a synthetic basic exception frame.
        saved = self.uc.context_save()
        sp = self.uc.reg_read(UC_ARM_REG_SP)
        assert sp >= STACK + 32
        self.uc.reg_write(UC_ARM_REG_MSP, sp - 32)
        self.uc.reg_write(UC_ARM_REG_PRIMASK, 0)
        self.uc.reg_write(UC_ARM_REG_LR, RETURN | 1)
        handler = self.word(APP + 4 * (irq + 16)) if irq != -2 else self.symbols["dp_usb_wake"]
        self.put(0xE000ED04, irq + 16)  # ICSR.VECTACTIVE, checked by the nRF TinyUSB driver
        self.execute(handler)
        self.put(0xE000ED04, 0)
        assert self.uc.reg_read(UC_ARM_REG_PC) == RETURN
        self.uc.context_restore(saved)
        self.run()
        if self.bench.profile:
            if refill and self.role != "dongle":
                self.bench.rng_work.append(self.instructions - begin)
            if scan and tx_count == sum(self.bench.frames.values()):
                self.bench.scan_work.append(self.instructions - begin)

    def usb(self, uc, _pc, _size, name):
        if name == "task":
            self.usb_since_rx += 1
        elif name == "state":
            # SUSPEND arrived after tud_task_ext and before dp_usb_state.
            # The next task pass will deliver the permission callback.
            pending = self.suspend_on_ack and self.bench.frames[0x13] > 0
            if pending:
                self.suspend_on_ack = False
                self.suspended = True
            result = (1 | (2 if self.usb_ready and not self.suspended else 0) | (4 if self.boot_mode else 0) |
                      (8 if self.suspended else 0) | (16 if self.sync else 0) |
                      (32 if pending else 0) |
                      (128 if self.suspended and self.allow_wake else 0) |
                      (256 if self.resumed else 0)) if self.usb_attached else 0
            if pending:
                self.allow_wake = True
            self.sync = self.resumed = False
            uc.reg_write(UC_ARM_REG_R0, result)
        elif name == "wake_host":
            assert self.suspended and self.allow_wake
            self.wake_times.append(self.bench.now)
            self.allow_wake = False
        elif name == "send":
            assert not self.suspended
            report, ptr, length = [uc.reg_read(r) for r in (UC_ARM_REG_R0, UC_ARM_REG_R1, UC_ARM_REG_R2)]
            assert self.usb_attached and self.usb_ready and length == (8, 15, 1)[report]
            assert (report == 0) == self.boot_mode
            self.bench.reports.append((self.bench.now, report, bytes(uc.mem_read(ptr, length))))
            self.usb_ready = False
            self.bench.schedule(1000, self.poll)
            uc.reg_write(UC_ARM_REG_R0, 1)
        uc.reg_write(UC_ARM_REG_PC, uc.reg_read(UC_ARM_REG_LR))

    def suspend(self, allowed: bool):
        self.suspended = True
        self.allow_wake = allowed
        self.irq(-2)

    def resume(self):
        self.suspended = self.allow_wake = False
        self.resumed = True
        self.irq(-2)

    def rx_time(self):
        return self.rx_total + (self.bench.now - self.rx_since if self.state == 3 else 0)

    def poll(self):
        self.usb_ready = True
        self.irq(-2)

    def rows(self) -> int:
        return sum(1 << (15 - row) for row in range(4)
                   if any(r == row and self.out & (1 << GPIO[c]) for r, c in self.contacts))

    def contact(self, row: int, col: int, down: bool):
        before = self.rows()
        (self.contacts.add if down else self.contacts.discard)((row, col))
        rising = self.rows() & ~before
        if self.gpio_enabled and rising:
            assert self.word(P1 + 0x700 + 4 * (15 - row)) == 0x20004
            blocked = self.latch0 or self.latch
            self.latch |= rising
            if blocked:
                return  # DETECT is already high. There is no new PORT edge.
            self.put(GPIOTE + 0x17C, 1)
            self.irq(6)

    def ticks(self) -> int:
        return ((self.bench.now - self.rtc_epoch) * 32768 // 1_000_000) & 0xFFFFFF

    def nor(self, before: int):
        # Independent SPI mode 0 decoder on the actual XIAO port bits.
        if before & CS and not self.out & CS:
            assert not self.word(QSPI_ENABLE) and not self.out & SCK
            assert [self.word(P0 + 0x700 + p * 4) for p in range(20, 26)] == [3, 3, 14, 14, 4, 3]
            self.nor_bits = []
        if self.nor_bits is None:
            return
        if self.out & CS:
            bits = self.nor_bits
            command = sum(bit << (7 - i) for i, bit in enumerate(bits[:8]))
            assert not self.out & SCK
            assert (command == 0x9f and len(bits) == 32 and not any(bits[8:])) or (
                command == 0xb9 and self.nor_commands == [0x9f] and
                self.nor_id in (0x856015, 0xc84015) and len(bits) == 8
            ), "unexpected flash command"
            self.nor_commands.append(command)
            self.nor_bits = None
        elif self.out & SCK and not before & SCK:
            i = len(self.nor_bits)
            assert i < 32
            self.nor_bits.append(int(bool(self.out & MOSI)))
            self.nor_miso = MISO if i >= 8 and self.nor_id & (1 << (31 - i)) else 0

    def read(self, _uc, offset, _size, base):
        addr = base + offset
        if addr == CLOCK + 0x40C:
            # A CPU reading HFCLKSTAT is running on HFINT or HFXO. Keep
            # the stored state separate so idle checks see HFCLKSTOP.
            return self.word(addr) | 0x10000
        if addr == RADIO + 0x550 and self.state == 3 and self.bench.now - self.rx_since < 40:
            return 1  # RXRU until READY -> START
        if addr == P0 + 0x510:
            assert self.nor_bits is not None and self.out & SCK
            return self.nor_miso
        if addr == P0 + 0x520:
            return self.latch0
        if addr == P1 + 0x520:
            return self.latch
        if addr == P1 + 0x510:
            if self.bench.profile:
                # Check that optimization never drops the settling delay.
                # Count instructions in visited blocks, not elapsed cycles.
                selected = (self.out & COLUMNS).bit_count()
                assert selected in (1, 6)
                assert self.instructions - self.driven >= (14 * 20 if selected == 1 else 14 * 8)
                if selected == 1:
                    self.samples += 1
            return self.rows()
        if addr == RTC + 0x504:
            return self.ticks()
        return self.word(addr)

    def ptr(self) -> int:
        addr = self.word(RADIO + 0x504)
        assert RAM <= addr <= STACK - 34 and addr % 4 == 0
        return addr

    def dma(self) -> bytes:
        return bytes(self.uc.mem_read(self.ptr(), 34))

    def address(self, pipe: int):
        return (self.word(RADIO + (0x51C if pipe == 0 else 0x520)),
                (self.word(RADIO + 0x524) >> (pipe * 8)) & 255)

    def disabled(self, end: bool):
        if self.state == 3:
            self.rx_total += self.bench.now - self.rx_since
        received = self.state == 3 and end
        kind = self.dma()[2] if received else 0
        start = self.instructions
        # A second sender may have started ramping during this reception.
        # Its saved listener epoch must not outlive END -> DISABLE.
        self.transaction += 1
        self.state = 0
        self.put(RADIO + 0x550, 0)
        self.put(RADIO + 0x10C, int(end))
        self.put(RADIO + 0x110, 1)
        self.irq(1)
        if self.duplicate_irq:
            self.duplicate_irq = False
            self.bench.schedule(8, lambda: self.irq(1))
        if received and self.bench.profile:
            self.bench.work.setdefault(kind, []).append(self.instructions - start)

    def write(self, _uc, offset, size, value, base):
        addr = base + offset
        if self.controller and self.controller.write(addr, value):
            return
        if addr == CLOCK + 0x400:
            self.mmio[addr] &= ~value
            return
        self.mmio[addr] = value
        assert not 0x4001E000 <= addr < 0x4001F000, "write to NVMC"
        if addr == CLOCK + 0x51C:  # POWER.GPREGRET
            assert value == 0x57 and self.word(CLOCK + 0x438) & 1
        if addr == 0xE000ED0C:  # SCB.AIRCR
            assert value == 0x05FA0004
            raise PowerTransition(self.role, "uf2" if self.word(CLOCK + 0x51C) == 0x57 else "reset")
        if addr == CLOCK + 0x500:
            assert value == 1 and not self.word(CLOCK + 0x51C)
            assert self.state == 0, "SYSTEMOFF entered with radio EasyDMA active"
            assert not (self.latch or self.latch0 or self.gpio_enabled), "DETECT still asserted in SYSTEMOFF"
            for base, count in ((P0, 32), (P1, 16)):
                assert not any(self.word(base + 0x700 + 4 * i) & 0x30000 for i in range(count))
            raise PowerTransition(self.role, "off")
        if addr in (0xE000E100, 0xE000E104):
            self.nvic |= value << (32 if addr & 4 else 0)
        elif addr in (0xE000E180, 0xE000E184):
            self.nvic &= ~(value << (32 if addr & 4 else 0))
        elif addr in (CLOCK, CLOCK + 8):
            high = addr == CLOCK

            def clock_started():
                self.put(CLOCK + (0x40C if high else 0x418), 0x10001)
                self.put(CLOCK + (0x100 if high else 0x104), 1)
                self.irq(0)

            self.bench.schedule(300 if high else 100, clock_started)
        elif addr == CLOCK + 4:
            assert self.state == 0
            self.put(CLOCK + 0x40C, 0)
        elif addr == CLOCK + 12:
            self.lf_stop = self.instructions
            self.put(CLOCK + 0x418, 0)
        elif addr == CLOCK + 0x518:
            if hasattr(self, "lf_stop"):
                assert self.instructions - self.lf_stop >= 46 * 64
            assert not self.word(CLOCK + 0x418) & 0x10000 and value == 1
        elif addr == RNG:
            assert not self.rng_running and self.word(RNG + 0x504) == 1
            assert self.word(RNG + 0x304) == 1
            self.rng_starts += 1
            self.rng_running = True
            epoch = self.rng_epoch

            def ready():
                if not self.active or epoch != self.rng_epoch:
                    return
                self.rng = (self.rng * 73 + 41) & 255
                self.rng_bytes.append(self.rng)
                self.put(RNG + 0x508, self.rng)
                self.put(RNG + 0x100, 1)
                if self.word(RNG + 0x200) & 1:
                    self.rng_running = False
                else:
                    self.bench.schedule(120, ready)
                self.irq(13)

            self.bench.schedule(128 + 120, ready)
        elif addr == RNG + 4:
            self.rng_epoch += 1
            self.rng_running = False
        elif addr == RTC + 4:
            self.stop_at = self.instructions
        elif addr == RTC + 0x508:
            assert self.instructions - self.stop_at >= 46 * 64 and value == 0
        elif addr == RTC + 8:
            self.clear_at = self.instructions
        elif addr == RTC:
            assert self.instructions - self.clear_at >= 46 * 64
            if not self.bench.profile:
                self.uc.hook_del(self.startup_hook)
            self.rtc_epoch = self.bench.now
        elif addr == RTC + 0x308 and value & 65536:
            self.compare += 1
            self.timer_on = False
        elif addr == RTC + 0x304 and value & 65536:
            ticket = self.compare
            self.timer_on = True
            cc = self.word(RTC + 0x540)
            delta = (cc - self.ticks()) & 0xFFFFFF
            assert 2 <= delta <= 131072, f"invalid compare delta {delta}"
            if self.race_compare:
                # Force a write at N+1, the documented case in which no
                # interrupt may arrive. The final counter read must recover.
                self.race_compare = False
                self.rtc_epoch -= ((delta - 1) * 1_000_000 + 32767) // 32768
                return

            def timer():
                if ticket == self.compare:
                    if self.state == 3 and self.race_disabled:
                        self.race_disabled = False
                        self.raced = True
                        self.state = 0
                        self.put(RADIO + 0x550, 0)
                        self.put(RADIO + 0x110, 1)
                        self.put(RADIO + 0x10C, 0)
                        self.bench.schedule(3, lambda: self.irq(1))
                    self.put(RTC + 0x140, 1)
                    self.irq(17)

            self.bench.schedule((delta * 1_000_000 + 32767) // 32768, timer)
        elif addr in (P0 + 0x508, P0 + 0x50C, P1 + 0x508, P1 + 0x50C):
            before = self.out
            bits = value << (32 if addr >= P1 + 0x508 else 0)
            self.out = self.out & ~bits if addr & 4 else self.out | bits
            assert not bits & (1 << 13 | 1 << 31), "charge current or AIN7 latch changed"
            assert not self.out & (1 << 14), "battery divider driven high"
            if bits & COLUMNS and self.out & bits:
                self.driven = self.instructions
            if bits & (CS | SCK | MOSI):
                assert not self.word(QSPI_ENABLE)
                self.nor(before)
        elif addr == P0 + 0x520:
            self.latch0 &= ~value
            if self.word(P0 + 0x700 + 17 * 4) & 0x30000:
                self.latch0 |= 1 << 17
        elif addr == P1 + 0x520:
            self.latch &= ~value
        elif addr == GPIOTE + 0x304:
            self.gpio_enabled = True
            if self.make_during_arm is not None:
                # The contact closes while the columns are still low. No
                # interrupt is supplied. The firmware must recheck the level.
                assert not self.rows()
                self.contacts.add(self.make_during_arm)
                self.make_during_arm = None
        elif addr == GPIOTE + 0x308:
            self.gpio_enabled = False
        elif addr in (RADIO, RADIO + 4):
            assert self.word(CLOCK + 0x40C) == 0x10001 and self.state == 0
            assert self.word(RADIO + 0x200) & 3 == 3 and self.word(RADIO + 0x304) == 16
            self.transaction += 1
            self.state = 3 if addr == RADIO + 4 else 11
            self.put(RADIO + 0x550, self.state)
            if self.state == 11:
                self.bench.transmit(self)
            else:
                self.rx_since = self.bench.now
        elif addr == RADIO + 0x10:
            assert self.state in (3, 11)
            if self.state == 3:
                self.rx_total += self.bench.now - self.rx_since
            self.transaction += 1
            self.state = 4
            self.put(RADIO + 0x550, 4)
            self.bench.schedule(5, lambda: self.disabled(False))
        elif addr == RADIO + 0x14:
            assert self.state == 3 and self.bench.now - self.rx_since >= 40
            epoch = self.transaction

            def rssi_ready():
                if self.state == 3 and self.transaction == epoch:
                    self.put(RADIO + 0x548, self.bench.rssi.get(self.word(RADIO + 0x508), 89))
                    self.put(RADIO + 0x11C, 1)

            self.bench.schedule(8, rssi_ready)
        elif addr == P0 + 0x700 + 13 * 4:
            raise AssertionError("charge current pin modified")
        elif addr in (P0 + 0x700 + 14 * 4, P0 + 0x700 + 31 * 4):
            assert self.role != "dongle" and not self.out & (1 << 14)
            assert value == (0x603 if addr == P0 + 0x700 + 14 * 4 else 2)
        elif addr in (SAADC, SAADC + 4, SAADC + 8):
            assert self.role != "dongle" and self.word(SAADC + 0x500) == 1
            assert self.word(P0 + 0x700 + 14 * 4) == 0x603 and not self.out & (1 << 14)
            assert self.word(P0 + 0x700 + 31 * 4) == 2
            assert [self.word(SAADC + i) for i in (0x510, 0x514, 0x518, 0x5f0, 0x5f4, 0x5f8)] == [8, 0, 0x1050000, 2, 2, 0]
            assert self.word(SAADC + 0x630) == 1
            ptr = self.word(SAADC + 0x62c)
            assert RAM <= ptr <= STACK - 2 and ptr % 4 == 0
            if addr == SAADC:
                self.adc_count += 1
                self.put(SAADC + 0x634, 0)
                if self.adc_stall != "start":
                    self.bench.schedule(15, lambda: self.put(SAADC + 0x100, 1))
            elif addr == SAADC + 4:
                assert self.word(SAADC + 0x100)
                def complete():
                    if self.adc_stall != "empty":
                        self.uc.mem_write(ptr, struct.pack("<H", self.adc_raw))
                        self.put(SAADC + 0x634, 1)
                    self.put(SAADC + 0x104, 1)
                if self.adc_stall != "end":
                    self.bench.schedule(172, complete)
            elif self.adc_stall != "stop":
                self.bench.schedule(8, lambda: self.put(SAADC + 0x114, 1))

    def stack_used(self):
        memory = self.uc.mem_read(STACK, TOP - STACK)
        color = len(memory) - len(memory.lstrip(b"\xa5"))
        return max(TOP - self.min_sp, len(memory) - color)

    def check_diagnostics(self, fault=0):
        # Exercise the actual ARM HID callback and stack scanner. The USB
        # controller is absent here, so only supply its current HID protocol.
        def report_mode(uc, _pc, _size, _data):
            uc.reg_write(UC_ARM_REG_R0, 1)
            uc.reg_write(UC_ARM_REG_PC, uc.reg_read(UC_ARM_REG_LR))

        assert self.role == "dongle"
        uc = self.uc
        protocol = self.symbols["tud_hid_n_get_protocol"]
        hook = uc.hook_add(UC_HOOK_CODE, report_mode, begin=protocol, end=protocol)
        saved = uc.context_save()
        try:
            buf = self.symbols["fault"] - 40
            assert self.symbols["__ram_end"] <= buf
            sp = (uc.reg_read(UC_ARM_REG_SP) & ~7) - 8

            def feature(number: int, size: int):
                uc.mem_write(buf, b"\xcc" * 40)
                uc.reg_write(UC_ARM_REG_MSP, sp)
                uc.mem_write(sp, struct.pack("<I", size))  # reqlen, fifth AAPCS argument
                uc.reg_write(UC_ARM_REG_LR, RETURN | 1)
                uc.reg_write(UC_ARM_REG_R0, 0)
                uc.reg_write(UC_ARM_REG_R1, number)
                uc.reg_write(UC_ARM_REG_R2, 3)  # HID_REPORT_TYPE_FEATURE
                uc.reg_write(UC_ARM_REG_R3, buf)
                self.execute(self.symbols["tud_hid_get_report_cb"])
                assert uc.reg_read(UC_ARM_REG_PC) == RETURN and uc.reg_read(UC_ARM_REG_R0) == size
                assert uc.mem_read(buf + size, 40 - size) == b"\xcc" * (40 - size)
                return uc.mem_read(buf, size)

            data = feature(3, 36)
            assert data[0] == 2 and data[1] in (8, 42, 76)
            assert data[3] == fault, (data[3], fault)
            assert self.word(CLOCK + 0x400) == 0 and struct.unpack_from("<I", data, 32)[0] == self.reason
            print(f"PASS HID Feature 3 preserves cleared RESETREAS 0x{self.reason:08x}")
            high_watermark = feature(4, 4)
            raw = uc.mem_read(STACK, TOP - STACK)
            words = struct.iter_unpack("<I", raw)
            first = next(i for i, (word,) in enumerate(words) if word != 0xa5a5a5a5)
            used = len(raw) - 4 * first
            assert 0 < used < len(raw) // 2 and high_watermark == struct.pack("<I", used)
            print("PASS HID Feature 4 matches stack fill in dongle RAM,", used, "bytes")
        finally:
            uc.context_restore(saved)
            uc.hook_del(hook)


def keys(mods=0, *codes):
    buf = bytearray(EMPTY)
    buf[0] = mods
    for code in codes:
        buf[1 + code // 8] |= 1 << (code & 7)
    return bytes(buf)


def matrix_usb_test():
    # Stock loader stops LFCLK. Also cover handoff with the crystal already
    # running (no LFCLKSTARTED IRQ). The remaining tests inherit LFRC.
    for lfclk in (0x10001, 0):
        b = Bench(usbd=True, lfclk=lfclk)
        b.advance(10000)
        left, right, dongle = b.cpus
        assert all(cpu.word(CLOCK + 0x418) == 0x10001 for cpu in b.cpus)
        assert all(c.gpio_enabled and not c.timer_on for c in (left, right))
        assert dongle.state == 3
        usb = dongle.controller
        usb.enumerate()
        assert usb.polls(5) == [b"\x01" + EMPTY, b"\x02\x00"]
    print("PASS standalone startup with LFCLK stopped or LFXO already running")

    # Independent HID oracle for slimboard.keymap (choc). Matrix coordinates
    # below are physical D1..D6 wires. The right PCB is mirrored.
    def tap(half, row, pin, expected, release=(EMPTY,)):
        half.contact(row, pin, True)
        down = usb.polls(70)  # allow the combo decision window to elapse
        half.contact(row, pin, False)
        up = usb.polls(25)
        assert down == [b"\x01" + expected], (half.role, row, pin, down)
        assert up == [b"\x01" + r for r in release], (half.role, row, pin, up)

    rows = ((41, 20, 26, 8, 21, 23, 28, 24, 12, 18, 19, 42),
            (43, 4, 22, 7, 9, 10, 11, 13, 14, 15, 51, 40),
            (224, 29, 27, 6, 25, 5, 17, 16, 54, 55, 56, 226))
    for row, usages in enumerate(rows):
        for column, usage in enumerate(usages):
            half, pin = (left, column) if column < 6 else (right, 11 - column)
            tap(half, row, pin, keys(1 << (usage - 224)) if usage >= 224 else keys(0, usage))
    for half, pin, report in ((left, 3, keys(1)), (left, 4, keys(0, 44)),
                              (right, 4, keys(2)), (right, 3, keys(8))):
        tap(half, 3, pin, report)
    for layer, other, pin, report in ((left, right, 3, keys(0, 37)), (right, left, 1, keys(2, 30))):
        layer.contact(3, 5, True)
        assert not usb.polls(15)
        # '!' must drop the digit one USB poll before its implicit Shift.
        tap(other, 0, pin, report, (keys(2), EMPTY) if layer is right else (EMPTY,))
        layer.contact(3, 5, False)
        assert not usb.polls(15)
    assert all(c.gpio_enabled and not c.timer_on for c in (left, right))
    print("PASS all 42 physical positions through both ARM scanners, radio and TinyUSB EP1")


def cold_entropy_test():
    # Hold a real matrix contact before start-up synchronization completes.
    # The first block is consumed while the same RNG run is still active.
    b = Bench()
    left = b.cpus[0]
    left.nor_id = 0x856014  # similar, but not a supported part
    b.cpus[1].put(QSPI_ENABLE, 1)
    left.contact(0, 1, True)
    b.advance(1500)
    assert not b.frames[0x10] and left.interrupts[13] < 12
    b.advance(15000)
    assert b.reports[-1][2] == keys(0, 20)
    assert left.rng_starts == 1 and left.interrupts[13] == 36 and not left.rng_running
    left.contact(0, 1, False)
    b.advance(15000)
    assert b.reports[-1][2] == EMPTY
    assert left.nor_commands == [0x9f] and b.cpus[1].nor_commands == []
    b.reboot(0)
    b.reboot(1)
    b.cpus[0].nor_id = 0  # open bus, or already asleep
    b.cpus[1].nor_id = 0xffffff
    b.advance(10000)
    assert all(cpu.nor_commands == [0x9f] and cpu.out & CS for cpu in b.cpus[:2])
    print("PASS held key from power-on waits for fresh entropy, one continuous refill")


def interference_test():
    b = Bench()
    b.advance(10000)
    left, right, dongle = b.cpus

    def malformed():
        if dongle.state == 3 and dongle.word(RADIO + 0x508) == 8:
            dongle.uc.mem_write(dongle.ptr(), bytes([32]) + bytes(33))
            dongle.put(RADIO + 0x400, 0)
            dongle.disabled(True)

    # One damaged packet must not cause a retune.
    malformed()
    b.advance(40000)
    assert dongle.word(RADIO + 0x508) == 8
    # Corrupted packets interrupt RSSI measurement much faster than the
    # periodic sampler. The receiver must still escape sustained interference.
    b.rssi[8] = 65
    for _ in range(40):
        malformed()
        b.advance(1000)
    assert dongle.word(RADIO + 0x508) == 42, "CRC storm pinned receiver on channel 8"
    assert all(not any(value) for _, _, value in b.reports), "input generated by a damaged packet"
    left.contact(0, 1, True)
    b.advance(60000)
    assert b.reports[-1][2] == keys(0, 20)
    left.contact(0, 1, False)
    b.advance(30000)
    assert b.reports[-1][2] == EMPTY
    # Persistent high RSSI without any decodable frames also triggers a hop.
    b.rssi[42] = 41
    b.advance(40000)
    assert dongle.word(RADIO + 0x508) == 76
    b.advance(80000)
    assert dongle.word(RADIO + 0x508) == 76
    right.contact(0, 3, True)
    b.advance(90000)
    assert b.reports[-1][2] == keys(0, 12)
    right.contact(0, 3, False)
    b.advance(20000)
    assert b.reports[-1][2] == EMPTY
    print("PASS isolated CRC error, CRC storm, high RSSI, three-channel recovery")


def collision_test():
    collisions = 0
    for combo in (False, True):
        for skew in (-2000, -600, -500, -150, 0, 350, 490, 1800):
            b = Bench()
            b.advance(10000)
            left, right, _ = b.cpus
            a, z = ((left, 1, 4), (right, 1, 4)) if combo else ((left, 0, 1), (right, 0, 3))
            if skew < 0:
                a, z = z, a
            # First cold exchanges overlap, then reuse the same sessions.
            for _ in range(2):
                start = len(b.reports)
                a[0].contact(a[1], a[2], True)
                b.advance(abs(skew))
                z[0].contact(z[1], z[2], True)
                b.advance(10000 - abs(skew))
                a[0].contact(a[1], a[2], False)
                b.advance(abs(skew))
                z[0].contact(z[1], z[2], False)
                b.advance(35000)
                reports = [r[2] for r in b.reports[start:]]
                if combo:
                    assert reports == [keys(0, 40), EMPTY], (skew, reports)
                else:
                    assert len(reports) == 4 and reports[1] == keys(0, 20, 12) and reports[3] == EMPTY
                    assert all(reports[i] in (keys(0, 20), keys(0, 12)) for i in (0, 2))
                assert left.gpio_enabled and right.gpio_enabled and not left.timer_on and not right.timer_on
            assert not b.usb_before_reply
            collisions += b.collisions
    assert collisions > 0
    print(f"PASS Q/I and F/J cold and warm, {collisions} overlapping transmissions, replies before USB")


def expect_transition(cpu: Board, event: str, action: Callable[[], None]):
    try:
        action()
    except PowerTransition as result:
        assert result.args == (cpu.role, event), result.args
        return
    raise AssertionError(f"expected {cpu.role} to enter {event}")


def dongle_boot_test():
    b = Bench(usbd=True)
    b.advance(10000)
    target = b.cpus[2]
    usb = target.controller
    descriptor = usb.enumerate()
    assert bytes.fromhex("06 00 ff 09 04 a1 01 85 05 09 05 15 00 26 ff 00 75 08 95 20 b1 02 c0") in descriptor
    assert usb.polls(5) == [b"\x01" + EMPTY, b"\x02\x00"]
    assert not usb.polls(1000) and not b.frames

    def challenge():
        b.advance(4000)
        raw = usb.control(0xA1, 1, 0x0305, 33)
        assert len(raw) == 33 and raw[:21] == b"\x05DerpPeripherals/UF2!"
        assert raw[21:] == target.rng_bytes[:12]
        del target.rng_bytes[:12]
        return raw[1:]

    def sign(message):
        # Use the host provisioning code and Node's independent HMAC.
        # Never pass provisioning bytes as arguments or print a response.
        source = """
          import {readPairedKeys, usbBootKey} from './tools/build.ts';
          import {createHmac} from 'node:crypto';
          const key = usbBootKey(readPairedKeys('.local/pairing.bin'));
          const tag = createHmac('sha256', key).update(await Bun.stdin.bytes()).digest();
          process.stdout.write(tag);
        """
        tag = subprocess.check_output(["bun", "-e", source], input=message, cwd=ROOT)
        assert len(tag) == 32
        return b"\x05" + tag

    def submit(data, report=0x0305):
        usb.control(0x21, 9, report, len(data), data=data)
        b.advance(1000)

    submit(b"\x05" + bytes(32))
    tag = sign(challenge())
    submit(tag, 0x0205)
    submit(tag[:-1])
    submit(tag)  # malformed response spent the challenge
    fresh = sign(challenge())
    submit(tag)
    submit(fresh)  # a failed MAC also spends the challenge
    stale = sign(challenge())
    b.advance(2001000)
    submit(stale)
    prior = sign(challenge())
    usb.control(0x21, 11, 0, 0)
    usb.control(0x21, 11, 1, 0)
    submit(prior)
    assert not target.word(CLOCK + 0x51C)
    correct = sign(challenge())
    expect_transition(target, "uf2", lambda: submit(correct))
    assert target.word(CLOCK + 0x51C) == 0x57
    print("PASS 1000 quiet polls, authenticated USB entry into UF2, invalid, stale and replayed requests rejected")


def reset_test():
    for side in (0, 1):
        b = Bench()
        b.advance(10000)
        target = b.cpus[side]
        # Physical pins 5 on both halves are MO1/MO2, pins 3 are the
        # outermost thumb keys, BOOT only when both layers are held.
        b.cpus[1 - side].put(CLOCK + 0x438, 3)
        for half in b.cpus[:2]:
            half.contact(3, 5, True)
            b.advance(16000)
        target.contact(3, 3, True)
        b.advance(25000)
        target.put(CLOCK + 0x438, 1)
        b.advance(110000)  # attaching a cable cannot revive an old request
        assert all(not c.word(CLOCK + 0x51C) for c in b.cpus)
        target.contact(3, 3, False)
        b.advance(20000)
        target.contact(3, 3, True)
        expect_transition(target, "uf2", lambda: b.advance(25000))
        assert target.word(CLOCK + 0x51C) == 0x57
        assert all(c is target or not c.word(CLOCK + 0x51C) for c in b.cpus)
    print("PASS both BOOT bindings through matrix, authenticated ACK, VBUS, GPREGRET and SYSRESETREQ")

    def trap(cpu: Board):
        cpu.inject_trap = True
        cpu.execute(cpu.symbols["derp_trap"])

    for side, next_action in ((0, "tx"), (1, "sense"), (1, "uf2"), (2, "uf2"), (0, "plug"), (1, "pin")):
        b = Bench()
        b.advance(10000)
        cpu = b.cpus[side]
        if next_action == "uf2":
            cpu.put(CLOCK + 0x438, 1)
        expect_transition(cpu, "reset", lambda: trap(cpu))
        b.reboot(side)
        b.advance(10000)
        cpu = b.cpus[side]
        if side == 2:
            cpu.check_diagnostics(fault=0xff)
        if next_action == "uf2":
            expect_transition(cpu, "uf2", lambda: trap(cpu))
            continue
        if next_action in ("plug", "pin"):
            expect_transition(cpu, "reset", lambda: trap(cpu))
            if next_action == "plug":
                # VBUS became valid while the loader was running.
                cpu.put(CLOCK + 0x438, 1)
            b.reboot(side, reason=4 if next_action == "plug" else 1)
            b.advance(10000)
            assert b.cpus[side].gpio_enabled
            continue
        if next_action == "tx":
            cpu.contact(0, 1, True)
            for _ in range(120):
                b.advance(50)
                if cpu.state == 11:
                    break
            assert cpu.state == 11
        else:
            assert cpu.gpio_enabled
            cpu.contacts.add((0, 1))
            cpu.latch |= cpu.rows()
            assert cpu.latch
        expect_transition(cpu, "reset", lambda: trap(cpu))
        expect_transition(cpu, "off", lambda: b.reboot(side))
        # A manual reset recovers, even with SRAM and the held key retained.
        b.reboot(side, reason=1)
        b.advance(30000)
        assert b.cpus[side].state != 11 and b.cpus[side].contacts
        assert b.reports[-1][2] == keys(0, 20 if side == 0 else 19)
    print("PASS retained trap, repeated fault during DMA or GPIO SENSE, safe OFF, USB and Reset recovery")


def toggle_test():
    # Move either edge of a hold-tap across its 200 ms threshold in the
    # radio, without changing the duration of the physical contact.
    for tap in (True, False):
        b = Bench()
        b.advance(10000)
        left = b.cpus[0]
        start = len(b.reports)
        left.contact(3, 5, True)
        b.advance(24000)
        b.blackout = not tap
        left.contact(1, 0, True)
        b.advance(24000)
        b.blackout = False
        b.advance((180000 if tap else 212000) - 24000)
        b.blackout = tap
        left.contact(1, 0, False)
        b.advance(24000)
        b.blackout = False
        b.advance(62000)
        left.contact(3, 5, False)
        b.advance(64000)
        left.contact(1, 2, True)
        b.advance(64000)
        left.contact(1, 2, False)
        b.advance(64000)
        reports = [r[2] for r in b.reports[start:]]
        expected = [keys(8, 80), keys(8), EMPTY] if tap else [keys(0, 22), EMPTY]
        assert reports == expected, (tap, reports)
    print("PASS 24 ms dropouts during MO_TOG press and release produce S and one-shot Super + Left")


def missed_tap_test():
    # Match the user's symptom through real ARM scan, radio and HID code.
    for row, pin, usage in ((3, 4, 44), (0, 2, 26)):
        for hold in (18000, 62000):
            b = Bench()
            b.advance(10000)
            left = b.cpus[0]
            start = len(b.reports)
            left.contact(0, 1, True)
            b.advance(50000)
            b.blackout = True
            b.advance(5000)
            left.contact(0, 1, False)
            b.advance(33000)
            left.contact(row, pin, True)
            b.advance(12000)
            b.blackout = False
            b.advance(hold - 12000)
            left.contact(row, pin, False)
            b.advance(220000)
            expected = [keys(0, 20), EMPTY, keys(0, usage), EMPTY]
            assert [r[2] for r in b.reports[start:]] == expected
            assert left.gpio_enabled and not left.timer_on

        b = Bench()
        b.advance(10000)
        left = b.cpus[0]
        start = len(b.reports)
        b.blackout = True
        left.contact(row, pin, True)
        b.advance(62000)
        left.contact(row, pin, False)
        b.advance(23000)
        b.blackout = False
        b.advance(75000)
        assert [r[2] for r in b.reports[start:]] == [keys(0, usage), EMPTY]
        left.contact(0, 1, True)
        b.advance(55000)
        b.blackout = True
        left.contact(0, 1, False)
        b.advance(260000)
        assert left.gpio_enabled and not left.timer_on and b.reports[-1][2] == EMPTY
        b.blackout = False
        b.drop[0x10] = 1
        start = len(b.reports)
        left.contact(row, pin, True)
        b.advance(62000)
        left.contact(row, pin, False)
        b.advance(80000)
        assert not b.drop[0x10] and left.gpio_enabled and not left.timer_on
        assert [r[2] for r in b.reports[start:]] == [keys(0, usage), EMPTY]
    print("PASS Space and W through 50/85 ms outages and a dropped reconnect probe")


def telemetry_test():
    b = Bench(usbd=True)
    left, right, dongle = b.cpus
    usb = dongle.controller
    b.advance(10000)
    descriptor = usb.enumerate()
    assert bytes.fromhex("0600ff0906a10185060907150026ff007508953cb102c0") in descriptor
    usb.polls(5)

    def report():
        b.advance(270000)
        data = usb.control(0xA1, 1, 0x0306, 61)
        assert len(data) == 61 and data[:5] == bytes([6, 1, 0, 0, 0])
        return [struct.unpack_from("<5IH4BH", data, start) for start in (5, 33)]

    def tap(board):
        board.contact(0, 1, True)
        assert usb.polls(20)[-1] == b"\x01" + keys(0, 20 if board == left else 19)
        board.contact(0, 1, False)
        assert usb.polls(20)[-1] == b"\x01" + EMPTY
        assert not board.word(SAADC + 0x500) and board.gpio_enabled and not board.timer_on

    initial = report()
    assert all(r[0] == 0 and r[3] == r[4] == 0xffffffff and r[5] == r[8] == 0 and r[6] == 255 and r[7] == 8 and r[9] == 255 for r in initial), initial
    assert all(x.adc_count == 0 for x in b.cpus)
    right.put(CLOCK + 0x438, 1)
    right.adc_raw = 1580
    tap(left)
    tap(right)
    a, c = report()
    assert a[0] == c[0] == 2 and a[2] == c[2] == 0
    assert a[5:] == (3800, 8, 8, 2, 47, 1), a
    assert c[5:] == (4110, 8, 8, 3, 255, 1), c
    assert 0 < c[3] < c[4] < a[4] < 1000
    b.drop[0x13] = 2
    tap(right)
    d, e = report()
    assert d[0:3] == a[0:3] and d[6:8] == (8, 8) and e[0] == 4 and e[1] == c[1] + 2 and e[6:8] == (8, 8)
    assert e[4] > c[4] and left.adc_count == right.adc_count == 1
    right.put(CLOCK + 0x438, 0)
    tap(right)
    assert report()[1][8:10] == (2, 88) and right.adc_count == 2
    for index, event in enumerate(("start", "end", "stop", "empty")):
        left.adc_stall = event
        left.put(CLOCK + 0x438, (index + 1) % 2)
        tap(left)
        missing = report()[0]
        assert missing[5] == 0 and missing[9] == 255 and missing[4] == 0xffffffff
    assert left.adc_count == 5 and not dongle.adc_count
    print("PASS per-side Feature 6, VBUS, SAADC EasyDMA, power, retry isolation, timeout and sleep")


def power_test():
    for index, side, reply_pipe, usage in ((0, "left", 1, 20), (1, "right", 2, 19)):
        b = Bench()
        b.minimum_power[(side, 0)] = 8
        b.minimum_power[("dongle", reply_pipe)] = 8
        b.advance(10000)
        half = b.cpus[index]
        half.contact(0, 1, True)
        b.advance(30000)
        assert b.reports[-1][2] == keys(0, usage)
        assert set(b.tx_power) == {(side, 0, 8), ("dongle", reply_pipe, 8)}
        assert b.tx_power[(side, 0, 8)] >= 2 and b.tx_power[("dongle", reply_pipe, 8)] >= 2
        b.drop[0x12] = 2
        b.drop[0x13] = 2
        b.tx_power.clear()
        half.contact(0, 1, False)
        b.advance(120000)
        assert not b.drop[0x12] and not b.drop[0x13]
        assert b.reports[-1][2] == EMPTY
        assert set(b.tx_power) == {(side, 0, 8), ("dongle", reply_pipe, 8)}
        assert b.tx_power[(side, 0, 8)] >= 5 and b.tx_power[("dongle", reply_pipe, 8)] >= 3
        b.minimum_power.clear()
        b.advance(1300000)
        b.tx_power.clear()
        half.contact(0, 1, True)
        b.advance(30000)
        assert b.reports[-1][2] == keys(0, usage)
        half.contact(0, 1, False)
        b.advance(30000)
        assert b.reports[-1][2] == EMPTY
        assert set(b.tx_power) == {(side, 0, 8), ("dongle", reply_pipe, 8)}
        assert b.tx_power[(side, 0, 8)] >= 2 and b.tx_power[("dongle", reply_pipe, 8)] >= 2
        assert half.gpio_enabled and not half.timer_on
    print("PASS constant +8 dBm TXPOWER on initial send, retries and steady state for both halves and dongle")


def right_j_outage_test():
    # Regression for dropped key (right J, HID 13) when RF drops at
    # key-down on an active right-half session, then requires +8 dBm both ways.
    hold = 55000
    for outage in (50000, 135000, 180000, 310000):
        b = Bench()
        b.advance(10000)
        right = b.cpus[1]
        initial = len(b.reports)
        right.contact(0, 1, True)
        b.advance(30000)
        right.contact(0, 1, False)
        b.advance(30000)
        assert [r[2] for r in b.reports[initial:]] == [keys(0, 19), EMPTY]
        start = len(b.reports)
        b.minimum_power[("right", 0)] = 8
        b.minimum_power[("dongle", 2)] = 8
        b.blackout = True
        right.contact(1, 4, True)
        b.advance(min(outage, hold))
        b.blackout = outage > hold
        if outage < hold:
            b.advance(hold - outage)
        right.contact(1, 4, False)
        if outage > hold:
            b.advance(outage - hold)
        b.blackout = False
        b.advance(120000)
        assert [r[2] for r in b.reports[start:]] == [keys(0, 13), EMPTY], (outage, b.reports[start:])
        assert right.gpio_enabled and not right.timer_on
    print("PASS right J (HID 13, 55 ms) after active right P across 50/135/180/310 ms RF outages at +8 dBm")


def one_way_retune_test():
    # Simulate a deaf right receiver. Keep accepting both uplinks and
    # delivering replies to the left, including during channel recovery.
    b = Bench()
    b.advance(10000)
    left, right, dongle = b.cpus
    right.contact(0, 1, True)
    b.advance(30000)
    right.contact(0, 1, False)
    b.advance(30000)
    assert b.reports[-1][2] == EMPTY and dongle.word(RADIO + 0x508) == 8
    start = len(b.reports)
    b.minimum_power[("dongle", 2)] = 9
    right.contact(0, 1, True)
    b.advance(3000)
    left.contact(0, 1, True)
    b.advance(42000)
    assert b.reports[-1][2] == keys(0, 19, 20)
    b.minimum_power.clear()
    b.advance(60000)
    assert dongle.word(RADIO + 0x508) == right.word(RADIO + 0x508) == 42
    right.contact(0, 1, False)
    b.advance(15000)
    left.contact(0, 1, False)
    b.advance(90000)
    assert [r[2] for r in b.reports[start:]] == [keys(0, 19), keys(0, 19, 20), keys(0, 20), EMPTY]
    assert all(half.gpio_enabled and not half.timer_on for half in (left, right))
    print("PASS one-way right ACK loss during left traffic, retune and ordered releases")


def shifted_enter_test():
    for outage in (0, 250000, 1000000):
        for gap in (0, -5000, 10000):
            b = Bench()
            b.advance(10000)
            left, right, _ = b.cpus
            right.contact(3, 4, True)
            b.advance(200000)
            if outage:
                b.drop[0x11] = b.drop[0x13] = 10000
                b.advance(outage)
                b.drop[0x11] = b.drop[0x13] = 0
                b.advance(100000)
            first, second = (left, right) if gap >= 0 else (right, left)
            n = len(b.reports)
            first.contact(1, 4, True)
            b.advance(abs(gap))
            second.contact(1, 4, True)
            b.advance(60000)
            first.contact(1, 4, False)
            b.advance(12000)
            second.contact(1, 4, False)
            b.advance(15000)
            right.contact(3, 4, False)
            b.advance(140000)
            expected = ([keys(2)] if outage else []) + [keys(2, 40), keys(2), EMPTY]
            assert [r[2] for r in b.reports[n:]] == expected, (outage, gap, b.reports[n:])
    print("PASS Shift + F/J Enter both orders with and without ACK outage")


def held_recovery_test():
    # After an outage, P must not wait behind the held Shift's 384 ms
    # probe, even if the other half was still linked the entire time.
    for outage in (250000, 1000000):
        b = Bench()
        b.advance(10000)
        right = b.cpus[1]
        right.contact(3, 4, True)
        b.advance(200000)
        assert b.reports[-1][2] == keys(2)
        b.drop[0x11] = b.drop[0x13] = 10000
        b.advance(outage)
        assert b.reports[-1][2] == EMPTY
        b.drop[0x11] = b.drop[0x13] = 0
        b.advance(100000)
        start = len(b.reports)
        at = b.now
        right.contact(0, 1, True)
        b.advance(60000)
        right.contact(0, 1, False)
        b.advance(30000)
        right.contact(3, 4, False)
        b.advance(200000)
        reports = b.reports[start:]
        assert [r[2] for r in reports] == [keys(2), keys(2, 19), keys(2), EMPTY], reports
        assert reports[1][0] - at < 20000 and right.gpio_enabled and not right.timer_on
        print(f"PASS Shift+P after {outage // 1000} ms ACK outage in {reports[1][0] - at} us")


def timing_test():
    # Same column on opposite PCBs. A 2 ms physical gap used to produce
    # an accidental combo with the asymmetric debounce intervals.
    for column, codes in enumerate(((4, 51), (22, 15), (7, 14), (9, 13)), start=1):
        for side in (0, 1):
            b = Bench()
            b.advance(10000)
            first, second = b.cpus[side], b.cpus[1 - side]
            start = len(b.reports)
            first.contact(1, column, True)
            b.advance(35000)
            first.contact(1, column, False)
            b.advance(2000)
            second.contact(1, column, True)
            b.advance(32000)
            second.contact(1, column, False)
            b.advance(90000)
            reports = [r[2] for r in b.reports[start:]]
            expected = [keys(0, codes[side]), EMPTY, keys(0, codes[1 - side]), EMPTY]
            assert reports == expected, (side, column, reports)
    print("PASS all four combo pairs stay separate across a 2 ms gap in either direction")

    # Leave margin for the real firmware's 32.768 kHz clock and scan
    # intervals. Exact microsecond boundaries belong to the virtual HAL.
    for reverse in (False, True):
        for gap in (49000, 51000, 60000):
            b = Bench()
            b.advance(10000)
            a, z = (b.cpus[1], b.cpus[0]) if reverse else (b.cpus[0], b.cpus[1])
            # Only the second hand has an established session.
            z.contact(0, 3, True)
            b.advance(22000)
            z.contact(0, 3, False)
            b.advance(20000)
            start = len(b.reports)
            a.contact(1, 4, True)
            b.advance(gap)
            z.contact(1, 4, True)
            b.advance(32000)
            a.contact(1, 4, False)
            b.advance(31000)
            z.contact(1, 4, False)
            b.advance(35000)
            reports = [r[2] for r in b.reports[start:]]
            first, second = (13, 9) if reverse else (9, 13)
            expected = ([keys(0, 40), EMPTY] if gap < 50000 else
                        [keys(0, first), keys(0, first, second), keys(0, second), EMPTY])
            assert reports == expected, (reverse, gap, reports)

    for side in (0, 1):
        b = Bench()
        b.advance(10000)
        half = b.cpus[side]
        col, code = ((1, 20), (3, 12))[side]
        start = len(b.reports)
        half.contact(0, col, True)
        b.advance(70000)
        b.blackout = True
        b.advance(90000)
        b.blackout = False
        b.advance(240000)
        half.contact(0, col, False)
        b.advance(30000)
        assert [r[2] for r in b.reports[start:]] == [keys(0, code), EMPTY]
        assert half.gpio_enabled and not half.timer_on
    print("PASS asymmetric F/J at 49, 51 and 60 ms, unbroken hold across 90 ms RF blackout")


def suspend_race_test():
    b = Bench()
    left, _, dongle = b.cpus
    b.advance(10000)
    start = len(b.reports)
    dongle.suspend_on_ack = True
    left.contact(0, 1, True)
    b.advance(14000)
    left.contact(0, 1, False)
    b.advance(18000)
    assert dongle.suspended and len(dongle.wake_times) == 1, "missed wake on SUSPEND IRQ"
    assert len(b.reports) == start
    dongle.resume()
    b.advance(12000)
    assert [r[2] for r in b.reports[start:]] == [keys(0, 20), EMPTY]
    print("PASS press coinciding with SUSPEND IRQ before host permission callback")


def suspend_test():
    b = Bench()
    left, right, dongle = b.cpus
    b.advance(10000)
    dongle.suspend(False)
    b.advance(10000)
    assert dongle.state == 0
    assert not dongle.wake_times
    dongle.resume()
    b.advance(5000)
    assert dongle.state == 3
    for side, half, column, usage in [(0, left, 1, 20), (1, right, 3, 12)]:
        for i, phase in enumerate([3500, 0, 2600, 4200, 7300, 9000, 11800]):
            dongle.suspend(True)
            rx_before = dongle.rx_time()
            start = len(b.reports)
            b.advance(1_000_000 if not i else 37500)
            if not i:
                spent = dongle.rx_time() - rx_before
                assert 210_000 <= spent < 245_000, spent
            b.advance(phase)
            issued = len(dongle.wake_times)
            down = b.now
            half.contact(0, column, True)
            b.advance(11000)
            half.contact(0, column, False)
            b.advance(49000)
            assert len(dongle.wake_times) == issued + 1, (side, phase, dongle.wake_times)
            assert dongle.wake_times[-1] - down < 20000, (phase, dongle.wake_times[-1] - down)
            assert len(b.reports) == start
            dongle.resume()
            b.advance(12000)
            reports = [(rid, data) for _, rid, data in b.reports[start:]]
            assert reports == [(1, keys(0, usage)), (1, EMPTY)], (side, phase, reports)
    left.contact(2, 0, True)
    b.advance(12000)
    assert b.reports[-1][2] == keys(1)
    start = len(b.reports)
    dongle.suspend(True)
    b.advance(4500)
    right.contact(0, 3, True)
    b.advance(11000)
    right.contact(0, 3, False)
    b.advance(22000)
    assert len(b.reports) == start
    dongle.resume()
    b.advance(9000)
    assert [r[2] for r in b.reports[start:]] == [keys(1, 12), keys(1)]
    left.contact(2, 0, False)
    b.advance(12000)
    assert b.reports[-1][2] == EMPTY
    # A host may ignore a wake request. Never replay a tap long after it.
    dongle.suspend(True)
    left.contact(0, 1, True)
    b.advance(12000)
    left.contact(0, 1, False)
    b.advance(250000)
    start = len(b.reports)
    dongle.resume()
    b.advance(10000)
    assert [r[2] for r in b.reports[start:]] == [EMPTY, bytes(1)]
    print(f"PASS USB Suspend: idle RX {spent} us/s, 14 taps and Ctrl+I, no unauthorized wake or stale replay")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--profile", action="store_true")
    b = Bench(parser.parse_args().profile)
    exercise_usb(Bench(usbd=True))
    inherited_usb(Bench(usbd=True, lfclk=0))
    matrix_usb_test()
    dongle_boot_test()
    reset_test()
    cold_entropy_test()
    interference_test()
    collision_test()
    toggle_test()
    missed_tap_test()
    held_recovery_test()
    shifted_enter_test()
    power_test()
    right_j_outage_test()
    one_way_retune_test()
    telemetry_test()
    timing_test()
    suspend_race_test()
    suspend_test()
    b.advance(10000)
    left, right, dongle = b.cpus
    assert all(cpu.word(CLOCK + 0x400) == 0 for cpu in b.cpus)
    dongle.check_diagnostics()
    assert left.gpio_enabled and right.gpio_enabled and dongle.state == 3
    assert not left.timer_on and not right.timer_on
    assert dongle.nor_commands == []
    assert all(cpu.nor_commands == [0x9f, 0xb9] and cpu.out & CS for cpu in (left, right))
    print("PASS P25Q16H and GD25Q16 enter deep power-down, skip unknown ID and active QSPI")
    for cpu in b.cpus:
        assert cpu.rng_starts == 1 and not cpu.rng_running
        assert len(cpu.rng_bytes) == cpu.interrupts[13] == 24
    # A pending IRQ can arrive after VALRDY was cleared.
    left.irq(13)
    for half in (left, right):
        assert half.word(RTC + 0x340) == 2  # OVRFLW event, no tick
        assert not half.latch0 and not half.latch, "inherited DETECT masks the first matrix edge"
        assert half.word(P0 + 0x700 + 17 * 4) == 4  # preserve pull-down
        assert half.word(P0 + 0x524) == half.word(P1 + 0x524) == 1
    left.contact(0, 1, True)
    b.advance(16000)
    assert b.reports[-1][2] == keys(0, 20), (b.frames, b.reports)
    assert b.frames[0x10] == 2 and b.frames[0x11] == 1
    assert b.frames[0x12] == 1 and b.frames[0x13] == 1
    left.contact(0, 1, False)
    b.advance(16000)
    assert b.reports[-1][2] == EMPTY
    for cpu in (left, dongle):
        assert cpu.rng_starts == 2 and not cpu.rng_running and len(cpu.rng_bytes) == 24
    assert right.rng_starts == 1
    print("PASS one bias-corrected RNG run per refill, no stale bytes or idle sampling")
    print("PASS standalone start without SysTick wake, GPIO, IRQ, RTC, RADIO, session and Q down/up")
    assert all(cpu.word(0xE000ED88) & 0xf00000 == 0xf00000 for cpu in b.cpus)
    assert all(cpu.word(CLOCK + 0x578) == 1 for cpu in b.cpus)
    assert all(cpu.word(RTC + 0x508) == 0 and not cpu.word(SYST) for cpu in b.cpus)
    quiet = left.interrupts.copy()
    b.advance(100_000)
    assert quiet == left.interrupts and not left.timer_on
    assert left.word(CLOCK + 0x40C) == 0 and left.gpio_enabled
    notices = b.frames[0x15]
    states = b.frames[0x12]
    acks = b.frames[0x13]
    # A contact near the end of debounce can send an advisory. Neither
    # endpoint may treat it as a committed key or start retrying it.
    before = len(b.reports)
    left.contact(0, 1, True)
    b.advance(4850)
    left.contact(0, 1, False)
    b.advance(22000)
    assert b.frames[0x15] == notices + 1 and len(b.reports) == before
    assert b.frames[0x12] == states and b.frames[0x13] == acks
    assert left.gpio_enabled and not left.timer_on
    b.drop[0x15] = 1
    start = len(b.reports)
    left.contact(0, 1, True)
    b.advance(12000)
    assert b.frames[0x15] == notices + 2 and b.drop[0x15] == 0
    assert b.frames[0x12] == states + 1 and b.frames[0x13] == acks + 1
    assert b.reports[-1][2] == keys(0, 20)
    print("PASS no-ACK contact notice, unstable contact and dropped notice before Q")
    left.make_during_arm = (0, 2)
    left.contact(0, 1, False)
    b.advance(20000)
    assert left.make_during_arm is None
    left.contact(0, 2, False)
    b.advance(20000)
    assert [r[2] for r in b.reports[start:]] == [keys(0, 20), EMPTY, keys(0, 26), EMPTY]
    assert left.gpio_enabled and not left.timer_on
    print("PASS inherited SENSE and latch cleanup, input during GPIO sleep handoff")
    # A full lap looks like a few milliseconds in COUNTER alone. No
    # synthetic CPU wake is injected for the overflow event.
    old_hello = b.frames[0x10]
    left.put(RTC + 0x104, 1)
    left.contact(0, 1, True)
    b.advance(16000)
    assert left.word(RTC + 0x104) == 0 and b.frames[0x10] > old_hello
    assert b.reports[-1][2] == keys(0, 20)
    left.contact(0, 1, False)
    b.advance(16000)
    assert b.reports[-1][2] == EMPTY
    print("PASS RTC lap while asleep, input-triggered clock resynchronization")
    # Cross the 24-bit wrap without ticking through an idle half's day.
    left.rtc_epoch = b.now - 512_000_000 + 1500
    left.race_compare = True
    left.duplicate_irq = True
    left.contact(0, 2, True)
    b.advance(9000)
    assert b.reports[-1][2] == keys(0, 26) and not left.race_compare
    right.contact(0, 3, True)
    b.advance(11000)
    assert b.reports[-1][2] == keys(0, 26, 12)
    b.drop[0x13] = 1
    left.race_disabled = True
    n = len(b.reports)
    left.contact(0, 2, False)
    b.advance(20000)
    assert left.raced and left.gpio_enabled and not left.timer_on
    assert len(b.reports) == n + 1 and b.reports[-1][2] == keys(0, 12)
    right.contact(0, 3, False)
    b.advance(12000)
    assert b.reports[-1][2] == EMPTY
    print("PASS RTC wrap and N+1, both halves, delayed DISABLED, dropped ACK and duplicate IRQ")
    # Choc momentary 3 + MO_TOG(4), Shift and the Super+Left macro.
    start = len(b.reports)
    for row, col, down in [(3, 5, True), (1, 0, True), (1, 0, False), (3, 5, False)]:
        left.contact(row, col, down)
        b.advance(12000)
    right.contact(3, 4, True)
    b.advance(12000)
    left.contact(1, 2, True)
    b.advance(12000)
    left.contact(1, 2, False)
    b.advance(50000)
    right.contact(3, 4, False)
    b.advance(12000)
    assert [r[2] for r in b.reports[start:]] == [keys(2), keys(10, 80), keys(10), keys(2), EMPTY], b.reports[start:]
    print("PASS cross-half Shift + Super + Left, ordered key and modifier release")
    if b.profile:
        assert all(cpu.samples > 0 and not cpu.samples % 6 for cpu in (left, right))
        print("PASS six-column scans, settle instructions and sleep handoff")
    # Boot-mode transition, failed release receipt and lease expiration.
    dongle.boot_mode = dongle.sync = True
    dongle.poll()
    b.advance(3000)
    right.contact(3, 3, True)
    b.advance(12000)
    assert b.reports[-1][1:] == (0, bytes([8]) + bytes(7))
    b.blackout = True
    right.contact(3, 3, False)
    b.advance(230000)
    assert b.reports[-1][1:] == (0, bytes(8))
    assert right.gpio_enabled and not right.timer_on
    b.blackout = False
    b.reboot(2)
    b.advance(10000)
    left.contact(0, 1, True)
    b.advance(40000)
    assert b.reports[-1][2] == keys(0, 20), b.reports[-2:]
    b.reboot(0)
    b.advance(30000)
    assert b.reports[-1][2] == keys(0, 20)
    b.cpus[0].contact(0, 1, False)
    b.advance(20000)
    assert b.reports[-1][2] == EMPTY
    print("PASS boot protocol, total RF outage, lease, independent receiver and held-key sender reset")
    assert b.usb_before_reply == 0, "TinyUSB ran while a radio response was due"
    b.cpus[2].check_diagnostics()
    for cpu in b.cpus:
        used = max(cpu.stack_used(), b.max_stack[cpu.role])
        assert 0 < used < (TOP - STACK) // 2
        print(cpu.role, used, "bytes stack observed", b.irq_totals[cpu.role] + sum(cpu.interrupts.values()), "IRQs")
    if b.profile:
        for name, samples in (("RNG byte", b.rng_work), ("held contact RTC", b.scan_work)):
            ordered = sorted(samples)
            print(f"{name} through next sleep, Thumb instructions {min(samples)}"
                  f"..{max(samples)}, median {ordered[len(ordered) // 2]}")
        for kind, samples in sorted(b.work.items()):
            print(f"RX 0x{kind:02x} through next sleep, Thumb instructions {min(samples)}..{max(samples)}")


if __name__ == "__main__":
    main()
