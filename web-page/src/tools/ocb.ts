// zigpy/open-coordinator-backup (OCB, version 1) support: validation and conversion between OCB and the
// XZG-MT native dumps (TI Z-Stack NvramBundle, Silabs "xzg-mt-silabs-nvm3").
//
// Pure module: no DOM, no device I/O, never logs key material. Callers show `warnings` to the user.
//
// References (semantics followed here, read 2026-12-29):
//  - OCB schema:  https://github.com/zigpy/open-coordinator-backup (schema.json)
//  - herdsman:    src/models/backup-storage-unified.ts, src/utils/backup.ts            (OCB <-> internal)
//                 src/adapter/z-stack/adapter/adapter-backup.ts                        (Z-Stack backup/restore)
//                 src/adapter/z-stack/structs/entries/*.ts, structs/struct.ts         (NV struct layouts, alignment)
//                 src/adapter/z-stack/constants/common.ts                             (NV item ids)
//                 src/adapter/ember/adapter/emberAdapter.ts (backup(), formNetwork()) (EmberZNet semantics)
//                 src/adapter/ember/adapter/tokensManager.ts                          (NVM3 token keys, key offsets)
//  - zigpy-znp:   zigpy_znp/znp/security.py (TCLK seed key derivation), zigpy_znp/types/nvids.py
//  - Gecko SDK:   protocol/zigbee/stack/config/token-stack.h (token struct layouts) - UNVERIFIED here, see notes

export const OCB_FORMAT = "zigpy/open-coordinator-backup";
export const OCB_VERSION = 1;

// zigbee-herdsman adapter-backup.ts restoreBackup(): `frameCounter + 2500` for the NWK key and every TX link key counter
export const FRAME_COUNTER_MARGIN = 2500;
// emberAdapter.ts: "can't let frame counter wrap to zero", warns above this
export const FRAME_COUNTER_WARN = 0xfeeeeeee;
// herdsman backup(): Z3 security level
export const SECURITY_LEVEL_Z3 = 5;

export type OcbLinkKey = { key: string; rx_counter: number; tx_counter: number };
export type OcbDevice = {
  nwk_address: string | null;
  ieee_address: string;
  is_child: boolean;
  link_key?: OcbLinkKey;
};
export type OcbBackup = {
  metadata: {
    format: typeof OCB_FORMAT;
    version: 1;
    source: string;
    internal: { date?: string; znpVersion?: number; ezspVersion?: number; [key: string]: unknown };
  };
  stack_specific?: {
    zstack?: { tclk_seed?: string };
    ezsp?: { hashed_tclk?: string };
    [key: string]: unknown;
  };
  coordinator_ieee: string;
  pan_id: string;
  extended_pan_id: string;
  security_level: number;
  nwk_update_id: number;
  channel: number;
  channel_mask: number[];
  network_key: { key: string; sequence_number: number; frame_counter: number };
  devices: OcbDevice[];
};

export type ConversionResult<T> = { result: T; warnings: string[] };

// ---------------------------------------------------------------- hex helpers

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/[\s:]/g, "");
  if (clean.length % 2 !== 0 || /[^0-9a-f]/i.test(clean)) throw new Error("Invalid hex string");
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.substr(i * 2, 2), 16);
  return out;
}

export function bytesToHex(data: ArrayLike<number>): string {
  let s = "";
  for (let i = 0; i < data.length; i++) s += (data[i] & 0xff).toString(16).padStart(2, "0");
  return s;
}

const reversed = (data: Uint8Array) => Uint8Array.from(data).reverse();
const allBytes = (data: Uint8Array, value: number) => data.length > 0 && data.every((b) => b === value);
const eqBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);

function u16(buf: Uint8Array, o: number) {
  return buf[o] | (buf[o + 1] << 8);
}
function u32(buf: Uint8Array, o: number) {
  return (buf[o] | (buf[o + 1] << 8) | (buf[o + 2] << 16) | (buf[o + 3] << 24)) >>> 0;
}
function setU16(buf: Uint8Array, o: number, v: number) {
  buf[o] = v & 0xff;
  buf[o + 1] = (v >>> 8) & 0xff;
}
function setU32(buf: Uint8Array, o: number, v: number) {
  buf[o] = v & 0xff;
  buf[o + 1] = (v >>> 8) & 0xff;
  buf[o + 2] = (v >>> 16) & 0xff;
  buf[o + 3] = (v >>> 24) & 0xff;
}

export function channelsFromMask(mask: number): number[] {
  const out: number[] = [];
  for (let ch = 11; ch <= 26; ch++) if (mask & (1 << ch)) out.push(ch);
  return out;
}
export function maskFromChannels(channels: number[]): number {
  return channels.reduce((m, ch) => (ch >= 11 && ch <= 26 ? (m | (1 << ch)) >>> 0 : m), 0) >>> 0;
}

export function addFrameCounterMargin(value: number, margin = FRAME_COUNTER_MARGIN): number {
  return Math.min(0xffffffff, (value >>> 0) + margin);
}

// ---------------------------------------------------------------- OCB validation / normalisation

const HEX16 = /^[0-9a-f]{16}$/;
const HEX32 = /^[0-9a-f]{32}$/;

function normHex(value: unknown, name: string, re: RegExp): string {
  if (typeof value !== "string") throw new Error(`OCB: ${name} must be a hex string`);
  const v = value.replace(/[\s:]/g, "").toLowerCase();
  if (!re.test(v)) throw new Error(`OCB: invalid ${name}`);
  return v;
}

function normU32(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 0xffffffff)
    throw new Error(`OCB: ${name} must be a uint32`);
  return value;
}

function normNwk(value: unknown, name: string): string {
  if (typeof value !== "string") throw new Error(`OCB: ${name} must be a hex string`);
  const n = parseInt(value, 16);
  if (!/^[0-9a-f]{1,4}$/i.test(value) || Number.isNaN(n)) throw new Error(`OCB: invalid ${name}`);
  return n.toString(16).padStart(4, "0");
}

export function isOcb(obj: unknown): boolean {
  return !!obj && typeof obj === "object" && (obj as any).metadata?.format === OCB_FORMAT;
}

/** Validates against the OCB v1 schema rules that matter for restore and returns a normalised copy. */
export function parseOcb(obj: unknown): OcbBackup {
  if (!isOcb(obj)) throw new Error("Not an open coordinator backup");
  const o = obj as any;
  if (o.metadata.version !== OCB_VERSION)
    throw new Error(`Unsupported open coordinator backup version (version=${o.metadata.version})`);
  const channel = o.channel;
  if (!Number.isInteger(channel) || channel < 11 || channel > 26) throw new Error("OCB: invalid channel");
  const mask = Array.isArray(o.channel_mask) ? o.channel_mask : [];
  if (!mask.every((c: unknown) => Number.isInteger(c) && (c as number) >= 11 && (c as number) <= 26))
    throw new Error("OCB: invalid channel_mask");
  const nk = o.network_key ?? {};
  const seq = nk.sequence_number;
  if (!Number.isInteger(seq) || seq < 0 || seq > 255) throw new Error("OCB: invalid network_key.sequence_number");
  const upd = o.nwk_update_id;
  if (!Number.isInteger(upd) || upd < 0 || upd > 255) throw new Error("OCB: invalid nwk_update_id");
  const sec = o.security_level;
  if (!Number.isInteger(sec) || sec < 0 || sec > 7) throw new Error("OCB: invalid security_level");
  const devices: OcbDevice[] = (Array.isArray(o.devices) ? o.devices : []).map((d: any, i: number) => {
    const dev: OcbDevice = {
      nwk_address: d.nwk_address == null ? null : normNwk(d.nwk_address, `devices[${i}].nwk_address`),
      ieee_address: normHex(d.ieee_address, `devices[${i}].ieee_address`, HEX16),
      // herdsman fromUnifiedBackup: non-boolean is_child defaults to true
      is_child: typeof d.is_child === "boolean" ? d.is_child : true,
    };
    if (d.link_key) {
      dev.link_key = {
        key: normHex(d.link_key.key, `devices[${i}].link_key.key`, HEX32),
        rx_counter: normU32(d.link_key.rx_counter ?? 0, `devices[${i}].link_key.rx_counter`),
        tx_counter: normU32(d.link_key.tx_counter ?? 0, `devices[${i}].link_key.tx_counter`),
      };
    }
    return dev;
  });
  const ss = o.stack_specific ?? {};
  const out: OcbBackup = {
    metadata: {
      format: OCB_FORMAT,
      version: 1,
      source: String(o.metadata.source ?? "unknown"),
      internal: { ...(o.metadata.internal ?? {}) },
    },
    stack_specific: { ...ss },
    coordinator_ieee: normHex(o.coordinator_ieee, "coordinator_ieee", HEX16),
    pan_id: normNwk(o.pan_id, "pan_id"),
    extended_pan_id: normHex(o.extended_pan_id, "extended_pan_id", HEX16),
    security_level: sec,
    nwk_update_id: upd,
    channel,
    channel_mask: mask.length ? mask : [channel],
    network_key: {
      key: normHex(nk.key, "network_key.key", HEX32),
      sequence_number: seq,
      frame_counter: normU32(nk.frame_counter, "network_key.frame_counter"),
    },
    devices,
  };
  if (ss.zstack?.tclk_seed) out.stack_specific!.zstack = { tclk_seed: normHex(ss.zstack.tclk_seed, "tclk_seed", HEX32) };
  if (ss.ezsp?.hashed_tclk)
    out.stack_specific!.ezsp = { hashed_tclk: normHex(ss.ezsp.hashed_tclk, "hashed_tclk", HEX32) };
  return out;
}

