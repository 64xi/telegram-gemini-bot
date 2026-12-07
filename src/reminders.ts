import fs from "node:fs";
import path from "node:path";
import type { ReminderItem, ReminderKind, ReminderRepeat } from "./types.js";

export interface ParsedReminderSpec {
  kind: ReminderKind;
  repeat: ReminderRepeat;
  text: string;
  dailyTime?: string;
  nextRunAt: number;
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

export function getZonedParts(utcMs: number, timeZone: string): ZonedParts {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });

  const parts = formatter.formatToParts(new Date(utcMs));
  const lookup = (type: string): number => {
    const found = parts.find((p) => p.type === type)?.value;
    return Number.parseInt(found ?? "0", 10);
  };

  return {
    year: lookup("year"),
    month: lookup("month"),
    day: lookup("day"),
    hour: lookup("hour") % 24,
    minute: lookup("minute"),
    second: lookup("second"),
  };
}

/**
 * 将指定 IANA 时区下的本地日期时间精确换算为 UTC 毫秒时间戳（零第三方依赖）。
 */
export function zonedDateTimeToUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string
): number {
  const desiredAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let guess = desiredAsUtc;
  for (let i = 0; i < 3; i += 1) {
    const actual = getZonedParts(guess, timeZone);
    const actualAsUtc = Date.UTC(
      actual.year,
      actual.month - 1,
      actual.day,
      actual.hour,
      actual.minute,
      actual.second,
      0
    );
    const diff = desiredAsUtc - actualAsUtc;
    if (diff === 0) break;
    guess += diff;
  }
  return guess;
}

export function formatZonedDateTime(utcMs: number, timeZone: string): string {
  const p = getZonedParts(utcMs, timeZone);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}`;
}

export function computeNextDailyRunAt(dailyTime: string, afterUtcMs: number, timeZone: string): number {
  const [hourStr, minuteStr] = dailyTime.split(":");
  const hour = Number.parseInt(hourStr, 10);
  const minute = Number.parseInt(minuteStr, 10);
  const nowParts = getZonedParts(afterUtcMs, timeZone);

  const todayCandidate = zonedDateTimeToUtcMs(
    nowParts.year,
    nowParts.month,
    nowParts.day,
    hour,
    minute,
    timeZone
  );
  if (todayCandidate > afterUtcMs + 1000) {
    return todayCandidate;
  }

  // 顺延到当地次日同一 HH:mm
  const nextDayUtc = Date.UTC(nowParts.year, nowParts.month - 1, nowParts.day + 1);
  const nextDate = new Date(nextDayUtc);
  return zonedDateTimeToUtcMs(
    nextDate.getUTCFullYear(),
    nextDate.getUTCMonth() + 1,
    nextDate.getUTCDate(),
    hour,
    minute,
    timeZone
  );
}

function parseClockTime(raw: string): { hour: number; minute: number; normalized: string } | null {
  const m = raw.trim().match(/^(\d{1,2})[:：](\d{2})$/);
  if (!m) return null;
  const hour = Number.parseInt(m[1], 10);
  const minute = Number.parseInt(m[2], 10);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return {
    hour,
    minute,
    normalized: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`,
  };
}

function parseRelativeDurationMs(raw: string): number | null {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "半小时" || trimmed === "半个小时") {
    return 30 * 60 * 1000;
  }

  const tokenRegex = /(\d+)\s*(s|sec|secs|second|seconds|秒钟?|m|min|mins|minute|minutes|分钟?|h|hr|hrs|hour|hours|小时|个小时|点|d|day|days|天)/gi;
  let totalMs = 0;
  let matchedLength = 0;

  for (const match of trimmed.matchAll(tokenRegex)) {
    const amount = Number.parseInt(match[1], 10);
    const unit = match[2].toLowerCase();
    if (!Number.isFinite(amount) || amount <= 0) return null;
    matchedLength += match[0].length;

    if (/^(s|sec|secs|second|seconds|秒)/.test(unit)) {
      totalMs += amount * 1000;
    } else if (/^(m|min|mins|minute|minutes|分)/.test(unit)) {
      totalMs += amount * 60 * 1000;
    } else if (/^(h|hr|hrs|hour|hours|小时|个小时|点)/.test(unit)) {
      totalMs += amount * 60 * 60 * 1000;
    } else if (/^(d|day|days|天)/.test(unit)) {
      totalMs += amount * 24 * 60 * 60 * 1000;
    }
  }

  const strippedSpaces = trimmed.replace(/\s+/g, "");
  if (totalMs <= 0 || matchedLength < strippedSpaces.length) {
    return null;
  }
  return totalMs;
}

function extractKindAndText(rawBody: string): { kind: ReminderKind; text: string } {
  const trimmed = rawBody.trim();
  const aiPrefixMatch = trimmed.match(/^(?:\[ai\]|ai\s+|ai[:：]\s*)([\s\S]+)$/i);
  if (aiPrefixMatch) {
    return { kind: "ai", text: aiPrefixMatch[1].trim() };
  }
  return { kind: "plain", text: trimmed };
}

