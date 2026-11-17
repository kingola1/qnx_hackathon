import { useCallback, useRef, useState } from "react";
import { ChaosPanel } from "./components/ChaosPanel";
import { ContractsPanel } from "./components/ContractsPanel";
import { LatencyChart } from "./components/LatencyChart";
import { MessagesPanel } from "./components/MessagesPanel";
import { ReplayPanel } from "./components/ReplayPanel";
import { Timeline } from "./components/Timeline";
import { useCollectorSocket } from "./hooks/useCollectorSocket";
import { useReplay } from "./hooks/useReplay";
import type { ServerMessage, StatusMessage, StoredEvent } from "./types";

const EVENT_LIMIT = 2000;

export default function App() {
  const [events, setEvents] = useState<StoredEvent[]>([]);
  const [status, setStatus] = useState<StatusMessage | null>(null);
  const [selected, setSelected] = useState<StoredEvent | null>(null);

  // Replay writes into the very same event store that live batches feed, so
  // Messages, Latency, Timeline and Contracts need no replay-specific code.
  const replay = useReplay({
    onBatch: (batch) => setEvents((previous) => [...previous, ...batch].slice(-EVENT_LIMIT)),
    onReplace: (batch) => setEvents(batch.slice(-EVENT_LIMIT)),
    onReset: () => {
      setEvents([]);
      setSelected(null);
    },
  });
  const replayActiveRef = useRef(replay.active);
  replayActiveRef.current = replay.active;

  const onMessage = useCallback((message: ServerMessage) => {
    if (message.type === "status") {
      setStatus(message);
      return;
    }
    // While a session is loaded, live TCP events are ignored rather than
    // buffered: the visible store must contain replayed events only.
    if (replayActiveRef.current) return;
    if (message.type === "snapshot") {
      setEvents(message.events.slice(-EVENT_LIMIT));
    } else {
      setEvents((previous) => [...previous, ...message.events].slice(-EVENT_LIMIT));
    }
  }, []);

  const { connected, sendCommand: sendCollectorCommand } = useCollectorSocket(onMessage);
  const sendCommand = useCallback(
    (line: string) => {
      if (replayActiveRef.current) return;
      sendCollectorCommand(line);
    },
    [sendCollectorCommand],
  );
  const budgetUs = status?.config.budgetUs ?? 15000;

  return (
    <div className="app">
      <header className="app-header">
        <div>
          <h1>Interlink</h1>
          <p className="subtitle">Live sensor interception · deadline observability · fault injection</p>
        </div>
        <div className="header-badges">
          <span className={`badge ${replay.active ? "badge-replay" : "badge-live"}`}>
            {replay.active ? "REPLAY" : "LIVE"}
          </span>
          <span className={`badge ${connected ? "badge-good" : "badge-bad"}`}>
            UI {connected ? "online" : "reconnecting"}
          </span>
          <span className={`badge ${status?.proxyConnected ? "badge-good" : "badge-bad"}`}>
            Proxy {status?.proxyConnected ? "connected" : "offline"}
          </span>
          <span className="muted mono">budget {budgetUs.toLocaleString()} µs</span>
        </div>
      </header>

      <main className="layout">
        <ReplayPanel replay={replay} />
        <MessagesPanel events={events} selected={selected} onSelect={setSelected} />
        <ContractsPanel events={events} />
        <LatencyChart events={events} budgetUs={budgetUs} />
        <Timeline events={events} />
        <ChaosPanel status={status} sendCommand={sendCommand} disabled={replay.active} />
      </main>
    </div>
  );
}
