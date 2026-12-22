import fs from "node:fs";
import { escapeHtml } from "./formatting.js";
import { getZonedParts } from "./reminders.js";

export const DEFAULT_NONAME_LOG_LIMIT = 15;
export const MIN_NONAME_LOG_LIMIT = 1;
export const MAX_NONAME_LOG_LIMIT = 50;

export interface NonameVisitEntry {
  rawTimestamp: string;
  displayTime: string;
  rawDate: string;
  timestampMs: number | null;
  uid: string | null;
  username: string | null;
  name: string | null;
  platform: string | null;
  ver: string | null;
  lang: string | null;
  tier: string | null;
  chat: string | null;
  ip: string | null;
  verified: string | null;
  start: string | null;
  authDate: string | null;
}

export interface NonameUserSummary {
  uid: string;
  name: string | null;
  username: string | null;
  visitCount: number;
  lastVisitMs: number;
  lastVisitText: string;
  lastPlatform: string | null;
  lastTier: string | null;
  lastIp: string | null;
}

export interface NonameLogSummary {
  fileExists: boolean;
  readError?: string;
  totalVisits: number;
  uniqueUsers: number;
  todayVisits: number;
  malformedLines: number;
  entries: NonameVisitEntry[];
  users: NonameUserSummary[];
}

export interface NonameDailyTrendPoint {
  date: string;
  pv: number;
  uv: number;
}

export interface NonameTrendReport {
  fileExists: boolean;
  days: number;
  totalVisits: number;
  uniqueUsers: number;
  todayVisits: number;
  daily: NonameDailyTrendPoint[];
  recentVisits: Array<{
    time: string;
    uid: string | null;
    name: string | null;
    username: string | null;
    platform: string | null;
    ver: string | null;
    tier: string | null;
    ip: string | null;
  }>;
  topUsers: NonameUserSummary[];
}

function cleanOptionalField(value: string | undefined): string | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed === "-") return null;
  return trimmed;
}

function unescapeQuotedValue(raw: string): string {
  return raw.replace(/\\(["\\])/g, "$1");
}

function normalizeUsername(raw: string | undefined): string | null {
  const cleaned = cleanOptionalField(raw);
  if (!cleaned) return null;
  return cleaned.startsWith("@") ? cleaned : `@${cleaned}`;
}

function parseTimestampMs(rawTimestamp: string): number | null {
  // 支持 "2026-12-21 10:45:39 +08:00"、"2026-12-21 10:45:39 +0800"、"2026-12-21 10:45:39Z" 或无时区
  const m = rawTimestamp
    .trim()
    .match(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})(?:\s*([+-]\d{2}:?\d{2}|Z))?$/i);
  if (!m) return null;
  const [, datePart, timePart, tzRaw] = m;
  let tz = tzRaw ?? "";
  if (tz && /^[+-]\d{4}$/.test(tz)) {
    tz = `${tz.slice(0, 3)}:${tz.slice(3)}`;
  }
  const iso = `${datePart}T${timePart}${tz || "+08:00"}`;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
}

function formatZonedFullDateTime(utcMs: number, timeZone: string): { dateKey: string; fullText: string } {
  const p = getZonedParts(utcMs, timeZone);
  const pad = (n: number) => String(n).padStart(2, "0");
  const dateKey = `${p.year}-${pad(p.month)}-${pad(p.day)}`;
  const fullText = `${dateKey} ${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}`;
  return { dateKey, fullText };
}

export function parseNonameVisitLine(line: string): NonameVisitEntry | null {
  const trimmed = line.trim();
  if (!trimmed) return null;

  const headerMatch = trimmed.match(
    /^\[(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}(?:\s*(?:[+-]\d{2}:?\d{2}|Z))?)\]\s+([\s\S]+)$/i
  );
  if (!headerMatch) {
    return null;
  }

  const rawTimestamp = headerMatch[1].trim();
  const rest = headerMatch[2].trim();
  const fields: Record<string, string> = {};
  const kvRegex = /([a-zA-Z0-9_]+)=(?:"((?:\\.|[^"\\])*)"|(\S+))/g;

  for (const match of rest.matchAll(kvRegex)) {
    const key = match[1].toLowerCase();
    const val = match[2] !== undefined ? unescapeQuotedValue(match[2]) : (match[3] ?? "");
    fields[key] = val;
  }

  if (Object.keys(fields).length === 0) {
    return null;
  }

  const datePart = rawTimestamp.slice(0, 10);
  const displayTime = rawTimestamp.slice(0, 19);

  return {
    rawTimestamp,
    displayTime,
    rawDate: datePart,
    timestampMs: parseTimestampMs(rawTimestamp),
    uid: cleanOptionalField(fields.uid),
    username: normalizeUsername(fields.user),
    name: cleanOptionalField(fields.name),
    platform: cleanOptionalField(fields.platform),
    ver: cleanOptionalField(fields.ver),
    lang: cleanOptionalField(fields.lang),
    tier: cleanOptionalField(fields.tier),
    chat: cleanOptionalField(fields.chat),
    ip: cleanOptionalField(fields.ip),
    verified: cleanOptionalField(fields.verified),
    start: cleanOptionalField(fields.start),
    authDate: cleanOptionalField(fields.auth_date),
  };
}

