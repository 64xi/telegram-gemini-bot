import { useMemo } from "react";
import type { ChartConfiguration } from "chart.js";
import {
  Badge,
  Cell,
  List,
  Progress,
  Section,
  SegmentedControl,
} from "@telegram-apps/telegram-ui";
import { formatBytes, formatDuration, triggerHaptic } from "../api";
import { ChartCanvas } from "../components/ChartCanvas";
import type { NonameTrendsPayload, VpsMetricsPayload } from "../types";

interface MonitorTabProps {
  vpsData: VpsMetricsPayload;
  nonameData: NonameTrendsPayload;
  nonameDays: 14 | 30;
  theme: "light" | "dark";
  onChangeNonameDays: (days: 14 | 30) => void;
}

function barSeverity(pct: number): string {
  if (pct >= 85) return "progress-danger";
  if (pct >= 70) return "progress-warn";
  return "";
}

export function MonitorTab({
  vpsData,
  nonameData,
  nonameDays,
  theme,
  onChangeNonameDays,
}: MonitorTabProps) {
  const s = vpsData.snapshot;
  const hist = vpsData.history || [];

  const bars = [
    {
      label: `CPU (${s.cpuCores} 核 · 负载 ${s.loadAvg.map((x) => x.toFixed(2)).join("/")})`,
      pct: s.cpuUsagePercent,
      right: `${s.cpuUsagePercent.toFixed(1)}%`,
    },
    {
      label: `内存 (${formatBytes(s.memory.usedBytes)} / ${formatBytes(s.memory.totalBytes)})`,
      pct: s.memory.usedPercent,
      right: `${s.memory.usedPercent.toFixed(1)}%`,
    },
    ...(s.disk
      ? [
          {
            label: `磁盘 (${formatBytes(s.disk.usedBytes)} / ${formatBytes(s.disk.totalBytes)})`,
            pct: s.disk.usedPercent,
            right: `${s.disk.usedPercent.toFixed(1)}%`,
          },
        ]
      : []),
  ];

  const vpsChartConfig = useMemo<ChartConfiguration>(() => {
    const isDark = theme === "dark";
    const text = isDark ? "#FFFFFF" : "#000000";
    const hint = isDark ? "#AAAAAA" : "#707579";
    const grid = isDark ? "rgba(255,255,255,0.10)" : "rgba(0,0,0,0.08)";
    const labels = hist.map((p) => {
      const dt = new Date(p.timestamp);
      return `${String(dt.getHours()).padStart(2, "0")}:${String(dt.getMinutes()).padStart(2, "0")}`;
    });
    return {
      type: "line",
      data: {
        labels,
        datasets: [
          {
            label: "CPU %",
            data: hist.map((p) => p.cpuPercent),
            borderColor: "#007AFF",
            backgroundColor: "rgba(0, 122, 255, 0.14)",
            fill: true,
            tension: 0.3,
            pointRadius: 1.5,
          },
          {
            label: "内存 %",
            data: hist.map((p) => p.memPercent),
            borderColor: "#34C759",
            backgroundColor: "rgba(52, 199, 89, 0.10)",
            fill: true,
            tension: 0.3,
            pointRadius: 1.5,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { labels: { color: text, boxWidth: 10, font: { size: 11 } } } },
        scales: {
          x: { ticks: { color: hint, maxTicksLimit: 6 }, grid: { display: false } },
          y: {
            min: 0,
            max: 100,
            ticks: { color: hint, callback: (v) => `${v}%` },
            grid: { color: grid },
          },
        },
      },
    };
  }, [hist, theme]);

  const daily = nonameData.daily || [];
  const nonameChartConfig = useMemo<ChartConfiguration>(() => {
    const isDark = theme === "dark";
    const text = isDark ? "#FFFFFF" : "#000000";
    const hint = isDark ? "#AAAAAA" : "#707579";
    const grid = isDark ? "rgba(255,255,255,0.10)" : "rgba(0,0,0,0.08)";
    return {
      type: "bar",
      data: {
        labels: daily.map((pt) => pt.date.slice(5)),
        datasets: [
          {
            type: "bar",
            label: "访问次数 PV",
            data: daily.map((pt) => pt.pv),
            backgroundColor: "rgba(0, 122, 255, 0.42)",
            borderRadius: 6,
          },
          {
            type: "line",
            label: "独立访客 UV",
            data: daily.map((pt) => pt.uv),
            borderColor: "#FF9500",
            backgroundColor: "#FF9500",
            tension: 0.25,
            pointRadius: 2.5,
            borderWidth: 2,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { labels: { color: text, boxWidth: 10, font: { size: 11 } } } },
        scales: {
          x: { ticks: { color: hint, maxTicksLimit: 7 }, grid: { display: false } },
          y: { beginAtZero: true, ticks: { color: hint, precision: 0 }, grid: { color: grid } },
        },
      },
    };
  }, [daily, theme]);

  return (
    <List className="tab-stack tgui-list">
      <Section
        header={
          <div className="section-header-row">
            <span>VPS 状态</span>
            <Badge type="number" mode="secondary" className="tnum">
              Bot 运行 {formatDuration(s.processUptimeSec)}
            </Badge>
          </div>
        }
      >
        <div className="section-pad stack-gap">
          <div className="metric-bars">
            {bars.map((b) => (
              <div key={b.label} className="metric-bar-item">
                <div className="bar-row-head">
                  <span>{b.label}</span>
                  <strong className="tnum">{b.right}</strong>
                </div>
                <Progress
                  value={Math.min(100, Math.max(0, b.pct))}
                  className={barSeverity(b.pct)}
                />
              </div>
            ))}
          </div>

          <div className="meta-grid">
            <div className="meta-item">
              <span>Bot 内存 RSS</span>
              <b className="tnum">{formatBytes(s.processRssBytes)}</b>
            </div>
            <div className="meta-item">
              <span>宿主机运行</span>
              <b className="tnum">{formatDuration(s.systemUptimeSec)}</b>
            </div>
            <div className="meta-item">
              <span>data 目录</span>
              <b className="tnum">
                {formatBytes(s.dataDir.totalBytes)} ({s.dataDir.fileCount} 文件)
              </b>
            </div>
            <div className="meta-item">
              <span>运行环境</span>
              <b>
                {s.platform}/{s.arch} · {s.nodeVersion}
              </b>
            </div>
          </div>

          {hist.length > 0 ? (
            <ChartCanvas config={vpsChartConfig} className="short-chart" />
          ) : (
            <div className="chart-fallback">
              当前已采集 {hist.length} 个点位（每 60 秒自动记录，最多保留 3 小时）。
            </div>
          )}
        </div>
      </Section>

      <Section header="无名杀访客">
        <div className="section-pad stack-gap">
          <SegmentedControl>
            <SegmentedControl.Item
              selected={nonameDays === 14}
              onClick={() => {
                triggerHaptic("light");
                onChangeNonameDays(14);
              }}
            >
              近 14 天
            </SegmentedControl.Item>
            <SegmentedControl.Item
              selected={nonameDays === 30}
              onClick={() => {
                triggerHaptic("light");
                onChangeNonameDays(30);
              }}
            >
              近 30 天
            </SegmentedControl.Item>
          </SegmentedControl>

          <div className="kpi-row">
            <div className="kpi-box">
              <div className="kpi-label">总访问 PV</div>
              <div className="kpi-val tnum">{nonameData.totalVisits}</div>
            </div>
            <div className="kpi-box">
              <div className="kpi-label">去重用户 UV</div>
              <div className="kpi-val tnum">{nonameData.uniqueUsers}</div>
            </div>
            <div className="kpi-box">
              <div className="kpi-label">今日访问</div>
              <div className="kpi-val tnum">{nonameData.todayVisits}</div>
            </div>
          </div>

          {daily.length > 0 ? (
            <ChartCanvas config={nonameChartConfig} className="short-chart" />
          ) : (
            <div className="chart-fallback">
              {nonameData.fileExists ? "暂无趋势数据" : "未检测到无名杀访问日志文件"}
            </div>
          )}
        </div>
      </Section>

      <Section header="最近访客">
        {!nonameData.recentVisits || nonameData.recentVisits.length === 0 ? (
          <Cell readOnly>
            <span className="muted-text">暂无访问记录</span>
          </Cell>
        ) : (
          nonameData.recentVisits.slice(0, 15).map((v, i) => (
            <Cell
              key={`${v.time}-${v.uid ?? i}`}
              hint={v.username || undefined}
              subtitle={`${v.time} · UID ${v.uid || "-"} · ${v.platform || "-"} ${v.ver || ""}${
                v.tier ? ` · ${v.tier}` : ""
              }`}
              multiline
              readOnly
            >
              {v.name || "未知用户"}
            </Cell>
          ))
        )}
      </Section>
    </List>
  );
}
