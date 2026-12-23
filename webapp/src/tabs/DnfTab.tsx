import { useMemo, useState } from "react";
import type { ChartConfiguration } from "chart.js";
import {
  Badge,
  Button,
  Chip,
  List,
  Section,
  SegmentedControl,
} from "@telegram-apps/telegram-ui";
import { apiRequest, PALETTE, triggerHaptic } from "../api";
import { ChartCanvas } from "../components/ChartCanvas";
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

  const chartConfig = useMemo<ChartConfiguration>(() => {
    const isDark = theme === "dark";
    const text = isDark ? "#FFFFFF" : "#000000";
    const hint = isDark ? "#AAAAAA" : "#707579";
    const grid = isDark ? "rgba(255,255,255,0.10)" : "rgba(0,0,0,0.08)";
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
    <List className="tab-stack tgui-list">
      <Section
        header={
          <div className="section-header-row">
            <span>30 天金价走势</span>
            {canSample && (
              <Button
                size="s"
                mode="filled"
                className="compact-btn"
                loading={sampling}
                disabled={sampling}
                onClick={() => void handleSample()}
              >
                立即采样
              </Button>
            )}
          </div>
        }
        footer={
          data.updatedAt
            ? `更新：${new Date(data.updatedAt).toLocaleString("zh-CN", { hour12: false })}`
            : "暂无采样"
        }
      >
        <div className="section-pad stack-gap">
          <SegmentedControl>
            <SegmentedControl.Item
              selected={metric === "yuan"}
              onClick={() => {
                triggerHaptic("light");
                setMetric("yuan");
              }}
            >
              元 / 1亿
            </SegmentedControl.Item>
            <SegmentedControl.Item
              selected={metric === "scale"}
              onClick={() => {
                triggerHaptic("light");
                setMetric("scale");
              }}
            >
              万 / 元
            </SegmentedControl.Item>
          </SegmentedControl>

          <div className="chip-wrap">
            <Chip
              mode={allActive ? "elevated" : "mono"}
              className={allActive ? "tgui-chip-active" : "tgui-chip"}
              onClick={() => toggleRegion("all")}
            >
              全部跨区
            </Chip>
            {data.regions.map((r) => {
              const active = !allActive && selectedRegions.includes(r.id);
              return (
                <Chip
                  key={r.id}
                  mode={active ? "elevated" : "mono"}
                  className={active ? "tgui-chip-active" : "tgui-chip"}
                  onClick={() => toggleRegion(r.id)}
                >
                  {r.name}
                </Chip>
              );
            })}
          </div>

          {hasAnyPoint ? (
            <ChartCanvas config={chartConfig} />
          ) : (
            <div className="chart-fallback">
              {canSample
                ? "暂无近 30 天采样数据，点击「立即采样」获取全跨区实时金价。"
                : "暂无近 30 天采样数据，请稍后再查看。"}
            </div>
          )}
        </div>
      </Section>

      <div>
        <div className="section-bar">
          <span className="section-label">各大区报价</span>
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
                  {nearBottom && (
                    <Badge type="number" mode="secondary" className="low-badge">
                      近30日低点
                    </Badge>
                  )}
                </div>
                <div className="dnf-price-main tnum">
                  {latest ? `¥${latest.yuanPer100m.toFixed(2)} / 亿` : "--"}
                </div>
                <div className="dnf-price-sub tnum">
                  {latest ? `买 1:${latest.scaleWanPerYuan.toFixed(2)} 万/元` : "尚未采样"}
                </div>
                <div className="dnf-price-sub tnum">
                  30日：低 ¥{r.minYuanPer100m ?? "--"} · 均 ¥{r.avgYuanPer100m ?? "--"} · 高 ¥
                  {r.maxYuanPer100m ?? "--"}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </List>
  );
}