export function analyzeNonameLogContent(
  content: string,
  options?: { timeZone?: string; nowMs?: number }
): NonameLogSummary {
  const timeZone = options?.timeZone || "Asia/Shanghai";
  const nowMs = options?.nowMs ?? Date.now();
  const todayKey = formatZonedFullDateTime(nowMs, timeZone).dateKey;

  const entries: NonameVisitEntry[] = [];
  const userMap = new Map<string, NonameUserSummary>();
  let todayVisits = 0;
  let malformedLines = 0;

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    const entry = parseNonameVisitLine(trimmed);
    if (!entry) {
      malformedLines += 1;
      continue;
    }

    entries.push(entry);

    const entryZoned =
      entry.timestampMs !== null ? formatZonedFullDateTime(entry.timestampMs, timeZone) : null;
    const entryDateKey = entryZoned?.dateKey ?? entry.rawDate;
    const entryDisplayTime = entryZoned?.fullText ?? entry.displayTime;

    if (entryDateKey === todayKey) {
      todayVisits += 1;
    }

    if (entry.uid) {
      const tsOrder = entry.timestampMs ?? entries.length;
      const existing = userMap.get(entry.uid);
      if (!existing) {
        userMap.set(entry.uid, {
          uid: entry.uid,
          name: entry.name,
          username: entry.username,
          visitCount: 1,
          lastVisitMs: tsOrder,
          lastVisitText: entryDisplayTime,
          lastPlatform: entry.platform,
          lastTier: entry.tier,
          lastIp: entry.ip,
        });
      } else {
        existing.visitCount += 1;
        if (entry.name) existing.name = entry.name;
        if (entry.username) existing.username = entry.username;
        if (tsOrder >= existing.lastVisitMs) {
          existing.lastVisitMs = tsOrder;
          existing.lastVisitText = entryDisplayTime;
          if (entry.platform) existing.lastPlatform = entry.platform;
          if (entry.tier) existing.lastTier = entry.tier;
          if (entry.ip) existing.lastIp = entry.ip;
        }
      }
    }
  }

  const users = Array.from(userMap.values()).sort(
    (a, b) => b.lastVisitMs - a.lastVisitMs || b.visitCount - a.visitCount
  );

  return {
    fileExists: true,
    totalVisits: entries.length,
    uniqueUsers: users.length,
    todayVisits,
    malformedLines,
    entries,
    users,
  };
}

