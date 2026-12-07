import assert from "node:assert/strict";
import test from "node:test";
import {
  parseBootloaderBanner,
  slChipFromProbe,
  SL_CHIP_UNKNOWN,
  gblFlashStartAddress,
  gblFlashMap,
  checkGblMatchesChip,
  resyncBootloaderMenu,
  BlResyncDeps,
  gblBaudrate,
  slImageBaudrate,
  slBaudCandidates,
  slProbePairs,
  enterSilabsBootloader,
} from "./sl-bootloader";

const hex = (s: string) => Uint8Array.from(s.trim().split(/\s+/).map((h) => parseInt(h, 16)));

// Raw bytes from xyzroe/XZG-MT#116 (SLZB-07MG24, bootloader only), split across several RX chunks.
const chunks = [
  "0d 0a 47 65 63 6b 6f 20 42 6f 6f 74 6c 6f 61 64 65 72 20 76 33 2e 30 32 2e 30 31 0d 0a 31 2e 20 75 70 6c 6f 61 64 20 67 62 6c 0d 0a 32 2e 20 72 75 6e 0d 0a 33 2e 20 65 62 6c 20 69 6e 66 6f 0d",
  "0a 42 4c 20 3e 20 00",
];

test("detects Gecko Bootloader banner from the issue #116 bytes", () => {
  const all = Uint8Array.from(chunks.flatMap((c) => Array.from(hex(c))));
  assert.equal(parseBootloaderBanner(all), "3.02.01");
});

test("banner without the BL > prompt is not reported yet", () => {
  assert.equal(parseBootloaderBanner(hex(chunks[0])), null);
});

test("ASH/EZSP traffic and noise are not a bootloader", () => {
  assert.equal(parseBootloaderBanner(hex("1a c1 02 0b 0a 52 7e")), null);
  assert.equal(parseBootloaderBanner("Router> "), null);
});

test("legacy 'Serial Bootloader' banner is accepted", () => {
  assert.equal(parseBootloaderBanner("\r\nEFR32 Serial Bootloader v1.10.0\r\n1. upload gbl\r\n2. run\r\n3. ebl info\r\nBL > "), "1.10.0");
});

test("bootloader-only result never claims a chip model", () => {
  assert.equal(slChipFromProbe({ bootloaderOnly: true, deviceModel: "EFR32MG21" }), SL_CHIP_UNKNOWN);
  assert.equal(slChipFromProbe({ deviceModel: "Acme Stick" }), "Acme Stick");
  assert.equal(slChipFromProbe({}), SL_CHIP_UNKNOWN);
});

// minimal GBL: header tag + one PROG_LZ4 tag whose body starts with the flash address
function gbl(addr: number, progTag = 0xfd0303fd): Uint8Array {
  const out = new Uint8Array(8 + 8 + 8 + 8);
  const v = new DataView(out.buffer);
  v.setUint32(0, 0x03a617eb, true);
  v.setUint32(4, 8, true);
  v.setUint32(16, progTag, true);
  v.setUint32(20, 8, true);
  v.setUint32(24, addr, true);
  return out;
}

test("GBL flash start address selects the memory map (MG21 0x4000, MG24 0x08006000)", () => {
  assert.equal(gblFlashStartAddress(gbl(0x4000)), 0x4000);
  assert.equal(gblFlashMap(gbl(0x4000)), "flash@0");
  assert.equal(gblFlashMap(gbl(0x08006000, 0xfe0101fe)), "flash@0x08000000");
  assert.equal(gblFlashMap(Uint8Array.of(1, 2, 3)), null);
  assert.equal(gblFlashMap(new Uint8Array(64)), null);
});

test("image for another chip family is refused, unknown chip only warns", () => {
  assert.throws(() => checkGblMatchesChip(gbl(0x08006000), "SONOFF ZBDongle-E"), /flash@0x08000000/);
  assert.throws(() => checkGblMatchesChip(gbl(0x4000), "EFR32MG24"), /flash@0/);
  assert.equal(checkGblMatchesChip(gbl(0x4000), "SONOFF ZBDongle-E"), null);
  assert.match(checkGblMatchesChip(gbl(0x4000), SL_CHIP_UNKNOWN) ?? "", /not detectable/);
  assert.equal(checkGblMatchesChip(new Uint8Array(32), SL_CHIP_UNKNOWN), null);
});

