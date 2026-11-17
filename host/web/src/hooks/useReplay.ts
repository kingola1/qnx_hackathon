import { useCallback, useEffect, useRef, useState } from "react";
import type { ReplaySpeed, SessionDetail, SessionSummary, StoredEvent } from "../types";

/** Playback advances virtual time by TICK_MS * speed on every timer tick. */
const TICK_MS = 50;

export interface ReplayCallbacks {
  /** Append replayed events to the same store the live batches feed. */
  onBatch(events: StoredEvent[]): void;
  /** Replace the store contents (used when scrubbing). */
  onReplace(events: StoredEvent[]): void;
  /** Empty the store when entering replay or returning to live. */
  onReset(): void;
}

export interface ReplayController {
  sessions: SessionSummary[];
  selected: string;
  setSelected(name: string): void;
  detail: SessionDetail | null;
  /** True while a session is loaded; live batches are suppressed in this mode. */
  active: boolean;
  playing: boolean;
  speed: ReplaySpeed;
  setSpeed(speed: ReplaySpeed): void;
  position: number;
  total: number;
  error: string;
  loading: boolean;
  refresh(): Promise<void>;
  load(): Promise<void>;
  togglePlay(): void;
  seek(position: number): void;
  stop(): void;
}

/**
 * Session loading and playback. Stored events carry the original `receivedAt`
 * timestamps, so gaps between them are scaled by `speed` during playback. Events
 * due in the same 50 ms tick are delivered together, which keeps React updates
 * bounded without changing the playback timing.
 */
export function useReplay(callbacks: ReplayCallbacks): ReplayController {
  const callbacksRef = useRef(callbacks);
  callbacksRef.current = callbacks;

  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [selected, setSelected] = useState("");
  const [detail, setDetail] = useState<SessionDetail | null>(null);
  const [position, setPosition] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<ReplaySpeed>(1);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  /** Bumped on seek/restart so the timer restarts from the new playhead. */
  const [epoch, setEpoch] = useState(0);
  const positionRef = useRef(0);

  const refresh = useCallback(async () => {
    try {
      const response = await fetch("/api/sessions", { cache: "no-store" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body: unknown = await response.json();
      if (!Array.isArray(body)) throw new Error("expected an array");
      setSessions(body as SessionSummary[]);
      setError("");
    } catch (cause) {
      setError(`Cannot list sessions: ${(cause as Error).message}`);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (selected === "" && sessions.length > 0) setSelected(sessions[0].name);
  }, [sessions, selected]);

  const load = useCallback(async () => {
    const name = selected.trim();
    if (name === "") {
      setError("Choose a session first");
      return;
    }
    setLoading(true);
    setError("");
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(name)}`, { cache: "no-store" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = (await response.json()) as SessionDetail;
      if (!Array.isArray(body.events)) throw new Error("malformed session response");
      positionRef.current = 0;
      setPosition(0);
      setEpoch((value) => value + 1);
      setDetail(body);
      setPlaying(body.events.length > 0);
      // Replay owns the visible event store from here until "Return to live".
      callbacksRef.current.onReset();
    } catch (cause) {
      setError(`Load failed: ${(cause as Error).message}`);
    } finally {
      setLoading(false);
    }
  }, [selected]);

  useEffect(() => {
    if (detail === null || !playing) return;
    const events = detail.events;
    if (positionRef.current >= events.length) {
      setPlaying(false);
      return;
    }

    // Resume at the timestamp of the last delivered event so pause/seek/speed
    // changes never cause a catch-up burst.
    const anchor = events[Math.max(0, positionRef.current - 1)]?.receivedAt ?? Date.now();
    let virtualMs = 0;
    let lastTick = performance.now();
    const timer = window.setInterval(() => {
      const now = performance.now();
      virtualMs += (now - lastTick) * speed;
      lastTick = now;
      const cutoff = anchor + virtualMs;
      let next = positionRef.current;
      while (next < events.length && events[next].receivedAt <= cutoff) next += 1;
      if (next > positionRef.current) {
        const batch = events.slice(positionRef.current, next);
        positionRef.current = next;
        setPosition(next);
        callbacksRef.current.onBatch(batch);
      }
      if (next >= events.length) setPlaying(false);
    }, TICK_MS);
    return () => window.clearInterval(timer);
  }, [detail, playing, speed, epoch]);

  const seek = useCallback(
    (value: number) => {
      if (detail === null) return;
      const next = Math.max(0, Math.min(detail.events.length, Math.trunc(value)));
      positionRef.current = next;
      setPosition(next);
      setEpoch((current) => current + 1);
      callbacksRef.current.onReplace(detail.events.slice(0, next));
    },
    [detail],
  );

  const togglePlay = useCallback(() => {
    if (detail === null) return;
    if (positionRef.current >= detail.events.length) {
      positionRef.current = 0;
      setPosition(0);
      setEpoch((value) => value + 1);
      callbacksRef.current.onReset();
      setPlaying(true);
      return;
    }
    setPlaying((value) => !value);
  }, [detail]);

  const stop = useCallback(() => {
    setPlaying(false);
    setDetail(null);
    positionRef.current = 0;
    setPosition(0);
    setEpoch((value) => value + 1);
    callbacksRef.current.onReset();
    setError("");
  }, []);

  return {
    sessions,
    selected,
    setSelected,
    detail,
    active: detail !== null,
    playing,
    speed,
    setSpeed,
    position,
    total: detail?.events.length ?? 0,
    error,
    loading,
    refresh,
    load,
    togglePlay,
    seek,
    stop,
  };
}
