import "./dom-stub";
import assert from "node:assert/strict";
import test from "node:test";
import { crc16 } from "../utils/crc";
import { SilabsTools, SlHost, NoBootableApplicationError } from "./sl";

const MENU = "\r\nGecko Bootloader v3.02.01\r\n1. upload gbl\r\n2. run\r\n3. ebl info\r\nBL > ";

const prbs = (() => {
  const seq: number[] = [];
  let r = 0x42;
  for (let i = 0; i < 256; i++) {
    seq.push(r);
    r = r & 1 ? (r >> 1) ^ 0xb8 : r >> 1;
  }
  return seq;
})();

function ashFrame(body: number[]): Uint8Array {
  const crc = crc16(Uint8Array.from(body), 0xffff);
  const out: number[] = [];
  for (const b of [...body, crc >> 8, crc & 0xff]) {
    if ([0x7e, 0x7d, 0x11, 0x13, 0x18, 0x1a].includes(b)) out.push(0x7d, b ^ 0x20);
    else out.push(b);
  }
  return Uint8Array.from([...out, 0x7e]);
}

/** EFR32 behind a USB bridge: an EZSP application and/or a Gecko Bootloader. Pin resets do nothing. */
class FakeChip {
  mode: "app" | "bl" = "app";
  appBaud = 115200;
  hasApp = true;
  ctsGated = false;
  needsHardwareFlow = false;
  ignoreRst = 0;
  rstackReason = 0x0b;

  baud = 115200;
  rts = false;
  hwFlow = false;
  rstCount = 0;
  resets = 0;
  ashInBootloader = 0;
  blKeys = "";
  opened: string[] = [];
  /** What follows the ACKed EOT; null: nothing. "split" sends the ACK and the status in separate chunks. */
  uploadReply: string | null = "\r\nSerial upload complete\r\n\0";
  uploadReplySplit = false;
  startsXmodem = true;
  private uploading = false;
  private held: Uint8Array[] = [];
  private listeners = new Set<(d: Uint8Array) => void>();
  private ackNum = 0;
  private frmNum = 0;

  link = {
    write: async (d: Uint8Array) => this.receive(d),
    onData: (cb: (d: Uint8Array) => void) => void this.listeners.add(cb),
    offData: (cb: (d: Uint8Array) => void) => void this.listeners.delete(cb),
  };

  rtsHistory: boolean[] = [];
  host: SlHost = {
    changeBaud: async (b) => {
      this.baud = b;
      this.hwFlow = false;
      this.setRts(false);
      this.opened.push(String(b));
    },
    openHardwareFlow: async (b) => {
      this.baud = b;
      this.hwFlow = true;
      this.opened.push(`${b}hw`);
    },
    makeReset: async (_gate, idle) => {
      this.resets++;
      this.setRts(idle);
    },
    setIdleLines: async (asserted) => this.setRts(asserted),
    canDriveRts: () => true,
  };

  private setRts(v: boolean) {
    this.rts = v;
    this.rtsHistory.push(v);
    if (v) for (const d of this.held.splice(0)) this.deliver(d);
  }

  send(d: Uint8Array) {
    if (this.ctsGated && !this.rts) this.held.push(d);
    else this.deliver(d);
  }

  private deliver(d: Uint8Array) {
    setTimeout(() => this.listeners.forEach((cb) => cb(d)), 1);
  }

