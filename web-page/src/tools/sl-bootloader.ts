// DOM-free helpers for Silicon Labs bootloader-only devices (no application firmware flashed).

/** Shown instead of a guessed model when the chip family cannot be read (bootloader menu has no part number). */
export const SL_CHIP_UNKNOWN = "EFR32 (unknown)";

/** Model assumed for application-level probes that did not report a board string (legacy default). */
export const SL_CHIP_DEFAULT_APP = "EFR32MG21";

const BANNER_RE = /(?:Gecko|\w+\s*Serial)\s+Bootloader\s+v([0-9]+(?:\.[0-9]+)*)/i;
const PROMPT_RE = /(?:^|[\r\n])BL ?> ?/i;

/**
 * Looks for the Gecko Bootloader menu banner + `BL >` prompt in raw serial bytes.
 * The bootloader prints it on every reset when there is no valid application image,
 * which is the signature of a "bootloader only" device. Returns the bootloader version or null.
 */
export function parseBootloaderBanner(data: Uint8Array | string): string | null {
  const text = typeof data === "string" ? data : Array.from(data, (b) => String.fromCharCode(b)).join("");
  const m = text.match(BANNER_RE);
  if (!m || !PROMPT_RE.test(text)) return null;
  return m[1];
}

/** Chip model to show in the UI for a probe result. */
export function slChipFromProbe(result: { deviceModel?: string; bootloaderOnly?: boolean }): string {
  if (result.bootloaderOnly) return SL_CHIP_UNKNOWN;
  return result.deviceModel ?? SL_CHIP_DEFAULT_APP;
}

/**
 * Flash memory map family of an EFR32 Series 2 part. The Gecko Bootloader accepts any GBL and silently
 * discards writes outside the device's application area, so an image built for another family reports
 * "upload complete" while nothing is written (verified on EFR32MG21 with an MG24 image).
 */
export type SlFlashMap = "flash@0" | "flash@0x08000000";

const GBL_HEADER_TAG = 0x03a617eb;
// PROG, PROG_LZ4, PROG_LZMA: the first four body bytes are the flash start address
const GBL_PROG_TAGS = new Set([0xfe0101fe, 0xfd0303fd, 0xfd0505fd]);

/** Flash start address of the first program tag in a GBL, or null (not a GBL / encrypted / no program tag). */
export function gblFlashStartAddress(gbl: Uint8Array): number | null {
  if (gbl.length < 16) return null;
  const v = new DataView(gbl.buffer, gbl.byteOffset, gbl.byteLength);
  if (v.getUint32(0, true) !== GBL_HEADER_TAG) return null;
  let off = 0;
  while (off + 8 <= gbl.length) {
    const id = v.getUint32(off, true);
    const len = v.getUint32(off + 4, true);
    if (GBL_PROG_TAGS.has(id)) return len >= 4 && off + 12 <= gbl.length ? v.getUint32(off + 8, true) : null;
    if (len > gbl.length - off - 8) return null;
    off += 8 + len;
  }
  return null;
}

const GBL_METADATA_TAG = 0xf60808f6;
const GBL_END_TAG = 0xfc0404fc;
const SL_STANDARD_BAUDS = new Set([38400, 57600, 115200, 230400, 460800, 921600]);

/** Application baud rate from the GBL metadata tag (plain JSON, key "baudrate"), or null. */
export function gblBaudrate(gbl: Uint8Array): number | null {
  if (gbl.length < 16) return null;
  const v = new DataView(gbl.buffer, gbl.byteOffset, gbl.byteLength);
  if (v.getUint32(0, true) !== GBL_HEADER_TAG) return null;
  let off = 0;
  while (off + 8 <= gbl.length) {
    const id = v.getUint32(off, true);
    const len = v.getUint32(off + 4, true);
    if (id === GBL_END_TAG || len > gbl.length - off - 8) return null;
    if (id === GBL_METADATA_TAG) {
      try {
        const text = new TextDecoder().decode(gbl.subarray(off + 8, off + 8 + len));
        const baud: unknown = JSON.parse(text.replace(/\0+$/, ""))?.baudrate;
        return typeof baud === "number" && SL_STANDARD_BAUDS.has(baud) ? baud : null;
      } catch {
        return null; // metadata is free-form, not necessarily JSON
      }
    }
    off += 8 + len;
  }
  return null;
}

/** Application baud rate of an image: GBL metadata, else the file name (`..._460800_hw_flow.gbl`), else null. */
export function slImageBaudrate(gbl: Uint8Array, fileName: string): number | null {
  const fromGbl = gblBaudrate(gbl);
  if (fromGbl) return fromGbl;
  for (const m of fileName.matchAll(/_(\d{5,6})(?=_)/g)) {
    if (SL_STANDARD_BAUDS.has(Number(m[1]))) return Number(m[1]);
  }
  return null;
}

/** Preferred rates first, then the usual application rates, without duplicates. */
export function slBaudCandidates(...preferred: number[]): number[] {
  return Array.from(new Set([...preferred, 115200, 460800, 230400]));
}

export function gblFlashMap(gbl: Uint8Array): SlFlashMap | null {
  const addr = gblFlashStartAddress(gbl);
  if (addr === null) return null;
  return addr >= 0x08000000 ? "flash@0x08000000" : "flash@0";
}

