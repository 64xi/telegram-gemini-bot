import "dotenv/config";
import path from "node:path";
import type { AppConfig } from "./types.js";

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

  return {
    telegramBotToken,
    geminiApiKey,
    useVertexAi,
    allowedUserIds: parseAllowedUserIds(env.ALLOWED_USER_IDS),
    defaultModel,
    maxHistoryTurns: parsePositiveInt(env.MAX_HISTORY_TURNS, 12),
    maxHistoryChars: parsePositiveInt(env.MAX_HISTORY_CHARS, 36000),
    maxFileBytes: parsePositiveInt(env.MAX_FILE_BYTES, 15 * 1024 * 1024),
    defaultSearchEnabled: parseBoolean(env.DEFAULT_SEARCH_ENABLED, false),
    defaultSystemPrompt:
      env.SYSTEM_PROMPT?.trim() ||
      "你是一个简洁、准确、乐于助人的个人 AI 助手。默认使用中文回复（除非用户使用其他语言提问）。",
    dataDir: path.resolve(env.DATA_DIR?.trim() || "./data"),
  };
}
