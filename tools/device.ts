// Only the register groups we use from Nordic's pinned nRF52840 SVD.
// Flat registers, word arrays, the first element of a register cluster
// and single-level derived peripherals.
const groups: Record<string, string> = {
  CLOCK: "TASKS_HFCLKSTART TASKS_HFCLKSTOP TASKS_LFCLKSTART TASKS_LFCLKSTOP EVENTS_HFCLKSTARTED EVENTS_LFCLKSTARTED INTENSET INTENCLR HFCLKSTAT LFCLKSTAT LFCLKSRC",
  POWER: "TASKS_LOWPWR RESETREAS USBREGSTATUS SYSTEMOFF GPREGRET DCDCEN",
  P0: "OUTSET OUTCLR IN LATCH DETECTMODE PIN_CNF",
  P1: "OUTSET OUTCLR IN LATCH DETECTMODE PIN_CNF",
  GPIOTE: "EVENTS_PORT INTENSET INTENCLR",
  SAADC: "TASKS_START TASKS_SAMPLE TASKS_STOP EVENTS_STARTED EVENTS_END EVENTS_STOPPED INTENCLR ENABLE CH_PSELP CH_PSELN CH_CONFIG RESOLUTION OVERSAMPLE SAMPLERATE RESULT_PTR RESULT_MAXCNT RESULT_AMOUNT",
  RTC1: "TASKS_START TASKS_STOP TASKS_CLEAR EVENTS_COMPARE EVENTS_OVRFLW INTENSET INTENCLR EVTEN COUNTER PRESCALER CC",
  RNG: "TASKS_START TASKS_STOP EVENTS_VALRDY SHORTS INTENSET CONFIG VALUE",
  QSPI: "ENABLE",
  RADIO: "TASKS_TXEN TASKS_RXEN TASKS_DISABLE TASKS_RSSISTART TASKS_RSSISTOP EVENTS_END EVENTS_DISABLED EVENTS_RSSIEND SHORTS INTENSET INTENCLR CRCSTATUS PACKETPTR FREQUENCY TXPOWER MODE PCNF0 PCNF1 BASE0 BASE1 PREFIX0 TXADDRESS RXADDRESSES CRCCNF CRCPOLY CRCINIT RSSISAMPLE STATE MODECNF0 POWER",
};

function field(text: string, key: string): string {
  const match = new RegExp(`<${key}>([^<]+)</${key}>`).exec(text);
  if (!match) throw Error(`Missing SVD field ${key}`);
  return match[1];
}

export function deviceMap(svd: string): string {
  const blocks = new Map<string, { body: string; parent?: string }>();
  for (const [_, parent, body] of svd.matchAll(/<peripheral(?: derivedFrom="([^"]+)")?>([\s\S]*?)<\/peripheral>/g)) {
    blocks.set(field(body, "name"), { body, parent });
  }
  const lines = ["// From nRF52840.svd. Regenerate with bun tools/device.ts <svd>."];
  for (const [peripheral, names] of Object.entries(groups)) {
    const node = blocks.get(peripheral);
    if (!node) throw Error(`No peripheral ${peripheral}`);
    const base = Number(field(node.body, "baseAddress"));
    const body = node.parent ? blocks.get(node.parent)?.body : node.body;
    if (!body) throw Error(`Missing SVD parent for ${peripheral}`);
    const addresses = new Map<string, number>();
    function registers(source: string, origin: number, prefix = "") {
      for (const [_, register] of source.matchAll(/<register>([\s\S]*?)<\/register>/g)) {
        const name = prefix + field(register, "name").replace("[%s]", "");
        if (!names.split(" ").includes(name)) continue;
        if (addresses.has(name) || (register.includes("<dim>") && Number(field(register, "dimIncrement")) !== 4))
          throw Error(`Ambiguous SVD register ${peripheral}.${name}`);
        addresses.set(name, origin + Number(field(register, "addressOffset")));
      }
    }
    const flat = body.replace(/<cluster>([\s\S]*?)<\/cluster>/g, (_, cluster: string) => {
      const prefix = field(cluster, "name").replace("[%s]", "") + "_";
      if (names.split(" ").some(name => name.startsWith(prefix)))
        registers(cluster, base + Number(field(cluster, "addressOffset")), prefix);
      return "";
    });
    registers(flat, base);
    lines.push("");
    for (const name of names.split(" ")) {
      const addr = addresses.get(name);
      if (!addr || !Number.isSafeInteger(addr) || addr % 4) throw Error(`Invalid register ${peripheral}.${name}`);
      lines.push(`pub const ${peripheral}_${name}: usize = 0x${addr.toString(16)}usize;`);
    }
  }
  return lines.join("\n") + "\n";
}

if (import.meta.main) {
  if (Bun.argv.length !== 3) throw Error("expected path to nRF52840.svd");
  await Bun.write("board/nrf.derp", deviceMap(await Bun.file(Bun.argv[2]).text()));
}
