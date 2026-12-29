import "dotenv/config";
import path from "node:path";
import type { AppConfig, ThinkingLevelSetting } from "./types.js";

export function parseThinkingLevel(
  value: string | undefined,
  fallback: ThinkingLevelSetting = "default"
): ThinkingLevelSetting {
  if (!value) return fallback;
  const normalized = value.trim().toLowerCase();
  if (["default", "auto", "reset", "默认", "自动"].includes(normalized)) return "default";
  if (["minimal", "min", "极低", "最省", "极速"].includes(normalized)) return "minimal";
  if (["low", "低", "省钱", "快"].includes(normalized)) return "low";
  if (["medium", "med", "mid", "中", "均衡"].includes(normalized)) return "medium";
  if (["high", "高", "深度"].includes(normalized)) return "high";
  if (["xhigh", "max", "ultra", "极高", "极限"].includes(normalized)) return "xhigh";
  return fallback;
}

function validateTimeZone(raw: string | undefined): string {
  const candidate = raw?.trim() || "Asia/Shanghai";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: candidate });
    return candidate;
  } catch {
    return "Asia/Shanghai";
  }
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  if (!value) return fallback;
  const normalized = value.trim().toLowerCase();
  if (["true", "1", "yes", "on"].includes(normalized)) return true;
  if (["false", "0", "no", "off"].includes(normalized)) return false;
  return fallback;
}

export function parseAllowedUserIds(raw: string | undefined): Set<number> {
  const result = new Set<number>();
  if (!raw) return result;
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const id = Number.parseInt(trimmed, 10);
    if (Number.isSafeInteger(id) && id > 0) {
      result.add(id);
    }
  }
  return result;
}

export function parseAdminUserIds(
  raw: string | undefined,
  allowedUserIds: Set<number>
): Set<number> {
  if (raw && raw.trim()) {
    return parseAllowedUserIds(raw);
  }
  const firstAllowed = allowedUserIds.values().next().value;
  return firstAllowed !== undefined ? new Set([firstAllowed]) : new Set();
}

export function parseTriggerList(raw: string | undefined, fallback: string[]): string[] {
  if (raw === undefined) {
    return [...fallback];
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return [];
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of trimmed.split(/[,，]/)) {
    const item = part.trim();
    if (!item) continue;
    const key = item.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(item);
  }
  return result;
}

export function parseStickerSetList(raw: string | undefined, fallback: string[]): string[] {
  if (raw === undefined) {
    return [...fallback];
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return [];
  }

  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of trimmed.split(",")) {
    let item = part.trim();
    if (!item) continue;
    item = item
      .replace(/^https?:\/\/t\.me\/(?:addstickers|addemoji)\//i, "")
      .replace(/^t\.me\/(?:addstickers|addemoji)\//i, "")
      .replace(/[?#].*$/, "")
      .replace(/\/+$/, "")
      .trim();
    if (!item || seen.has(item)) continue;
    seen.add(item);
    result.push(item);
  }
  return result;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const telegramBotToken = env.TELEGRAM_BOT_TOKEN?.trim() ?? "";
  const geminiApiKey = env.GEMINI_API_KEY?.trim() ?? "";

  if (!telegramBotToken) {
    throw new Error("缺少环境变量 TELEGRAM_BOT_TOKEN，请在 .env 中配置。");
  }
  if (!geminiApiKey) {
    throw new Error("缺少环境变量 GEMINI_API_KEY，请在 .env 中配置。");
  }

  const useVertexAi = parseBoolean(env.GEMINI_USE_VERTEXAI, false);

  const rawDefaultModel = env.DEFAULT_MODEL?.trim();
  const defaultModel = useVertexAi
    ? !rawDefaultModel || rawDefaultModel === "gemini-flash-latest"
      ? "gemini-2.5-flash"
      : rawDefaultModel
    : rawDefaultModel || "gemini-flash-latest";

  const allowedUserIds = parseAllowedUserIds(env.ALLOWED_USER_IDS);
  const adminUserIds = parseAdminUserIds(env.ADMIN_USER_IDS, allowedUserIds);

  return {
    telegramBotToken,
    geminiApiKey,
    useVertexAi,
    allowedUserIds,
    adminUserIds,
    defaultModel,
    defaultThinkingLevel: parseThinkingLevel(env.DEFAULT_THINKING_LEVEL, "default"),
    maxHistoryTurns: parsePositiveInt(env.MAX_HISTORY_TURNS, 12),
    maxHistoryChars: parsePositiveInt(env.MAX_HISTORY_CHARS, 36000),
    maxMemories: parsePositiveInt(env.MAX_MEMORIES, 20),
    maxFileBytes: parsePositiveInt(env.MAX_FILE_BYTES, 15 * 1024 * 1024),
    defaultSearchEnabled: parseBoolean(env.DEFAULT_SEARCH_ENABLED, false),
    defaultStickerEnabled: parseBoolean(env.DEFAULT_STICKER_ENABLED, true),
    stickerSetNames: parseStickerSetList(env.STICKER_SET_NAMES, [
      "ccpyyds",
      "AnimatedEmojies",
      "Animals",
      "Duck",
    ]),
    customEmojiSetNames: parseStickerSetList(env.CUSTOM_EMOJI_SET_NAMES, ["RestrictedEmoji"]),
    defaultSystemPrompt:
      env.SYSTEM_PROMPT?.trim() ||
      "你是一个简洁、准确、乐于助人的个人 AI 助手。默认使用中文回复（除非用户使用其他语言提问）。",
    businessTriggers: parseTriggerList(env.BUSINESS_TRIGGERS, ["@哈基米", "@ai"]),
    businessMaxRecentMessages: parsePositiveInt(env.BUSINESS_MAX_RECENT_MESSAGES, 80),
    businessSummarizeBatchSize: parsePositiveInt(env.BUSINESS_SUMMARIZE_BATCH_SIZE, 30),
    businessSummaryModel: env.BUSINESS_SUMMARY_MODEL?.trim() || null,
    timeZone: validateTimeZone(env.TIMEZONE),
    maxRemindersPerUser: parsePositiveInt(env.MAX_REMINDERS_PER_USER, 30),
    styleLearnBatchSize: parsePositiveInt(env.STYLE_LEARN_BATCH_SIZE, 30),
    dataDir: path.resolve(env.DATA_DIR?.trim() || "./data"),
    nonameTgLogPath: env.NONAME_TG_LOG_PATH?.trim() || "/app/noname-logs/tg-visits.log",
    bilibiliSessdata: env.BILIBILI_SESSDATA?.trim() || null,
    webappEnabled: env.WEBAPP_ENABLED?.trim()
      ? parseBoolean(env.WEBAPP_ENABLED, false)
      : Boolean(env.WEBAPP_PORT?.trim()),
    webappPort: parsePositiveInt(env.WEBAPP_PORT, 8090),
    webappUrl: env.WEBAPP_URL?.trim() || null,
    webappClipToken: env.WEBAPP_CLIP_TOKEN?.trim() || null,
    ttsApiUrl: env.TTS_API_URL?.trim() || null,
    ytDlpCookiesPath:
      env.YTDLP_COOKIES_PATH?.trim() ||
      path.join(path.resolve(env.DATA_DIR?.trim() || "./data"), "cookies.txt"),
  };
}
