import { useMemo, useState } from "react";
import type { ChartConfiguration } from "chart.js";
import { apiRequest, PALETTE, triggerHaptic } from "../api";
import { ChartCanvas } from "../components/ChartCanvas";
import { LiquidButton, LiquidSegmented } from "../components/LiquidUI";
import type { DnfHistoryPayload } from "../types";

interface DnfTabProps {
  data: DnfHistoryPayload;
  theme: "light" | "dark";
  canSample?: boolean;
  onUpdate: (next: DnfHistoryPayload) => void;
  onToast: (msg: string) => void;
}

export function DnfTab({ data, theme, canSample = true, onUpdate, onToast }: DnfTabProps) {
  const [metric, setMetric] = useState<"yuan" | "scale">("yuan");
  const [selectedRegions, setSelectedRegions] = useState<string[]>(["all"]);
  const [sampling, setSampling] = useState(false);

  const allActive = selectedRegions.includes("all");

  const toggleRegion = (id: string) => {
    triggerHaptic("light");
    if (id === "all") {
      setSelectedRegions(["all"]);
      return;
    }
    setSelectedRegions((prev) => {
      const next = prev.filter((x) => x !== "all");
      if (next.includes(id)) {
        const filtered = next.filter((x) => x !== id);
        return filtered.length === 0 ? ["all"] : filtered;
      }
      return [...next, id];
    });
  };

  const visibleRegions = useMemo(
    () => (allActive ? data.regions : data.regions.filter((r) => selectedRegions.includes(r.id))),
    [allActive, data.regions, selectedRegions]
  );

  const hasAnyPoint = useMemo(
    () => visibleRegions.some((r) => r.points.length > 0),
    [visibleRegions]
  );

  // 3-second focal point: single selected region, or the lowest-priced visible region
  const spotlight = useMemo(() => {
    const withLatest = visibleRegions.filter((r) => r.latest !== null);
    if (withLatest.length === 0) return null;
    if (withLatest.length === 1) {
      return { region: withLatest[0], isSingle: true };
    }
    const lowest = withLatest.reduce((best, cur) =>
      cur.latest!.yuanPer100m < best.latest!.yuanPer100m ? cur : best
    );
    return { region: lowest, isSingle: false };
  }, [visibleRegions]);

  const chartConfig = useMemo<ChartConfiguration>(() => {
    const isDark = theme === "dark";
    const text = isDark ? "#F5F5F7" : "#1D1D1F";
    const hint = isDark ? "#A8A8B3" : "#52525B";
    const grid = isDark ? "rgba(255,255,255,0.09)" : "rgba(60,60,67,0.10)";
    const labels = data.dates.map((dt) => dt.slice(5));

    const datasets = visibleRegions.map((region, idx) => {
      const byDate = new Map(region.points.map((pt) => [pt.date, pt]));
      const color = PALETTE[idx % PALETTE.length];
      return {
        label: region.name,
        data: data.dates.map((dt) => {
          const pt = byDate.get(dt);
          if (!pt) return null;
          return metric === "yuan" ? pt.yuanPer100m : pt.scaleWanPerYuan;
        }),
        borderColor: color,
        backgroundColor: color,
        spanGaps: true,
        tension: 0.25,
        pointRadius: 2.5,
        borderWidth: 2,
      };
    });

    return {
      type: "line",
      data: { labels, datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: "index", intersect: false },
        plugins: {
          legend: { labels: { color: text, boxWidth: 10, font: { size: 11 } } },
        },
        scales: {
          x: { ticks: { color: hint, maxTicksLimit: 7 }, grid: { display: false } },
          y: {
            ticks: {
              color: hint,
              callback: (v) => (metric === "yuan" ? `¥${v}` : `1:${v}`),
            },
            grid: { color: grid },
          },
        },
      },
    };
  }, [data.dates, visibleRegions, metric, theme]);

  const handleSample = async () => {
    setSampling(true);
    try {
      const fresh = await apiRequest<DnfHistoryPayload>("/dnf/sample", { method: "POST" });
      triggerHaptic("success");
      onToast("已完成全跨区实时采样");
      onUpdate(fresh);
    } catch (err) {
      triggerHaptic("error");
      onToast(err instanceof Error ? err.message : "采样失败");
    } finally {
      setSampling(false);
    }
  };

  return (
    <div className="tab-stack">
      <div className="card">
        <div className="card-head">
          <span className="card-title">30 天金价走势</span>
          {canSample && (
            <LiquidButton size="sm" variant="filled" disabled={sampling} onClick={() => void handleSample()}>
              {sampling ? "采集中..." : "立即采样"}
            </LiquidButton>
          )}
        </div>

        {spotlight && spotlight.region.latest && (() => {
          const r = spotlight.region;
          const latest = r.latest!;
          const nearBottom =
            r.minYuanPer100m !== null &&
            r.points.length >= 2 &&
            latest.yuanPer100m <= r.minYuanPer100m * 1.015;
          return (
            <div className="hero-stat">
              <div className="hero-eyebrow">
                <span>
                  {spotlight.isSingle ? `${r.name} · 最新报价` : `全区最低 · ${r.name}`}
                </span>
                {nearBottom && <span className="badge low-badge">近30日低点</span>}
              </div>
              <div className="hero-value tnum">
                {metric === "yuan" ? (
                  <>
                    ¥{latest.yuanPer100m.toFixed(2)}
                    <span className="hero-unit">/ 亿</span>
                  </>
                ) : (
                  <>
                    1:{latest.scaleWanPerYuan.toFixed(2)}
                    <span className="hero-unit">万 / 元</span>
                  </>
                )}
              </div>
              <div className="hero-sub tnum">
                {metric === "yuan"
                  ? `买 1:${latest.scaleWanPerYuan.toFixed(2)} 万/元`
                  : `约 ¥${latest.yuanPer100m.toFixed(2)} / 亿`}
                {r.minYuanPer100m !== null && ` · 30日最低 ¥${r.minYuanPer100m}`}
                {r.avgYuanPer100m !== null && ` · 均价 ¥${r.avgYuanPer100m}`}
              </div>
            </div>
          );
        })()}

        <div className="toolbar-row">
          <LiquidSegmented
            size="sm"
            aria-label="金价纵轴指标"
            options={["元 / 1亿", "万 / 元"]}
            value={metric === "yuan" ? 0 : 1}
            onChange={(idx) => {
              triggerHaptic("light");
              setMetric(idx === 0 ? "yuan" : "scale");
            }}
          />
          <span className="muted-text tnum">
            {data.updatedAt
              ? `更新：${new Date(data.updatedAt).toLocaleString("zh-CN", { hour12: false })}`
              : "暂无采样"}
          </span>
        </div>

        <div className="pill-wrap">
          <button
            type="button"
            className={`soft-pill${allActive ? " active" : ""}`}
            onClick={() => toggleRegion("all")}
          >
            全部跨区
          </button>
          {data.regions.map((r) => {
            const active = !allActive && selectedRegions.includes(r.id);
            return (
              <button
                key={r.id}
                type="button"
                className={`soft-pill${active ? " active" : ""}`}
                onClick={() => toggleRegion(r.id)}
              >
                {r.name}
              </button>
            );
          })}
        </div>

        {hasAnyPoint ? (
          <ChartCanvas config={chartConfig} />
        ) : (
          <div className="chart-fallback">
            {canSample
              ? "暂无近 30 天采样数据，点击右上角「立即采样」即可获取全跨区实时金价。"
              : "暂无近 30 天采样数据，请稍后再查看。"}
          </div>
        )}
      </div>

      <div className="section-head">
        <span className="section-title">各大区报价</span>
      </div>

      <div className="dnf-cards">
        {visibleRegions.map((r) => {
          const latest = r.latest;
          const nearBottom =
            latest &&
            r.minYuanPer100m !== null &&
            r.points.length >= 2 &&
            latest.yuanPer100m <= r.minYuanPer100m * 1.015;
          return (
            <div key={r.id} className="dnf-card">
              <div className="dnf-card-head">
                <strong>{r.name}</strong>
                {nearBottom && <span className="badge low-badge">近30日低点</span>}
              </div>
              <div className="dnf-price-main tnum">
                {latest ? `¥${latest.yuanPer100m.toFixed(2)}` : "--"}
                {latest && <span className="hero-unit" style={{ fontSize: 12 }}>/ 亿</span>}
              </div>
              <div className="dnf-price-sub tnum">
                {latest ? `1:${latest.scaleWanPerYuan.toFixed(2)} 万/元` : "尚未采样"}
              </div>
              <div className="dnf-price-range tnum">
                低 ¥{r.minYuanPer100m ?? "--"} · 均 ¥{r.avgYuanPer100m ?? "--"} · 高 ¥
                {r.maxYuanPer100m ?? "--"}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
