import { useEffect, useRef } from "react";
import { Chart, registerables, type ChartConfiguration } from "chart.js";

Chart.register(...registerables);

interface ChartCanvasProps {
  config: ChartConfiguration;
  className?: string;
}

export function ChartCanvas({ config, className }: ChartCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const chartRef = useRef<Chart | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    chartRef.current?.destroy();
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    chartRef.current = new Chart(ctx, config);
    return () => {
      chartRef.current?.destroy();
      chartRef.current = null;
    };
  }, [config]);

  return (
    <div className={className ? `chart-box ${className}` : "chart-box"}>
      <canvas ref={canvasRef} />
    </div>
  );
}
