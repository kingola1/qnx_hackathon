export type EventType = "hello" | "msg" | "srv" | "ack";
export type MessageStatus = "ok" | "dropped" | "err";
export type UpstreamState = "down" | "up";

export interface DecodedField {
  name: string;
  offset: number;
  type: string;
  value: number | string;
  valid: boolean;
  issues: string[];
}

export interface DecodedPayload {
  size: number;
  fields: DecodedField[];
  values: Record<string, number | string>;
  errors: string[];
}

export interface StoredEvent {
  type: EventType;
  receivedAt: number;
  v?: number;
  mount?: string;
  upstream?: string;
  id?: number;
  ts_ns?: number;
  pid?: number;
  n?: number;
  up_us?: number;
  lat_us?: number;
  gap_us?: number;
  st?: MessageStatus;
  fault?: string | null;
  lost?: number;
  data?: string;
  state?: UpstreamState;
  cmd?: string;
  ok?: boolean;
  seq?: number;
  decoded?: DecodedPayload;
  validationErrors?: string[];
  /** Schema field names that failed validation (structured form of validationErrors). */
  fieldErrors?: string[];
  hit?: boolean;
  stalled?: boolean;
  missReason?: string | null;
}

export interface StatusMessage {
  proxyConnected: boolean;
  upstreamState: UpstreamState;
  mount: string | null;
  upstream: string | null;
  config: {
    budgetUs: number;
    periodUs: number;
    slackUs: number;
    deadlineUs: number;
  };
  counts: {
    total: number;
    messages: number;
    hits: number;
    misses: number;
    stalled: number;
    lost: number;
    buffered: number;
  };
  lastAck: { cmd: string; ok: boolean } | null;
  sessionFile: string;
}

export type ServerMessage =
  | { type: "snapshot"; events: StoredEvent[] }
  | { type: "batch"; events: StoredEvent[] }
  | ({ type: "status" } & StatusMessage);

/** Mirrors collector/schemas/sensor.json as served by GET /api/schema. */
export interface SchemaBit {
  name: string;
  bit: number;
  value: number;
}

export interface SchemaField {
  name: string;
  offset: number;
  type: string;
  min?: number;
  max?: number;
  expectedHex?: string;
  expectedLabel?: string;
  bits?: SchemaBit[];
  description?: string;
}

export interface SensorSchema {
  name: string;
  size: number;
  endianness: string;
  description?: string;
  fields: SchemaField[];
}

export interface SessionSummary {
  name: string;
  /** Number of recorded events (same value as eventCount). */
  size: number;
  bytes: number;
  modified: string;
  eventCount?: number;
}

export interface SessionDetail {
  name: string;
  events: StoredEvent[];
  total?: number;
  truncated?: boolean;
}

export type ReplaySpeed = 1 | 2 | 5 | 10;

export function isMsgEvent(event: StoredEvent): boolean {
  return event.type === "msg" && typeof event.lat_us === "number";
}