/** Short human summary without key material (safe to log). */
export function describeOcb(b: OcbBackup): string {
  const keys = b.devices.filter((d) => d.link_key).length;
  return (
    `PAN 0x${b.pan_id}, ext PAN ${b.extended_pan_id}, channel ${b.channel}, coordinator ${b.coordinator_ieee}, ` +
    `${b.devices.length} devices (${keys} with link keys), NWK frame counter ${b.network_key.frame_counter}`
  );
}

function ocbSkeleton(source: string, internal: Record<string, unknown>): OcbBackup["metadata"] {
  return { format: OCB_FORMAT, version: 1, source, internal: { date: new Date().toISOString(), ...internal } };
}

// ================================================================ TI Z-Stack

export interface NvramBundle {
  format?: string;
  version?: number;
  LEGACY?: Record<string, string>;
  legacy?: Record<string, string>;
  [section: string]: Record<string, string> | string | number | undefined;
}

export const TI_NVRAM_FORMAT = "xzg-mt-ti-nvram";
export const TI_NVRAM_VERSION = 2;

// herdsman constants/common.ts NvItemsIds
export const NV = {
  EXTADDR: 0x0001,
  NIB: 0x0021,
  ADDRMGR: 0x0023,
  NWK_ACTIVE_KEY_INFO: 0x003a,
  NWK_ALTERN_KEY_INFO: 0x003b,
  APS_LINK_KEY_TABLE: 0x004c,
  PRECFGKEY: 0x0062,
  PRECFGKEYS_ENABLE: 0x0063,
  LEGACY_NWK_SEC_MATERIAL_TABLE_START: 0x0075, // <= Z-Stack 3.0.x, 12 entries max (herdsman readTable(...,12))
  TCLK_SEED: 0x0101,
  LEGACY_TCLK_TABLE_START: 0x0111, // <= Z-Stack 3.0.x, 239 max
  APS_LINK_KEY_DATA_START: 0x0201, // <= Z-Stack 3.0.x, 255 max
} as const;
// extended table names as stored by XZG-MT NvramBundle (sysid ZSTACK=1)
export const EX = {
  ADDRMGR: 0x0001,
  TCLK_TABLE: 0x0004,
  APS_KEY_DATA_TABLE: 0x0006,
  NWK_SEC_MATERIAL_TABLE: 0x0007,
} as const;

/** Every NV id the OCB conversion reads (legacy); tables are read until the first missing id. */
export const TI_OCB_LEGACY_IDS = [
  NV.EXTADDR,
  NV.NIB,
  NV.ADDRMGR,
  NV.NWK_ACTIVE_KEY_INFO,
  NV.NWK_ALTERN_KEY_INFO,
  NV.APS_LINK_KEY_TABLE,
  NV.PRECFGKEY,
  NV.PRECFGKEYS_ENABLE,
  NV.TCLK_SEED,
];
export const TI_OCB_LEGACY_TABLES: Array<[number, number]> = [
  [NV.LEGACY_NWK_SEC_MATERIAL_TABLE_START, 12],
  [NV.LEGACY_TCLK_TABLE_START, 239],
  [NV.APS_LINK_KEY_DATA_START, 255],
];
export const TI_OCB_EXTENDED: Array<[string, number]> = [
  ["ADDRMGR", EX.ADDRMGR],
  ["TCLK_TABLE", EX.TCLK_TABLE],
  ["APS_KEY_DATA_TABLE", EX.APS_KEY_DATA_TABLE],
  ["NWK_SEC_MATERIAL_TABLE", EX.NWK_SEC_MATERIAL_TABLE],
];

// ---- struct layouts (herdsman structs/entries/*.ts; alignment rules from structs/struct.ts getLength("aligned"))
type FieldType = "u8" | "u16" | "u32" | "bytes";
type Field = [string, FieldType, number?];
type Layout = { offsets: Record<string, number>; length: number };

function layout(fields: Field[], aligned: boolean): Layout {
  const offsets: Record<string, number> = {};
  let o = 0;
  for (const [name, type, len] of fields) {
    if (aligned && (type === "u16" || type === "u32")) o += o % 2;
    offsets[name] = o;
    o += type === "u8" ? 1 : type === "u16" ? 2 : type === "u32" ? 4 : len!;
  }
  if (aligned) o += o % 2;
  return { offsets, length: o };
}

const NIB_FIELDS: Field[] = [
  ...["SequenceNum", "PassiveAckTimeout", "MaxBroadcastRetries", "MaxChildren", "MaxDepth", "MaxRouters"].map(
    (n) => [n, "u8"] as Field,
  ),
  ...["dummyNeighborTable", "BroadcastDeliveryTime", "ReportConstantCost", "RouteDiscRetries", "dummyRoutingTable"].map(
    (n) => [n, "u8"] as Field,
  ),
  ["SecureAllFrames", "u8"],
  ["SecurityLevel", "u8"],
  ["SymLink", "u8"],
  ["CapabilityFlags", "u8"],
  ["TransactionPersistenceTime", "u16"],
  ["nwkProtocolVersion", "u8"],
  ["RouteDiscoveryTime", "u8"],
  ["RouteExpiryTime", "u8"],
  ["nwkDevAddress", "u16"],
  ["nwkLogicalChannel", "u8"],
  ["nwkCoordAddress", "u16"],
  ["nwkCoordExtAddress", "bytes", 8],
  ["nwkPanId", "u16"],
  ["nwkState", "u8"],
  ["channelList", "u32"],
  ["beaconOrder", "u8"],
  ["superFrameOrder", "u8"],
  ["scanDuration", "u8"],
  ["battLifeExt", "u8"],
  ["allocatedRouterAddresses", "u32"],
  ["allocatedEndDeviceAddresses", "u32"],
  ["nodeDepth", "u8"],
  ["extendedPANID", "bytes", 8], // stored reversed (LE); OCB string is big-endian
  ["nwkKeyLoaded", "u8"],
  ["spare1", "bytes", 17], // nwkKeyDescriptor (u8 + 16), no inner padding
  ["spare2", "bytes", 17],
  ["spare3", "u8"],
  ["spare4", "u8"],
  ["nwkLinkStatusPeriod", "u8"],
  ["nwkRouterAgeLimit", "u8"],
  ["nwkUseMultiCast", "u8"],
  ["nwkIsConcentrator", "u8"],
  ["nwkConcentratorDiscoveryTime", "u8"],
  ["nwkConcentratorRadius", "u8"],
  ["nwkAllFresh", "u8"],
  ["nwkManagerAddr", "u16"],
  ["nwkTotalTransmissions", "u16"],
  ["nwkUpdateId", "u8"],
];
const KEY_DESC_FIELDS: Field[] = [
  ["keySeqNum", "u8"],
  ["key", "bytes", 16],
];
const ADDRMGR_FIELDS: Field[] = [
  ["user", "u8"],
  ["nwkAddr", "u16"],
  ["extAddr", "bytes", 8], // reversed
];
const SECMGR_FIELDS: Field[] = [
  ["ami", "u16"],
  ["keyNvId", "u16"],
  ["authenticationOption", "u8"],
];
const APS_KEY_DATA_FIELDS: Field[] = [
  ["key", "bytes", 16],
  ["txFrmCntr", "u32"],
  ["rxFrmCntr", "u32"],
];
const TCLK_FIELDS: Field[] = [
  ["txFrmCntr", "u32"],
  ["rxFrmCntr", "u32"],
  ["extAddr", "bytes", 8], // reversed
  ["keyAttributes", "u8"],
  ["keyType", "u8"],
  ["SeedShift_IcIndex", "u8"],
];
const SEC_MATERIAL_FIELDS: Field[] = [
  ["FrameCounter", "u32"],
  ["extendedPanID", "bytes", 8], // reversed
];