// --- resyncBootloaderMenu (the line state is fixed per board, see SlBoard and the mock chip tests in sl.spec.ts) ---

function fakeDeps(answerAt: number) {
  const st = { queries: 0 };
  const deps: BlResyncDeps = {
    query: async () => {
      if (++st.queries >= answerAt) return "3.02.01";
      throw new Error("Timeout waiting for bootloader version");
    },
    sleep: async () => {},
    log: () => {},
  };
  return { deps, st };
}

test("resync: menu answers at once -> one query", async () => {
  const { deps, st } = fakeDeps(1);
  assert.equal(await resyncBootloaderMenu(deps), "3.02.01");
  assert.equal(st.queries, 1);
});

test("resync: transient misses are retried", async () => {
  const { deps, st } = fakeDeps(3);
  assert.equal(await resyncBootloaderMenu(deps), "3.02.01");
  assert.equal(st.queries, 3);
});

test("resync: never answers -> throws the usual timeout after the requested attempts", async () => {
  const { deps, st } = fakeDeps(Infinity);
  await assert.rejects(resyncBootloaderMenu(deps, { attempts: 2, timeoutMs: 1000 }), /Timeout waiting for bootloader version/);
  assert.equal(st.queries, 2);
});

// --- application baud rate of an image ---

function gblWithMetadata(text: string): Uint8Array {
  const meta = new TextEncoder().encode(text);
  const out = new Uint8Array(16 + 8 + meta.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, 0x03a617eb, true);
  v.setUint32(4, 8, true);
  out.set([0xf6, 0x08, 0x08, 0xf6], 16);
  v.setUint32(20, meta.length, true);
  out.set(meta, 24);
  return out;
}

test("GBL metadata baud rate, then the file name, then nothing", () => {
  const gblFile = gblWithMetadata('{"baudrate": 460800, "fw_type": "zigbee_ncp", "fw_variant": "hw_flow"}');
  assert.equal(gblBaudrate(gblFile), 460800);
  assert.equal(slImageBaudrate(gblFile, "x_115200_y.gbl"), 460800);
  assert.equal(gblBaudrate(gblWithMetadata("not json")), null);
  assert.equal(gblBaudrate(gblWithMetadata('{"baudrate": 12}')), null);
  assert.equal(gblBaudrate(gblWithMetadata("null")), null);
  const name = "smlight_slzb07Mg24_zigbee_ncp_2026.6.2_9.1.2_460800_hw_flow.gbl";
  assert.equal(slImageBaudrate(gbl(0x4000), name), 460800);
  assert.equal(slImageBaudrate(gbl(0x4000), "ncp_202401_230400_x.gbl"), 230400);
  assert.equal(slImageBaudrate(gbl(0x4000), "ncp_202401_.gbl"), null);
  assert.deepEqual(slBaudCandidates(460800, 115200), [460800, 115200, 230400]);
});

test("probe pairs: universal-silabs-flasher list, selected rate first, only that rate on a remote bridge", () => {
  const show = (p: Array<[string, number]>) => p.map(([t, b]) => `${t}@${b}`).join(" ");
  assert.equal(
    show(slProbePairs("auto", null)),
    "ezsp@115200 ezsp@460800 spinel@460800 cpc@460800 cpc@115200 cpc@230400 router@115200",
  );
  assert.equal(
    show(slProbePairs("auto", 460800)),
    "ezsp@460800 spinel@460800 cpc@460800 ezsp@115200 cpc@115200 cpc@230400 router@115200 router@460800",
  );
  assert.equal(show(slProbePairs("ezsp", 57600, [115200, 230400])), "ezsp@57600 ezsp@115200 ezsp@460800 ezsp@230400");
  assert.equal(show(slProbePairs("auto", 115200, [460800], true)), "ezsp@115200 spinel@115200 cpc@115200 router@115200");
});