/** Flash map for a chip/board name when it is certain (xG21 starts at 0, xG24 at 0x08000000); null otherwise. */
export function slFlashMapForChip(chip: string): SlFlashMap | null {
  const c = chip.toUpperCase();
  if (/EFR32[A-Z]G21|ZBDONGLE-E\b|DONGLE-LMG21|ZB-GW04|SM-011/.test(c)) return "flash@0";
  if (/EFR32[A-Z]G24|ZBDONGLE-M\b|ZBDONGLE-PMG24|DONGLE-PMG24|SLZB-07MG24/.test(c)) return "flash@0x08000000";
  return null;
}

/** Throws when a GBL is built for a different memory map than the (known) chip; returns a warning when unknown. */
export function checkGblMatchesChip(gbl: Uint8Array, chip: string): string | null {
  const img = gblFlashMap(gbl);
  if (!img) return null;
  const dev = slFlashMapForChip(chip);
  if (dev && dev !== img) {
    throw new Error(
      `This image is built for an EFR32 with ${img} but the connected chip (${chip}) uses ${dev}. ` +
        `The bootloader would accept it and write nothing. Choose firmware for your exact chip.`,
    );
  }
  if (!dev) {
    return `Chip family not detectable here; the image uses ${img}. If the device stays in the bootloader afterwards, the image is for a different EFR32 series.`;
  }
  return null;
}

export interface BlResyncDeps {
  /** Sends "\n3\n" and resolves with the bootloader version once the menu answers, rejects on timeout. */
  query: (timeoutMs: number) => Promise<string>;
  /** Asserts RTS only (DTR released). Omit when the control lines are not driven directly (remote pin mode). */
  holdRts?: () => Promise<void>;
  /** Back to the idle line state used by the reset/entry sequences. */
  releaseLines?: () => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  log: (msg: string) => void;
}

/**
 * Makes sure the Gecko Bootloader menu answers before an upload. A single short query is not enough:
 * boards with a USB bridge that uses RTS as hardware-flow CTS (SLZB-07MG24, xyzroe/XZG-MT#116) stay silent while
 * RTS is released, which every reset/entry sequence ends with. So after a miss we retry, assert RTS once and retry
 * again; lines are released again when the menu never shows. Throws "Timeout waiting for bootloader version".
 */
export async function resyncBootloaderMenu(
  deps: BlResyncDeps,
  opts: { attempts?: number; timeoutMs?: number } = {},
): Promise<string> {
  const attempts = Math.max(1, opts.attempts ?? 3);
  const timeoutMs = opts.timeoutMs ?? 1500;
  let rtsHeld = false;
  for (let i = 0; i < attempts; i++) {
    // Second attempt: no answer in the idle line state -> try with RTS asserted (flow-control CTS)
    if (i === 1 && deps.holdRts) {
      deps.log("Bootloader menu silent, retrying with RTS asserted");
      await deps.holdRts();
      rtsHeld = true;
      await deps.sleep(200);
    } else if (i === 2 && rtsHeld && deps.releaseLines) {
      await deps.releaseLines();
      rtsHeld = false;
      await deps.sleep(200);
    }
    try {
      return await deps.query(timeoutMs);
    } catch {
      // try the next variant
    }
  }
  if (rtsHeld && deps.releaseLines) await deps.releaseLines();
  throw new Error("Timeout waiting for bootloader version");
}

export interface SlEntryDeps {
  setBaud: (baud: number) => Promise<void>;
  /** Looks for the bootloader menu at the current baud rate, rejects when it does not answer. */
  query: () => Promise<string>;
  /** Pin sequences to try in order. */
  pinEntries: Array<() => Promise<void>>;
  /** Restores the invert/gate settings changed by pinEntries. */
  restorePins: () => void;
  /** Sends EZSP launchStandaloneBootloader at the current baud rate. Omit when RTS is not driven directly. */
  ezspLaunch?: () => Promise<void>;
  /** Lines back to idle after a failed EZSP entry. */
  ezspAbort?: () => Promise<void>;
  /** Application baud rates for ezspLaunch, the selected one first. */
  appBauds: number[];
  log: (msg: string) => void;
}

/**
 * Brings the chip to the Gecko Bootloader menu: already there -> pin sequences -> EZSP command at each application
 * baud rate. Leaves the port at 115200 on success and at the selected baud rate on failure. The invert/gate settings
 * survive only when a pin sequence worked with them. Returns the index of that sequence, or null.
 */
export async function enterSilabsBootloader(deps: SlEntryDeps): Promise<{ pinEntry: number | null }> {
  const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
  const menuAnswers = () =>
    deps.query().then(
      () => true,
      () => false,
    );

  await deps.setBaud(115200);
  if (await menuAnswers()) {
    deps.log("Bootloader menu already answering, skipping entry");
    return { pinEntry: null };
  }
  for (let i = 0; i < deps.pinEntries.length; i++) {
    try {
      await deps.pinEntries[i]();
    } catch (e) {
      deps.log(`Pin bootloader entry failed: ${errorText(e)}`);
      continue;
    }
    if (await menuAnswers()) return { pinEntry: i };
    deps.log(`Bootloader menu silent after pin entry ${i + 1}/${deps.pinEntries.length}`);
  }
  deps.restorePins();

  if (deps.ezspLaunch) {
    for (const baud of deps.appBauds) {
      deps.log(`Trying EZSP launchStandaloneBootloader at ${baud} baud`);
      try {
        await deps.setBaud(baud);
        await deps.ezspLaunch();
        await deps.setBaud(115200);
        await deps.query();
        return { pinEntry: null };
      } catch (e) {
        deps.log(`EZSP bootloader entry at ${baud} failed: ${errorText(e)}`);
      }
    }
    await deps.ezspAbort?.();
  }
  await deps.setBaud(deps.appBauds[0]);
  throw new Error("Timeout waiting for bootloader version");
}
