import fs from "node:fs";
import path from "node:path";
import type { Config } from "./config";
import { decodePayload } from "./schema";
import type { RuntimeState, StoredEvent, WireEvent } from "./types";

export interface StoreStats {
  total: number;
  messages: number;
  hits: number;
  misses: number;
  stalled: number;
  lost: number;
  buffered: number;
}

const MAX_EVENTS = 10_000;
const MAX_BATCH = 400;

/** In-memory ring plus an append-only JSONL recording of every event. */
export class EventStore {
  public readonly sessionPath: string;

  private readonly events: StoredEvent[] = [];
  private pending: StoredEvent[] = [];
  private total = 0;
  private messages = 0;
  private hits = 0;
  private misses = 0;
  private stalled = 0;
  private lost = 0;

  constructor(private readonly config: Config) {
    fs.mkdirSync(config.sessionDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    this.sessionPath = path.join(config.sessionDir, `${stamp}.jsonl`);
    fs.writeFileSync(this.sessionPath, "", "utf8");
    console.log(`[session] recording events to ${this.sessionPath}`);
  }

  ingest(event: WireEvent, runtime: RuntimeState): StoredEvent {
    const stored: StoredEvent = {
      type: event.t,
      receivedAt: Date.now(),
    };

    switch (event.t) {
      case "hello": {
        stored.v = event.v;
        stored.mount = event.mount;
        stored.upstream = event.upstream;
        runtime.mount = event.mount;
        runtime.upstream = event.upstream;
        runtime.upstreamState = "up";
        console.log(`[proxy] hello v=${event.v} mount=${event.mount} upstream=${event.upstream}`);
        break;
      }
      case "msg": {
        stored.id = event.id;
        stored.ts_ns = event.ts_ns;
        stored.pid = event.pid;
        stored.n = event.n;
        stored.up_us = event.up_us;
        stored.lat_us = event.lat_us;
        stored.gap_us = event.gap_us;
        stored.st = event.st;
        stored.fault = event.fault;
        stored.lost = event.lost;
        stored.data = event.data;

        const decoded = decodePayload(event.data);
        stored.decoded = decoded;
        stored.validationErrors = decoded.errors;
        stored.fieldErrors = decoded.fieldErrors;
        const seqValue = decoded.values.seq;
        if (typeof seqValue === "number") stored.seq = seqValue;

        const reasons: string[] = [];
        if (event.lat_us > this.config.budgetUs) {
          reasons.push(`lat_us ${event.lat_us} > budget ${this.config.budgetUs}`);
        }
        if (event.gap_us > this.config.deadlineUs) {
          reasons.push(`gap_us ${event.gap_us} > period+slack ${this.config.deadlineUs}`);
        }
        stored.hit = reasons.length === 0;
        stored.stalled = event.gap_us > this.config.deadlineUs;
        stored.missReason = reasons.length > 0 ? reasons.join("; ") : null;

        this.messages += 1;
        if (stored.hit) this.hits += 1;
        else this.misses += 1;
        if (stored.stalled) this.stalled += 1;
        this.lost += event.lost;
        break;
      }
      case "srv": {
        stored.state = event.state;
        runtime.upstreamState = event.state;
        console.log(`[server] upstream ${event.state}`);
        break;
      }
      case "ack": {
        stored.cmd = event.cmd;
        stored.ok = event.ok;
        runtime.lastAck = { cmd: event.cmd, ok: event.ok };
        console.log(`[ack] ${event.ok ? "ok" : "FAILED"}: ${event.cmd}`);
        break;
      }
    }

    this.events.push(stored);
    if (this.events.length > MAX_EVENTS) this.events.shift();

    this.total += 1;
    fs.appendFileSync(this.sessionPath, `${JSON.stringify(stored)}\n`, "utf8");
    this.pending.push(stored);
    return stored;
  }

  /** Last events for a newly connected browser. */
  snapshot(limit = 500): StoredEvent[] {
    return this.events.slice(-limit);
  }

  /** Events accumulated since the previous flush, capped to keep frames small. */
  flush(): StoredEvent[] {
    if (this.pending.length === 0) return [];
    const batch = this.pending;
    this.pending = [];
    return batch.length > MAX_BATCH ? batch.slice(-MAX_BATCH) : batch;
  }

  stats(): StoreStats {
    return {
      total: this.total,
      messages: this.messages,
      hits: this.hits,
      misses: this.misses,
      stalled: this.stalled,
      lost: this.lost,
      buffered: this.events.length,
    };
  }
}
