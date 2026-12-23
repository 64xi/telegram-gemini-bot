import { useMemo, useState } from "react";
import type { ChartConfiguration } from "chart.js";
import {
  Accordion,
  Button,
  Cell,
  IconButton,
  List,
  Section,
  SegmentedControl,
} from "@telegram-apps/telegram-ui";
import { apiRequest, formatCompactNum, formatUsd, PALETTE, triggerHaptic } from "../api";
import { Avatar } from "../components/Avatar";
import { ChartCanvas } from "../components/ChartCanvas";
import { ChevronLeftIcon, ChevronRightIcon } from "../components/Icons";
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
  const [chatsExpanded, setChatsExpanded] = useState(false);

  const now = new Date();
  const [calYear, setCalYear] = useState(now.getFullYear());
  const [calMonth, setCalMonth] = useState(now.getMonth());
  const [selectedDate, setSelectedDate] = useState<string | null>(null);

  const models = billingData.models || [];
  const chats = billingData.chats || [];
  const reminders = remindersData.items || [];

  const donutConfig = useMemo<ChartConfiguration>(() => {
    const text = theme === "dark" ? "#FFFFFF" : "#000000";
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

  const switchMetric = (next: "usd" | "tokens") => {
    triggerHaptic("light");
    if (next !== metric) {
      setMetric(next);
      setPulsePhase((p) => (p === 1 ? 2 : 1));
    }
  };

  return (
    <List className="tab-stack tgui-list">
      <Section header="模型账单">
        <div className="section-pad stack-gap">
          <SegmentedControl>
            <SegmentedControl.Item
              selected={metric === "usd"}
              onClick={() => switchMetric("usd")}
            >
              费用 USD
            </SegmentedControl.Item>
            <SegmentedControl.Item
              selected={metric === "tokens"}
              onClick={() => switchMetric("tokens")}
            >
              总 Token
            </SegmentedControl.Item>
          </SegmentedControl>

          <div className="kpi-row">
            <div className="kpi-box">
              <div className="kpi-label">预估总费用</div>
              <div className="kpi-val tnum">{formatUsd(billingData.totals.estimatedUsd)}</div>
            </div>
            <div className="kpi-box">
              <div className="kpi-label">总 Token</div>
              <div className="kpi-val tnum">{formatCompactNum(billingData.totals.totalTokens)}</div>
            </div>
            <div className="kpi-box">
              <div className="kpi-label">累计请求</div>
              <div className="kpi-val tnum">{billingData.totals.requestCount}</div>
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
        </div>

        {models.length === 0 ? (
          <Cell readOnly>
            <span className="muted-text">暂无记录</span>
          </Cell>
        ) : (
          models.map((m, idx) => (
            <Cell
              key={m.model}
              before={
                <span
                  className="color-dot"
                  style={{ backgroundColor: PALETTE[idx % PALETTE.length] }}
                />
              }
              subtitle={`输入 ${formatCompactNum(m.inputTokens)} · 输出 ${formatCompactNum(
                m.outputTokens
              )} · ${m.requestCount} 次`}
              after={<strong className="tnum">{formatUsd(m.estimatedUsd)}</strong>}
              readOnly
            >
              {m.model}
            </Cell>
          ))
        )}

        <Accordion
          expanded={chatsExpanded}
          onChange={(expanded) => {
            triggerHaptic("light");
            setChatsExpanded(expanded);
          }}
        >
          <Accordion.Summary>分会话用量明细 ({chats.length})</Accordion.Summary>
          <Accordion.Content>
            {chats.length === 0 ? (
              <Cell readOnly>
                <span className="muted-text">暂无会话用量</span>
              </Cell>
            ) : (
              chats.slice(0, 20).map((c) => {
                const title = c.chatLabel || c.chatUsername || (c.chatId < 0 ? "群聊" : "私聊");
                const handle =
                  c.chatUsername && c.chatUsername !== title ? c.chatUsername : undefined;
                return (
                  <Cell
                    key={c.chatId}
                    before={<Avatar name={title} src={c.avatarUrl} size={40} />}
                    hint={handle}
                    subtitle={`${c.model} · ${formatCompactNum(c.totalTokens)} Token · ${
                      c.requestCount
                    } 次`}
                    after={<strong className="tnum">{formatUsd(c.estimatedUsd)}</strong>}
                    readOnly
                  >
                    {title}
                  </Cell>
                );
              })
            )}
          </Accordion.Content>
        </Accordion>
      </Section>

      <Section
        header={
          <div className="section-header-row">
            <span>提醒日历</span>
            <div className="cal-nav">
              <IconButton
                size="s"
                mode="bezeled"
                aria-label="上个月"
                onClick={() => stepMonth(-1)}
              >
                <ChevronLeftIcon size={16} />
              </IconButton>
              <span className="cal-month-label tnum">
                {calYear}年{m1}月
              </span>
              <IconButton
                size="s"
                mode="bezeled"
                aria-label="下个月"
                onClick={() => stepMonth(1)}
              >
                <ChevronRightIcon size={16} />
              </IconButton>
            </div>
          </div>
        }
      >
        <div className="section-pad">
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
              const dateKey = `${calYear}-${String(m1).padStart(2, "0")}-${String(day).padStart(
                2,
                "0"
              )}`;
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
        </div>
      </Section>

      <Section
        header={
          <div className="section-header-row">
            <span>
              {selectedDate
                ? `${selectedDate} 的提醒（${visibleReminders.length}）`
                : `全部提醒（${reminders.length}）`}
            </span>
            {selectedDate && (
              <Button
                size="s"
                mode="bezeled"
                className="compact-btn"
                onClick={() => setSelectedDate(null)}
              >
                显示全部
              </Button>
            )}
          </div>
        }
      >
        {visibleReminders.length === 0 ? (
          <Cell readOnly>
            <span className="muted-text">当前无匹配提醒</span>
          </Cell>
        ) : (
          visibleReminders.map((it) => {
            const targetName = it.chatLabel || it.chatUsername || "";
            return (
              <Cell
                key={it.id}
                subtitle={`${it.repeatBadge} · 下次 ${it.nextRunText}${
                  targetName ? ` · ${targetName}` : ""
                }`}
                multiline
                after={
                  <Button
                    size="s"
                    mode="plain"
                    className="destructive-btn compact-btn"
                    onClick={() => void handleDeleteReminder(it.id)}
                  >
                    删除
                  </Button>
                }
                readOnly
              >
                {it.text}
              </Cell>
            );
          })
        )}
      </Section>
    </List>
  );
}