// --- enterSilabsBootloader ---

function entry(appBaud: number | null, pinWorks: number | null, pinModes = 2) {
  const st = { baud: 0, inBl: false, pins: 0, launched: [] as number[], restored: 0 };
  const run = () =>
    enterSilabsBootloader({
      setBaud: async (b) => void (st.baud = b),
      query: async () => {
        if (!st.inBl || st.baud !== 115200) throw new Error("Timeout waiting for bootloader version");
        return "1";
      },
      pinEntries: [0, 1].slice(0, pinModes).map((i) => async () => {
        st.pins++;
        if (i === pinWorks) st.inBl = true;
      }),
      restorePins: () => void st.restored++,
      ezspLaunch: async () => {
        st.launched.push(st.baud);
        if (st.baud !== appBaud) throw new Error("Timed out waiting for EZSP reset");
        st.inBl = true;
      },
      appBauds: [230400, 115200, 460800],
      log: () => {},
    });
  return { st, run };
}

test("bootloader entry: menu already up -> pins untouched", async () => {
  const { st, run } = entry(null, null);
  st.inBl = true;
  assert.deepEqual(await run(), { pinEntry: null });
  assert.equal(st.pins, 0);
});

test("bootloader entry: a working pin mode is kept", async () => {
  const { st, run } = entry(null, 1);
  assert.deepEqual(await run(), { pinEntry: 1 });
  assert.equal(st.restored, 0);
});

test("bootloader entry: EZSP command is tried at each application baud, pin settings restored on success", async () => {
  const { st, run } = entry(460800, null);
  assert.deepEqual(await run(), { pinEntry: null });
  assert.deepEqual(st.launched, [230400, 115200, 460800]);
  assert.equal(st.restored, 1);
  assert.equal(st.baud, 115200);
});

test("bootloader entry: without pin sequences (SLZB-07) the EZSP command is used right away", async () => {
  const { st, run } = entry(230400, null, 0);
  assert.deepEqual(await run(), { pinEntry: null });
  assert.equal(st.pins, 0);
  assert.deepEqual(st.launched, [230400]);
});

test("bootloader entry: total failure restores pins and the selected baud", async () => {
  const { st, run } = entry(null, null);
  await assert.rejects(run(), /Timeout waiting for bootloader version/);
  assert.equal(st.restored, 1);
  assert.equal(st.baud, 230400);
});

test("ZBT-2: bridge entry is tried first and a working one skips pin/EZSP entry", async () => {
  const st = { baud: 0, inBl: false, bridge: 0, pins: 0 };
  const r = await enterSilabsBootloader({
    setBaud: async (b) => void (st.baud = b),
    query: async () => {
      if (!st.inBl || st.baud !== 115200) throw new Error("Timeout waiting for bootloader version");
      return "1";
    },
    bridgeEntry: async () => {
      st.bridge++;
      if (st.bridge === 2) st.inBl = true; // first attempt silent, second works
    },
    pinEntries: [async () => void st.pins++],
    restorePins: () => {},
    appBauds: [460800, 115200],
    log: () => {},
  });
  assert.deepEqual(r, { pinEntry: null });
  assert.equal(st.bridge, 2);
  assert.equal(st.pins, 0);
});

test("ZBT-2: a silent bridge is retried 3 times, then the usual fallbacks run", async () => {
  const st = { bridge: 0, launched: 0, inBl: false, baud: 0 };
  const r = await enterSilabsBootloader({
    setBaud: async (b) => void (st.baud = b),
    query: async () => {
      if (!st.inBl || st.baud !== 115200) throw new Error("Timeout waiting for bootloader version");
      return "1";
    },
    bridgeEntry: async () => void st.bridge++,
    pinEntries: [],
    restorePins: () => {},
    ezspLaunch: async () => {
      st.launched++;
      st.inBl = true;
    },
    appBauds: [460800],
    log: () => {},
  });
  assert.deepEqual(r, { pinEntry: null });
  assert.equal(st.bridge, 3);
  assert.equal(st.launched, 1);
});
