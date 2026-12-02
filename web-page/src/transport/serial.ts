type NativeSerialPort = globalThis.SerialPort;

export class SerialPort {
  private port: NativeSerialPort | null = null;
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
  private onDataCbs: Array<(data: Uint8Array) => void> = [];
  private onTxCb: ((data: Uint8Array) => void) | null = null;
  private readonly bitrate: number;
  private baudRate: number;
  private hardwareFlow = false;

  constructor(bitrate: number) {
    this.bitrate = bitrate;
    this.baudRate = bitrate;
  }

  static isSupported(): boolean {
    return typeof navigator !== "undefined" && !!navigator.serial;
  }

  private startIO(): void {
    if (!this.port) return;
    // Start read loop
    const readable = this.port.readable;
    if (readable) {
      this.reader = readable.getReader();
      (async () => {
        try {
          while (true) {
            const r = this.reader;
            if (!r) break;
            const { value, done } = await r.read();
            if (done) break;
            if (value) {
              for (const cb of this.onDataCbs) {
                try {
                  cb(value);
                } catch {
                  // ignore
                }
              }
            }
          }
        } catch {
          // reader canceled/closed
        }
      })();
    }
    const writable = this.port.writable;
    if (writable) this.writer = writable.getWriter();
  }

  async requestAndOpen(): Promise<void> {
    // Must be called from a user gesture (click) to show chooser
    const port = await navigator.serial.requestPort();
    await port.open({ baudRate: this.bitrate });
    this.port = port;
    this.startIO();
  }

  async openGranted(): Promise<void> {
    const ports = await navigator.serial.getPorts?.();
    if (!ports || ports.length === 0) throw new Error("No previously granted serial ports");
    const port = ports[0];
    await port.open({ baudRate: this.bitrate });
    this.port = port;
    this.startIO();
  }

  useExistingPortAndStart(port: NativeSerialPort): void {
    this.port = port;
    this.startIO();
  }

  // async reopenWithBaudrate(baud: number): Promise<void> {
  //     const p: any = this.port as any;
  //     if (!p) throw new Error("serial not open");
  //     // Tear down current IO and re-open at new baudrate
  //     try { await this.reader?.cancel(); } catch {}
  //     try { await this.writer?.close(); } catch {}
  //     try { await p.close?.(); } catch {}
  //     await p.open?.({ baudRate: baud });
  //     this.startIO();
  // }

  /** With flowControl "hardware" the driver owns RTS/CTS until the next reopen without it. */
  async reopenWithBaudrate(
    baud: number,
    flowControl: "none" | "hardware" = "none",
  ): Promise<void> {
    const p = this.port;
    if (!p) throw new Error("serial not open");
    // Tear down current IO and re-open at new baudrate
    try {
      if (this.reader) {
        try {
          await this.reader.cancel();
        } catch {
          // ignore
        }
        try {
          this.reader.releaseLock?.();
        } catch {
          // ignore
        }
        this.reader = null;
      }
      if (this.writer) {
        try {
          // close() waits for pending writes, which never finish while CTS is inactive
          if (this.hardwareFlow) await this.writer.abort();
          else await this.writer.close();
        } catch {
          // ignore
        }
        try {
          this.writer.releaseLock?.();
        } catch {
          // ignore
        }
        this.writer = null;
      }
      try {
        await p.close();
      } catch {
        // ignore
      }
    } catch (err) {
      // leave object in consistent state on error
      this.reader = null;
      this.writer = null;
      throw err;
    }
    this.hardwareFlow = false;
    try {
      await this.openWithRetry(p, baud, flowControl);
    } catch (err) {
      // Keep the session usable at the previous rate instead of leaving the port closed
      await this.openWithRetry(p, this.baudRate).catch(() => {});
      if (this.portIsOpen(p)) this.startIO();
      throw err;
    }
    this.baudRate = baud;
    this.hardwareFlow = flowControl === "hardware";
    this.startIO();
  }

  private portIsOpen(p: NativeSerialPort): boolean {
    return !!(p.readable || p.writable);
  }

  // The OS may not have released the handle right after close() (seen on Windows)
  private async openWithRetry(
    p: NativeSerialPort,
    baud: number,
    flowControl: "none" | "hardware" = "none",
    attempts = 3,
  ): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await p.open(
          flowControl === "hardware"
            ? { baudRate: baud, flowControl }
            : { baudRate: baud },
        );
        return;
      } catch (err) {
        if (attempt >= attempts) throw err;
        await new Promise((resolve) => setTimeout(resolve, 200 * attempt));
      }
    }
  }

  // async openByPath(_path?: string): Promise<void> {
  //   // Backwards-compat: behave like requestAndOpen; web-serial has no system path
  //   await this.requestAndOpen();
  // }

  async write(data: Uint8Array): Promise<void> {
    if (!this.writer) throw new Error("serial not open");
    try {
      this.onTxCb?.(data);
    } catch {
      // ignore
    }
    await this.writer.write(data);
  }

  async setSignals(signals: SerialSignals): Promise<void> {
    const p = this.port;
    if (!p || !p.setSignals) return; // not supported on some platforms
    if (this.hardwareFlow) return; // RTS belongs to the driver
    await p.setSignals(signals);
  }

  onData(cb: (data: Uint8Array) => void) {
    this.onDataCbs.push(cb);
  }

  offData(cb: (data: Uint8Array) => void) {
    const idx = this.onDataCbs.indexOf(cb);
    if (idx >= 0) {
      this.onDataCbs.splice(idx, 1);
    }
  }

  onTx(cb: (data: Uint8Array) => void) {
    this.onTxCb = cb;
  }

  async close() {
    try {
      await this.reader?.cancel();
    } catch {
      // ignore
    }
    try {
      if (this.hardwareFlow) await this.writer?.abort();
      else await this.writer?.close();
    } catch {
      // ignore
    }
    try {
      await this.port?.close();
    } catch {
      // ignore
    }
    this.reader = null;
    this.writer = null;
    this.port = null;
    this.onDataCbs = [];
    this.onTxCb = null;
  }
}
