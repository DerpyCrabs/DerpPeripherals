"""nRF52840 USBD model for the ELF test. Never accesses a host USB device.

Only the registers used by our full-speed control and HID IN endpoints are
modeled. IRQ and DMA completions run at WFI boundaries. Times are stimulus
ordering, not measurements of USB, the PHY, or CPU performance.
"""
from __future__ import annotations

import struct
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from emulate import Bench, Board

USBD = 0x40027000
POWER = 0x40000000
USBREGSTATUS = POWER + 0x438
IRQ = 39
INTEN, CAUSE, DATASTATUS = 0x300, 0x400, 0x46C
ENABLE, PULLUP, DPDM, EPINEN, EPOUTEN, LOWPOWER = 0x500, 0x504, 0x508, 0x510, 0x514, 0x52C
RESET, ENDIN, DONE, ENDOUT, SOF, EVENT, SETUP, DATA = 0, 2, 10, 12, 21, 22, 23, 24
SUSPEND, RESUME, WUALLOWED, READY = 1 << 8, 1 << 9, 1 << 10, 1 << 11
ERRATA_171 = 0x4006EC14


class Controller:
    def __init__(self, cpu: Board):
        self.cpu = cpu
        self.bus = cpu.bench
        self.pending = False
        self.dma = False
        self.ready = False
        self.incoming: dict[int, bytes] = {}
        self.outgoing = b""
        self.status = self.stall = self.receive = False
        self.wakes: list[int] = []
        self.transfers = 0
        self.toggle = 0
        self.disarmed = 0
        # Synthetic chip revision to exercise the Nordic 171 workaround.
        cpu.put(0x10000130, 8)
        cpu.put(0x10000134, 3)
        cpu.put(0x10000060, 0x543210FE)
        cpu.put(0x10000064, 0x89ABCDEF)
        cpu.put(USBREGSTATUS, 3)  # VBUS present before reset

    def get(self, offset: int) -> int:
        return self.cpu.word(USBD + offset)

    def put(self, offset: int, value: int):
        self.cpu.put(USBD + offset, value)

    def request_irq(self):
        if self.pending:
            return
        self.pending = True

        def deliver():
            if self.pending and self.cpu.active:
                self.pending = False
                self.cpu.irq(IRQ)

        self.bus.schedule(0, deliver)

    def event(self, bit: int):
        self.put(0x100 + 4 * bit, 1)
        if self.get(INTEN) & (1 << bit):
            self.request_irq()

    def cause(self, value: int):
        self.put(CAUSE, self.get(CAUSE) | value)
        self.event(EVENT)

    def resume(self):
        self.put(LOWPOWER, 0)  # Host-initiated wake returns to normal power
        self.cause(RESUME)
        self.bus.advance(100)
        self.event(SOF)

    def power(self, status: int, elapsed: int):
        assert self.cpu.word(POWER + 0x304) & 0x380 == 0x380
        self.cpu.put(USBREGSTATUS, status)
        self.cpu.put(POWER + {0: 0x120, 1: 0x11C, 3: 0x124}[status], 1)
        self.cpu.irq(0)
        self.bus.advance(elapsed)

    def start_dma(self, ep: int, outgoing: bool):
        assert self.get(ENABLE) and not self.dma, "overlapping USBD EasyDMA"
        assert self.get(EPOUTEN if outgoing else EPINEN) & (1 << ep)
        self.dma = True
        self.transfers += 1
        base = (0x700 if outgoing else 0x600) + 0x14 * ep
        ptr, count = self.get(base), self.get(base + 4)
        assert count <= 64 and (not count or 0x20008000 <= ptr < ptr + count <= 0x20040000)
        data = self.outgoing if outgoing else bytes(self.cpu.uc.mem_read(ptr, count))
        assert len(data) == count

        def finish():
            self.dma = False
            if outgoing:
                self.cpu.uc.mem_write(ptr, data)
            else:
                assert bytes(self.cpu.uc.mem_read(ptr, count)) == data
                assert ep not in self.incoming, "unacknowledged IN packet overwritten"
                self.incoming[ep] = data
            self.put(base + 8, count)
            # End of DMA precedes the host transaction on IN endpoints.
            self.event((ENDOUT if outgoing else ENDIN) + ep)

        self.bus.schedule(4, finish)

    def write(self, addr: int, value: int) -> bool:
        if addr in (0xE000E204, 0xE000E284) and value & (1 << (IRQ - 32)):
            if addr == 0xE000E204:
                self.request_irq()  # DCD defers DMA dispatch to the USB IRQ
            else:
                self.pending = False
            return True
        off = addr - USBD
        if not 0 <= off < 4096:
            return False
        if off in (INTEN + 4, INTEN + 8):
            enabled = self.get(INTEN)
            self.put(INTEN, enabled | value if off == INTEN + 4 else enabled & ~value)
        elif off in (CAUSE, DATASTATUS):
            self.put(off, self.get(off) & ~value)
        elif off == ENABLE:
            self.put(ENABLE, value)
            self.ready = False
            if value:
                def startup():
                    if self.get(ENABLE):
                        self.ready = True
                        self.cause(READY)
                self.bus.schedule(100, startup)
            else:
                self.incoming.clear()
        elif off == PULLUP:
            if value:
                assert self.ready and self.cpu.word(POWER + 0x40C) == 0x10001
                assert self.cpu.word(USBREGSTATUS) == 3 and not self.cpu.word(ERRATA_171)
            self.put(off, value)
        elif off == LOWPOWER:
            if self.get(LOWPOWER) and not value:
                assert self.cpu.word(ERRATA_171) == 0xC0
                self.bus.schedule(100, lambda: self.cause(WUALLOWED))
            self.put(off, value)
        elif off in (4, 8, 0x28) and value:
            self.start_dma(1 if off == 8 else 0, off == 0x28)
        elif off == 0x4C and value:
            assert not self.dma
            self.receive = True
        elif off == 0x50 and value:
            assert not self.dma
            self.status = True
        elif off == 0x54 and value:
            self.stall = True
        elif off == 0x58 and value:
            assert self.get(DPDM) == 1 and self.cpu.word(ERRATA_171) == 0
            self.wakes.append(self.bus.now)
        elif off == 0x804 and self.get(0x800) == 0x7B6 and value & 2:
            assert not self.dma, "disarm while USBD owns the buffer"
            self.incoming.pop(1, None)
            self.disarmed += 1
        elif off == 0x50C and value & 0xFF == 0x81 and value >> 8:
            self.toggle = {1: 0, 2: 1}[value >> 8]
        else:
            self.put(off, value)
        return True

    def read_in(self, ep: int) -> bytes:
        data = self.incoming.pop(ep)
        if ep:
            self.toggle ^= 1
            self.put(DATASTATUS, self.get(DATASTATUS) | (1 << ep))
        self.event(DATA if ep else DONE)
        return data

    def control(self, kind: int, request: int, value: int, length: int, index=0, data=b"", stall=False) -> bytes:
        assert self.get(PULLUP) and 0 not in self.incoming
        setup = struct.pack("<BBHHH", kind, request, value, index, length)
        for i, byte in enumerate(setup):
            self.put(0x480 + 4 * i, byte)
        self.status = self.stall = self.receive = False
        self.event(SETUP)
        result = b""
        if kind == 0 and request == 5:
            # SET_ADDRESS is handled by the nRF USB peripheral.
            self.put(0x470, value)
            self.bus.advance(50)
            return result
        for _ in range(24):
            self.bus.advance(50)
            if self.status or self.stall:
                assert self.stall == stall and self.stall != self.status, (kind, request, value)
                return result
            if 0 in self.incoming:
                assert kind & 128
                result += self.read_in(0)
                assert len(result) <= length
            if self.receive:
                assert not kind & 128 and length == len(data) <= 64
                self.receive = False
                self.outgoing = data
                self.put(0x4A0, length)
                self.event(DONE)
        raise AssertionError(f"no status stage for USB request {setup.hex()}")

    def polls(self, ms: int) -> list[bytes]:
        reports = []
        for _ in range(ms):
            self.bus.advance(1000)
            if 1 in self.incoming:
                reports.append(self.read_in(1))
                self.bus.advance(0)
        return reports

    def enumerate(self):
        assert self.get(PULLUP) and self.get(ENABLE)
        self.incoming.clear()
        self.put(0x470, 0)
        self.event(RESET)
        self.bus.advance(100)
        assert self.get(EPINEN) == self.get(EPOUTEN) == 1
        head = self.control(0x80, 6, 0x100, 8)
        assert len(head) == 8 and head[:2] == b"\x12\x01" and head[7] == 64
        self.control(0, 5, 11, 0)
        dev = self.control(0x80, 6, 0x100, 18)
        assert dev[:8] == head and len(dev) == 18
        assert struct.unpack_from("<HH", dev, 8) == (0x1209, 0x0001)
        serial = self.control(0x80, 6, 0x300 | dev[16], 255, 0x409)
        assert serial[2:].decode("utf-16-le") == "89ABCDEF543210FE"
        config = self.control(0x80, 6, 0x200, 9)
        assert len(config) == 9 and config[7] & 0x20
        total = int.from_bytes(config[2:4], "little")
        desc = self.control(0x80, 6, 0x200, total)
        assert len(desc) == total and desc[:9] == config
        assert desc[-7:] == b"\x07\x05\x81\x03\x40\x00\x01"
        self.control(0, 9, 1, 0)
        assert self.get(EPINEN) == 3
        size = int.from_bytes(desc[-9:-7], "little")
        hid = self.control(0x81, 6, 0x2200, size)
        assert len(hid) == size > 64 and hid.startswith(b"\x05\x01\x09\x06")
        return hid


