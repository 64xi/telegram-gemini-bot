import { useEffect, useRef } from "react";
import { Chart, registerables, type ChartConfiguration } from "chart.js";

Chart.register(...registerables);

/**
 * 与 styles.css 中 --spring-glide 完全一致的临界阻尼（ζ = 1.0）+ 高初始速度（v0 = 0.82ω0）
 * 物理弹簧解析解：x(t) = 1 - (1 + (ω0 - v0)t) * exp(-ω0 * t)
 * 极快初速响应 + 结尾超长平滑减速，零过冲、无生硬回弹。
 */
const SPRING_DURATION_MS = 620;
const SPRING_OMEGA = 15;
const SPRING_V0 = SPRING_OMEGA * 0.82;
const SPRING_END =
  1 -
  (1 + (SPRING_OMEGA - SPRING_V0) * (SPRING_DURATION_MS / 1000)) *
    Math.exp(-SPRING_OMEGA * (SPRING_DURATION_MS / 1000));

function evalCriticalSpring(progress01: number): number {
  if (progress01 <= 0) return 0;
  if (progress01 >= 1) return 1;
  const t = progress01 * (SPRING_DURATION_MS / 1000);
  return (1 - (1 + (SPRING_OMEGA - SPRING_V0) * t) * Math.exp(-SPRING_OMEGA * t)) / SPRING_END;
}

function toNormalizedShares(values: unknown[]): number[] | null {
  const nums = values.map((v) => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, v) : 0));
  const sum = nums.reduce((acc, n) => acc + n, 0);
  if (sum <= 0) return null;
  return nums.map((n) => n / sum);
}

interface ChartCanvasProps {
  config: ChartConfiguration;
  className?: string;
  /** 仅当该值变化时按临界阻尼弹簧曲线平滑插值扇区/数值；普通切 Tab/后台刷新保持零重绘闪动 */
  animateKey?: string | number;
}

export function ChartCanvas({ config, className, animateKey }: ChartCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const chartRef = useRef<Chart | null>(null);
  const chartTypeRef = useRef<string | null>(null);
  const prevAnimateKeyRef = useRef<string | number | undefined>(animateKey);
  const rafRef = useRef<number>(0);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    if (rafRef.current) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    }

    const existing = chartRef.current;
    const shouldAnimate =
      existing !== null &&
      animateKey !== undefined &&
      prevAnimateKeyRef.current !== animateKey;
    prevAnimateKeyRef.current = animateKey;

    if (existing && chartTypeRef.current === config.type) {
      const nextDatasets = config.data.datasets;
      const curDatasets = existing.data.datasets;
      existing.data.labels = config.data.labels;
      existing.options = {
        ...config.options,
        animation: false,
      };

      // 对饼图/环形图做归一化比例的临界阻尼弹簧插值（消除 USD 与 Token 量级差异导致的瞬跳）
      if (
        shouldAnimate &&
        (config.type === "doughnut" || config.type === "pie") &&
        curDatasets.length === 1 &&
        nextDatasets.length === 1 &&
        Array.isArray(curDatasets[0].data) &&
        Array.isArray(nextDatasets[0].data) &&
        curDatasets[0].data.length === nextDatasets[0].data.length
      ) {
        const fromShares = toNormalizedShares(curDatasets[0].data);
        const targetRaw = nextDatasets[0].data.slice();
        const toShares = toNormalizedShares(targetRaw);

        if (fromShares && toShares) {
          const targetTotal = targetRaw.reduce<number>(
            (acc, v) => acc + (typeof v === "number" && Number.isFinite(v) ? Math.max(0, v) : 0),
            0
          );
          Object.assign(curDatasets[0], { ...nextDatasets[0], data: curDatasets[0].data.slice() });

          const startTime = performance.now();
          const step = (now: number) => {
            const p = Math.min(1, (now - startTime) / SPRING_DURATION_MS);
            if (p >= 1) {
              curDatasets[0].data = targetRaw;
              existing.update("none");
              rafRef.current = 0;
              return;
            }
            const k = evalCriticalSpring(p);
            curDatasets[0].data = fromShares.map(
              (f, idx) => (f + (toShares[idx] - f) * k) * targetTotal
            );
            existing.update("none");
            rafRef.current = window.requestAnimationFrame(step);
          };
          rafRef.current = window.requestAnimationFrame(step);
          return;
        }
      }

      if (curDatasets.length === nextDatasets.length) {
        nextDatasets.forEach((ds, i) => {
          Object.assign(curDatasets[i], ds);
        });
      } else {
        existing.data.datasets = nextDatasets;
      }
      existing.update("none");
      return;
    }

    existing?.destroy();
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    chartTypeRef.current = config.type;
    chartRef.current = new Chart(ctx, {
      ...config,
      options: {
        ...config.options,
        animation: false,
      },
    });
  }, [config, animateKey]);

  useEffect(() => {
    return () => {
      if (rafRef.current) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      }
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
