import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import type { Config } from "./config";
import { sensorSchema } from "./schema";
import type { EventStore, StoreStats } from "./store";
import type { RuntimeState, StoredEvent } from "./types";

export interface StatusMessage {
  type: "status";
  proxyConnected: boolean;
  upstreamState: "down" | "up";
  mount: string | null;
  upstream: string | null;
  config: {
    budgetUs: number;
    periodUs: number;
    slackUs: number;
    deadlineUs: number;
  };
  counts: StoreStats;
  lastAck: { cmd: string; ok: boolean } | null;
  sessionFile: string;
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function serveStatic(req: http.IncomingMessage, res: http.ServerResponse, webDir: string): void {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405).end("Method not allowed");
    return;
  }

  let pathname: string;
  try {
    pathname = decodeURIComponent(new URL(req.url ?? "/", "http://localhost").pathname);
  } catch {
    res.writeHead(400).end("Bad request");
    return;
  }

  const relative = pathname.replace(/^\/+/, "") || "index.html";
  let target = path.resolve(webDir, relative);
  if (target !== webDir && !target.startsWith(`${webDir}${path.sep}`)) {
    res.writeHead(403).end("Forbidden");
    return;
  }

  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
    target = path.join(webDir, "index.html"); // SPA fallback
  }
  if (!fs.existsSync(target)) {
    res.writeHead(503, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Web UI not built. Run npm run build first.");
    return;
  }

  res.writeHead(200, {
    "Content-Type": MIME_TYPES[path.extname(target).toLowerCase()] ?? "application/octet-stream",
    "Cache-Control": "no-cache",
  });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  fs.createReadStream(target).pipe(res);
}

// ---------------------------------------------------------------------------
// Replay/contracts HTTP API
// ---------------------------------------------------------------------------

const API_SCHEMA = "/api/schema";
const API_SESSIONS = "/api/sessions";
const MAX_REPLAY_EVENTS = 10_000;
const READ_CHUNK = 64 * 1024;

export interface SessionSummary {
  name: string;
  /** Number of recorded events (same value as `eventCount`). */
  size: number;
  bytes: number;
  modified: string;
  eventCount: number;
}

export interface SessionDetail {
  name: string;
  events: StoredEvent[];
  /** Total number of recorded events before the tail cap was applied. */
  total: number;
  truncated: boolean;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-cache",
  });
  res.end(payload);
}

/** Accept only a bare `*.jsonl` basename — no directories, no traversal, no hidden files. */
function sanitizeSessionName(raw: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (decoded !== path.basename(decoded) || decoded.startsWith(".")) return null;
  if (!/^[^/\\]+\.jsonl$/.test(decoded)) return null;
  return decoded;
}

/** Count newline-terminated records without loading the whole file into memory. */
function countSessionLines(filePath: string): number {
  const fd = fs.openSync(filePath, "r");
  const buffer = Buffer.allocUnsafe(READ_CHUNK);
  let position = fs.fstatSync(fd).size;
  let lines = 0;
  let lastByte = -1;
  try {
    while (position > 0) {
      const toRead = Math.min(READ_CHUNK, position);
      position -= toRead;
      const bytes = fs.readSync(fd, buffer, 0, toRead, position);
      if (bytes <= 0) break;
      if (lastByte < 0) lastByte = buffer[bytes - 1];
      for (let index = 0; index < bytes; index += 1) {
        if (buffer[index] === 0x0a) lines += 1;
      }
    }
  } finally {
    fs.closeSync(fd);
  }
  return lines + (lastByte === 0x0a || lastByte < 0 ? 0 : 1);
}

/** Read the last `limit` JSONL records. A single pass is simpler and faster
 * than stitching chunk boundaries when records are ~1 KB and sessions ~56 MB. */
function readSessionTail(filePath: string, limit: number): { events: StoredEvent[]; total: number } {
  const lines = fs.readFileSync(filePath, "utf8").split("\n").filter((line) => line.trim() !== "");
  const events: StoredEvent[] = [];
  for (const line of lines.slice(-limit)) {
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        events.push(parsed as StoredEvent);
      }
    } catch {
      // Skip malformed lines left by an older recording rather than failing the request.
    }
  }
  return { events, total: lines.length };
}

function listSessions(sessionDir: string): SessionSummary[] {
  const summaries: SessionSummary[] = [];
  for (const name of fs.readdirSync(sessionDir)) {
    if (sanitizeSessionName(name) !== name) continue;
    const fullPath = path.join(sessionDir, name);
    if (!fs.statSync(fullPath).isFile()) continue;
    const stat = fs.statSync(fullPath);
    const eventCount = countSessionLines(fullPath);
    summaries.push({
      name,
      size: eventCount,
      eventCount,
      bytes: stat.size,
      modified: stat.mtime.toISOString(),
    });
  }
  summaries.sort((a, b) => Date.parse(b.modified) - Date.parse(a.modified));
  return summaries;
}