export const ADDRMGR_USER = { Default: 0x00, Assoc: 0x01, Security: 0x02 } as const;
const NULL_NODE_ID = 0xffff;
const INVALID_NODE_ADDR = 0xfffe;

class StructView {
  constructor(
    readonly buf: Uint8Array,
    readonly l: Layout,
    readonly base = 0,
  ) {}
  u8(n: string) {
    return this.buf[this.base + this.l.offsets[n]];
  }
  u16(n: string) {
    return u16(this.buf, this.base + this.l.offsets[n]);
  }
  u32(n: string) {
    return u32(this.buf, this.base + this.l.offsets[n]);
  }
  bytes(n: string, len: number) {
    const o = this.base + this.l.offsets[n];
    return this.buf.slice(o, o + len);
  }
  setU8(n: string, v: number) {
    this.buf[this.base + this.l.offsets[n]] = v & 0xff;
  }
  setU16(n: string, v: number) {
    setU16(this.buf, this.base + this.l.offsets[n], v);
  }
  setU32(n: string, v: number) {
    setU32(this.buf, this.base + this.l.offsets[n], v);
  }
  setBytes(n: string, v: Uint8Array) {
    this.buf.set(v, this.base + this.l.offsets[n]);
  }
}

export type TiAlignment = "aligned" | "unaligned";

/** herdsman AdapterNvMemory detects alignment from ZCD_NV_NWKKEY length; the NIB length tells the same (110 / 116). */
export function detectTiAlignment(nib: Uint8Array): TiAlignment {
  if (nib.length === layout(NIB_FIELDS, true).length) return "aligned";
  if (nib.length === layout(NIB_FIELDS, false).length) return "unaligned";
  throw new Error(`Unknown Z-Stack NIB length ${nib.length}`);
}

// ---- old (pre-v2) XZG-MT TI dumps
//
// XZG-MT <= 0.4.5 kept the MT response length byte (SYS_OSAL_NV_READ_EXT / SYS_NV_READ reply is
// status, len, value - herdsman znp/definition.ts) as data and advanced the read offset by len+1. Each stored value
// therefore looks like [n][n data bytes][n2][...] where the byte after each chunk was never read and the value was
// cut to the item length, i.e. the last byte of every single-chunk item is missing.

export type RepairedValue = { data: Uint8Array; known: boolean[] };

export function repairLegacyValue(hex: string): RepairedValue | null {
  const v = hexToBytes(hex);
  const total = v.length;
  if (total < 2) return null;
  const data = new Uint8Array(total);
  const known = new Array<boolean>(total).fill(false);
  let pos = 0;
  let t = 0;
  while (pos < total && t < total) {
    const n = v[pos];
    if (n === 0 || n > 248) return null;
    pos++;
    for (let i = 0; i < n && t < total; i++, t++) {
      if (pos < total) {
        data[t] = v[pos++];
        known[t] = true;
      }
    }
    t++; // byte skipped by the old offset arithmetic
  }
  return { data, known };
}

/** True when the bundle was written by XZG-MT before the MT read fix (no v2 marker and the length-byte pattern). */
export function isLegacyTiDump(bundle: NvramBundle): boolean {
  if (bundle.format === TI_NVRAM_FORMAT && (bundle.version ?? 0) >= 2) return false;
  const legacy = (bundle.LEGACY || bundle.legacy || {}) as Record<string, string>;
  const probes = [NV.NIB, NV.NWK_ACTIVE_KEY_INFO, NV.EXTADDR]
    .map((id) => legacy[nvKey(id)])
    .filter((h): h is string => typeof h === "string" && h.length >= 4);
  if (!probes.length) return false;
  return probes.every((h) => parseInt(h.slice(0, 2), 16) === h.length / 2);
}

export function nvKey(id: number): string {
  return "0x" + id.toString(16).toUpperCase().padStart(4, "0");
}

function findLegacy(map: Record<string, string>, id: number): string | undefined {
  if (map[nvKey(id)] !== undefined) return map[nvKey(id)];
  for (const k of Object.keys(map)) if (/^0x/i.test(k) && parseInt(k, 16) === id) return map[k];
  return undefined;
}

type TiItems = {
  legacy: Map<number, Uint8Array>;
  missing: Map<number, number[]>; // id -> byte offsets lost by an old dump
  extended: Map<string, Uint8Array[]>;
  extendedMissing: Map<string, number[][]>;
  hasExtended: boolean;
  repaired: boolean;
};

function loadTiItems(bundle: NvramBundle): TiItems {
  const legacyMap = (bundle.LEGACY || bundle.legacy || {}) as Record<string, string>;
  const repaired = isLegacyTiDump(bundle);
  const items: TiItems = {
    legacy: new Map(),
    missing: new Map(),
    extended: new Map(),
    extendedMissing: new Map(),
    hasExtended: false,
    repaired,
  };
  const decode = (hex: string): RepairedValue => {
    if (!repaired) {
      const d = hexToBytes(hex);
      return { data: d, known: new Array(d.length).fill(true) };
    }
    const r = repairLegacyValue(hex);
    if (!r) throw new Error("Old NVRAM dump has an unexpected layout and cannot be repaired");
    return r;
  };
  const ids: number[] = [...TI_OCB_LEGACY_IDS];
  for (const [start, max] of TI_OCB_LEGACY_TABLES) for (let i = 0; i < max; i++) ids.push(start + i);
  for (const id of ids) {
    const hex = findLegacy(legacyMap, id);
    if (typeof hex !== "string" || !hex) continue;
    const r = decode(hex);
    items.legacy.set(id, r.data);
    const lost = r.known.map((k, i) => (k ? -1 : i)).filter((i) => i >= 0);
    if (lost.length) items.missing.set(id, lost);
  }
  for (const [name] of TI_OCB_EXTENDED) {
    const sec = bundle[name];
    if (!sec || typeof sec !== "object") continue;
    const entries: Uint8Array[] = [];
    const lostList: number[][] = [];
    const keys = Object.keys(sec)
      .map((k) => [k, parseInt(k, 16)] as [string, number])
      .sort((a, b) => a[1] - b[1]);
    for (const [k, idx] of keys) {
      if (idx !== entries.length) break; // tables are contiguous from sub id 0
      const r = decode((sec as Record<string, string>)[k]);
      entries.push(r.data);
      lostList.push(r.known.map((kn, i) => (kn ? -1 : i)).filter((i) => i >= 0));
    }
    if (entries.length) {
      items.extended.set(name, entries);
      items.extendedMissing.set(name, lostList);
      items.hasExtended = true;
    }
  }
  return items;
}