def inherited_usb(b: Bench):
    # Firmware is waiting for LFCLK. Exercise a handoff without the usual
    # loader detach, with USB still connected but no USBRESET interrupt.
    usb = b.cpus[2].controller
    usb.put(ENABLE, 1)
    usb.put(PULLUP, 1)
    usb.put(INTEN, 0)
    b.advance(10000)
    assert usb.ready and usb.get(INTEN) & (1 << RESET)
    usb.enumerate()
    assert usb.polls(5) == [b"\x01" + bytes(15), b"\x02\x00"]
    print("PASS detach and re-enumerate an inherited active USBD controller")


def exercise_usb(b: Bench):
    left, right, dongle = b.cpus
    usb = dongle.controller
    b.advance(10000)
    hid = usb.enumerate()
    empty, silence = b"\x01" + bytes(15), b"\x02\x00"
    q = b"\x01\x00\x00\x00\x10" + bytes(11)
    # A boot host selects its protocol before the first interrupt IN poll.
    # The unacknowledged NKRO packet must never appear in the boot stream.
    assert usb.incoming[1] == empty
    usb.control(0x21, 11, 0, 0)
    assert usb.polls(4) == [bytes(8)]
    left.contact(0, 1, True)
    b.advance(14000)
    assert usb.incoming[1] == b"\x00\x00\x14" + bytes(5) and usb.toggle == 1
    usb.control(0x21, 11, 1, 0)
    assert usb.toggle == 1 and usb.disarmed == 2
    assert usb.polls(5) == [empty, silence, q]
    left.contact(0, 1, False)
    assert usb.polls(15) == [empty]
    # Switch during EasyDMA for the second sync packet.
    assert usb.enumerate() == hid
    assert usb.read_in(1) == empty
    b.advance(0)
    assert usb.dma
    usb.control(0x21, 11, 0, 0)
    assert usb.disarmed == 3 and usb.polls(4) == [bytes(8)]
    usb.control(0x21, 11, 1, 0)
    assert usb.polls(4) == [empty, silence]
    print("PASS SET_PROTOCOL before first poll, during EP1 DMA and with boot Q pending, DATA1 preserved")
    usb.control(0x21, 9, 0x0201, 2, data=b"\x01\x12")  # SET_REPORT, LEDs
    assert usb.control(0xA1, 1, 0x0201, 2) == b"\x01\x12"
    stats = usb.control(0xA1, 1, 0x0303, 37)
    assert len(stats) == 37 and stats[:2] == b"\x03\x02"
    assert int.from_bytes(stats[33:], "little") == dongle.reason
    stack = usb.control(0xA1, 1, 0x0304, 5)
    assert len(stack) == 5 and stack[0] == 4
    assert int.from_bytes(stack[1:], "little") == dongle.stack_used()
    usb.control(0xA1, 1, 0x0305, 5, stall=True)
    assert usb.control(0xA1, 3, 0, 1) == b"\x01"
    print("PASS ARM USBD enumeration, multi-packet HID descriptor, EP0 OUT/IN, features and stall recovery")

    left.contact(0, 1, True)
    assert usb.polls(20) == [q]
    assert usb.control(0xA1, 1, 0x0101, 16) == q
    usb.control(0x21, 11, 1, 0)  # Host reasserts the already active protocol.
    assert not usb.polls(4), "duplicate Report request released a held Q"
    usb.control(0x21, 11, 0, 0)  # SET_PROTOCOL Boot while Q is held
    assert usb.polls(4) == [bytes(8), b"\x00\x00\x14" + bytes(5)]
    usb.control(0x21, 11, 0, 0)
    assert not usb.polls(4), "duplicate Boot request released a held Q"
    left.contact(0, 1, False)
    assert usb.polls(15) == [bytes(8)]
    usb.control(0x21, 11, 1, 0)
    assert usb.polls(4) == [empty, silence]
    left.contact(3, 5, True)  # MO1 and Play/Pause
    assert not usb.polls(10)
    left.contact(2, 3, True)
    assert usb.polls(15) == [b"\x02\x04"]
    left.contact(2, 3, False)
    left.contact(3, 5, False)
    assert usb.polls(15) == [silence]
    print("PASS matrix to USBD EP1 through real ARM IRQ 39, report/boot transitions and media")

    usb.cause(SUSPEND)
    b.advance(12000)
    assert usb.get(LOWPOWER) == 1 and not usb.wakes and not dongle.state
    usb.resume()
    assert usb.polls(4) == [empty, silence]
    usb.control(0, 3, 1, 0)  # host arms DEVICE_REMOTE_WAKEUP
    usb.cause(SUSPEND)
    start = b.now
    b.advance(100)
    assert usb.get(LOWPOWER) == 1
    left.contact(0, 1, True)
    b.advance(11000)
    left.contact(0, 1, False)
    b.advance(18000)
    assert len(usb.wakes) == 1 and 5000 <= usb.wakes[0] - start < 20000
    assert not usb.get(LOWPOWER) and not usb.incoming
    usb.resume()
    assert usb.polls(8) == [q, empty]
    print("PASS ARM USBD Suspend, wake permission, anomaly 171, DPDMDRIVE and retained short tap")

    # Unplug with a pending EP1 packet and an active radio, then delay the
    # USB regulator independently of the USBD READY and HFCLKSTARTED events.
    left.contact(0, 1, True)
    b.advance(15000)
    assert dongle.state == 3 and usb.incoming[1] == q
    usb.power(0, 1000)
    assert not usb.get(PULLUP) and not usb.get(ENABLE)
    usb.power(1, 800)
    assert not usb.get(PULLUP)
    usb.power(3, 2000)
    assert usb.enumerate() == hid
    assert usb.polls(6) == [empty, silence, q]
    left.contact(0, 1, False)
    assert usb.polls(12) == [empty]
    print("PASS ARM power events, radio stop before HFXO release, VBUS return and held-key sync")

    # Leave a complete tap queued behind an unpolled report, as on startup.
    usb.enumerate()
    left.contact(0, 1, True)
    b.advance(15000)
    left.contact(0, 1, False)
    b.advance(15000)
    usb.control(0x21, 11, 1, 0)
    assert usb.polls(8) == [empty, silence, q, empty]
    print("PASS redundant SET_PROTOCOL preserves held keys and a queued startup tap")