export function readNonameLogSummary(
  logPath: string,
  options?: { timeZone?: string; nowMs?: number }
): NonameLogSummary {
  try {
    if (!fs.existsSync(logPath)) {
      return {
        fileExists: false,
        totalVisits: 0,
        uniqueUsers: 0,
        todayVisits: 0,
        malformedLines: 0,
        entries: [],
        users: [],
      };
    }

    const content = fs.readFileSync(logPath, "utf8");
    return analyzeNonameLogContent(content, options);
  } catch (error) {
    return {
      fileExists: false,
      readError: error instanceof Error ? error.message : String(error),
      totalVisits: 0,
      uniqueUsers: 0,
      todayVisits: 0,
      malformedLines: 0,
      entries: [],
      users: [],
    };
  }
}

export function clampNonameLogLimit(rawLimit: number): number {
  if (!Number.isFinite(rawLimit)) return DEFAULT_NONAME_LOG_LIMIT;
  return Math.max(MIN_NONAME_LOG_LIMIT, Math.min(MAX_NONAME_LOG_LIMIT, Math.floor(rawLimit)));
}

function packHtmlBlocks(headerLines: string[], itemBlocks: string[], maxLen: number = 3800): string[] {
  const header = headerLines.join("\n");
  if (itemBlocks.length === 0) {
    return [header];
  }

  const chunks: string[] = [];
  let current = header;

  for (const block of itemBlocks) {
    const candidate = current ? `${current}\n\n${block}` : block;
    if (candidate.length <= maxLen) {
      current = candidate;
    } else {
      if (current) {
        chunks.push(current);
      }
      current = block.length <= maxLen ? block : `${block.slice(0, maxLen - 3)}...`;
    }
  }

  if (current) {
    chunks.push(current);
  }
  return chunks;
}

export function formatNonameRecentChunks(
  summary: NonameLogSummary,
  options: { limit: number; timeZone: string }
): string[] {
  if (!summary.fileExists || summary.totalVisits === 0) {
    return ["📭 暂无无名杀小程序访问记录。"];
  }

  const limit = clampNonameLogLimit(options.limit);
  const recent = summary.entries.slice(-limit).reverse();

  const headerLines = [
    "🃏 <b>无名杀小程序访问日志</b>",
    `📊 总访问：<b>${summary.totalVisits}</b> 次 ｜ 去重用户：<b>${summary.uniqueUsers}</b> 人 ｜ 今日：<b>${summary.todayVisits}</b> 次`,
    `<i>展示最近 ${recent.length} 条（最新在前，时区：${escapeHtml(options.timeZone)}）${summary.malformedLines > 0 ? ` · 已安全跳过 ${summary.malformedLines} 行异常格式` : ""}</i>`,
  ];

  const blocks = recent.map((entry, idx) => {
    const timeText =
      entry.timestampMs !== null
        ? formatZonedFullDateTime(entry.timestampMs, options.timeZone).fullText
        : entry.displayTime;
    const shortTime = timeText.length >= 19 ? timeText.slice(5) : timeText;
    const displayName = entry.name ? `<b>${escapeHtml(entry.name)}</b>` : "<b>未知用户</b>";
    const usernamePart = entry.username ? ` ${escapeHtml(entry.username)}` : "";
    const uidPart = entry.uid ? `（<code>${escapeHtml(entry.uid)}</code>）` : "";

    const metaParts: string[] = [];
    if (entry.platform) {
      metaParts.push(escapeHtml(entry.ver ? `${entry.platform} ${entry.ver}` : entry.platform));
    }
    if (entry.tier) metaParts.push(escapeHtml(entry.tier));
    if (entry.chat) metaParts.push(escapeHtml(entry.chat));
    if (entry.ip) metaParts.push(`<code>${escapeHtml(entry.ip)}</code>`);
    if (entry.start) metaParts.push(`start=${escapeHtml(entry.start)}`);

    const line1 = `${idx + 1}. <code>${escapeHtml(shortTime)}</code> · ${displayName}${usernamePart}${uidPart}`;
    return metaParts.length > 0 ? `${line1}\n    ${metaParts.join(" · ")}` : line1;
  });

  return packHtmlBlocks(headerLines, blocks);
}

