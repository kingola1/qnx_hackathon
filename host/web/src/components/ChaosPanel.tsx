import { useState } from "react";
import type { StatusMessage } from "../types";

interface Props {
  status: StatusMessage | null;
  sendCommand(line: string): void;
  /** Chaos commands must not reach the proxy while a replay owns the UI. */
  disabled?: boolean;
}

function count(value: string): string {
  return value.trim() === "" ? "1" : value.trim();
}

export function ChaosPanel({ status, sendCommand, disabled = false }: Props) {
  const [delayMs, setDelayMs] = useState("15");
  const [delayCount, setDelayCount] = useState("1");
  const [dropCount, setDropCount] = useState("1");
  const [corruptOffset, setCorruptOffset] = useState("16");
  const [corruptBytes, setCorruptBytes] = useState("00000000");
  const [corruptCount, setCorruptCount] = useState("1");
  const [error, setError] = useState("");

  const send = (line: string) => {
    setError("");
    if (disabled) {
      setError("Chaos commands are disabled during replay");
      return;
    }
    sendCommand(line);
  };

  const sendDelay = () => {
    const ms = Number(delayMs);
    if (!Number.isFinite(ms) || ms < 0) {
      setError("Delay must be a non-negative number of milliseconds");
      return;
    }
    send(`delay ${Math.trunc(ms)} ${count(delayCount)}`);
  };

  const sendDrop = () => send(`drop ${count(dropCount)}`);

  const sendCorrupt = () => {
    const bytes = corruptBytes.trim().replace(/\s+/g, "");
    if (!/^[0-9a-fA-F]+$/.test(bytes) || bytes.length % 2 !== 0) {
      setError("Corrupt bytes must be an even-length hex string");
      return;
    }
    const offset = Number(corruptOffset);
    if (!Number.isFinite(offset) || offset < 0) {
      setError("Corrupt offset must be non-negative");
      return;
    }
    send(`corrupt ${Math.trunc(offset)} ${bytes} ${count(corruptCount)}`);
  };

  const counts = status?.counts;
  const hitRate =
    counts && counts.messages > 0
      ? `${((counts.hits / counts.messages) * 100).toFixed(1)}%`
      : "—";

  return (
    <section className="panel">
      <div className="panel-heading">
        <h2>Chaos</h2>
        <span className="muted mono">commands → proxy</span>
      </div>

      <div className="chaos-status">
        <div><span className="muted">Proxy</span><strong>{status?.proxyConnected ? "connected" : "offline"}</strong></div>
        <div>
          <span className="muted">Upstream</span>
          <strong className={status?.upstreamState === "up" ? "good-text" : "bad-text"}>
            {status?.upstreamState ?? "unknown"}
          </strong>
        </div>
        <div><span className="muted">Hits / misses</span><strong>{counts?.hits ?? 0} / {counts?.misses ?? 0}</strong></div>
        <div><span className="muted">Hit rate</span><strong>{hitRate}</strong></div>
        <div><span className="muted">Stalled gaps</span><strong>{counts?.stalled ?? 0}</strong></div>
        <div><span className="muted">Ring lost</span><strong>{counts?.lost ?? 0}</strong></div>
        <div className="wide"><span className="muted">Paths</span><strong className="mono">{status?.mount ?? "—"} → {status?.upstream ?? "—"}</strong></div>
        <div className="wide"><span className="muted">Last ack</span><strong className="mono">{status?.lastAck ? `${status.lastAck.cmd} → ${status.lastAck.ok ? "ok" : "FAILED"}` : "—"}</strong></div>
        <div className="wide"><span className="muted">Session</span><strong className="mono">{status?.sessionFile ?? "—"}</strong></div>
      </div>

      <div className="chaos-controls">
        {disabled && (
          <p className="chaos-disabled-note">Replay active — commands disabled. Return to live to inject faults.</p>
        )}
        <div className="control-row">
          <label>delay</label>
          <input aria-label="delay milliseconds" type="number" min="0" value={delayMs} disabled={disabled} onChange={(event) => setDelayMs(event.target.value)} />
          <span>ms</span>
          <input aria-label="delay count" type="number" min="1" value={delayCount} disabled={disabled} onChange={(event) => setDelayCount(event.target.value)} />
          <button type="button" disabled={disabled} onClick={sendDelay}>Delay</button>
        </div>
        <div className="control-row">
          <label>drop</label>
          <input aria-label="drop count" type="number" min="1" value={dropCount} disabled={disabled} onChange={(event) => setDropCount(event.target.value)} />
          <span>replies</span>
          <button type="button" disabled={disabled} onClick={sendDrop}>Drop</button>
        </div>
        <div className="control-row">
          <label>corrupt</label>
          <input aria-label="corrupt offset" type="number" min="0" value={corruptOffset} disabled={disabled} onChange={(event) => setCorruptOffset(event.target.value)} />
          <input aria-label="corrupt hex bytes" className="hex-input" value={corruptBytes} disabled={disabled} onChange={(event) => setCorruptBytes(event.target.value)} />
          <input aria-label="corrupt count" type="number" min="1" value={corruptCount} disabled={disabled} onChange={(event) => setCorruptCount(event.target.value)} />
          <button type="button" disabled={disabled} onClick={sendCorrupt}>Corrupt</button>
        </div>
        <div className="control-row">
          <label>server</label>
          <button type="button" className="danger" disabled={disabled} onClick={() => send("kill")}>Kill upstream</button>
          <button type="button" disabled={disabled} onClick={() => send("clear")}>Clear faults</button>
        </div>
        {error && <p className="bad-text small">{error}</p>}
      </div>
    </section>
  );
}
