import { test } from "node:test";
import assert from "node:assert/strict";
import {
  TOKEN,
  nonceTokenToFrameCounter,
  frameCounterToNonceToken,
  nvm3ToOcb,
  ocbToNvm3,
  indexTokens,
  type Nvm3BackupLike,
} from "./ocb";

// Real NONCE_COUNTER tokens read by the firmware backup (xzg_radio_component) vs the frame counter it reported.
test("NONCE_COUNTER token is the NWK frame counter in units of 4096", () => {
  assert.equal(nonceTokenToFrameCounter(4), 16385); // .82 Dongle-M, EmberZNet 8.x
  assert.equal(nonceTokenToFrameCounter(0x7b), 0x7b001); // .86 ZB-GW03, EmberZNet 7.4.5
  assert.equal(nonceTokenToFrameCounter(0), 1);
  assert.equal(nonceTokenToFrameCounter(0xffffffff), 0xffffffff);
});

test("frame counter -> NONCE_COUNTER rounds up (never goes backward)", () => {
  assert.equal(frameCounterToNonceToken(16385), 5);
  assert.equal(frameCounterToNonceToken(16384), 4);
  assert.equal(frameCounterToNonceToken(0x7b001), 0x7c);
  assert.equal(frameCounterToNonceToken(0), 0);
  for (const fc of [
    1, 4095, 4096, 4097, 16385, 0x7b001, 95006721, 0xfffff000,
  ]) {
    assert.ok(
      nonceTokenToFrameCounter(frameCounterToNonceToken(fc)) >= fc,
      `fc ${fc}`,
    );
  }
});

function tok(key: number, data: number[]): number[] {
  return [
    key & 0xff,
    (key >> 8) & 0xff,
    (key >> 16) & 0xff,
    (key >>> 24) & 0xff,
    data.length,
    1,
    ...data,
  ];
}

function template(nonce: number): Nvm3BackupLike {
  const keys = [...Array(16).keys(), 3];
  const node = [
    0x62, 0x1a, 0x08, 15, 2, 1, 0, 0, 0xdd, 0xdd, 0xdd, 0xdd, 0xdd, 0xdd, 0xdd,
    0xdd,
  ];
  const tc = [
    0,
    0,
    0x78,
    0x56,
    0x34,
    0x12,
    0,
    0x4b,
    0x12,
    0,
    ...Array(16).fill(0x11),
  ];
  const n = [
    nonce & 0xff,
    (nonce >> 8) & 0xff,
    (nonce >> 16) & 0xff,
    (nonce >>> 24) & 0xff,
  ];
  const body = [
    ...tok(TOKEN.KEYS, keys),
    ...tok(TOKEN.NODE_DATA, node),
    ...tok(TOKEN.TRUST_CENTER, tc),
    ...tok(TOKEN.NONCE_COUNTER, n),
  ];
  const buf = [4, ...body];
  return {
    format: "xzg-mt-silabs-nvm3",
    version: 2,
    ezspVersion: 13,
    eui64: "00124b0012345678",
    psaKeyStorage: false,
    tokens: Buffer.from(buf).toString("hex"),
  };
}

function nonceOf(b: Nvm3BackupLike): number {
  const buf = Uint8Array.from(Buffer.from(b.tokens, "hex"));
  const t = indexTokens(buf).find((e) => e.key === TOKEN.NONCE_COUNTER)!;
  return new DataView(buf.buffer, buf.byteOffset).getUint32(t.offset, true);
}

test("NVM3 -> OCB exports the real frame counter (.82 token 4, .86 token 0x7B)", () => {
  assert.equal(nvm3ToOcb(template(4)).result.network_key.frame_counter, 16385);
  assert.equal(
    nvm3ToOcb(template(0x7b)).result.network_key.frame_counter,
    0x7b001,
  );
});

test("NVM3 -> OCB -> NVM3 round trip keeps the counter ahead", () => {
  for (const t of [4, 0x7b, 0x5a9b]) {
    const ocb = nvm3ToOcb(template(t)).result;
    const back = ocbToNvm3(ocb, template(0), {
      frameCounterMargin: 0,
      randomBytes: (n) => new Uint8Array(n),
    }).result;
    assert.equal(nonceOf(back), t + 1); // (t<<12|1) rounds up to t+1
    assert.ok(
      nonceTokenToFrameCounter(nonceOf(back)) >= ocb.network_key.frame_counter,
    );
    const withMargin = ocbToNvm3(ocb, template(0), {
      randomBytes: (n) => new Uint8Array(n),
    }).result;
    assert.equal(
      nonceOf(withMargin),
      frameCounterToNonceToken(ocb.network_key.frame_counter + 2500),
    );
  }
});
