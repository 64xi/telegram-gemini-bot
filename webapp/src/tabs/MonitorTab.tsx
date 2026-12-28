import { useMemo } from "react";
import type { ChartConfiguration } from "chart.js";
import { formatBytes, formatDuration, triggerHaptic } from "../api";
import { ChartCanvas } from "../components/ChartCanvas";
import { LiquidSegmented } from "../components/LiquidUI";
import type { NonameTrendsPayload, VpsMetricsPayload } from "../types";

interface MonitorTabProps {
  vpsData: VpsMetricsPayload;
  nonameData: NonameTrendsPayload;
  nonameDays: 14 | 30;
  theme: "light" | "dark";
  onChangeNonameDays: (days: 14 | 30) => void;
}

function barSeverity(pct: number): string {
  if (pct >= 85) return "danger";
  if (pct >= 70) return "warn";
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

  const vpsChartConfig = useMemo<ChartConfiguration>(() => {
    const isDark = theme === "dark";
    const text = isDark ? "#F5F5F7" : "#1D1D1F";
    const hint = isDark ? "#A8A8B3" : "#52525B";
    const grid = isDark ? "rgba(255,255,255,0.09)" : "rgba(60,60,67,0.10)";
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
            borderColor: "#0088FF",
            backgroundColor: "rgba(0, 136, 255, 0.14)",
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
    const text = isDark ? "#F5F5F7" : "#1D1D1F";
    const hint = isDark ? "#A8A8B3" : "#52525B";
    const grid = isDark ? "rgba(255,255,255,0.09)" : "rgba(60,60,67,0.10)";
    return {
      type: "bar",
      data: {
        labels: daily.map((pt) => pt.date.slice(5)),
        datasets: [
          {
            type: "bar",
            label: "访问次数 PV",
            data: daily.map((pt) => pt.pv),
            backgroundColor: "rgba(0, 136, 255, 0.42)",
            borderRadius: 6,
          },
          {
            type: "line",
            label: "独立访客 UV",
            data: daily.map((pt) => pt.uv),
            borderColor: "#FF8D28",
            backgroundColor: "#FF8D28",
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
    <div className="tab-stack">
      <div className="card">
        <div className="card-head">
          <span className="card-title">VPS 状态</span>
          <span className="badge quiet-badge tnum">Bot {formatDuration(s.processUptimeSec)}</span>
        </div>

        <div className="hero-pair">
          <div className="hero-pair-item">
            <span className="hero-eyebrow">CPU 占用</span>
            <div className={`hero-value sm tnum ${barSeverity(s.cpuUsagePercent)}`}>
              {s.cpuUsagePercent.toFixed(1)}
              <span className="hero-unit">%</span>
            </div>
            <div className="bar-track" style={{ marginTop: 4 }}>
              <div
                className={`bar-fill ${barSeverity(s.cpuUsagePercent)}`}
                style={{ width: `${Math.min(100, Math.max(0, s.cpuUsagePercent))}%` }}
              />
            </div>
            <span className="muted-text tnum" style={{ marginTop: 2 }}>
              {s.cpuCores} 核 · 负载 {s.loadAvg[0].toFixed(2)}
            </span>
          </div>

          <div className="hero-pair-item">
            <span className="hero-eyebrow">内存占用</span>
            <div className={`hero-value sm tnum ${barSeverity(s.memory.usedPercent)}`}>
              {s.memory.usedPercent.toFixed(1)}
              <span className="hero-unit">%</span>
            </div>
            <div className="bar-track" style={{ marginTop: 4 }}>
              <div
                className={`bar-fill ${barSeverity(s.memory.usedPercent)}`}
                style={{ width: `${Math.min(100, Math.max(0, s.memory.usedPercent))}%` }}
              />
            </div>
            <span className="muted-text tnum" style={{ marginTop: 2 }}>
              {formatBytes(s.memory.usedBytes)} / {formatBytes(s.memory.totalBytes)}
            </span>
          </div>
        </div>

        {s.disk && (
          <div className="metric-bars">
            <div>
              <div className="bar-row-head">
                <span>
                  磁盘 ({formatBytes(s.disk.usedBytes)} / {formatBytes(s.disk.totalBytes)})
                </span>
                <strong className="tnum">{s.disk.usedPercent.toFixed(1)}%</strong>
              </div>
              <div className="bar-track">
                <div
                  className={`bar-fill ${barSeverity(s.disk.usedPercent)}`}
                  style={{ width: `${Math.min(100, Math.max(0, s.disk.usedPercent))}%` }}
                />
              </div>
            </div>
          </div>
        )}

        <div className="meta-grid">
          <div className="meta-item">
            Bot 内存 RSS
            <b className="tnum">{formatBytes(s.processRssBytes)}</b>
          </div>
          <div className="meta-item">
            宿主机运行
            <b className="tnum">{formatDuration(s.systemUptimeSec)}</b>
          </div>
          <div className="meta-item">
            data 目录
            <b className="tnum">
              {formatBytes(s.dataDir.totalBytes)} ({s.dataDir.fileCount} 文件)
            </b>
          </div>
          <div className="meta-item">
            运行环境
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

      <div className="card">
        <div className="card-head">
          <span className="card-title">无名杀访客</span>
          <LiquidSegmented
            size="sm"
            aria-label="统计天数"
            options={["14天", "30天"]}
            value={nonameDays === 14 ? 0 : 1}
            onChange={(idx) => {
              triggerHaptic("light");
              onChangeNonameDays(idx === 0 ? 14 : 30);
            }}
          />
        </div>

        <div className="hero-stat">
          <div className="hero-eyebrow">累计访问 PV</div>
          <div className="hero-value tnum">{nonameData.totalVisits}</div>
          <div className="hero-meta-row">
            <div className="hero-meta-item">
              <span className="hero-meta-label">去重用户 UV</span>
              <span className="hero-meta-val tnum">{nonameData.uniqueUsers} 人</span>
            </div>
            <div className="hero-meta-item">
              <span className="hero-meta-label">今日访问</span>
              <span className="hero-meta-val tnum">{nonameData.todayVisits} 次</span>
            </div>
          </div>
        </div>

        {daily.length > 0 ? (
          <ChartCanvas config={nonameChartConfig} className="short-chart" />
        ) : (
          <div className="chart-fallback">
            {nonameData.fileExists ? "暂无趋势数据" : "未检测到无名杀访问日志文件"}
          </div>
        )}

        <div className="section-head inset-head">
          <span className="section-title">最近访客</span>
        </div>
        <div className="list-stack">
          {!nonameData.recentVisits || nonameData.recentVisits.length === 0 ? (
            <div className="muted-text empty-row">暂无访问记录</div>
          ) : (
            nonameData.recentVisits.slice(0, 15).map((v, i) => (
              <div key={`${v.time}-${v.uid ?? i}`} className="list-row">
                <div className="list-row-main">
                  <div className="list-row-title">
                    {v.name || "未知用户"}{" "}
                    {v.username && <span className="muted-text">{v.username}</span>}
                  </div>
                  <div className="list-row-sub tnum">
                    {v.time} · UID {v.uid || "-"} · {v.platform || "-"} {v.ver || ""}
                    {v.tier ? ` · ${v.tier}` : ""}
                  </div>
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