/**
 * 解析用户输入的时间与提醒内容，支持：
 * - 相对时间：30m / 2h / 1h30m / 10分钟 / 半小时 / 1天
 * - 每日循环：每天 09:00 ... / 09:00 每天 ... / daily 08:30 ...
 * - 绝对时间：18:30 ... / 明天 09:00 ... / 后天 14:00 ... / 2026-12-08 09:00 ... / 12-08 09:00 ...
 * - AI 任务前缀：[ai] / ai ...
 */
export function parseReminderSpec(
  rawInput: string,
  nowMs: number,
  timeZone: string
): ParsedReminderSpec | null {
  const input = rawInput.trim();
  if (!input) return null;

  // 1. 每天 HH:mm 内容 / daily HH:mm 内容
  const dailyFirst = input.match(/^(?:每天|每日|daily)\s+(\d{1,2}[:：]\d{2})\s+([\s\S]+)$/i);
  if (dailyFirst) {
    const clock = parseClockTime(dailyFirst[1]);
    const body = extractKindAndText(dailyFirst[2]);
    if (!clock || !body.text) return null;
    return {
      kind: body.kind,
      repeat: "daily",
      text: body.text,
      dailyTime: clock.normalized,
      nextRunAt: computeNextDailyRunAt(clock.normalized, nowMs, timeZone),
    };
  }

  // 2. HH:mm 每天 内容 / HH:mm daily 内容
  const dailySecond = input.match(/^(\d{1,2}[:：]\d{2})\s+(?:每天|每日|daily)\s+([\s\S]+)$/i);
  if (dailySecond) {
    const clock = parseClockTime(dailySecond[1]);
    const body = extractKindAndText(dailySecond[2]);
    if (!clock || !body.text) return null;
    return {
      kind: body.kind,
      repeat: "daily",
      text: body.text,
      dailyTime: clock.normalized,
      nextRunAt: computeNextDailyRunAt(clock.normalized, nowMs, timeZone),
    };
  }

  // 3. YYYY-MM-DD HH:mm 内容 或 MM-DD HH:mm 内容
  const fullDateMatch = input.match(
    /^(?:(\d{4})[-/])?(\d{1,2})[-/](\d{1,2})\s+(\d{1,2}[:：]\d{2})\s+([\s\S]+)$/
  );
  if (fullDateMatch) {
    const nowParts = getZonedParts(nowMs, timeZone);
    const year = fullDateMatch[1] ? Number.parseInt(fullDateMatch[1], 10) : nowParts.year;
    const month = Number.parseInt(fullDateMatch[2], 10);
    const day = Number.parseInt(fullDateMatch[3], 10);
    const clock = parseClockTime(fullDateMatch[4]);
    const body = extractKindAndText(fullDateMatch[5]);
    if (!clock || !body.text || month < 1 || month > 12 || day < 1 || day > 31) return null;
    const targetUtc = zonedDateTimeToUtcMs(year, month, day, clock.hour, clock.minute, timeZone);
    if (targetUtc <= nowMs) return null;
    return {
      kind: body.kind,
      repeat: "once",
      text: body.text,
      nextRunAt: targetUtc,
    };
  }

  // 4. 今天/明天/后天 HH:mm 内容
  const dayWordMatch = input.match(/^(今天|明天|后天|tomorrow)\s+(\d{1,2}[:：]\d{2})\s+([\s\S]+)$/i);
  if (dayWordMatch) {
    const keyword = dayWordMatch[1].toLowerCase();
    const clock = parseClockTime(dayWordMatch[2]);
    const body = extractKindAndText(dayWordMatch[3]);
    if (!clock || !body.text) return null;

    const offsetDays = keyword === "今天" ? 0 : keyword === "后天" ? 2 : 1;
    const nowParts = getZonedParts(nowMs, timeZone);
    const targetDayDate = new Date(Date.UTC(nowParts.year, nowParts.month - 1, nowParts.day + offsetDays));
    const targetUtc = zonedDateTimeToUtcMs(
      targetDayDate.getUTCFullYear(),
      targetDayDate.getUTCMonth() + 1,
      targetDayDate.getUTCDate(),
      clock.hour,
      clock.minute,
      timeZone
    );
    if (targetUtc <= nowMs) return null;
    return {
      kind: body.kind,
      repeat: "once",
      text: body.text,
      nextRunAt: targetUtc,
    };
  }

  // 5. 单独 HH:mm 内容（今天未过则今天，已过则顺延到明天）
  const clockOnlyMatch = input.match(/^(\d{1,2}[:：]\d{2})\s+([\s\S]+)$/);
  if (clockOnlyMatch) {
    const clock = parseClockTime(clockOnlyMatch[1]);
    const body = extractKindAndText(clockOnlyMatch[2]);
    if (!clock || !body.text) return null;
    return {
      kind: body.kind,
      repeat: "once",
      text: body.text,
      nextRunAt: computeNextDailyRunAt(clock.normalized, nowMs, timeZone),
    };
  }

  // 6. 相对时长（30m / 1h30m / 10分钟 / 半小时 ...）
  const firstSpace = input.match(/^(\S+)\s+([\s\S]+)$/);
  if (firstSpace) {
    const durationMs = parseRelativeDurationMs(firstSpace[1]);
    const body = extractKindAndText(firstSpace[2]);
    if (durationMs && body.text) {
      return {
        kind: body.kind,
        repeat: "once",
        text: body.text,
        nextRunAt: nowMs + durationMs,
      };
    }
  }

  return null;
}

