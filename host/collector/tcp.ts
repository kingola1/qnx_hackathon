import net from "node:net";
import type { Config } from "./config";
import { parseWireEvent, type WireEvent } from "./types";

export interface ProxyCallbacks {
  onEvent(event: WireEvent): void;
  onConnection(connected: boolean): void;
}

/** TCP client that dials the proxy (the proxy is the server). */
export class ProxyClient {
  private socket: net.Socket | null = null;
  private buffer = "";
  private reconnectTimer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(
    private readonly config: Config,
    private readonly callbacks: ProxyCallbacks,
  ) {}

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.socket?.destroy();
    this.socket = null;
  }

  sendCommand(line: string): boolean {
    const clean = line.trim();
    if (!clean || clean.includes("\n") || clean.includes("\r")) return false;
    if (!this.socket || this.socket.destroyed) {
      console.warn("[cmd] proxy not connected, command dropped");
      return false;
    }
    this.socket.write(`${clean}\n`);
    return true;
  }

  private connect(): void {
    const { proxyHost, proxyPort } = this.config;
    console.log(`[proxy] connecting to ${proxyHost}:${proxyPort}`);
    const socket = net.createConnection({ host: proxyHost, port: proxyPort });
    this.socket = socket;
    socket.setEncoding("utf8");

    socket.on("connect", () => {
      this.buffer = "";
      console.log(`[proxy] connected to ${proxyHost}:${proxyPort}`);
      this.callbacks.onConnection(true);
    });

    socket.on("data", (chunk: Buffer | string) => {
      this.buffer += String(chunk);
      let newline: number;
      while ((newline = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, newline).trim();
        this.buffer = this.buffer.slice(newline + 1);
        if (!line) continue;
        const event = parseWireEvent(line);
        if (event) this.callbacks.onEvent(event);
        else console.warn(`[proxy] ignored malformed line: ${line.slice(0, 120)}`);
      }
      // A peer that never terminates a line must not grow the buffer forever.
      if (this.buffer.length > 65_536) this.buffer = "";
    });

    socket.on("error", (error: Error) => {
      console.warn(`[proxy] socket error: ${error.message}`);
    });

    socket.on("close", () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.buffer = "";
      console.log("[proxy] disconnected");
      this.callbacks.onConnection(false);
      this.scheduleReconnect();
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    console.log("[proxy] reconnecting in 1s");
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, 1000);
  }
}
