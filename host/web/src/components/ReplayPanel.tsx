import type { ReplayController } from "../hooks/useReplay";
import type { ReplaySpeed } from "../types";

interface Props {
  replay: ReplayController;
}

const SPEEDS: ReplaySpeed[] = [1, 2, 5, 10];

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function ReplayPanel({ replay }: Props) {
  const { detail } = replay;
  const percent = replay.total > 0 ? (replay.position / replay.total) * 100 : 0;

  return (
    <section className="panel panel-wide">
      <div className="panel-heading">
        <h2>Replay</h2>
        <span className="muted mono">
          {detail
            ? `${detail.name}${detail.truncated ? " · last 10,000 events only" : ""}`
            : "session recordings · JSONL"}
        </span>
      </div>

      <div className="replay-controls">
        <div className="replay-row">
          <label htmlFor="replay-session">Session</label>
          <select
            id="replay-session"
            value={replay.selected}
            onChange={(event) => replay.setSelected(event.target.value)}
          >
            {replay.sessions.length === 0 && <option value="">No sessions found</option>}
            {replay.sessions.map((session) => (
              <option key={session.name} value={session.name}>
                {session.name} · {session.eventCount ?? session.size} events · {formatBytes(session.bytes)}
              </option>
            ))}
          </select>
          <button type="button" onClick={() => void replay.refresh()}>Refresh</button>
          <button type="button" onClick={() => void replay.load()} disabled={replay.selected === "" || replay.loading}>
            {replay.loading ? "Loading…" : "Load"}
          </button>
        </div>

        <div className="replay-row">
          <button type="button" onClick={replay.togglePlay} disabled={detail === null}>
            {replay.playing ? "Pause" : "Play"}
          </button>
          <button type="button" onClick={replay.stop} disabled={detail === null}>
            Stop · Return to live
          </button>
          <label htmlFor="replay-speed">Speed</label>
          <select
            id="replay-speed"
            value={String(replay.speed)}
            onChange={(event) => replay.setSpeed(Number(event.target.value) as ReplaySpeed)}
          >
            {SPEEDS.map((value) => (
              <option key={value} value={value}>{value}x</option>
            ))}
          </select>
        </div>

        <div className="replay-row replay-scrub-row">
          <label htmlFor="replay-scrub">Position</label>
          <input
            id="replay-scrub"
            className="replay-scrub"
            type="range"
            min={0}
            max={Math.max(1, replay.total)}
            value={replay.position}
            disabled={detail === null}
            onChange={(event) => replay.seek(Number(event.target.value))}
          />
          <span className="mono">
            {replay.position.toLocaleString()} / {replay.total.toLocaleString()} events
          </span>
          <span className="replay-progress mono">{percent.toFixed(1)}%</span>
        </div>
      </div>

      {replay.error && <p className="bad-text small">{replay.error}</p>}
      <p className="muted small">
        Replay drives Messages, Latency, Timeline and Contracts from stored events. Live TCP batches are
        ignored while a session is loaded; “Return to live” clears replayed rows and resumes live batches.
      </p>
    </section>
  );
}
