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
  const chartTypeRef = useRef<string | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const mergedConfig: ChartConfiguration = {
      ...config,
      options: {
        ...config.options,
        // 由外层 120Hz CoreAnimation 负责入场过渡，关闭 Chart.js 60fps JS 重绘动画，杜绝二次绘制与闪动
        animation: false,
      },
    };

    const existing = chartRef.current;
    if (existing && chartTypeRef.current === config.type) {
      existing.data = mergedConfig.data;
      if (mergedConfig.options) {
        existing.options = mergedConfig.options;
      }
      existing.update("none");
      return;
    }

    existing?.destroy();
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    chartTypeRef.current = config.type;
    chartRef.current = new Chart(ctx, mergedConfig);
  }, [config]);

  useEffect(() => {
    return () => {
      chartRef.current?.destroy();
      chartRef.current = null;
      chartTypeRef.current = null;
    };
  }, []);

  return (
    <div className={className ? `chart-box ${className}` : "chart-box"}>
      <canvas ref={canvasRef} />
    </div>
  );
}