function legacyTable(items: TiItems, start: number, max: number): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let i = 0; i < max; i++) {
    const v = items.legacy.get(start + i);
    if (!v) break;
    out.push(v);
  }
  return out;
}

function splitInline(buf: Uint8Array | undefined, entryLen: number, header: boolean): Uint8Array[] {
  if (!buf) return [];
  const start = header ? 2 : 0;
  const out: Uint8Array[] = [];
  for (let o = start; o + entryLen <= buf.length; o += entryLen) out.push(buf.slice(o, o + entryLen));
  return out;
}

const lostOverlaps = (lost: number[] | undefined, from: number, len: number) =>
  !!lost && lost.some((i) => i >= from && i < from + len);

/** zigpy-znp security.py compute_key / herdsman createBackup(): rotate seed by shift, XOR with LE IEEE twice */
export function deriveTclkKey(seed: Uint8Array, ieeeBE: Uint8Array, shift: number): Uint8Array {
  const rotated = new Uint8Array([...seed.slice(shift), ...seed.slice(0, shift)]);
  const le = reversed(ieeeBE);
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) out[i] = rotated[i] ^ le[i % 8];
  return out;
}

/** herdsman restoreBackup(): find the seed shift that reproduces a device key, or null */
export function findTclkSeedShift(seed: Uint8Array, ieeeBE: Uint8Array, key: Uint8Array): number | null {
  const le = reversed(ieeeBE);
  const recovered = new Uint8Array(16);
  for (let i = 0; i < 16; i++) recovered[i] = key[i] ^ le[i % 8];
  for (let i = 0; i < 16; i++) {
    const rotated = new Uint8Array([...recovered.slice(16 - i), ...recovered.slice(0, 16 - i)]);
    if (eqBytes(rotated, seed)) return i;
  }
  return null;
}

export type TiToOcbOptions = {
  source?: string;
  /** Coordinator IEEE (big-endian hex) to use when EXTADDR is missing or damaged in the dump. */
  coordinatorIeee?: string;
};

/** Port of herdsman AdapterBackup.createBackup() + toUnifiedBackup(), working on a stored NvramBundle. */
export function tiBundleToOcb(bundle: NvramBundle, opts: TiToOcbOptions = {}): ConversionResult<OcbBackup> {
  const warnings: string[] = [];
  const items = loadTiItems(bundle);
  if (items.repaired)
    warnings.push(
      "This NVRAM dump was made by an older XZG-MT that dropped one byte per NV read; repaired where possible.",
    );
  const nibBuf = items.legacy.get(NV.NIB);
  if (!nibBuf) throw new Error("Cannot convert: the dump has no NIB (adapter not commissioned)");
  const alignment = detectTiAlignment(nibBuf);
  const al = alignment === "aligned";
  const nibL = layout(NIB_FIELDS, al);
  const nibLost = items.missing.get(NV.NIB);
  const nib = new StructView(nibBuf, nibL);
  const nibFieldLost = (n: string, len: number) => lostOverlaps(nibLost, nibL.offsets[n], len);
  for (const [n, len] of [
    ["nwkPanId", 2],
    ["channelList", 4],
    ["nwkLogicalChannel", 1],
    ["extendedPANID", 8],
    ["SecurityLevel", 1],
  ] as Array<[string, number]>) {
    if (nibFieldLost(n, len)) throw new Error(`Cannot convert: NIB field ${n} is missing in this old dump`);
  }
  let nwkUpdateId = nib.u8("nwkUpdateId");
  if (nibFieldLost("nwkUpdateId", 1)) {
    nwkUpdateId = 0;
    warnings.push("nwk_update_id was lost in this old dump; set to 0.");
  }
  const extPanBE = reversed(nib.bytes("extendedPANID", 8));

  // network key
  let netKey: Uint8Array;
  let keySeq = 0;
  const akBuf = items.legacy.get(NV.NWK_ACTIVE_KEY_INFO);
  const kdL = layout(KEY_DESC_FIELDS, false); // nwkKeyDescriptor is packed (17 bytes) on every Z-Stack
  if (akBuf && akBuf.length >= 17) {
    if (lostOverlaps(items.missing.get(NV.NWK_ACTIVE_KEY_INFO), 0, 17))
      throw new Error("Cannot convert: the network key is incomplete in this old dump");
    const kd = new StructView(akBuf, kdL);
    netKey = kd.bytes("key", 16);
    keySeq = kd.u8("keySeqNum");
  } else {
    // Z-Stack 1.2: herdsman reads PRECFGKEY via SAPI readConfiguration
    const pk = items.legacy.get(NV.PRECFGKEY);
    if (!pk || pk.length < 16 || lostOverlaps(items.missing.get(NV.PRECFGKEY), 0, 16))
      throw new Error("Cannot convert: missing active key info");
    netKey = pk.slice(0, 16);
    warnings.push("No active key descriptor (Z-Stack 1.2?): using PRECFGKEY, key sequence number 0.");
  }

  // coordinator IEEE: herdsman uses SYS getExtAddr; the dump holds ZCD_NV_EXTADDR (little-endian)
  let ieeeBE: Uint8Array | null = null;
  const ext = items.legacy.get(NV.EXTADDR);
  if (ext && ext.length === 8 && !items.missing.get(NV.EXTADDR) && !allBytes(ext, 0xff) && !allBytes(ext, 0))
    ieeeBE = reversed(ext);
  if (opts.coordinatorIeee) {
    const given = hexToBytes(opts.coordinatorIeee);
    if (given.length !== 8) throw new Error("Invalid coordinator IEEE");
    if (ieeeBE && !eqBytes(given, ieeeBE))
      warnings.push(`Coordinator IEEE from the dump (${bytesToHex(ieeeBE)}) differs from the given one; using the dump.`);
    if (!ieeeBE) {
      ieeeBE = given;
      warnings.push(
        `Coordinator IEEE not usable in the dump; using ${bytesToHex(given)} (check it matches the original coordinator).`,
      );
    }
  }
  if (!ieeeBE)
    throw new Error("Cannot convert: coordinator IEEE missing in the dump; read the device IEEE first and retry");

  // tables
  const amL = layout(ADDRMGR_FIELDS, al);
  const smL = layout(SECMGR_FIELDS, al);
  const akdL = layout(APS_KEY_DATA_FIELDS, al);
  const tcL = layout(TCLK_FIELDS, al);
  const smatL = layout(SEC_MATERIAL_FIELDS, al);
  const zstack3x0 = items.hasExtended;
  let addrMgr: Uint8Array[];
  let addrMgrLost: number[][];
  if (items.extended.has("ADDRMGR")) {
    addrMgr = items.extended.get("ADDRMGR")!;
    addrMgrLost = items.extendedMissing.get("ADDRMGR")!;
  } else {
    const raw = items.legacy.get(NV.ADDRMGR);
    addrMgr = splitInline(raw, amL.length, false);
    const lost = items.missing.get(NV.ADDRMGR) ?? [];
    addrMgrLost = addrMgr.map((_, i) => lost.filter((b) => b >= i * amL.length && b < (i + 1) * amL.length));
  }
  const secMgrRaw = items.legacy.get(NV.APS_LINK_KEY_TABLE);
  const secMgrLost = items.missing.get(NV.APS_LINK_KEY_TABLE);
  const secMgr = splitInline(secMgrRaw, smL.length, true);
  const apsKeyData = items.extended.get("APS_KEY_DATA_TABLE") ?? legacyTable(items, NV.APS_LINK_KEY_DATA_START, 255);
  const tclk = items.extended.get("TCLK_TABLE") ?? legacyTable(items, NV.LEGACY_TCLK_TABLE_START, 239);
  const secMat =
    items.extended.get("NWK_SEC_MATERIAL_TABLE") ?? legacyTable(items, NV.LEGACY_NWK_SEC_MATERIAL_TABLE_START, 12);

  let seed: Uint8Array | null = null;
  const seedBuf = items.legacy.get(NV.TCLK_SEED);
  if (seedBuf && seedBuf.length >= 16) {
    if (lostOverlaps(items.missing.get(NV.TCLK_SEED), 0, 16))
      warnings.push(
        "TCLK seed is incomplete in this old dump: seed-derived link keys cannot be recovered (those devices may need to re-pair if they use them).",
      );
    else seed = seedBuf.slice(0, 16);
  }

  // NWK frame counter (herdsman: entry matching the NIB ext PAN, else the generic ff.. entry, else 1250)
  let frameCounter: number | null = null;
  let generic: number | null = null;
  for (const e of secMat) {
    if (e.length < smatL.length) continue;
    const v = new StructView(e, smatL);
    const ep = reversed(v.bytes("extendedPanID", 8));
    if (allBytes(ep, 0)) continue;
    if (eqBytes(ep, extPanBE)) {
      frameCounter = v.u32("FrameCounter");
      break;
    }
    if (generic === null && allBytes(ep, 0xff)) generic = v.u32("FrameCounter");
  }
  if (frameCounter === null && items.repaired && secMat.length) {
    // old dumps lost the last ext PAN byte of each entry: take the highest counter (safe direction)
    frameCounter = Math.max(...secMat.filter((e) => e.length >= 4).map((e) => u32(e, 0)));
    warnings.push("Frame counter entry could not be matched exactly in this old dump; using the highest one found.");
  }
  if (frameCounter === null) frameCounter = generic;
  if (frameCounter === null) {
    frameCounter = 1250;
    warnings.push("No network frame counter found; using 1250 like zigbee-herdsman.");
  }

  const devices: OcbDevice[] = [];
  let lostDevices = 0;
  addrMgr.forEach((raw, ami) => {
    if (raw.length < amL.length) return;
    const e = new StructView(raw, amL);
    const user = e.u8("user");
    const extAddrBE = reversed(e.bytes("extAddr", 8));
    if (user === 0 || allBytes(extAddrBE, 0) || allBytes(extAddrBE, 0xff)) return;
    if ((user & (ADDRMGR_USER.Assoc | ADDRMGR_USER.Security)) === 0) return;
    if (lostOverlaps(addrMgrLost[ami], 0, amL.length)) {
      lostDevices++;
      return;
    }
    let linkKey: OcbLinkKey | undefined;
    const smIdx = secMgr.findIndex((s) => {
      const v = new StructView(s, smL);
      const a = v.u16("ami");
      return a === ami && !(a === 0 && v.u8("authenticationOption") === 0);
    });
    if (smIdx >= 0 && !lostOverlaps(secMgrLost, 2 + smIdx * smL.length, smL.length)) {
      const sm = new StructView(secMgr[smIdx], smL);
      const keyNvId = sm.u16("keyNvId");
      const idx = zstack3x0 ? keyNvId : keyNvId - NV.APS_LINK_KEY_DATA_START;
      const kd = apsKeyData[idx];
      if (kd && kd.length >= 24) {
        const v = new StructView(kd, akdL);
        const key = v.bytes("key", 16);
        if (!allBytes(key, 0))
          linkKey = { key: bytesToHex(key), rx_counter: v.u32("rxFrmCntr"), tx_counter: v.u32("txFrmCntr") };
      }
    } else {
      const t = tclk.find((x) => x.length >= 16 && eqBytes(reversed(new StructView(x, tcL).bytes("extAddr", 8)), extAddrBE));
      if (t && seed) {
        const v = new StructView(t, tcL);
        const shift = v.u8("SeedShift_IcIndex") & 0x0f;
        linkKey = {
          key: bytesToHex(deriveTclkKey(seed, extAddrBE, shift)),
          rx_counter: v.u32("rxFrmCntr"),
          tx_counter: v.u32("txFrmCntr"),
        };
      }
    }
    const nwk = e.u16("nwkAddr");
    devices.push({
      nwk_address: nwk === NULL_NODE_ID || nwk === INVALID_NODE_ADDR ? null : nwk.toString(16).padStart(4, "0"),
      ieee_address: bytesToHex(extAddrBE),
      is_child: (user & ADDRMGR_USER.Assoc) > 0,
      link_key: linkKey,
    });
  });
  if (lostDevices) warnings.push(`${lostDevices} device entries were damaged in this old dump and are not included.`);

  const result: OcbBackup = {
    metadata: ocbSkeleton(opts.source ?? "xzg-mt", { xzgMt: { from: "ti-nvram", alignment } }),
    stack_specific: seed ? { zstack: { tclk_seed: bytesToHex(seed) } } : { zstack: {} },
    coordinator_ieee: bytesToHex(ieeeBE),
    pan_id: nib.u16("nwkPanId").toString(16).padStart(4, "0"),
    extended_pan_id: bytesToHex(extPanBE),
    security_level: nib.u8("SecurityLevel"),
    nwk_update_id: nwkUpdateId,
    channel: nib.u8("nwkLogicalChannel"),
    channel_mask: channelsFromMask(nib.u32("channelList")),
    network_key: { key: bytesToHex(netKey), sequence_number: keySeq, frame_counter: frameCounter },
    devices,
  };
  if (!result.channel_mask.length) result.channel_mask = [result.channel];
  return { result, warnings };
}

