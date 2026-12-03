import { connect as connectTcp, type Socket } from "node:net";
import { connect as connectTls, type TLSSocket } from "node:tls";

export interface IcecastSourceClientOptions {
  host: string;
  port: number;
  mountpoint: string;
  password: string;
  username?: string;
  tls?: boolean;
  connectTimeoutMs?: number;
  maxBufferedBytes?: number;
  onClose?: (error?: Error) => void;
}

type SourceSocket = Socket | TLSSocket;
type State = "idle" | "connecting" | "connected" | "closed";

/** A bounded live source connection to one Icecast mountpoint. */
export class IcecastSourceClient {
  private readonly username: string;
  private readonly connectTimeoutMs: number;
  private readonly maxBufferedBytes: number;
  private readonly onClose?: IcecastSourceClientOptions["onClose"];
  private socket?: SourceSocket;
  private state: State = "idle";
  private receivedHeaders = Buffer.alloc(0);
  private closedByCaller = false;

  constructor(private readonly options: IcecastSourceClientOptions) {
    if (!options.host.trim()) {
      throw new TypeError("Icecast host must not be empty");
    }
    if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65_535) {
      throw new RangeError("Icecast port must be an integer between 1 and 65535");
    }
    if (options.password.length === 0) {
      throw new TypeError("Icecast source password must not be empty");
    }
    if (!isSafeMountpoint(options.mountpoint)) {
      throw new TypeError("Icecast mountpoint must be a safe absolute path outside /admin");
    }
    this.username = options.username ?? "source";
    if (this.username.length === 0 || this.username.includes(":")) {
      throw new TypeError("Icecast source username must be non-empty and must not contain ':'");
    }
    this.connectTimeoutMs = options.connectTimeoutMs ?? 8_000;
    this.maxBufferedBytes = options.maxBufferedBytes ?? 1_048_576;
    this.onClose = options.onClose;
    if (!Number.isInteger(this.connectTimeoutMs) || this.connectTimeoutMs < 1) {
      throw new RangeError("connectTimeoutMs must be a positive integer");
    }
    if (!Number.isInteger(this.maxBufferedBytes) || this.maxBufferedBytes < 4_096) {
      throw new RangeError("maxBufferedBytes must be an integer of at least 4096 bytes");
    }
  }

  get connected(): boolean {
    return this.state === "connected";
  }

  /** Connect and authenticate before any Ogg bytes are written. */
  connect(): Promise<void> {
    if (this.state !== "idle") {
      return Promise.reject(new Error(`Icecast source cannot connect from state '${this.state}'`));
    }
    this.state = "connecting";
    return new Promise((resolve, reject) => {
      let settled = false;
      const timeout = setTimeout(() => fail(new Error(`Icecast connection timed out after ${this.connectTimeoutMs} ms`)), this.connectTimeoutMs);
      const finish = () => {
        if (settled) return false;
        settled = true;
        clearTimeout(timeout);
        return true;
      };
      const fail = (error: Error) => {
        if (!finish()) return;
        this.state = "closed";
        this.socket?.destroy();
        reject(error);
      };
      const onSocketReady = () => {
        const socket = this.socket;
        if (!socket || this.state !== "connecting") return;
        socket.setNoDelay(true);
        socket.write(this.makeRequest());
      };
      const socket = this.options.tls
        ? connectTls({ host: this.options.host, port: this.options.port, servername: this.options.host })
        : connectTcp({ host: this.options.host, port: this.options.port }, onSocketReady);
      this.socket = socket;
      socket.on("data", (chunk) => {
        if (this.state !== "connecting") return;
        this.receivedHeaders = Buffer.concat([this.receivedHeaders, chunk]);
        if (this.receivedHeaders.byteLength > 16_384) {
          fail(new Error("Icecast returned an oversized HTTP response header"));
          return;
        }
        const end = this.receivedHeaders.indexOf("\r\n\r\n");
        if (end < 0) return;
        const statusLine = this.receivedHeaders.subarray(0, end).toString("latin1").split("\r\n", 1)[0] ?? "";
        const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})(?:\s+(.*))?$/.exec(statusLine);
        if (!match) {
          fail(new Error("Icecast returned an invalid HTTP response"));
          return;
        }
        const status = Number(match[1]);
        if (status < 200 || status >= 300) {
          fail(new Error(`Icecast rejected source connection: ${status} ${match[2] ?? ""}`.trim()));
          return;
        }
        if (!finish()) return;
        this.state = "connected";
        resolve();
      });
      socket.on("error", (error) => {
        if (this.state === "connecting") {
          fail(new Error(`Icecast source connection failed: ${error.message}`));
        } else if (this.state === "connected") {
          this.state = "closed";
          this.onClose?.(error);
        }
      });
      socket.on("close", () => {
        if (this.state === "connecting") {
          fail(new Error("Icecast closed the source connection before accepting it"));
        } else if (this.state === "connected") {
          this.state = "closed";
          this.onClose?.(this.closedByCaller ? undefined : new Error("Icecast source connection closed"));
        }
      });
      if (this.options.tls) {
        socket.on("secureConnect", onSocketReady);
      }
    });
  }

  /** Write one already-containerized Ogg page without allowing an unbounded queue. */
  write(page: Uint8Array): void {
    if (this.state !== "connected" || !this.socket || !this.socket.writable) {
      throw new Error("Icecast source is not connected");
    }
    if (page.byteLength === 0) {
      throw new RangeError("Cannot write an empty Icecast source chunk");
    }
    if (this.socket.writableLength + page.byteLength > this.maxBufferedBytes) {
      const error = new Error(`Icecast source backpressure exceeded ${this.maxBufferedBytes} bytes`);
      this.state = "closed";
      this.socket.destroy(error);
      throw error;
    }
    this.socket.write(page);
  }

  /** End the source stream and release its socket. */
  close(): void {
    if (this.state === "closed") return;
    this.closedByCaller = true;
    const socket = this.socket;
    this.state = "closed";
    if (socket && !socket.destroyed) {
      socket.end();
    }
  }

  private makeRequest(): string {
    const authorization = Buffer.from(`${this.username}:${this.options.password}`, "utf8").toString("base64");
    const host = this.options.host.includes(":") && !this.options.host.startsWith("[")
      ? `[${this.options.host}]`
      : this.options.host;
    return [
      `SOURCE ${this.options.mountpoint} HTTP/1.0`,
      `Host: ${host}:${this.options.port}`,
      `Authorization: Basic ${authorization}`,
      "Content-Type: audio/ogg",
      "User-Agent: Multi-source-radio-audio-service/0.1",
      "\r\n",
    ].join("\r\n");
  }
}

function isSafeMountpoint(mountpoint: string): boolean {
  return mountpoint.startsWith("/") &&
    !mountpoint.startsWith("/admin/") &&
    !/[\r\n?#\u0000]/.test(mountpoint) &&
    mountpoint.length > 1;
}
