import { useEffect, useMemo, useRef } from "react";
import { isMsgEvent, type StoredEvent } from "../types";

interface Props {
  events: StoredEvent[];
}

const VISIBLE_CYCLES = 240;

export function Timeline({ events }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const messages = useMemo(() => events.filter(isMsgEvent).slice(-VISIBLE_CYCLES), [events]);

  const hits = messages.filter((event) => event.hit === true).length;
  const misses = messages.filter((event) => event.hit === false && !event.stalled).length;
  const stalls = messages.filter((event) => event.stalled).length;
  const latestSeq = messages[messages.length - 1]?.seq ?? messages[messages.length - 1]?.id ?? "—";

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const draw = () => {
      const width = canvas.clientWidth;
      const height = canvas.clientHeight;
      if (width === 0 || height === 0) return;
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, width, height);
      ctx.fillStyle = "#0d141d";
      ctx.fillRect(0, 0, width, height);

      const cellWidth = Math.max(3, Math.min(10, width / Math.max(1, messages.length) - 2));
      const cellHeight = Math.min(20, height - 16);
      const gap = 2;
      const startX = 4;
      const startY = (height - cellHeight) / 2;

      messages.forEach((event, index) => {
        ctx.fillStyle = event.stalled
          ? "#5b6672"
          : event.hit === false
            ? "#ff5f6d"
            : "#3ddc97";
        ctx.fillRect(startX + index * (cellWidth + gap), startY, cellWidth, cellHeight);
      });
    };

    draw();
    window.addEventListener("resize", draw);
    return () => window.removeEventListener("resize", draw);
  }, [messages]);

  return (
    <section className="panel">
      <div className="panel-heading">
        <h2>Timeline</h2>
        <span className="muted mono">latest cycle #{String(latestSeq)}</span>
      </div>
      <canvas ref={canvasRef} className="timeline-canvas" />
      <div className="chart-legend">
        <span><i className="swatch swatch-hit" /> hit ({hits})</span>
        <span><i className="swatch swatch-miss" /> miss ({misses})</span>
        <span><i className="swatch swatch-stall" /> stalled/gap ({stalls})</span>
      </div>
      <p className="muted small">One cell per read cycle · last {messages.length} cycles</p>
    </section>
  );
}