export type OcbToTiOptions = { frameCounterMargin?: number };

/**
 * Port of herdsman AdapterBackup.restoreBackup(): builds the NV items to write on top of a template read from the
 * target adapter (template supplies the provisional NIB, the memory alignment and the table capacities).
 * Returns a bundle with only the items to write (LEGACY + extended sections), in v2 format.
 */
export function ocbToTiBundle(
  ocbIn: unknown,
  template: NvramBundle,
  opts: OcbToTiOptions = {},
): ConversionResult<NvramBundle> {
  const ocb = parseOcb(ocbIn);
  const warnings: string[] = [];
  const margin = opts.frameCounterMargin ?? FRAME_COUNTER_MARGIN;
  if (isLegacyTiDump(template))
    throw new Error("The template dump is from an older XZG-MT and cannot be used; read the target adapter again");
  const items = loadTiItems(template);
  const nibBuf = items.legacy.get(NV.NIB);
  if (!nibBuf)
    throw new Error(
      "Target adapter has no NIB (never formed a network). Start it once as a coordinator (e.g. Zigbee2MQTT/ZHA) and retry",
    );
  if (!items.legacy.get(NV.NWK_ACTIVE_KEY_INFO)) throw new Error("Restore is not supported on Z-Stack 1.2 adapters");
  const al = detectTiAlignment(nibBuf) === "aligned";
  const zstack3x0 = items.hasExtended;

  // NIB (herdsman sets nwkLogicalChannel = channelList[0]; zigpy-znp uses `channel` - same for single-channel masks)
  const nib = new StructView(Uint8Array.from(nibBuf), layout(NIB_FIELDS, al));
  const mask = ocb.channel_mask.includes(ocb.channel) ? ocb.channel_mask : [ocb.channel, ...ocb.channel_mask];
  nib.setU16("nwkPanId", parseInt(ocb.pan_id, 16));
  nib.setU32("channelList", maskFromChannels(mask));
  nib.setU8("nwkLogicalChannel", ocb.channel);
  nib.setBytes("extendedPANID", reversed(hexToBytes(ocb.extended_pan_id)));
  nib.setU8("SecurityLevel", ocb.security_level);
  nib.setU8("nwkUpdateId", ocb.nwk_update_id);

  const kdL = layout(KEY_DESC_FIELDS, false); // nwkKeyDescriptor is packed (17 bytes) on every Z-Stack
  const kd = new StructView(new Uint8Array(kdL.length), kdL);
  kd.setU8("keySeqNum", ocb.network_key.sequence_number);
  kd.setBytes("key", hexToBytes(ocb.network_key.key));

  // capacities from the target
  const amL = layout(ADDRMGR_FIELDS, al);
  const smL = layout(SECMGR_FIELDS, al);
  const akdL = layout(APS_KEY_DATA_FIELDS, al);
  const tcL = layout(TCLK_FIELDS, al);
  const smatL = layout(SEC_MATERIAL_FIELDS, al);
  const amCap = zstack3x0
    ? (items.extended.get("ADDRMGR")?.length ?? 0)
    : Math.floor((items.legacy.get(NV.ADDRMGR)?.length ?? 0) / amL.length);
  const smCap = Math.floor(((items.legacy.get(NV.APS_LINK_KEY_TABLE)?.length ?? 2) - 2) / smL.length);
  const akdCap = (items.extended.get("APS_KEY_DATA_TABLE") ?? legacyTable(items, NV.APS_LINK_KEY_DATA_START, 255))
    .length;
  const tcCap = (items.extended.get("TCLK_TABLE") ?? legacyTable(items, NV.LEGACY_TCLK_TABLE_START, 239)).length;
  const smatCap = (
    items.extended.get("NWK_SEC_MATERIAL_TABLE") ?? legacyTable(items, NV.LEGACY_NWK_SEC_MATERIAL_TABLE_START, 12)
  ).length;
  if (!amCap || !smatCap) throw new Error("Target adapter tables not found in the template");

  // empty tables (herdsman Table.build(capacity): addrmgr padding 0xff, secmgr default feff000000, others zero)
  const am = Array.from({ length: amCap }, () => new Uint8Array(amL.length).fill(0xff));
  const sm = Array.from({ length: smCap }, () => {
    const b = new Uint8Array(smL.length);
    const v = new StructView(b, smL);
    v.setU16("ami", 0xfffe);
    return b;
  });
  const akd = Array.from({ length: akdCap }, () => new Uint8Array(akdL.length));
  const tc = Array.from({ length: tcCap }, () => new Uint8Array(tcL.length));
  const smat = Array.from({ length: smatCap }, () => new Uint8Array(smatL.length));

  const fc = addFrameCounterMargin(ocb.network_key.frame_counter, margin);
  if (fc > FRAME_COUNTER_WARN) warnings.push("Network frame counter is close to its limit; plan a network key change.");
  const first = new StructView(smat[0], smatL);
  first.setU32("FrameCounter", fc);
  first.setBytes("extendedPanID", reversed(hexToBytes(ocb.extended_pan_id)));
  const genericE = new StructView(smat[smatCap - 1], smatL);
  genericE.setU32("FrameCounter", fc);
  genericE.setBytes("extendedPanID", new Uint8Array(8).fill(0xff));

  const seedHex = ocb.stack_specific?.zstack?.tclk_seed;
  const seed = seedHex ? hexToBytes(seedHex) : null;
  let amUsed = 0,
    smUsed = 0,
    akdUsed = 0,
    tcUsed = 0,
    skipped = 0;
  for (const dev of ocb.devices) {
    if (!dev.is_child && !dev.link_key) {
      skipped++;
      continue; // herdsman restoreBackup skips these too
    }
    if (amUsed >= amCap) throw new Error(`Target address manager table too small (size=${amCap})`);
    const ameIndex = amUsed++;
    const ame = new StructView(am[ameIndex], amL);
    const ieee = hexToBytes(dev.ieee_address);
    ame.setU16("nwkAddr", dev.nwk_address != null ? parseInt(dev.nwk_address, 16) : NULL_NODE_ID);
    ame.setBytes("extAddr", reversed(ieee));
    let user: number = dev.is_child ? ADDRMGR_USER.Assoc : ADDRMGR_USER.Default;
    if (dev.link_key) {
      const key = hexToBytes(dev.link_key.key);
      user |= ADDRMGR_USER.Security;
      const shift = seed ? findTclkSeedShift(seed, ieee, key) : null;
      if (shift !== null) {
        if (tcUsed >= tcCap) throw new Error(`Target TCLK table too small (size=${tcCap})`);
        const t = new StructView(tc[tcUsed++], tcL);
        t.setBytes("extAddr", reversed(ieee));
        t.setU8("SeedShift_IcIndex", shift);
        t.setU8("keyAttributes", 2); // ZG_VERIFIED_KEY, as herdsman
        t.setU8("keyType", 0);
        t.setU32("rxFrmCntr", dev.link_key.rx_counter);
        t.setU32("txFrmCntr", addFrameCounterMargin(dev.link_key.tx_counter, margin));
      } else {
        if (akdUsed >= akdCap) throw new Error(`Target APS link key data table too small (size=${akdCap})`);
        if (smUsed >= smCap) throw new Error(`Target security manager table too small (size=${smCap})`);
        const kIdx = akdUsed++;
        const k = new StructView(akd[kIdx], akdL);
        k.setBytes("key", key);
        k.setU32("rxFrmCntr", dev.link_key.rx_counter);
        k.setU32("txFrmCntr", addFrameCounterMargin(dev.link_key.tx_counter, margin));
        const s = new StructView(sm[smUsed++], smL);
        s.setU16("ami", ameIndex);
        s.setU16("keyNvId", zstack3x0 ? kIdx : NV.APS_LINK_KEY_DATA_START + kIdx);
        s.setU8("authenticationOption", 1); // AuthenticatedCBCK
      }
    }
    ame.setU8("user", user);
  }
  if (skipped)
    warnings.push(`${skipped} devices are neither direct children nor have a link key; not stored (as zigbee-herdsman).`);
  if (!seed && ocb.devices.some((d) => d.link_key))
    warnings.push("No Z-Stack TCLK seed in the backup: link keys are stored as unique APS keys.");

  const legacy: Record<string, string> = {};
  legacy[nvKey(NV.EXTADDR)] = bytesToHex(reversed(hexToBytes(ocb.coordinator_ieee)));
  legacy[nvKey(NV.NIB)] = bytesToHex(nib.buf);
  legacy[nvKey(NV.NWK_ACTIVE_KEY_INFO)] = bytesToHex(kd.buf);
  legacy[nvKey(NV.NWK_ALTERN_KEY_INFO)] = bytesToHex(kd.buf);
  if (seed) legacy[nvKey(NV.TCLK_SEED)] = bytesToHex(seed);
  const smBuf = new Uint8Array(2 + smCap * smL.length);
  setU16(smBuf, 0, smUsed); // inline header = used count
  sm.forEach((b, i) => smBuf.set(b, 2 + i * smL.length));
  legacy[nvKey(NV.APS_LINK_KEY_TABLE)] = bytesToHex(smBuf);

  const out: NvramBundle = { format: TI_NVRAM_FORMAT, version: TI_NVRAM_VERSION, LEGACY: legacy };
  const section = (rows: Uint8Array[]) => Object.fromEntries(rows.map((r, i) => [nvKey(i), bytesToHex(r)]));
  if (zstack3x0) {
    out.ADDRMGR = section(am);
    out.NWK_SEC_MATERIAL_TABLE = section(smat);
    if (akdCap) out.APS_KEY_DATA_TABLE = section(akd);
    if (tcCap) out.TCLK_TABLE = section(tc);
  } else {
    const amBuf = new Uint8Array(amCap * amL.length);
    am.forEach((b, i) => amBuf.set(b, i * amL.length));
    legacy[nvKey(NV.ADDRMGR)] = bytesToHex(amBuf);
    smat.forEach((b, i) => (legacy[nvKey(NV.LEGACY_NWK_SEC_MATERIAL_TABLE_START + i)] = bytesToHex(b)));
    akd.forEach((b, i) => (legacy[nvKey(NV.APS_LINK_KEY_DATA_START + i)] = bytesToHex(b)));
    tc.forEach((b, i) => (legacy[nvKey(NV.LEGACY_TCLK_TABLE_START + i)] = bytesToHex(b)));
  }
  if (ocb.stack_specific?.ezsp?.hashed_tclk)
    warnings.push("EmberZNet hashed TC link key (stack_specific.ezsp) has no Z-Stack equivalent and is not used.");
  return { result: out, warnings };
}

