import path from "node:path";

export interface Config {
  proxyHost: string;
  proxyPort: number;
  port: number;
  budgetUs: number;
  periodUs: number;
  slackUs: number;
  deadlineUs: number;
  sessionDir: string;
  webDir: string;
}

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    throw new Error(`${name} must be a number, got ${JSON.stringify(raw)}`);
  }
  return Math.trunc(parsed);
}

// __dirname is host/dist-collector/collector when running the compiled output.
const hostRoot = path.resolve(__dirname, "..", "..");

export const config: Config = {
  proxyHost: process.env.PROXY_HOST || "127.0.0.1",
  proxyPort: intEnv("PROXY_PORT", 9000),
  port: intEnv("PORT", 3000),
  budgetUs: intEnv("BUDGET_US", 15000),
  periodUs: intEnv("PERIOD_US", 10000),
  slackUs: intEnv("SLACK_US", 2000),
  deadlineUs: intEnv("PERIOD_US", 10000) + intEnv("SLACK_US", 2000),
  sessionDir: path.join(hostRoot, "sessions"),
  webDir: path.join(hostRoot, "web", "dist"),
};