export function formatNonameUsersChunks(
  summary: NonameLogSummary,
  options: { timeZone: string }
): string[] {
  if (!summary.fileExists || summary.totalVisits === 0) {
    return ["📭 暂无无名杀小程序访问记录。"];
  }

  if (summary.users.length === 0) {
    return [
      "👥 <b>无名杀小程序访问用户汇总</b>",
      `📊 总访问：<b>${summary.totalVisits}</b> 次 ｜ 暂未解析到有效 UID 记录。`,
    ];
  }

  const headerLines = [
    `👥 <b>无名杀小程序访问用户汇总（共 ${summary.users.length} 人）</b>`,
    `📊 总访问：<b>${summary.totalVisits}</b> 次 ｜ 今日：<b>${summary.todayVisits}</b> 次（按最近访问倒序，时区：${escapeHtml(options.timeZone)}）`,
  ];

  const blocks = summary.users.map((u, idx) => {
    const nameStr = u.name ? `<b>${escapeHtml(u.name)}</b>` : "<b>未知昵称</b>";
    const userStr = u.username ? escapeHtml(u.username) : "无用户名";
    const extraMeta = [u.lastPlatform, u.lastTier].filter(Boolean).map((s) => escapeHtml(s!)).join(" · ");
    const line1 = `${idx + 1}. ${nameStr}（${userStr}） · UID <code>${escapeHtml(u.uid)}</code>`;
    const line2 = `    访问 <b>${u.visitCount}</b> 次 ｜ 最近：<code>${escapeHtml(u.lastVisitText)}</code>${extraMeta ? `（${extraMeta}）` : ""}`;
    return `${line1}\n${line2}`;
  });

  return packHtmlBlocks(headerLines, blocks);
}

export function aggregateNonameDailyTrends(
  summary: NonameLogSummary,
  options?: { days?: number; timeZone?: string; nowMs?: number; recentLimit?: number }
): NonameTrendReport {
  const days = Math.max(1, Math.min(90, Math.floor(options?.days ?? 30)));
  const timeZone = options?.timeZone || "Asia/Shanghai";
  const nowMs = options?.nowMs ?? Date.now();
  const recentLimit = Math.max(1, Math.min(100, Math.floor(options?.recentLimit ?? 25)));

  const nowParts = getZonedParts(nowMs, timeZone);
  const pad = (n: number) => String(n).padStart(2, "0");
  const dateKeys: string[] = [];
  const bucketMap = new Map<string, { pv: number; uids: Set<string> }>();

  for (let offset = days - 1; offset >= 0; offset -= 1) {
    const d = new Date(Date.UTC(nowParts.year, nowParts.month - 1, nowParts.day - offset));
    const key = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
    dateKeys.push(key);
    bucketMap.set(key, { pv: 0, uids: new Set<string>() });
  }

  for (const entry of summary.entries) {
    const dateKey =
      entry.timestampMs !== null
        ? formatZonedFullDateTime(entry.timestampMs, timeZone).dateKey
        : entry.rawDate;
    const bucket = bucketMap.get(dateKey);
    if (!bucket) continue;
    bucket.pv += 1;
    if (entry.uid) {
      bucket.uids.add(entry.uid);
    }
  }

  const daily: NonameDailyTrendPoint[] = dateKeys.map((date) => {
    const b = bucketMap.get(date)!;
    return { date, pv: b.pv, uv: b.uids.size };
  });

  const recentVisits = summary.entries
    .slice(-recentLimit)
    .reverse()
    .map((entry) => ({
      time:
        entry.timestampMs !== null
          ? formatZonedFullDateTime(entry.timestampMs, timeZone).fullText
          : entry.displayTime,
      uid: entry.uid,
      name: entry.name,
      username: entry.username,
      platform: entry.platform,
      ver: entry.ver,
      tier: entry.tier,
      ip: entry.ip,
    }));

  return {
    fileExists: summary.fileExists,
    days,
    totalVisits: summary.totalVisits,
    uniqueUsers: summary.uniqueUsers,
    todayVisits: summary.todayVisits,
    daily,
    recentVisits,
    topUsers: summary.users.slice(0, 30),
  };
}