// ================================================================ Silabs EmberZNet NVM3 tokens

export type Nvm3BackupLike = {
  format: "xzg-mt-silabs-nvm3";
  version: 2;
  ezspVersion: number;
  eui64: string;
  psaKeyStorage: boolean;
  tokens: string;
};

// herdsman tokensManager.ts
export const TOKEN = {
  NONCE_COUNTER: 0x1e563,
  KEYS: 0x1eb79,
  NODE_DATA: 0x1ee64,
  ALTERNATE_KEY: 0x1e475,
  TRUST_CENTER: 0x1e124,
  NETWORK_MANAGEMENT: 0x1e125,
  RESTORED_EUI64: 0x1e12a,
  CHILD_TABLE: 0x10580,
  KEY_TABLE: 0x10600,
} as const;

export type TokenEntry = { key: number; size: number; arraySize: number; offset: number };

/** Index of the ember-zli / herdsman token buffer: [count] then per token u32 key, u8 size, u8 arraySize, data. */
export function indexTokens(buf: Uint8Array): TokenEntry[] {
  const out: TokenEntry[] = [];
  const count = buf[0];
  let o = 1;
  for (let i = 0; i < count; i++) {
    if (o + 6 > buf.length) throw new Error("Truncated NVM3 backup");
    const key = u32(buf, o);
    const size = buf[o + 4];
    const arraySize = buf[o + 5];
    o += 6;
    out.push({ key, size, arraySize, offset: o });
    o += size * arraySize;
  }
  if (o !== buf.length) throw new Error("NVM3 backup size does not match its token table");
  return out;
}

