import { test } from "node:test";
import assert from "node:assert/strict";
import { isOcb, parseOcb, channelsFromMask, maskFromChannels, addFrameCounterMargin, ocbToTiBundle } from "./ocb";

const sample = {
  metadata: { format: "zigpy/open-coordinator-backup", version: 1, source: "test", internal: {} },
  stack_specific: {},
  coordinator_ieee: "00124b0012345678",
  pan_id: "1a62",
  extended_pan_id: "dddddddddddddddd",
  nwk_update_id: 0,
  security_level: 5,
  channel: 15,
  channel_mask: [15],
  network_key: { key: "01030507090b0d0f00020406080a0c0d", sequence_number: 0, frame_counter: 1000 },
  devices: [
    { nwk_address: "1234", ieee_address: "00158d0001020304", is_child: true, link_key: { key: "5a6967426565416c6c69616e63653039", rx_counter: 0, tx_counter: 0 } },
  ],
};

test("isOcb / parseOcb", () => {
  assert.equal(isOcb(sample), true);
  assert.equal(isOcb({ format: "xzg-mt-ti-nvram" }), false);
  const p = parseOcb(sample);
  assert.equal(p.channel, 15);
  assert.throws(() => parseOcb({ ...sample, channel: 5 }));
});

test("channel mask helpers", () => {
  assert.deepEqual(channelsFromMask(maskFromChannels([11, 15, 26])), [11, 15, 26]);
});

test("frame counter margin", () => {
  assert.equal(addFrameCounterMargin(1000), 3500);
});

test("OCB -> Z-Stack refuses a target without a NIB", () => {
  assert.throws(() => ocbToTiBundle(sample, { format: "xzg-mt-ti-nvram", version: 2, LEGACY: {} }), /no NIB/);
});
