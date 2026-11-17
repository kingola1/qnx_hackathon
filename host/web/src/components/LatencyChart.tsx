import { useMemo } from "react";
import { isMsgEvent, type StoredEvent } from "../types";

interface Props {
  events: StoredEvent[];
  budgetUs: number;
}

const WIDTH = 600;
const HEIGHT = 220;
const PAD_X = 40;
const PAD_Y = 24;

export function LatencyChart({ events, budgetUs }: Props) {
  const points = useMemo(
    () => events.filter(isMsgEvent).slice(-120),
    [events],
  );

  const maxValue = useMemo(() => {
    let max = budgetUs * 1.25;
    for (const point of points) {
      max = Math.max(max, point.up_us ?? 0, point.lat_us ?? 0);
    }
    return Math.max(1, max);
  }, [points, budgetUs]);

  const x = (index: number): number =>
    PAD_X + (index * (WIDTH - 2 * PAD_X)) / Math.max(1, points.length - 1);
  const y = (value: number): number =>
    HEIGHT - PAD_Y - (value / maxValue) * (HEIGHT - 2 * PAD_Y);

  const polyline = (key: "up_us" | "lat_us"): string =>
    points.map((point, index) => `${x(index).toFixed(1)},${y(point[key] ?? 0).toFixed(1)}`).join(" ");

  const budgetY = y(budgetUs);
  const latest = points[points.length - 1];

  return (
    <section className="panel">
      <div className="panel-heading">
        <h2>Latency</h2>
        <span className="muted mono">
          {latest ? `up ${latest.up_us} µs · lat ${latest.lat_us} µs` : "no data"}
        </span>
      </div>
      {points.length === 0 ? (
        <p className="muted">Waiting for messages…</p>
      ) : (
        <svg className="chart" viewBox={`0 0 ${WIDTH} ${HEIGHT}`} role="img" aria-label="Latency chart">
          <line x1={PAD_X} y1={PAD_Y} x2={PAD_X} y2={HEIGHT - PAD_Y} className="chart-axis" />
          <line x1={PAD_X} y1={HEIGHT - PAD_Y} x2={WIDTH - PAD_X} y2={HEIGHT - PAD_Y} className="chart-axis" />
          {[0.25, 0.5, 0.75, 1].map((fraction) => (
            <g key={fraction}>
              <line
                x1={PAD_X}
                x2={WIDTH - PAD_X}
                y1={y(maxValue * fraction)}
                y2={y(maxValue * fraction)}
                className="chart-grid"
              />
              <text x={4} y={y(maxValue * fraction) + 4} className="chart-label">
                {Math.round(maxValue * fraction)}
              </text>
            </g>
          ))}
          <line
            x1={PAD_X}
            x2={WIDTH - PAD_X}
            y1={budgetY}
            y2={budgetY}
            className="chart-budget"
          />
          <text x={WIDTH - PAD_X - 2} y={budgetY - 5} textAnchor="end" className="chart-budget-label">
            budget {budgetUs} µs
          </text>
          <polyline points={polyline("up_us")} className="line-up" />
          <polyline points={polyline("lat_us")} className="line-lat" />
        </svg>
      )}
      <div className="chart-legend">
        <span><i className="swatch swatch-up" /> up_us (driver)</span>
        <span><i className="swatch swatch-lat" /> lat_us (client)</span>
        <span><i className="swatch swatch-budget" /> budget</span>
      </div>
    </section>
  );
}