  private receive(d: Uint8Array) {
    if (this.mode === "bl") {
      if (this.baud !== 115200) return;
      if (this.uploading) {
        if (d[0] !== 0x04) return this.send(Uint8Array.of(0x06));
        this.uploading = false;
        const tail = new TextEncoder().encode(this.uploadReply === null ? "" : this.uploadReply + MENU);
        if (this.uploadReplySplit) {
          this.send(Uint8Array.of(0x06));
          if (tail.length) this.send(tail);
        } else this.send(Uint8Array.from([0x06, ...tail]));
        return;
      }
      if (d.includes(0x7e)) this.ashInBootloader++;
      const key = new TextDecoder().decode(d);
      this.blKeys += key;
      if (key === "1") {
        if (!this.startsXmodem) return;
        this.uploading = true;
        this.send(Uint8Array.of(0x43));
      } else if (key === "2" && this.hasApp) this.mode = "app";
      else if (/[23]/.test(key)) this.send(new TextEncoder().encode(MENU));
      return;
    }
    if (this.baud !== this.appBaud || (this.needsHardwareFlow && !this.hwFlow)) return;
    const flags = d.lastIndexOf(0x7e);
    if (flags < 0) return;
    const start = d.lastIndexOf(0x7e, flags - 1) + 1;
    const raw: number[] = [];
    for (let i = start; i < flags; i++) raw.push(d[i] === 0x7d ? d[++i] ^ 0x20 : d[i]);
    const control = raw[0];
    if (control === 0xc0) {
      this.rstCount++;
      if (this.ignoreRst > 0) {
        this.ignoreRst--;
        return;
      }
      this.ackNum = this.frmNum = 0;
      this.send(ashFrame([0xc1, 0x02, this.rstackReason]));
    } else if ((control & 0x80) === 0) {
      const req = raw.slice(1, -2).map((b, i) => b ^ prbs[i]);
      this.ackNum = ((control >> 4) + 1) & 7;
      const id = req[3] | (req[4] << 8);
      const body =
        id === 0x00
          ? [13, 2, 0x00, 0x74]
          : id === 0x0b
            ? [4, 0x54, 0x45, 0x53, 0x54]
            : id === 0x26
              ? [1, 2, 3, 4, 5, 6, 7, 8]
              : [0, 0];
      const payload = [req[0], 0x80, 0x01, req[3], req[4], ...body].map((b, i) => b ^ prbs[i]);
      const control2 = (this.frmNum << 4) | this.ackNum;
      this.frmNum = (this.frmNum + 1) & 7;
      this.send(ashFrame([control2, ...payload]));
      if (id === 0x8f) this.mode = "bl";
    }
  }
}

function setup(props: Partial<FakeChip>) {
  const chip = Object.assign(new FakeChip(), props);
  const logs: string[] = [];
  const tools = new SilabsTools(chip.link, chip.host);
  tools.setLogger((m) => logs.push(m));
  return { chip, tools, logs };
}

const concurrent = { concurrency: true };

