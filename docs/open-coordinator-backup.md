# Open Coordinator Backup (OCB) <-> native dumps

## Using it in the web tool
OCB is the zigpy `open-coordinator-backup` v1 JSON: the `coordinator_backup.json` that Zigbee2MQTT writes and ZHA
uses. With it a Zigbee network moves between sticks and stacks (TI Z-Stack <-> Silicon Labs EmberZNet).
- **NVRAM -> Export OCB**: reads the network from the connected stick (TI: NV items; Silicon Labs: NVM3 tokens
  over EZSP) and saves an OCB file.
- **NVRAM -> Write to device** accepts a native dump *or* an OCB file. For OCB, the tool first reads the target stick
  as a template, converts the OCB into its native format (frame counters +2500) and writes it.
- **Open Coordinator Backup converter** (offline, no device needed): native dump -> OCB, or OCB -> native (you are also
  asked for a native dump of the TARGET stick; the result is restored later with "Write to device").
- The target stick must run coordinator firmware and must have formed a network once. Keep the old stick unplugged
  after the move (two coordinators with one IEEE / network key break the network).
- Changes: #133 (export/import/converter, packed 17-byte Z-Stack key descriptor), #134 (NVM3 `NONCE_COUNTER` in units
  of 4096).

## Notes for firmware implementers
Reference implementation: XZG-MT `web-page/src/tools/ocb.ts` (tests: `ocb.spec.ts`, `ocb-nvm3.spec.ts`).
It is a port of zigbee-herdsman (`adapter/z-stack/adapter/adapter-backup.ts`, `ember/adapter/tokensManager.ts`)
and produces/consumes the zigpy format `zigpy/open-coordinator-backup` v1 (same file Z2M writes as
`coordinator_backup.json` and ZHA uses).

### OCB fields (v1)
- `coordinator_ieee` 16 hex, big-endian (as printed). `pan_id` 4 hex, `extended_pan_id` 16 hex BE.
- `channel` 11..26, `channel_mask` list, `nwk_update_id` 0..255, `security_level` (Z3 = 5).
- `network_key {key (32 hex), sequence_number, frame_counter}`.
- `devices[] {nwk_address, ieee_address, is_child, link_key?{key, rx_counter, tx_counter}}`.
- Hex byte order: EUI64/ExtPAN are written big-endian in OCB, but stored little-endian in NV/tokens -> reverse.

### Restore rules (both stacks)
- Add a frame-counter margin on restore: OCB `frame_counter + 2500` (`FRAME_COUNTER_MARGIN`). Warn above 0xFEEEEEEE.
- Restore on top of a template read from the TARGET (NIB layout, alignment, table capacities, token table come from
  the running firmware). Never write a foreign raw dump.
- Target must have formed a network once (has a NIB / NODE_DATA), otherwise refuse.

### TI Z-Stack (NV ids)
Legacy items (sysid OSAL): EXTADDR 0x0001, NIB 0x0021, ADDRMGR 0x0023, NWK_ACTIVE_KEY_INFO 0x003A,
NWK_ALTERN_KEY_INFO 0x003B, APS_LINK_KEY_TABLE 0x004C, PRECFGKEY 0x0062, PRECFGKEYS_ENABLE 0x0063, TCLK_SEED 0x0101.
Legacy tables (<= Z-Stack 3.0.x, read until first missing id): NWK_SEC_MATERIAL 0x0075 (12), TCLK_TABLE 0x0111 (239),
APS_LINK_KEY_DATA 0x0201 (255).
Extended (Z-Stack 3.x.0, sysid ZSTACK=1): ADDRMGR 0x01, TCLK_TABLE 0x04, APS_KEY_DATA_TABLE 0x06,
NWK_SEC_MATERIAL_TABLE 0x07.
- Struct alignment: CC2652/CC1352 ("aligned", u16/u32 on even offsets) vs CC2530/CC2531 ("unaligned");
  detected from NIB length (`detectTiAlignment`).
- NIB gives PAN id, ExtPAN, channel, channel list, nwkUpdateId, SecurityLevel.
- Network key: NWK_ACTIVE_KEY_INFO (seq + key); frame counter from NWK_SEC_MATERIAL entry matching ExtPAN
  (or the generic entry).
- Devices: ADDRMGR entries (user flags Assoc 0x01 / Security 0x02); link keys either from APS key data
  (with TCLK table counters) or derived from TCLK_SEED: key = seed rotated by `shift`, XOR IEEE (`deriveTclkKey`);
  `findTclkSeedShift` recovers shift.
- Old XZG-MT dumps (v1, hex strings with damaged bytes) are repaired with `repairLegacyValue`; unknown bytes warn.

### Silabs EmberZNet (NVM3 tokens, XZG-MT `xzg-mt-silabs-nvm3` v2)
Creator keys: NODE_DATA 0x1EE64 (PAN, ExtPAN, channel, nwkUpdateId, txPower), KEYS 0x1EB79 (network key + seq),
NONCE_COUNTER 0x1E563 (NWK frame counter in units of 4096: counter = token << 12 | 1; on restore token = ceil(counter / 4096)), ALTERNATE_KEY 0x1E475, TRUST_CENTER 0x1E124 (TC EUI64 + mode + key),
NETWORK_MANAGEMENT 0x1E125 (channel mask), RESTORED_EUI64 0x1E12A, CHILD_TABLE 0x10580, KEY_TABLE 0x10600.
- With PSA key storage (`psaKeyStorage`), keys in tokens are zeroed; the restore path imports them into PSA.
- Token restore uses the token table of the running firmware (template); missing tokens -> warning, not error.
- Child table -> devices with `is_child`; key table -> link keys with counters.

### Firmware wish list
- Expose these items over the serial API (ZNP SYS_OSAL_NV_READ/EXT, EZSP getTokenData) — already present.
- Keep NV/token ids stable; a native "export OCB" command could reuse the mapping above.

### Hardware findings (CC2652P7, Z-Stack 20261207, 2026-12-29)
- `nwkKeyDescriptor` (NV 0x003A/0x003B) is packed: 17 bytes even on aligned (CC26xx) builds. An 18-byte write is rejected.
- Do NOT wipe by deleting NV items one by one before a restore: afterwards `osalNvItemInit` and `SYS_NV_CREATE` report
  success/created but create nothing, so the NIB cannot be written. Recovery: set ZCD_NV_STARTUP_OPTION (0x0003) = 0x03,
  reset, start the stack once (ZDO_STARTUP_FROM_APP) so it creates the NIB, then restore over the existing items.
- Verified round trip: export OCB -> clear -> form -> restore OCB -> start (devState 9) -> export: PAN, ext PAN, channel,
  mask, update id, IEEE, security level, key and key sequence equal; frame counter +3750 (>= the 2500 margin; Z-Stack
  rounds the stored counter up on start).
