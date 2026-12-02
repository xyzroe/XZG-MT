import assert from "node:assert/strict";
import test from "node:test";
import { SerialPort } from "./serial";

class MockPort {
  readable: ReadableStream<Uint8Array> | null = null;
  writable: WritableStream<Uint8Array> | null = null;
  opens: number[] = [];
  constructor(private failures: (baud: number, attempt: number) => boolean) {}
  async open({ baudRate }: { baudRate: number }) {
    this.opens.push(baudRate);
    if (this.failures(baudRate, this.opens.filter((b) => b === baudRate).length)) {
      throw new Error("Failed to open serial port.");
    }
    this.readable = new ReadableStream<Uint8Array>();
    this.writable = new WritableStream<Uint8Array>();
  }
  async close() {
    this.readable = null;
    this.writable = null;
  }
}

function wrap(port: MockPort): SerialPort {
  const serial = new SerialPort(115200);
  serial.useExistingPortAndStart(port as unknown as globalThis.SerialPort);
  return serial;
}

test("baud switch retries a transiently busy port", async () => {
  const port = new MockPort((baud, attempt) => baud === 460800 && attempt === 1);
  await port.open({ baudRate: 115200 });
  const serial = wrap(port);
  await serial.reopenWithBaudrate(460800);
  assert.deepEqual(port.opens, [115200, 460800, 460800]);
  await serial.write(Uint8Array.of(1));
});

test("failed baud switch reopens at the previous rate instead of leaving the port closed", async () => {
  const port = new MockPort((baud) => baud === 460800);
  await port.open({ baudRate: 115200 });
  const serial = wrap(port);
  await assert.rejects(serial.reopenWithBaudrate(460800), /Failed to open/);
  assert.equal(port.opens.at(-1), 115200);
  await serial.write(Uint8Array.of(1));
});

test("hardware flow control is passed to open(), leaves RTS to the driver and ends with the next reopen", async () => {
  const options: SerialOptions[] = [];
  let signals = 0;
  const port = {
    readable: undefined as ReadableStream<Uint8Array> | undefined,
    writable: undefined as WritableStream<Uint8Array> | undefined,
    async open(o: SerialOptions) {
      options.push(o);
      this.readable = new ReadableStream<Uint8Array>();
      // CTS inactive: a write never completes on its own
      this.writable = new WritableStream<Uint8Array>({ write: (_d, c) => new Promise<void>((r) => c.signal.addEventListener("abort", () => r())) });
    },
    async close() {
      this.readable = this.writable = undefined;
    },
    async setSignals() {
      signals++;
    },
  };
  await port.open({ baudRate: 115200 });
  const serial = wrap(port as unknown as MockPort);
  await serial.reopenWithBaudrate(460800, "hardware");
  await serial.setSignals({ requestToSend: true });
  assert.equal(signals, 0);
  serial.write(Uint8Array.of(1)).catch(() => {});
  await serial.reopenWithBaudrate(115200);
  await serial.setSignals({ requestToSend: true });
  assert.equal(signals, 1);
  assert.deepEqual(options.slice(1), [{ baudRate: 460800, flowControl: "hardware" }, { baudRate: 115200 }]);
});
