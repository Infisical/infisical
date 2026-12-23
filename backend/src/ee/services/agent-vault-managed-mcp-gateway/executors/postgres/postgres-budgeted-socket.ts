import net from "node:net";
import { Duplex } from "node:stream";

const budgetExceededError = (budget: number) =>
  Object.assign(new Error(`the database sent more than the ${budget} bytes one query may receive`), {
    name: "PostgresBudgetExceededError"
  });

/**
 * A TCP socket that destroys itself once it has received more than its budget. pg reads in flowing mode and buffers a
 * whole message before parsing it, so this is the only bound on what one row, or a flood of notices, can make the pod
 * hold. pg wraps TLS around whatever stream it is given, so every ciphertext byte passes here too.
 */
export class BudgetedSocket extends Duplex {
  received = 0;

  // Where the socket was asked to connect, for tests that check it is the address that was checked.
  connectedTo: { host: string; port: number } | null = null;

  private readonly socket = new net.Socket();

  constructor(
    private readonly budget: number,
    private readonly onBudgetExceeded: () => void
  ) {
    super();
    this.socket.on("data", (chunk: Buffer) => {
      this.received += chunk.length;
      if (this.received > this.budget) {
        this.onBudgetExceeded();
        this.destroy(budgetExceededError(this.budget));
        return;
      }
      if (!this.push(chunk)) this.socket.pause();
    });
    this.socket.on("end", () => this.push(null));
    this.socket.on("error", (error) => this.destroy(error));
    this.socket.on("close", () => this.destroy());
    this.socket.on("connect", () => this.emit("connect"));
  }

  connect(port: number, host: string) {
    this.connectedTo = { host, port };
    this.socket.connect(port, host);
    return this;
  }

  setNoDelay(noDelay?: boolean) {
    this.socket.setNoDelay(noDelay);
    return this;
  }

  setKeepAlive(enable?: boolean, initialDelay?: number) {
    this.socket.setKeepAlive(enable, initialDelay);
    return this;
  }

  ref() {
    this.socket.ref();
    return this;
  }

  unref() {
    this.socket.unref();
    return this;
  }

  // eslint-disable-next-line no-underscore-dangle
  _read() {
    this.socket.resume();
  }

  // eslint-disable-next-line no-underscore-dangle
  _write(chunk: Buffer, encoding: BufferEncoding, callback: (error?: Error | null) => void) {
    this.socket.write(chunk, encoding, callback);
  }

  // eslint-disable-next-line no-underscore-dangle
  _final(callback: (error?: Error | null) => void) {
    this.socket.end(callback);
  }

  // eslint-disable-next-line no-underscore-dangle
  _destroy(error: Error | null, callback: (error?: Error | null) => void) {
    this.socket.destroy();
    callback(error);
  }
}