export interface HostServerOptions {
  config: Config;
  store: EventStore;
  runtime: RuntimeState;
  sendCommand(line: string): boolean;
}

export interface HostServer {
  broadcastStatus(): void;
  close(): void;
}

export function createHostServer(options: HostServerOptions): HostServer {
  const { config, store, runtime, sendCommand } = options;
  const clients = new Set<WebSocket>();

  const statusMessage = (): StatusMessage => ({
    type: "status",
    proxyConnected: runtime.proxyConnected,
    upstreamState: runtime.upstreamState,
    mount: runtime.mount,
    upstream: runtime.upstream,
    config: {
      budgetUs: config.budgetUs,
      periodUs: config.periodUs,
      slackUs: config.slackUs,
      deadlineUs: config.deadlineUs,
    },
    counts: store.stats(),
    lastAck: runtime.lastAck,
    sessionFile: path.basename(store.sessionPath),
  });

  const broadcast = (message: object): void => {
    if (clients.size === 0) return;
    const payload = JSON.stringify(message);
    for (const client of clients) {
      if (client.readyState === WebSocket.OPEN) client.send(payload);
    }
  };

  const server = http.createServer((req, res) => {
    let pathname: string;
    try {
      pathname = decodeURIComponent(new URL(req.url ?? "/", "http://localhost").pathname);
    } catch {
      res.writeHead(400).end("Bad request");
      return;
    }

    const isApi = pathname === API_SCHEMA || pathname === API_SESSIONS || pathname.startsWith(`${API_SESSIONS}/`);
    if (isApi && req.method !== "GET") {
      res.writeHead(405).end("Method not allowed");
      return;
    }

    if (pathname === API_SCHEMA) {
      sendJson(res, 200, sensorSchema);
      return;
    }
    if (pathname === API_SESSIONS) {
      try {
        sendJson(res, 200, listSessions(config.sessionDir));
      } catch (error) {
        console.error(`[api] /api/sessions failed: ${(error as Error).message}`);
        sendJson(res, 500, { error: "unable to list sessions" });
      }
      return;
    }
    if (pathname.startsWith(`${API_SESSIONS}/`)) {
      const name = sanitizeSessionName(pathname.slice(API_SESSIONS.length + 1));
      if (name === null) {
        sendJson(res, 400, { error: "invalid session name; expected a bare *.jsonl basename" });
        return;
      }
      const fullPath = path.join(config.sessionDir, name);
      if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
        sendJson(res, 404, { error: "session not found" });
        return;
      }
      try {
        const { events, total } = readSessionTail(fullPath, MAX_REPLAY_EVENTS);
        sendJson(res, 200, { name, events, total, truncated: total > events.length });
      } catch (error) {
        console.error(`[api] /api/sessions/${name} failed: ${(error as Error).message}`);
        sendJson(res, 500, { error: "unable to read session" });
      }
      return;
    }

    serveStatic(req, res, config.webDir);
  });

  const wss = new WebSocketServer({ server, path: "/ws" });
  wss.on("connection", (socket) => {
    clients.add(socket);
    console.log("[ws] browser connected");
    socket.send(JSON.stringify({ type: "snapshot", events: store.snapshot(500) }));
    socket.send(JSON.stringify(statusMessage()));

    socket.on("message", (raw) => {
      try {
        const parsed: unknown = JSON.parse(raw.toString());
        if (typeof parsed !== "object" || parsed === null) return;
        const message = parsed as Record<string, unknown>;
        if (message.type !== "cmd" || typeof message.line !== "string") return;
        if (!sendCommand(message.line)) {
          console.warn(`[cmd] rejected command ${JSON.stringify(message.line)}`);
        }
      } catch {
        console.warn("[ws] ignored malformed command");
      }
    });

    socket.on("close", () => {
      clients.delete(socket);
      console.log("[ws] browser disconnected");
    });
    socket.on("error", () => {
      clients.delete(socket);
    });
  });

  const batchTimer = setInterval(() => {
    const events = store.flush();
    if (events.length > 0) broadcast({ type: "batch", events });
  }, 50);

  const statusTimer = setInterval(() => broadcast(statusMessage()), 2000);

  server.listen(config.port, () => {
    console.log(`[http] UI listening on http://localhost:${config.port} (WebSocket at /ws)`);
  });
  server.on("error", (error: Error) => {
    console.error(`[http] server error: ${error.message}`);
  });

  return {
    broadcastStatus: () => broadcast(statusMessage()),
    close: () => {
      clearInterval(batchTimer);
      clearInterval(statusTimer);
      for (const client of clients) client.close();
      wss.close();
      server.close();
    },
  };
}
