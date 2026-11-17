import { config } from "./config";
import { createHostServer } from "./server";
import { EventStore } from "./store";
import { ProxyClient } from "./tcp";
import type { RuntimeState } from "./types";

const runtime: RuntimeState = {
  proxyConnected: false,
  upstreamState: "down",
  mount: null,
  upstream: null,
  lastAck: null,
};

const store = new EventStore(config);
let broadcastStatus = (): void => {};

const proxy = new ProxyClient(config, {
  onEvent: (event) => {
    store.ingest(event, runtime);
    if (event.t === "hello" || event.t === "srv" || event.t === "ack") broadcastStatus();
  },
  onConnection: (connected) => {
    runtime.proxyConnected = connected;
    if (!connected) runtime.upstreamState = "down";
    broadcastStatus();
  },
});

const hostServer = createHostServer({
  config,
  store,
  runtime,
  sendCommand: (line) => proxy.sendCommand(line),
});
broadcastStatus = hostServer.broadcastStatus;

console.log(
  `[config] proxy=${config.proxyHost}:${config.proxyPort} http=0.0.0.0:${config.port} ` +
    `budget_us=${config.budgetUs} period_us=${config.periodUs} slack_us=${config.slackUs}`,
);
proxy.start();

function shutdown(): void {
  console.log("[shutdown] stopping collector");
  proxy.stop();
  hostServer.close();
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