function token(buf: Uint8Array, idx: TokenEntry[], key: number, minSize: number, index = 0): Uint8Array | null {
  const t = idx.find((e) => e.key === key);
  if (!t || index >= t.arraySize) return null;
  if (t.size < minSize) throw new Error(`NVM3 token 0x${key.toString(16)} has unexpected size ${t.size}`);
  return buf.subarray(t.offset + index * t.size, t.offset + (index + 1) * t.size);
}

// Token struct layouts (Gecko SDK token-stack.h; herdsman tokensManager.ts confirms KEYS, TRUST_CENTER, KEY_TABLE):
//  tokTypeStackKeys            { u8 networkKey[16]; u8 activeKeySeqNum; }                                   17
//  tokTypeStackNodeData        { u16 panId; s8 radioTxPower; u8 radioFreqChannel; u8 stackProfile;
//                                u8 nodeType; u16 zigbeeNodeId; u8 extendedPanId[8]; }                       16
//  tokTypeStackTrustCenter     { u16 mode; u8 eui64[8]; u8 key[16]; }                                       26
//  tokTypeStackNetworkManagement { u32 activeChannels; u16 managerNodeId; u8 updateId; }                    7(+pad)
//  tokTypeStackKeyTable        u8[25]: eui64[8], key[16], info                                              25
//  tokTypeStackChildTable      { u8 eui64[8]; u8 status; u16 id; }                                          11+
//  NONCE_COUNTER               u32 outgoing NWK frame counter in units of 4096 (after boot the stack runs at
//                              token << 12 | 1; seen on EmberZNet 7.4 / 8.x, see xzg_radio_component zb_backup.c)
// NODE_DATA / NETWORK_MANAGEMENT / CHILD_TABLE offsets are not used by herdsman and are UNVERIFIED on hardware.
const ND = { panId: 0, txPower: 2, channel: 3, stackProfile: 4, nodeType: 5, nodeId: 6, extPan: 8 } as const;
const EMBER_COORDINATOR = 0x01;

/** NONCE_COUNTER token -> NWK frame counter the stack resumes from (token << 12 | 1), clamped to u32. */
export function nonceTokenToFrameCounter(tok: number): number {
  return Math.min(0xffffffff, (tok >>> 0) * 4096 + 1);
}

/** NWK frame counter -> NONCE_COUNTER token, rounded up so the restored counter never goes backward. */
export function frameCounterToNonceToken(fc: number): number {
  return Math.ceil((fc >>> 0) / 4096);
}

export type Nvm3ToOcbOptions = { source?: string };

export function nvm3ToOcb(backupIn: Nvm3BackupLike, opts: Nvm3ToOcbOptions = {}): ConversionResult<OcbBackup> {
  if (!backupIn || backupIn.format !== "xzg-mt-silabs-nvm3" || typeof backupIn.tokens !== "string")
    throw new Error("Unsupported Silabs NVM3 backup format");
  const warnings: string[] = [];
  const buf = hexToBytes(backupIn.tokens);
  const idx = indexTokens(buf);
  const keys = token(buf, idx, TOKEN.KEYS, 17);
  const node = token(buf, idx, TOKEN.NODE_DATA, 16);
  const tc = token(buf, idx, TOKEN.TRUST_CENTER, 26);
  const nonce = token(buf, idx, TOKEN.NONCE_COUNTER, 4);
  const nm = token(buf, idx, TOKEN.NETWORK_MANAGEMENT, 7);
  if (!keys || !node || !tc || !nonce) throw new Error("NVM3 backup lacks the network tokens (KEYS/NODE_DATA/TRUST_CENTER/NONCE)");
  if (node[ND.nodeType] !== EMBER_COORDINATOR)
    warnings.push(`NODE_DATA node type is ${node[ND.nodeType]}, not coordinator; the backup may not hold a formed network.`);
  if (backupIn.psaKeyStorage && allBytes(keys.subarray(0, 16), 0))
    throw new Error("Network key is not in the backup (secure key storage export failed)");

  // coordinator IEEE: RESTORED_EUI64 (little-endian) - XZG-MT fills it with the node EUI64 when blank, like herdsman
  let ieeeBE: Uint8Array | null = null;
  const restored = token(buf, idx, TOKEN.RESTORED_EUI64, 8);
  if (restored && !allBytes(restored.subarray(0, 8), 0xff)) ieeeBE = reversed(restored.slice(0, 8));
  if (!ieeeBE && /^[0-9a-f]{16}$/i.test(backupIn.eui64 ?? "")) ieeeBE = hexToBytes(backupIn.eui64);
  if (!ieeeBE) throw new Error("Coordinator EUI64 not found in the NVM3 backup");
  const tcEui = reversed(tc.slice(2, 10));
  if (!eqBytes(tcEui, ieeeBE))
    warnings.push(`Trust Center EUI64 ${bytesToHex(tcEui)} differs from the node EUI64 ${bytesToHex(ieeeBE)}.`);

  const channel = node[ND.channel];
  const mask = nm ? channelsFromMask(u32(nm, 0)) : [];
  const updateId = nm ? nm[6] : 0;
  if (!nm) warnings.push("No NETWORK_MANAGEMENT token: nwk_update_id set to 0, channel mask = channel.");

  // devices: key table (link keys) + child table. The key table token has no frame counters.
  const devices = new Map<string, OcbDevice>();
  const kt = idx.find((e) => e.key === TOKEN.KEY_TABLE);
  let keysNoCounters = 0;
  if (kt) {
    for (let i = 0; i < kt.arraySize; i++) {
      const e = token(buf, idx, TOKEN.KEY_TABLE, 25, i)!;
      const eui = reversed(e.slice(0, 8));
      const key = e.slice(8, 24);
      if (allBytes(eui, 0) || allBytes(eui, 0xff) || allBytes(key, 0)) continue;
      devices.set(bytesToHex(eui), {
        nwk_address: null,
        ieee_address: bytesToHex(eui),
        is_child: false,
        link_key: { key: bytesToHex(key), rx_counter: 0, tx_counter: 0 },
      });
      keysNoCounters++;
    }
  }
  if (keysNoCounters)
    warnings.push(
      `${keysNoCounters} link keys exported without APS frame counters (not stored in NVM3 tokens); counters set to 0.`,
    );
  const ct = idx.find((e) => e.key === TOKEN.CHILD_TABLE);
  if (ct && ct.size >= 8) {
    for (let i = 0; i < ct.arraySize; i++) {
      const e = token(buf, idx, TOKEN.CHILD_TABLE, 8, i)!;
      const eui = reversed(e.slice(0, 8));
      if (allBytes(eui, 0) || allBytes(eui, 0xff)) continue;
      const k = bytesToHex(eui);
      const nwk = ct.size >= 11 ? u16(e, 9) : null;
      const d = devices.get(k) ?? { nwk_address: null, ieee_address: k, is_child: true };
      d.is_child = true;
      if (nwk !== null && nwk < 0xfff8) d.nwk_address = nwk.toString(16).padStart(4, "0");
      devices.set(k, d);
    }
  }

  const result: OcbBackup = {
    metadata: ocbSkeleton(opts.source ?? "xzg-mt", {
      ezspVersion: backupIn.ezspVersion,
      xzgMt: { from: "silabs-nvm3" },
    }),
    stack_specific: { ezsp: { hashed_tclk: bytesToHex(tc.slice(10, 26)) } },
    coordinator_ieee: bytesToHex(ieeeBE),
    pan_id: u16(node, ND.panId).toString(16).padStart(4, "0"),
    // herdsman ember backup(): extended_pan_id = EmberNetworkParameters.extendedPanId bytes as-is
    extended_pan_id: bytesToHex(node.slice(ND.extPan, ND.extPan + 8)),
    security_level: SECURITY_LEVEL_Z3,
    nwk_update_id: updateId,
    channel,
    channel_mask: mask.length ? mask : [channel],
    network_key: {
      key: bytesToHex(keys.slice(0, 16)),
      sequence_number: keys[16],
      frame_counter: nonceTokenToFrameCounter(u32(nonce, 0)),
    },
    devices: [...devices.values()],
  };
  return { result, warnings };
}

