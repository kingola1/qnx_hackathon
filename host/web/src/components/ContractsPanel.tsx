import { useEffect, useMemo, useState } from "react";
import type { SchemaField, SensorSchema, StoredEvent } from "../types";

interface Props {
  events: StoredEvent[];
}

interface ContractRow {
  field: SchemaField;
  checks: number;
  violations: number;
  latest: string | null;
}

function rangeLabel(field: SchemaField): string {
  if (field.min !== undefined || field.max !== undefined) {
    return `${field.min ?? "−∞"} … ${field.max ?? "∞"}`;
  }
  if (field.expectedHex !== undefined) {
    const label = field.expectedLabel ? ` (${field.expectedLabel})` : "";
    return `0x${field.expectedHex}${label}`;
  }
  if (field.bits && field.bits.length > 0) {
    return field.bits.map((bit) => `bit ${bit.bit}=${bit.value} (${bit.name})`).join(", ");
  }
  return "any";
}

function formatValue(value: number | string | undefined): string | null {
  if (value === undefined) return null;
  if (typeof value === "number") return String(value);
  return value === "" ? "—" : value;
}

export function ContractsPanel({ events }: Props) {
  const [schema, setSchema] = useState<SensorSchema | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    fetch("/api/schema", { cache: "no-store" })
      .then((response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.json() as Promise<SensorSchema>;
      })
      .then((body) => {
        if (!cancelled && Array.isArray(body.fields)) setSchema(body);
      })
      .catch((cause: Error) => {
        if (!cancelled) setError(`Cannot load schema: ${cause.message}`);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const rows = useMemo<ContractRow[]>(() => {
    if (schema === null) return [];
    const stats = new Map<string, { checks: number; violations: number; latest: string | null }>();
    for (const field of schema.fields) stats.set(field.name, { checks: 0, violations: 0, latest: null });

    for (const event of events) {
      if (event.type !== "msg" || !Array.isArray(event.decoded?.fields)) continue;
      for (const field of event.decoded.fields) {
        const entry = stats.get(field.name);
        if (entry === undefined) continue;
        entry.checks += 1;
        if (!field.valid) entry.violations += 1;
        entry.latest = formatValue(field.value);
      }
    }

    return schema.fields.map((field) => ({
      field,
      ...(stats.get(field.name) ?? { checks: 0, violations: 0, latest: null }),
    }));
  }, [schema, events]);

  const checks = rows.reduce((sum, row) => sum + row.checks, 0);
  const violations = rows.reduce((sum, row) => sum + row.violations, 0);
  const health = checks === 0 ? null : ((checks - violations) / checks) * 100;

  return (
    <section className="panel panel-wide">
      <div className="panel-heading">
        <h2>Contracts</h2>
        <span className="muted mono">
          health {health === null ? "—" : `${health.toFixed(1)}%`} · {checks.toLocaleString()} checks ·{" "}
          {violations.toLocaleString()} violations
        </span>
      </div>

      {error && <p className="bad-text small">{error}</p>}
      {schema === null && error === "" && <p className="muted">Loading schema…</p>}
      {schema !== null && (
        <>
          <div className="table-scroll">
            <table className="data-table contracts-table">
              <thead>
                <tr>
                  <th>field</th>
                  <th>offset</th>
                  <th>type</th>
                  <th>valid range</th>
                  <th>latest value</th>
                  <th>checks</th>
                  <th>violations</th>
                  <th>status</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.field.name}>
                    <td>{row.field.name}</td>
                    <td className="mono">{row.field.offset}</td>
                    <td className="mono">{row.field.type}</td>
                    <td className="mono">{rangeLabel(row.field)}</td>
                    <td className="mono">{row.latest ?? "—"}</td>
                    <td className="mono">{row.checks.toLocaleString()}</td>
                    <td className="mono">{row.violations.toLocaleString()}</td>
                    <td>
                      <span
                        className={`contract-status ${
                          row.violations > 0
                            ? "contract-status-bad"
                            : row.checks > 0
                              ? "contract-status-good"
                              : "contract-status-idle"
                        }`}
                      >
                        {row.violations > 0 ? "VIOLATION" : row.checks > 0 ? "ok" : "no data"}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="muted small">
            {schema.name} · {schema.size} bytes · {schema.endianness} endian · counts cover the current
            event window (live or replayed)
          </p>
        </>
      )}
    </section>
  );
}
