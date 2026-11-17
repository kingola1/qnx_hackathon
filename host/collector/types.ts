export type WireEventType = "hello" | "msg" | "srv" | "ack";
export type MessageStatus = "ok" | "dropped" | "err";
export type UpstreamState = "down" | "up";

/** Events emitted by the proxy, one JSON object per line (DESIGN.md §4). */
export interface HelloEvent {
  t: "hello";
  v: number;
  mount: string;
  upstream: string;
}

export interface MsgEvent {
  t: "msg";
  id: number;
  ts_ns: number;
  pid: number;
  n: number;
  up_us: number;
  lat_us: number;
  gap_us: number;
  st: MessageStatus;
  fault: string | null;
  lost: number;
  data: string;
}

export interface SrvEvent {
  t: "srv";
  state: UpstreamState;
}

export interface AckEvent {
  t: "ack";
  cmd: string;
  ok: boolean;
}

export type WireEvent = HelloEvent | MsgEvent | SrvEvent | AckEvent;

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
  /** Human-readable validation messages (kept for backwards compatibility). */
  errors: string[];
  /** Schema field names that failed validation, e.g. ["magic", "speed_mmps"]. */
  fieldErrors: string[];
}

/** An event enriched with host-side classification, ready for storage or the UI. */
export interface StoredEvent {
  type: WireEventType;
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
  /** Structured companion to validationErrors: names of the failing schema fields. */
  fieldErrors?: string[];
  hit?: boolean;
  stalled?: boolean;
  missReason?: string | null;
}

export interface RuntimeState {
  proxyConnected: boolean;
  upstreamState: UpstreamState;
  mount: string | null;
  upstream: string | null;
  lastAck: { cmd: string; ok: boolean } | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isNumeric(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** Validates the minimal shape of a wire event; unknown lines are ignored. */
export function isWireEvent(value: unknown): value is WireEvent {
  if (!isRecord(value)) return false;
  switch (value.t) {
    case "hello":
      return isNumeric(value.v) && typeof value.mount === "string" && typeof value.upstream === "string";
    case "msg":
      return (
        isNumeric(value.id) &&
        isNumeric(value.ts_ns) &&
        isNumeric(value.pid) &&
        isNumeric(value.n) &&
        isNumeric(value.up_us) &&
        isNumeric(value.lat_us) &&
        isNumeric(value.gap_us) &&
        isNumeric(value.lost) &&
        (value.st === "ok" || value.st === "dropped" || value.st === "err") &&
        (value.fault === null || typeof value.fault === "string") &&
        typeof value.data === "string"
      );
    case "srv":
      return value.state === "down" || value.state === "up";
    case "ack":
      return typeof value.cmd === "string" && typeof value.ok === "boolean";
    default:
      return false;
  }
}

export function parseWireEvent(line: string): WireEvent | null {
  try {
    const parsed: unknown = JSON.parse(line);
    return isWireEvent(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