export type OcbToNvm3Options = { frameCounterMargin?: number; randomBytes?: (n: number) => Uint8Array };

function defaultRandom(n: number): Uint8Array {
  const out = new Uint8Array(n);
  globalThis.crypto.getRandomValues(out);
  return out;
}

/**
 * Builds an NVM3 token backup for the target from an OCB, on top of a token backup read from the same target
 * (template supplies the token table of the running firmware). Restored with the existing token restore
 * (port of herdsman EmberTokensManager.restoreTokens), which also imports the keys into PSA storage.
 */
export function ocbToNvm3(
  ocbIn: unknown,
  template: Nvm3BackupLike,
  opts: OcbToNvm3Options = {},
): ConversionResult<Nvm3BackupLike> {
  const ocb = parseOcb(ocbIn);
  const warnings: string[] = [];
  const margin = opts.frameCounterMargin ?? FRAME_COUNTER_MARGIN;
  const rnd = opts.randomBytes ?? defaultRandom;
  if (!template || template.format !== "xzg-mt-silabs-nvm3" || typeof template.tokens !== "string")
    throw new Error("Unsupported Silabs NVM3 template");
  const buf = hexToBytes(template.tokens);
  const idx = indexTokens(buf);
  const need = (key: number, min: number, name: string) => {
    const t = token(buf, idx, key, min);
    if (!t) throw new Error(`Target firmware has no ${name} token`);
    return t;
  };
  const keys = need(TOKEN.KEYS, 17, "STACK_KEYS");
  const node = need(TOKEN.NODE_DATA, 16, "NODE_DATA");
  const tc = need(TOKEN.TRUST_CENTER, 26, "TRUST_CENTER");
  const nonce = need(TOKEN.NONCE_COUNTER, 4, "NONCE_COUNTER");
  const nm = token(buf, idx, TOKEN.NETWORK_MANAGEMENT, 7);
  const restored = token(buf, idx, TOKEN.RESTORED_EUI64, 8);
  const alt = token(buf, idx, TOKEN.ALTERNATE_KEY, 17);

  const ieeeLE = reversed(hexToBytes(ocb.coordinator_ieee));
  const netKey = hexToBytes(ocb.network_key.key);
  keys.set(netKey, 0);
  keys[16] = ocb.network_key.sequence_number;
  if (alt) {
    alt.set(netKey, 0);
    alt[16] = ocb.network_key.sequence_number;
  }

  setU16(node, ND.panId, parseInt(ocb.pan_id, 16));
  node[ND.channel] = ocb.channel;
  node[ND.stackProfile] = 2; // ZigBee PRO
  node[ND.nodeType] = EMBER_COORDINATOR;
  setU16(node, ND.nodeId, 0x0000);
  node.set(hexToBytes(ocb.extended_pan_id), ND.extPan);

  const fc = addFrameCounterMargin(ocb.network_key.frame_counter, margin);
  if (fc > FRAME_COUNTER_WARN) warnings.push("Network frame counter is close to its limit; plan a network key change.");
  setU32(nonce, 0, frameCounterToNonceToken(fc));

  // TC: keep mode bits from the target, coordinator EUI64, TC link key (OCB ezsp.hashed_tclk, else random as
  // herdsman FORM_CONFIG / zigpy do; devices only use it for new joins, existing keys are in the key table)
  tc.set(ieeeLE, 2);
  const tclk = ocb.stack_specific?.ezsp?.hashed_tclk;
  if (tclk) tc.set(hexToBytes(tclk), 10);
  else {
    tc.set(rnd(16), 10);
    warnings.push("Backup has no EmberZNet hashed TC link key (e.g. made on Z-Stack); a new random one is generated.");
  }
  if (restored) restored.set(ieeeLE, 0);
  else warnings.push("Target firmware has no RESTORED_EUI64 token: the coordinator IEEE cannot be restored this way.");

  if (nm) {
    const mask = ocb.channel_mask.includes(ocb.channel) ? ocb.channel_mask : [ocb.channel, ...ocb.channel_mask];
    setU32(nm, 0, maskFromChannels(mask));
    setU16(nm, 4, 0x0000); // network manager = coordinator
    nm[6] = ocb.nwk_update_id;
  } else if (ocb.nwk_update_id) warnings.push("No NETWORK_MANAGEMENT token: nwk_update_id cannot be restored.");

  // key table: clear, then add link keys (herdsman importLinkKeys erases unused entries)
  const kt = idx.find((e) => e.key === TOKEN.KEY_TABLE);
  const withKeys = ocb.devices.filter((d) => d.link_key);
  if (kt) {
    if (withKeys.length > kt.arraySize)
      throw new Error(`Target key table of ${kt.arraySize} is too small for ${withKeys.length} link keys`);
    for (let i = 0; i < kt.arraySize; i++) {
      const e = token(buf, idx, TOKEN.KEY_TABLE, 25, i)!;
      e.fill(0xff);
      const d = withKeys[i];
      if (!d) continue;
      e.set(reversed(hexToBytes(d.ieee_address)), 0);
      e.set(hexToBytes(d.link_key!.key), 8);
      e[24] = 0x00; // info: plain key in token, no PSA id, no authorized flags - UNVERIFIED semantics
    }
    if (withKeys.length)
      warnings.push(
        `${withKeys.length} link keys written to the key table; their APS frame counters cannot be stored in tokens.`,
      );
  } else if (withKeys.length) warnings.push("Target firmware has no key table token: link keys are dropped.");
  // child table is rebuilt by the stack (end devices rejoin their parent); not restored
  const children = ocb.devices.filter((d) => d.is_child).length;
  if (children)
    warnings.push(`${children} child entries are not written; end devices re-attach to the coordinator after restore.`);
  if (ocb.stack_specific?.zstack?.tclk_seed)
    warnings.push("Z-Stack TCLK seed has no EmberZNet equivalent; seed-derived keys are kept as plain link keys.");

  return {
    result: { ...template, eui64: ocb.coordinator_ieee, tokens: bytesToHex(buf) },
    warnings,
  };
}