test("SilabsTools with a mock chip", concurrent, async (t) => {
  const cases: Array<Promise<void>> = [];
  const it = (name: string, fn: () => Promise<void>) => cases.push(t.test(name, fn));

  it("RST is sent again after a ready timeout", async () => {
    const { chip, tools } = setup({ ignoreRst: 2 });
    await assert.rejects(tools.getApplicationVersion(false, false, 400), /EZSP reset/);
    assert.equal(chip.rstCount, 2); // initial + one repeat inside the window
    const r = await tools.getApplicationVersion(false, false, 400);
    assert.equal(chip.rstCount, 3);
    assert.equal(r.deviceModel, "TEST TEST");
  });

  it("the same EZSP client sends RST again after a timeout (shared scan client)", async () => {
    const { chip, tools } = setup({ ignoreRst: 2 });
    await assert.rejects(tools.startPacketMonitor(11), /EZSP reset/);
    await tools.startPacketMonitor(11);
    assert.equal(chip.rstCount, 3);
  });

  it("RSTACK with another reset reason is not a reply to our RST", async () => {
    const { chip, tools, logs } = setup({ rstackReason: 0x02 });
    await assert.rejects(tools.getApplicationVersion(false, false, 300), /EZSP reset/);
    assert.ok(logs.some((l) => /ignoring RSTACK/.test(l)));
    chip.rstackReason = 0x0b;
    await tools.getApplicationVersion(false, false, 300);
  });

  it("chip that transmits only while RTS is asserted, NCP at 460800 with the selector at 115200", async () => {
    const { tools } = setup({ ctsGated: true, appBaud: 460800 });
    const r = await tools.probe("ezsp", 115200, true, true);
    assert.equal(r.baudrate, 460800);
    assert.equal(r.firmwareType, "ezsp");
  });

  it("gated board: a CTS-gated NCP is found in the fixed idle state (DTR+RTS asserted)", async () => {
    const { chip, tools } = setup({ ctsGated: true });
    const r = await tools.probe("ezsp", 115200, true, true);
    assert.equal(r.baudrate, 115200);
    assert.equal(chip.rts, true);
  });

  it("directly wired board: RTS (its RESET) is never left asserted", async () => {
    const { chip, tools } = setup({ appBaud: 460800 });
    const r = await tools.probe("ezsp", 115200, true, false);
    assert.equal(r.baudrate, 460800);
    assert.ok(chip.rtsHistory.length > 0 && !chip.rtsHistory.includes(true));
  });

  it("bootloader menu is left with a single `2`, no ASH byte reaches the bootloader", async () => {
    const { chip, tools } = setup({ mode: "bl", ctsGated: true, appBaud: 460800 });
    const r = await tools.probe("auto", 115200, true, true);
    assert.equal(r.baudrate, 460800);
    assert.equal(chip.ashInBootloader, 0);
    assert.ok(chip.blKeys.endsWith("2"));
  });

  it("menu back after `2` means no bootable application", async () => {
    const { chip, tools } = setup({ mode: "bl", hasApp: false });
    await assert.rejects(tools.runApplication(), NoBootableApplicationError);
    await assert.rejects(tools.getApplicationVersion(), /in the bootloader/);
    const r = await tools.probe("auto", 115200, true, false);
    assert.equal(r.bootloaderOnly, true);
    assert.equal(chip.ashInBootloader, 0);
  });

  it("runApplication without a menu throws and sends no `2`", async () => {
    const { chip, tools } = setup({ mode: "bl" });
    chip.baud = 460800;
    await assert.rejects(tools.runApplication(), /Timeout waiting for bootloader version/);
    assert.equal(chip.blKeys, "");
  });

  it("IEEE read starts the application first when the chip was left in the bootloader", async () => {
    const { chip, tools } = setup({ mode: "bl" });
    await tools.getChipInfo();
    assert.deepEqual(Array.from(await tools.readSecondaryIeeeAddress()), [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.equal(chip.ashInBootloader, 0);
  });

  it("SLZB-07 preset: EZSP entry at the detected baud and menu `2`, never a pin reset", async () => {
    const { chip, tools } = setup({ ctsGated: true, appBaud: 460800 });
    tools.setBoard("no-pins");
    const found = await tools.probe("auto", 115200, true, false);
    assert.equal(found.baudrate, 460800);
    await tools.setBaud(found.baudrate);
    await tools.launchBootloaderViaEzsp();
    await tools.setBaud(115200);
    assert.equal(await tools.resyncBootloader(), "3.02.01");
    await tools.runApplication();
    assert.equal(chip.mode, "app");
    assert.equal(chip.resets, 0);
  });

  it("EZSP bootloader entry, then the menu answers although an EZSP client was used before", async () => {
    const { chip, tools } = setup({ ctsGated: true });
    tools.setBoard("gated");
    await tools.setBaud(115200);
    await tools.launchBootloaderViaEzsp();
    assert.equal(chip.mode, "bl");
    assert.equal(await tools.resyncBootloader(), "3.02.01");
  });

  it("hardware flow control is the last resort and the port is reopened normally", async () => {
    const { chip, tools } = setup({ needsHardwareFlow: true });
    const r = await tools.probe("ezsp", 115200, true, false);
    assert.equal(r.firmwareType, "ezsp");
    assert.equal(chip.opened.findIndex((o) => o.endsWith("hw")), chip.opened.length - 2);
    assert.equal(chip.opened.at(-1), "115200");
  });

  for (const uploadReplySplit of [false, true]) {
    it(`upload resolves on "complete" (status ${uploadReplySplit ? "after" : "with"} the ACK)`, async () => {
      const { tools } = setup({ mode: "bl", uploadReplySplit });
      await tools.flash(new Uint8Array(300));
      await tools.runApplication();
    });

    it(`upload rejects on "aborted" (status ${uploadReplySplit ? "after" : "with"} the ACK)`, async () => {
      const uploadReply = "\r\nSerial upload aborted\r\n\0\r\nfile error 0x\x0018\r\n";
      const { tools } = setup({ mode: "bl", uploadReplySplit, uploadReply });
      await assert.rejects(tools.flash(new Uint8Array(300)), /serial upload aborted/);
      assert.equal(await tools.resyncBootloader(), "3.02.01"); // the menu is usable again
    });
  }

  it("upload without a status is a failure, not a success", async () => {
    const { tools } = setup({ mode: "bl", uploadReply: null });
    await assert.rejects(tools.flash(new Uint8Array(300)), /upload status/);
  });

  it("upload that never starts rejects instead of hanging", async () => {
    const { tools } = setup({ mode: "bl", startsXmodem: false });
    await assert.rejects(tools.flash(new Uint8Array(300)), /did not start the XMODEM/);
  });

  await Promise.all(cases);
});
