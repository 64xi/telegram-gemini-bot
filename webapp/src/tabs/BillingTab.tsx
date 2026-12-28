import { useMemo, useState } from "react";
import type { ChartConfiguration } from "chart.js";
import { apiRequest, formatCompactNum, formatUsd, PALETTE, triggerHaptic } from "../api";
import { Avatar } from "../components/Avatar";
import { ChartCanvas } from "../components/ChartCanvas";
import { ChevronLeftIcon, ChevronRightIcon } from "../components/Icons";
import { LiquidSegmented } from "../components/LiquidUI";
import type { BillingSummaryPayload, ReminderEntry, RemindersPayload } from "../types";

interface BillingTabProps {
  billingData: BillingSummaryPayload;
  remindersData: RemindersPayload;
  theme: "light" | "dark";
  onRemindersChange: (next: RemindersPayload) => void;
  onToast: (msg: string) => void;
}

function reminderMatchesDate(
  item: ReminderEntry,
  year: number,
  month1to12: number,
  day: number,
  lastDayOfMonth: number
): boolean {
  const dateKey = `${year}-${String(month1to12).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const nextDateKey = (item.nextRunText || "").slice(0, 10);
  if (item.repeat === "once") return nextDateKey === dateKey;
  if (nextDateKey && dateKey < nextDateKey) return false;
  const dow = new Date(Date.UTC(year, month1to12 - 1, day)).getUTCDay();
  switch (item.repeat) {
    case "daily":
      return true;
    case "weekday":
    case "cn_workday":
      return dow >= 1 && dow <= 5;
    case "weekend":
    case "cn_offday":
      return dow === 0 || dow === 6;
    case "weekly":
      return Array.isArray(item.daysOfWeek) && item.daysOfWeek.includes(dow);
    case "monthly": {
      const list = Array.isArray(item.daysOfMonth) ? item.daysOfMonth : [];
      return list.some((t) =>
        t === -1 ? day === lastDayOfMonth : day === Math.min(t, lastDayOfMonth)
      );
    }
    default:
      return nextDateKey === dateKey;
  }
}

export function BillingTab({
  billingData,
  remindersData,
  theme,
  onRemindersChange,
  onToast,
}: BillingTabProps) {
  const [metric, setMetric] = useState<"usd" | "tokens">("usd");
  const [pulsePhase, setPulsePhase] = useState<0 | 1 | 2>(0);
  const now = new Date();
  const [calYear, setCalYear] = useState(now.getFullYear());
  const [calMonth, setCalMonth] = useState(now.getMonth());
  const [selectedDate, setSelectedDate] = useState<string | null>(null);

  const models = billingData.models || [];
  const chats = billingData.chats || [];
  const reminders = remindersData.items || [];

  const donutConfig = useMemo<ChartConfiguration>(() => {
    const text = theme === "dark" ? "#F5F5F7" : "#1D1D1F";
    return {
      type: "doughnut",
      data: {
        labels: models.map((m) => m.model),
        datasets: [
          {
            data: models.map((m) => (metric === "usd" ? m.estimatedUsd : m.totalTokens)),
            backgroundColor: models.map((_, idx) => PALETTE[idx % PALETTE.length]),
            borderWidth: 0,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        cutout: "60%",
        plugins: {
          legend: {
            position: "bottom",
            labels: { color: text, boxWidth: 10, font: { size: 11 } },
          },
        },
      },
    };
  }, [models, metric, theme]);

  const m1 = calMonth + 1;
  const firstDow = new Date(Date.UTC(calYear, calMonth, 1)).getUTCDay();
  const daysInMonth = new Date(Date.UTC(calYear, calMonth + 1, 0)).getUTCDate();
  const todayKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(
    now.getDate()
  ).padStart(2, "0")}`;

  const visibleReminders = useMemo(() => {
    if (!selectedDate) return reminders;
    const [sy, sm, sd] = selectedDate.split("-").map(Number);
    const lastDay = new Date(Date.UTC(sy, sm, 0)).getUTCDate();
    return reminders.filter((it) => reminderMatchesDate(it, sy, sm, sd, lastDay));
  }, [reminders, selectedDate]);

  const stepMonth = (delta: number) => {
    triggerHaptic("light");
    let nextM = calMonth + delta;
    let nextY = calYear;
    if (nextM < 0) {
      nextM = 11;
      nextY -= 1;
    } else if (nextM > 11) {
      nextM = 0;
      nextY += 1;
    }
    setCalYear(nextY);
    setCalMonth(nextM);
    setSelectedDate(null);
  };

  const handleDeleteReminder = async (id: number) => {
    try {
      await apiRequest(`/reminders/${id}`, { method: "DELETE" });
      triggerHaptic("success");
      onToast("提醒已删除");
      const fresh = await apiRequest<RemindersPayload>("/reminders");
      onRemindersChange(fresh);
    } catch (err) {
      triggerHaptic("error");
      onToast(err instanceof Error ? err.message : "删除失败");
    }
  };

  return (
    <div className="tab-stack">
      <div className="card">
        <div className="card-head">
          <span className="card-title">模型账单</span>
          <LiquidSegmented
            size="sm"
            aria-label="账单维度"
            options={["费用 USD", "总 Token"]}
            value={metric === "usd" ? 0 : 1}
            onChange={(idx) => {
              triggerHaptic("light");
              const next = idx === 0 ? "usd" : "tokens";
              if (next !== metric) {
                setMetric(next);
                setPulsePhase((p) => (p === 1 ? 2 : 1));
              }
            }}
          />
        </div>

        <div className="hero-stat">
          <div className="hero-eyebrow">
            <span>{metric === "usd" ? "预估总费用" : "累计消耗 Token"}</span>
          </div>
          <div className="hero-value tnum">
            {metric === "usd"
              ? formatUsd(billingData.totals.estimatedUsd)
              : formatCompactNum(billingData.totals.totalTokens)}
          </div>
          <div className="hero-meta-row">
            <div className="hero-meta-item">
              <span className="hero-meta-label">
                {metric === "usd" ? "总 Token" : "预估总费用"}
              </span>
              <span className="hero-meta-val tnum">
                {metric === "usd"
                  ? formatCompactNum(billingData.totals.totalTokens)
                  : formatUsd(billingData.totals.estimatedUsd)}
              </span>
            </div>
            <div className="hero-meta-item">
              <span className="hero-meta-label">累计请求</span>
              <span className="hero-meta-val tnum">{billingData.totals.requestCount} 次</span>
            </div>
            <div className="hero-meta-item">
              <span className="hero-meta-label">活跃模型</span>
              <span className="hero-meta-val tnum">{models.length} 个</span>
            </div>
          </div>
        </div>

        {models.length > 0 ? (
          <div
            className={`donut-stage${
              pulsePhase === 1 ? " pulse-a" : pulsePhase === 2 ? " pulse-b" : ""
            }`}
          >
            <ChartCanvas config={donutConfig} className="donut-box" animateKey={metric} />
          </div>
        ) : (
          <div className="chart-fallback">暂无模型用量记录</div>
        )}

        <div className="list-stack" style={{ marginTop: 12 }}>
          {models.length === 0 ? (
            <div className="muted-text empty-row">暂无记录</div>
          ) : (
            models.map((m, idx) => (
              <div key={m.model} className="list-row">
                <div className="list-row-main">
                  <div className="list-row-title">
                    <span style={{ color: PALETTE[idx % PALETTE.length] }}>●</span> {m.model}
                  </div>
                  <div className="list-row-sub tnum">
                    输入 {formatCompactNum(m.inputTokens)} · 输出 {formatCompactNum(m.outputTokens)} ·{" "}
                    {m.requestCount} 次
                  </div>
                </div>
                <strong className="tnum">{formatUsd(m.estimatedUsd)}</strong>
              </div>
            ))
          )}
        </div>

        <details className="details-box">
          <summary>查看分会话用量明细</summary>
          <div className="list-stack" style={{ marginTop: 8 }}>
            {chats.length === 0 ? (
              <div className="muted-text empty-row">暂无会话用量</div>
            ) : (
              chats.slice(0, 20).map((c) => {
                const title = c.chatLabel || c.chatUsername || (c.chatId < 0 ? "群聊" : "私聊");
                const handle = c.chatUsername && c.chatUsername !== title ? ` ${c.chatUsername}` : "";
                return (
                  <div key={c.chatId} className="list-row">
                    <Avatar name={title} src={c.avatarUrl} size="sm" />
                    <div className="list-row-main">
                      <div className="list-row-title">
                        {title}
                        {handle && <span className="muted-text">{handle}</span>}
                      </div>
                      <div className="list-row-sub tnum">
                        {c.model} · {formatCompactNum(c.totalTokens)} Token · {c.requestCount} 次
                      </div>
                    </div>
                    <strong className="tnum">{formatUsd(c.estimatedUsd)}</strong>
                  </div>
                );
              })
            )}
          </div>
        </details>
      </div>

      <div className="card">
        <div className="card-head">
          <span className="card-title">提醒日历</span>
          <div className="cal-nav">
            <button
              type="button"
              className="mini-btn icon-mini"
              aria-label="上个月"
              onClick={() => stepMonth(-1)}
            >
              <ChevronLeftIcon size={16} />
            </button>
            <span className="cal-month-label tnum">
              {calYear}年{m1}月
            </span>
            <button
              type="button"
              className="mini-btn icon-mini"
              aria-label="下个月"
              onClick={() => stepMonth(1)}
            >
              <ChevronRightIcon size={16} />
            </button>
          </div>
        </div>

        <div className="cal-weekdays">
          <span>日</span>
          <span>一</span>
          <span>二</span>
          <span>三</span>
          <span>四</span>
          <span>五</span>
          <span>六</span>
        </div>

        <div className="cal-grid">
          {Array.from({ length: firstDow }).map((_, i) => (
            <div key={`empty-${i}`} className="cal-cell empty" />
          ))}
          {Array.from({ length: daysInMonth }).map((_, idx) => {
            const day = idx + 1;
            const dateKey = `${calYear}-${String(m1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
            const hasRem = reminders.some((it) =>
              reminderMatchesDate(it, calYear, m1, day, daysInMonth)
            );
            const isToday = dateKey === todayKey;
            const isSelected = selectedDate === dateKey;
            return (
              <button
                key={dateKey}
                type="button"
                className={`cal-cell${isToday ? " today" : ""}${isSelected ? " selected" : ""}`}
                onClick={() => {
                  triggerHaptic("light");
                  setSelectedDate((prev) => (prev === dateKey ? null : dateKey));
                }}
              >
                <span>{day}</span>
                {hasRem && <span className="cal-dot" />}
              </button>
            );
          })}
        </div>

        <div className="section-head between inset-head">
          <span className="section-title">
            {selectedDate
              ? `${selectedDate} 的提醒（${visibleReminders.length}）`
              : `全部提醒（${reminders.length}）`}
          </span>
          {selectedDate && (
            <button type="button" className="soft-pill" onClick={() => setSelectedDate(null)}>
              显示全部
            </button>
          )}
        </div>

        <div className="list-stack">
          {visibleReminders.length === 0 ? (
            <div className="muted-text empty-row">当前无匹配提醒</div>
          ) : (
            visibleReminders.map((it) => {
              const targetName = it.chatLabel || it.chatUsername || "";
              return (
                <div key={it.id} className="list-row">
                  <div className="list-row-main">
                    <div className="list-row-title">{it.text}</div>
                    <div className="list-row-sub tnum">
                      {it.repeatBadge} · 下次 {it.nextRunText}
                      {targetName ? ` · ${targetName}` : ""}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="mini-btn destructive"
                    onClick={() => void handleDeleteReminder(it.id)}
                  >
                    删除
                  </button>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
