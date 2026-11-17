import { useMemo } from "react";
import { isMsgEvent, type StoredEvent } from "../types";

interface Props {
  events: StoredEvent[];
  selected: StoredEvent | null;
  onSelect(event: StoredEvent): void;
}

function formatTimestamp(ts: number | undefined): string {
  return typeof ts === "number" ? `${(ts / 1_000_000).toFixed(1)} ms` : "—";
}

export function MessagesPanel({ events, selected, onSelect }: Props) {
  const messages = useMemo(
    () => events.filter(isMsgEvent).slice(-150).reverse(),
    [events],
  );

  return (
    <section className="panel panel-wide">
      <div className="panel-heading">
        <h2>Messages</h2>
        <span className="muted mono">{messages.length} recent requests</span>
      </div>

      <div className="messages-body">
        <div className="table-scroll">
          <table className="data-table">
            <thead>
              <tr>
                <th>seq</th>
                <th>time</th>
                <th>id</th>
                <th>lat µs</th>
                <th>up µs</th>
                <th>gap µs</th>
                <th>st</th>
                <th>fault</th>
                <th>speed</th>
              </tr>
            </thead>
            <tbody>
              {messages.length === 0 && (
                <tr>
                  <td colSpan={9} className="empty-cell">Waiting for messages…</td>
                </tr>
              )}
              {messages.map((event) => {
                const speed = event.decoded?.values.speed_mmps;
                const isSelected =
                  selected !== null &&
                  selected.receivedAt === event.receivedAt &&
                  selected.id === event.id;
                return (
                  <tr
                    key={`${event.receivedAt}-${event.id}`}
                    className={`${isSelected ? "row-selected" : ""} ${event.stalled ? "row-stalled" : event.hit === false ? "row-miss" : ""}`}
                    onClick={() => onSelect(event)}
                  >
                    <td className="mono">{String(event.seq ?? "—")}</td>
                    <td className="mono">{formatTimestamp(event.ts_ns)}</td>
                    <td className="mono">{event.id}</td>
                    <td className="mono">{event.hit === false ? <strong>{event.lat_us}</strong> : event.lat_us}</td>
                    <td className="mono">{event.up_us}</td>
                    <td className="mono">{event.gap_us}</td>
                    <td><span className={`status-tag status-${event.st}`}>{event.st}</span></td>
                    <td>{event.fault ?? "—"}</td>
                    <td className="mono">{typeof speed === "number" ? speed : "—"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        <aside className="detail-pane">
          <h3>Selected reading</h3>
          {selected === null ? (
            <p className="muted">Click a row to inspect the decoded payload and raw bytes.</p>
          ) : (
            <>
              <dl className="detail-meta">
                <dt>verdict</dt>
                <dd className={selected.hit ? "good-text" : "bad-text"}>
                  {selected.hit ? "hit" : "miss"}
                </dd>
                <dt>reason</dt>
                <dd>{selected.missReason ?? "—"}</dd>
                <dt>st</dt>
                <dd>{selected.st}</dd>
              </dl>
              <h4>Decoded fields</h4>
              <table className="data-table compact">
                <thead>
                  <tr><th>field</th><th>offset</th><th>value</th></tr>
                </thead>
                <tbody>
                  {(selected.decoded?.fields ?? []).map((field) => (
                    <tr key={field.name} className={field.valid ? "" : "row-miss"}>
                      <td>{field.name}</td>
                      <td className="mono">{field.offset}</td>
                      <td className="mono">{String(field.value)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {(selected.validationErrors?.length ?? 0) > 0 && (
                <p className="bad-text small">
                  {selected.validationErrors?.join(" · ")}
                </p>
              )}
              <h4>Raw hex ({selected.data?.length ?? 0} chars)</h4>
              <code className="hex-block">{selected.data ?? "—"}</code>
            </>
          )}
        </aside>
      </div>
    </section>
  );
}