export interface ReminderStoreOptions {
  dataDir: string;
  timeZone: string;
  maxRemindersPerUser?: number;
}

export class ReminderStore {
  private readonly filePath: string;
  private readonly timeZone: string;
  private readonly maxPerUser: number;

  constructor(options: ReminderStoreOptions) {
    fs.mkdirSync(options.dataDir, { recursive: true });
    this.filePath = path.join(options.dataDir, "reminders.json");
    this.timeZone = options.timeZone;
    this.maxPerUser = options.maxRemindersPerUser ?? 30;
  }

  private loadAll(): ReminderItem[] {
    if (!fs.existsSync(this.filePath)) return [];
    try {
      const raw = fs.readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(
        (item): item is ReminderItem =>
          Boolean(item) &&
          typeof item.id === "number" &&
          typeof item.chatId === "number" &&
          typeof item.userId === "number" &&
          typeof item.text === "string" &&
          typeof item.nextRunAt === "number"
      );
    } catch {
      return [];
    }
  }

  private saveAll(items: ReminderItem[]): void {
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(items, null, 2), "utf8");
    fs.renameSync(tmpPath, this.filePath);
  }

  add(input: Omit<ReminderItem, "id" | "createdAt">): ReminderItem {
    const all = this.loadAll();
    const userCount = all.filter((item) => item.userId === input.userId).length;
    if (userCount >= this.maxPerUser) {
      throw new Error(`提醒数量已达上限（最多 ${this.maxPerUser} 条），请先用 /remind del <编号> 清理旧提醒。`);
    }

    const nextId = all.reduce((maxId, item) => Math.max(maxId, item.id), 0) + 1;
    const created: ReminderItem = {
      ...input,
      id: nextId,
      createdAt: Date.now(),
    };
    all.push(created);
    this.saveAll(all);
    return created;
  }

  listByUser(userId: number): ReminderItem[] {
    return this.loadAll()
      .filter((item) => item.userId === userId)
      .sort((a, b) => a.nextRunAt - b.nextRunAt);
  }

  listByChat(chatId: number, userId: number): ReminderItem[] {
    return this.loadAll()
      .filter((item) => item.chatId === chatId && item.userId === userId)
      .sort((a, b) => a.nextRunAt - b.nextRunAt);
  }

  remove(userId: number, indexOrId: number, scopeChatId?: number): ReminderItem | null {
    const all = this.loadAll();
    const visible = (scopeChatId !== undefined
      ? all.filter((item) => item.chatId === scopeChatId && item.userId === userId)
      : all.filter((item) => item.userId === userId)
    ).sort((a, b) => a.nextRunAt - b.nextRunAt);

    if (visible.length === 0) return null;

    let target: ReminderItem | undefined;
    if (indexOrId >= 1 && indexOrId <= visible.length) {
      target = visible[indexOrId - 1];
    } else {
      target = visible.find((item) => item.id === indexOrId);
    }

    if (!target) return null;
    const remaining = all.filter((item) => item.id !== target!.id);
    this.saveAll(remaining);
    return target;
  }

  clearForUser(userId: number, scopeChatId?: number): number {
    const all = this.loadAll();
    const remaining = all.filter((item) => {
      if (item.userId !== userId) return true;
      if (scopeChatId !== undefined && item.chatId !== scopeChatId) return true;
      return false;
    });
    const removedCount = all.length - remaining.length;
    if (removedCount > 0) {
      this.saveAll(remaining);
    }
    return removedCount;
  }

  /**
   * 原子取出所有已到期的提醒：
   * - 单次提醒立即移除（防重复触发）
   * - 每日循环提醒立即把 nextRunAt 推进到下一个未来时刻
   */
  takeDue(nowMs: number = Date.now()): ReminderItem[] {
    const all = this.loadAll();
    if (all.length === 0) return [];

    const due: ReminderItem[] = [];
    const nextList: ReminderItem[] = [];
    let changed = false;

    for (const item of all) {
      if (item.nextRunAt <= nowMs) {
        due.push({ ...item });
        changed = true;
        if (item.repeat === "daily" && item.dailyTime) {
          nextList.push({
            ...item,
            nextRunAt: computeNextDailyRunAt(item.dailyTime, nowMs, this.timeZone),
          });
        }
      } else {
        nextList.push(item);
      }
    }

    if (changed) {
      this.saveAll(nextList);
    }
    return due;
  }
}

export function shouldEnableSearchForAiReminder(prompt: string): boolean {
  return /(联网|搜索|新闻|热点|早报|天气|股价|汇率|今日|今天|最新|实时|头条)/i.test(prompt);
}
