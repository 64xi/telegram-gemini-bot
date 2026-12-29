import { Bot, InlineKeyboard, InputFile, type Context } from "grammy";
import { parseThinkingLevel } from "./config.js";
import {
  DNF_REGIONS,
  DnfGoldService,
  formatScale,
  resolveDnfRegion,
  yuanPer100m,
  type DnfGoldQuote,
} from "./dnf.js";
import {
  escapeHtml,
  formatSourcesMarkdown,
  markdownToTelegramHtml,
  splitTextChunks,
} from "./formatting.js";
import {
  FALLBACK_MODELS,
  NON_ADMIN_MAX_MODEL,
  formatGeminiError,
  isModelAllowedForNonAdmin,
  resolveModelForRole,
  type GeminiClientLike,
} from "./gemini.js";
import { CnHolidayCalendar } from "./holidays.js";
import {
  MediaClipStore,
  MediaDownloader,
  parseDownloadCommandArgs,
  type DownloadedMedia,
  type MediaDownloaderLike,
} from "./mediaDownloader.js";
import {
  DEFAULT_NONAME_LOG_LIMIT,
  clampNonameLogLimit,
  formatNonameRecentChunks,
  formatNonameUsersChunks,
  readNonameLogSummary,
} from "./nonameLog.js";
import { PersonaStore, buildSpeakerIdentityAddendum } from "./personas.js";
import { estimateUsageCost, formatUsd } from "./pricing.js";
import {
  ReminderStore,
  formatRepeatBadge,
  formatZonedDateTime,
  getZonedParts,
  parseReminderSpec,
  shouldEnableSearchForAiReminder,
} from "./reminders.js";
import {
  StickerCatalog,
  extractReplyDirectives,
  parseGuestStickerIntent,
  stripPendingControlTags,
} from "./stickers.js";
import type { ChatStore, SystemPromptSource } from "./storage.js";
import {
  StyleStore,
  buildStyleDistillPrompt,
  buildStylePromptAddendum,
  parseDistilledStyleResponse,
} from "./styles.js";
import { TelegraphService } from "./telegraph.js";
import {
  TtsService,
  VoiceClipStore,
  parseSayCommandArgs,
  type TtsClientLike,
} from "./tts.js";
import type {
  AppConfig,
  BusinessChatState,
  BusinessLogEntry,
  MediaAttachment,
  MemoryItem,
  StyleBinding,
  StyleIntensity,
  ThinkingLevelSetting,
} from "./types.js";
import { buildLinkSummaryPrompt, extractUrls, isBareUrlText, isWechatArticleUrl } from "./urls.js";
import {
  VpsMonitor,
  formatBytes,
  formatDurationZh,
  renderProgressBar,
  type VpsSnapshot,
} from "./vps.js";

const STREAM_EDIT_INTERVAL_MS = 900;
const STREAM_MIN_DELTA_CHARS = 30;

export interface BotDependencies {
  config: AppConfig;
  store: ChatStore;
  gemini: GeminiClientLike;
  stickers?: StickerCatalog;
  holidays?: CnHolidayCalendar;
  reminders?: ReminderStore;
  styles?: StyleStore;
  personas?: PersonaStore;
  dnfGold?: DnfGoldService;
  vps?: VpsMonitor;
  telegraph?: TelegraphService;
  tts?: TtsClientLike;
  voiceClips?: VoiceClipStore;
  mediaDownloader?: MediaDownloaderLike;
  mediaClips?: MediaClipStore;
}

const MIME_BY_EXTENSION: Record<string, string> = {
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".json": "application/json",
  ".xml": "application/xml",
  ".html": "text/html",
  ".js": "text/javascript",
  ".ts": "text/plain",
  ".py": "text/x-python",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
};

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildTriggerRegex(trigger: string): RegExp {
  const escaped = escapeRegExp(trigger.trim());
  // 纯 ASCII 触发词（如 @ai）要求前后边界，避免误匹配邮箱 xxx@ai.com
  if (/^[\x00-\x7F]+$/.test(trigger.trim())) {
    return new RegExp(`(^|[\\s(（【\\[「『“"'，。！？,.!?:：;；])${escaped}(?=$|[\\s)）】\\]」』”"'，。！？,.!?:：;；])`, "ig");
  }
  return new RegExp(escaped, "ig");
}

export function matchesBusinessTrigger(
  text: string,
  botUsername: string | undefined,
  triggers: string[]
): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (botUsername && new RegExp(`@${escapeRegExp(botUsername)}\\b`, "i").test(trimmed)) {
    return true;
  }
  for (const trigger of triggers) {
    if (!trigger.trim()) continue;
    if (buildTriggerRegex(trigger).test(trimmed)) {
      return true;
    }
  }
  return false;
}

export function stripBusinessTriggers(
  text: string,
  botUsername: string | undefined,
  triggers: string[]
): string {
  let result = text;
  if (botUsername) {
    result = result.replace(new RegExp(`@${escapeRegExp(botUsername)}\\b`, "ig"), " ");
  }
  for (const trigger of triggers) {
    const clean = trigger.trim();
    if (!clean) continue;
    if (/^[\x00-\x7F]+$/.test(clean)) {
      result = result.replace(buildTriggerRegex(clean), "$1 ");
    } else {
      result = result.replace(buildTriggerRegex(clean), " ");
    }
  }
  return result.replace(/[ \t]+/g, " ").replace(/[ \t]*\n[ \t]*/g, "\n").trim();
}

function formatBusinessSenderName(
  from: { id: number; first_name?: string; last_name?: string; username?: string } | undefined,
  ownerUserId: number
): string {
  if (!from) return "对方";
  const fullName = [from.first_name, from.last_name].filter(Boolean).join(" ").trim();
  if (fullName) return fullName;
  if (from.username) return `@${from.username}`;
  return from.id === ownerUserId ? "我" : "对方";
}

function describeBusinessMessageForLog(msg: NonNullable<Context["msg"]>): string {
  const text = (msg.text ?? msg.caption ?? "").trim();
  const labels: string[] = [];
  if (msg.photo) labels.push("[图片]");
  else if (msg.voice) labels.push("[语音消息]");
  else if (msg.audio) labels.push(`[音频: ${msg.audio.file_name || "audio"}]`);
  else if (msg.document) labels.push(`[文件: ${msg.document.file_name || "document"}]`);
  else if (msg.video) labels.push("[视频]");
  else if (msg.video_note) labels.push("[圆形视频]");
  else if (msg.sticker) labels.push(`[贴纸${msg.sticker.emoji ? ` ${msg.sticker.emoji}` : ""}]`);

  if (labels.length > 0 && text) {
    return `${labels.join(" ")} ${text}`;
  }
  return text || labels.join(" ");
}

const BUSINESS_KEEP_FULL_RECENT_MESSAGES = 12;
const BUSINESS_OLD_BOT_MAX_CHARS = 180;

function compactOldBotReply(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) {
    return text;
  }
  return `${normalized.slice(0, maxChars)}…（早期长回复已折叠）`;
}

export function formatBusinessTranscript(
  entries: BusinessLogEntry[],
  ownerUserId?: number,
  options?: { keepFullRecentCount?: number; maxOldBotChars?: number }
): string {
  const keepFullRecentCount = options?.keepFullRecentCount ?? Number.POSITIVE_INFINITY;
  const maxOldBotChars = options?.maxOldBotChars ?? BUSINESS_OLD_BOT_MAX_CHARS;
  const fullCutoffIndex =
    Number.isFinite(keepFullRecentCount) && keepFullRecentCount >= 0
      ? Math.max(0, entries.length - keepFullRecentCount)
      : 0;

  return entries
    .map((e, idx) => {
      const isOlderEntry = idx < fullCutoffIndex;
      const displayText =
        e.isBot && isOlderEntry ? compactOldBotReply(e.text, maxOldBotChars) : e.text;
      if (e.isBot) {
        return `[AI(${e.senderName})]: ${displayText}`;
      }
      if (ownerUserId && e.senderId) {
        const roleTag = e.senderId === ownerUserId ? "主人" : "对方好友";
        return `[${e.senderName}(${roleTag}, ID:${e.senderId})]: ${displayText}`;
      }
      return `[${e.senderName}]: ${displayText}`;
    })
    .join("\n");
}

export function buildBusinessSummaryPrompt(
  existingSummary: string,
  overflowBatch: BusinessLogEntry[]
): string {
  // 压缩摘要时始终使用完整原文，不折叠早期机器人回复
  const transcript = formatBusinessTranscript(overflowBatch);
  return [
    "请将以下两位好友私聊的历史对话压缩成一份简洁、准确的中文「前情提要」，供后续聊天助手回忆使用。",
    "要求：",
    "1. 固定按以下两段结构输出，避免反复压缩丢失早期重要信息：",
    "【长期档案】记录双方稳定的偏好、习惯、重要人物关系、长期约定与未完成事项（除非明确变更或过期，合并时务必保留）；",
    "【近期话题】记录近期聊到的具体事件、结论、有趣的新梗和未完话题（随时间推移精简更早的琐事）；",
    "2. 合并已有前情提要与新增对话，去掉重复寒暄和无关废话；",
    "3. 总字数控制在 400~700 字以内，使用简洁条目或短段落，不要添加客套话。",
    "",
    existingSummary ? `[已有前情提要]\n${existingSummary}\n` : "",
    `[新增需要压缩的旧对话（共 ${overflowBatch.length} 条）]\n${transcript}`,
  ]
    .filter(Boolean)
    .join("\n");
}

export function buildBusinessContextPrompt(
  bizState: BusinessChatState,
  senderName: string,
  question: string,
  quotedText?: string,
  senderId?: number
): string {
  const sections: string[] = [];
  if (bizState.summary) {
    sections.push(`[更早的前情提要]\n${bizState.summary}`);
  }
  const historyLines = bizState.recentMessages.slice(-80);
  if (historyLines.length > 0) {
    // 近全远简：最近 12 条保留完整原文，更早记录中真人消息 100% 保留、AI 历史长回复折叠至 ~180 字
    sections.push(
      `[近期私聊记录（按时间顺序）]\n${formatBusinessTranscript(historyLines, bizState.ownerUserId, {
        keepFullRecentCount: BUSINESS_KEEP_FULL_RECENT_MESSAGES,
        maxOldBotChars: BUSINESS_OLD_BOT_MAX_CHARS,
      })}`
    );
  }
  if (quotedText) {
    sections.push(`[当前消息引用的内容]\n${quotedText}`);
  }
  const speakerMeta = senderId
    ? `来自 ${senderName}，身份：${senderId === bizState.ownerUserId ? "你的主人" : "对方好友"}，User ID：${senderId}`
    : `来自 ${senderName}`;
  sections.push(`[当前向你提问（${speakerMeta}）]\n${question}`);
  return sections.join("\n\n");
}

async function sendBusinessFormattedReply(
  ctx: Context,
  peerChatId: number,
  businessConnectionId: string,
  markdownText: string,
  stickers: StickerCatalog,
  stickerEnabled: boolean,
  placeholderMessageId?: number
): Promise<void> {
  const chunks = splitTextChunks(markdownText);

  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i];
    const { primaryHtml, fallbackHtml } = buildHtmlVariants(chunk, stickers, stickerEnabled);

    if (i === 0 && placeholderMessageId) {
      let edited = false;
      for (const html of primaryHtml === fallbackHtml ? [primaryHtml] : [primaryHtml, fallbackHtml]) {
        try {
          await ctx.api.editMessageText(peerChatId, placeholderMessageId, html, {
            business_connection_id: businessConnectionId,
            parse_mode: "HTML",
            link_preview_options: { is_disabled: true },
          });
          edited = true;
          break;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes("message is not modified")) {
            edited = true;
            break;
          }
        }
      }
      if (edited) continue;

      try {
        await ctx.api.editMessageText(peerChatId, placeholderMessageId, chunk, {
          business_connection_id: businessConnectionId,
          link_preview_options: { is_disabled: true },
        });
        continue;
      } catch {
        // 退回发新消息
      }
    }

    let sent = false;
    for (const html of primaryHtml === fallbackHtml ? [primaryHtml] : [primaryHtml, fallbackHtml]) {
      try {
        await ctx.api.sendMessage(peerChatId, html, {
          business_connection_id: businessConnectionId,
          parse_mode: "HTML",
          link_preview_options: { is_disabled: true },
        });
        sent = true;
        break;
      } catch {
        continue;
      }
    }
    if (!sent) {
      await ctx.api.sendMessage(peerChatId, chunk, {
        business_connection_id: businessConnectionId,
        link_preview_options: { is_disabled: true },
      });
    }
  }
}

const MODEL_ALIASES: Record<string, string> = {
  氦: "gemini-helium",
  helium: "gemini-helium",
  "gemini-4-helium": "gemini-helium",
  氢: "gemini-4-hydrogen",
  hydrogen: "gemini-4-hydrogen",
  氖: "gemini-4-neon",
  neon: "gemini-4-neon",
  氩: "gemini-4-argon",
  argon: "gemini-4-argon",
  碳: "gemini-4-carbon",
  carbon: "gemini-4-carbon",
};

function resolveManualModelAlias(raw: string): string {
  const trimmed = raw.trim();
  return MODEL_ALIASES[trimmed.toLowerCase()] ?? trimmed;
}

function formatThinkingLevel(level: ThinkingLevelSetting): string {
  switch (level) {
    case "minimal":
      return "🪶 Minimal（近乎不思考 / 极速最省）";
    case "low":
      return "⚡ Low（省钱 / 快速）";
    case "medium":
      return "⚖️ Medium（均衡）";
    case "high":
      return "🧠 High（深度思考）";
    case "xhigh":
      return "🚀 XHigh（极限推理）";
    default:
      return "自动默认（跟随模型）";
  }
}

function parseExplicitThinkingLevel(raw: string): ThinkingLevelSetting | null {
  const normalized = raw.trim().toLowerCase();
  if (["default", "auto", "reset", "默认", "自动"].includes(normalized)) return "default";
  if (["minimal", "min", "极低", "最省", "极速"].includes(normalized)) return "minimal";
  if (["low", "低", "省钱", "快"].includes(normalized)) return "low";
  if (["medium", "med", "mid", "中", "均衡"].includes(normalized)) return "medium";
  if (["high", "高", "深度"].includes(normalized)) return "high";
  if (["xhigh", "max", "ultra", "极高", "极限"].includes(normalized)) return "xhigh";
  return null;
}

function buildSystemPromptWithMemories(basePrompt: string, memories: MemoryItem[]): string {
  if (memories.length === 0) return basePrompt;
  const lines = memories.map((item) => `- ${item.text}`).join("\n");
  return `${basePrompt}\n\n[用户长期记忆（跨 /reset 保留，请自然参考并遵守以下已知偏好，无需刻意复述）：]\n${lines}`;
}

function guessMimeType(fileName?: string, reportedMime?: string): string {
  if (reportedMime && reportedMime !== "application/octet-stream") {
    return reportedMime;
  }
  if (fileName) {
    const dotIndex = fileName.lastIndexOf(".");
    if (dotIndex !== -1) {
      const ext = fileName.slice(dotIndex).toLowerCase();
      if (MIME_BY_EXTENSION[ext]) {
        return MIME_BY_EXTENSION[ext];
      }
    }
  }
  return reportedMime || "application/octet-stream";
}

function isGroupChat(ctx: Context): boolean {
  return ctx.chat?.type === "group" || ctx.chat?.type === "supergroup";
}

function isBotAddressedInGroup(ctx: Context): boolean {
  const msg = ctx.message;
  if (!msg) return false;
  if (msg.reply_to_message?.from?.id === ctx.me.id) {
    return true;
  }
  const username = ctx.me.username;
  if (!username) return false;
  const text = msg.text ?? msg.caption ?? "";
  return new RegExp(`@${username}\\b`, "i").test(text);
}

function stripBotMention(text: string, botUsername?: string): string {
  if (!botUsername) return text.trim();
  return text.replace(new RegExp(`@${botUsername}\\b`, "ig"), "").trim();
}

function truncateText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  return `${text.slice(0, maxLength - 20).trimEnd()}\n\n…（内容过长已截断）`;
}

function isUserAllowed(config: AppConfig, userId: number | undefined): boolean {
  if (!userId) return false;
  return config.allowedUserIds.has(userId) || config.adminUserIds.has(userId);
}

function isUserAdmin(config: AppConfig, userId: number | undefined): boolean {
  if (!userId) return false;
  return config.adminUserIds.has(userId);
}

function formatSystemPromptSource(source: SystemPromptSource): string {
  switch (source) {
    case "chat":
      return "当前会话专属";
    case "user":
      return "用户专属";
    case "global":
      return "全局动态设置";
    case "default":
      return ".env 默认配置";
  }
}

function buildHtmlVariants(
  markdownText: string,
  stickers: StickerCatalog,
  stickerEnabled: boolean
): { primaryHtml: string; fallbackHtml: string } {
  const fallbackHtml = markdownToTelegramHtml(markdownText);
  const primaryHtml = stickerEnabled
    ? stickers.enhanceHtmlWithCustomEmojis(fallbackHtml)
    : fallbackHtml;
  return { primaryHtml, fallbackHtml };
}

async function editInlineWithHtmlFallback(
  ctx: Context,
  inlineMessageId: string,
  primaryHtml: string,
  fallbackHtml: string,
  plainText: string,
  replyMarkup?: { inline_keyboard: [] }
): Promise<void> {
  const baseOptions = {
    link_preview_options: { is_disabled: true },
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
  };

  try {
    await ctx.api.editMessageTextInline(inlineMessageId, primaryHtml, {
      ...baseOptions,
      parse_mode: "HTML",
    });
    return;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("message is not modified")) {
      return;
    }
  }

  if (primaryHtml !== fallbackHtml) {
    try {
      await ctx.api.editMessageTextInline(inlineMessageId, fallbackHtml, {
        ...baseOptions,
        parse_mode: "HTML",
      });
      return;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("message is not modified")) {
        return;
      }
    }
  }

  await ctx.api.editMessageTextInline(inlineMessageId, plainText, baseOptions);
}

async function sendFormattedReply(
  ctx: Context,
  markdownText: string,
  stickers: StickerCatalog,
  stickerEnabled: boolean,
  placeholderMessageId?: number
): Promise<void> {
  const chunks = splitTextChunks(markdownText);
  const chatId = ctx.chat?.id;
  if (!chatId) return;

  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i];
    const { primaryHtml, fallbackHtml } = buildHtmlVariants(chunk, stickers, stickerEnabled);

    if (i === 0 && placeholderMessageId) {
      let edited = false;
      const htmlCandidates = primaryHtml !== fallbackHtml ? [primaryHtml, fallbackHtml] : [fallbackHtml];
      for (const htmlCandidate of htmlCandidates) {
        try {
          await ctx.api.editMessageText(chatId, placeholderMessageId, htmlCandidate, {
            parse_mode: "HTML",
            link_preview_options: { is_disabled: true },
          });
          edited = true;
          break;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes("message is not modified")) {
            edited = true;
            break;
          }
        }
      }
      if (edited) continue;

      try {
        await ctx.api.editMessageText(chatId, placeholderMessageId, chunk, {
          link_preview_options: { is_disabled: true },
        });
        continue;
      } catch {
        // 如果原消息已被删除或无法编辑，退回发送新消息
      }
    }

    try {
      await ctx.reply(primaryHtml, {
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
      });
    } catch {
      if (primaryHtml !== fallbackHtml) {
        try {
          await ctx.reply(fallbackHtml, {
            parse_mode: "HTML",
            link_preview_options: { is_disabled: true },
          });
          continue;
        } catch {
          // 继续降级为纯文本
        }
      }
      await ctx.reply(chunk, {
        link_preview_options: { is_disabled: true },
      });
    }
  }
}

async function downloadTelegramFile(
  ctx: Context,
  botToken: string,
  fileId: string,
  maxBytes: number
): Promise<Buffer> {
  const fileInfo = await ctx.api.getFile(fileId);
  if (fileInfo.file_size && fileInfo.file_size > maxBytes) {
    const maxMb = (maxBytes / (1024 * 1024)).toFixed(1);
    throw new Error(`文件体积超过限制（最大支持 ${maxMb} MB）。`);
  }
  if (!fileInfo.file_path) {
    throw new Error("无法获取 Telegram 文件下载地址。");
  }

  const downloadUrl = `https://api.telegram.org/file/bot${botToken}/${fileInfo.file_path}`;
  const response = await fetch(downloadUrl);
  if (!response.ok) {
    throw new Error(`下载 Telegram 文件失败（HTTP ${response.status}）。`);
  }

  const arrayBuffer = await response.arrayBuffer();
  if (arrayBuffer.byteLength > maxBytes) {
    const maxMb = (maxBytes / (1024 * 1024)).toFixed(1);
    throw new Error(`文件体积超过限制（最大支持 ${maxMb} MB）。`);
  }

  return Buffer.from(arrayBuffer);
}

async function extractMediaAttachment(
  ctx: Context,
  config: AppConfig,
  targetMsg?: Context["msg"]
): Promise<MediaAttachment | undefined> {
  const msg = targetMsg ?? ctx.msg;
  if (!msg) return undefined;

  if (msg.photo && msg.photo.length > 0) {
    // 从高分辨率往低分辨率找第一个不超过大小限制的图片
    const chosen =
      [...msg.photo].reverse().find((p) => !p.file_size || p.file_size <= config.maxFileBytes) ??
      msg.photo[msg.photo.length - 1];
    const data = await downloadTelegramFile(
      ctx,
      config.telegramBotToken,
      chosen.file_id,
      config.maxFileBytes
    );
    return {
      data,
      mimeType: "image/jpeg",
      label: "[图片]",
    };
  }

  if (msg.voice) {
    const data = await downloadTelegramFile(
      ctx,
      config.telegramBotToken,
      msg.voice.file_id,
      config.maxFileBytes
    );
    return {
      data,
      mimeType: msg.voice.mime_type || "audio/ogg",
      label: "[语音消息]",
    };
  }

  if (msg.audio) {
    const data = await downloadTelegramFile(
      ctx,
      config.telegramBotToken,
      msg.audio.file_id,
      config.maxFileBytes
    );
    return {
      data,
      mimeType: guessMimeType(msg.audio.file_name, msg.audio.mime_type || "audio/mpeg"),
      label: `[音频: ${msg.audio.file_name || "audio"}]`,
    };
  }

  if (msg.document) {
    const data = await downloadTelegramFile(
      ctx,
      config.telegramBotToken,
      msg.document.file_id,
      config.maxFileBytes
    );
    const name = msg.document.file_name || "document";
    return {
      data,
      mimeType: guessMimeType(name, msg.document.mime_type),
      label: `[文件: ${name}]`,
    };
  }

  if (msg.video) {
    const data = await downloadTelegramFile(
      ctx,
      config.telegramBotToken,
      msg.video.file_id,
      config.maxFileBytes
    );
    return {
      data,
      mimeType: msg.video.mime_type || "video/mp4",
      label: `[视频: ${msg.video.file_name || "video.mp4"}]`,
    };
  }

  if (msg.video_note) {
    const data = await downloadTelegramFile(
      ctx,
      config.telegramBotToken,
      msg.video_note.file_id,
      config.maxFileBytes
    );
    return {
      data,
      mimeType: "video/mp4",
      label: "[圆形视频消息]",
    };
  }

  return undefined;
}

export function createBot({
  config,
  store,
  gemini,
  stickers = new StickerCatalog(),
  holidays = new CnHolidayCalendar({ dataDir: config.dataDir }),
  reminders = new ReminderStore({
    dataDir: config.dataDir,
    timeZone: config.timeZone,
    maxRemindersPerUser: config.maxRemindersPerUser,
    calendar: holidays,
  }),
  styles = new StyleStore({
    dataDir: config.dataDir,
    learnBatchSize: config.styleLearnBatchSize,
  }),
  personas = new PersonaStore({ dataDir: config.dataDir }),
  dnfGold = new DnfGoldService(),
  vps = new VpsMonitor({ dataDir: config.dataDir }),
  telegraph = new TelegraphService({ dataDir: config.dataDir }),
  tts = new TtsService({ baseUrl: config.ttsApiUrl ?? null }),
  voiceClips,
  mediaDownloader = new MediaDownloader({
    cookiesPath: config.ytDlpCookiesPath ?? null,
  }),
  mediaClips,
}: BotDependencies): Bot {
  const bot = new Bot(config.telegramBotToken);

  // 每个会话串行处理请求，防止并发消息打乱多轮上下文顺序
  const chatLocks = new Map<string, Promise<void>>();
  const withKeyLock = async (lockKey: string, task: () => Promise<void>): Promise<void> => {
    const prev = chatLocks.get(lockKey) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(task);
    chatLocks.set(lockKey, next);
    try {
      await next;
    } finally {
      if (chatLocks.get(lockKey) === next) {
        chatLocks.delete(lockKey);
      }
    }
  };
  const withChatLock = (chatId: number, task: () => Promise<void>): Promise<void> =>
    withKeyLock(`chat:${chatId}`, task);

  // 缓存 Telegram Business 连接 ID -> 归属用户 ID（重启后按需通过 getBusinessConnection 恢复）
  const businessConnectionOwners = new Map<string, number>();

  // 防重缓存：当 Guest Mode 与 Business Mode 同时开启时，双向去重彻底杜绝双回复
  const recentGuestTriggers = new Map<string, number>();
  const recentBusinessTriggers = new Map<string, number>();
  const SHARED_DEDUP_TTL_MS = 20_000;
  const GUEST_WAIT_WINDOW_MS = 500;

  const makeSharedTriggerKey = (fromId: number | undefined, rawText: string): string | null => {
    const clean = rawText.trim();
    if (!fromId || !clean) return null;
    return `${fromId}:${clean}`;
  };

  const pruneDedupMap = (map: Map<string, number>, now: number): void => {
    for (const [k, ts] of map.entries()) {
      if (now - ts > SHARED_DEDUP_TTL_MS) {
        map.delete(k);
      }
    }
  };

  const markGuestTriggerHandled = (fromId: number | undefined, rawText: string): void => {
    const key = makeSharedTriggerKey(fromId, rawText);
    if (!key) return;
    const now = Date.now();
    recentGuestTriggers.set(key, now);
    pruneDedupMap(recentGuestTriggers, now);
  };

  const markBusinessTriggerHandled = (fromId: number | undefined, rawText: string): void => {
    const key = makeSharedTriggerKey(fromId, rawText);
    if (!key) return;
    const now = Date.now();
    recentBusinessTriggers.set(key, now);
    pruneDedupMap(recentBusinessTriggers, now);
  };

  const wasHandledInMapRecently = (
    map: Map<string, number>,
    fromId: number | undefined,
    rawText: string
  ): boolean => {
    const key = makeSharedTriggerKey(fromId, rawText);
    if (!key) return false;
    const ts = map.get(key);
    if (!ts) return false;
    if (Date.now() - ts > SHARED_DEDUP_TTL_MS) {
      map.delete(key);
      return false;
    }
    return true;
  };

  const wasHandledByGuestRecently = (fromId: number | undefined, rawText: string): boolean =>
    wasHandledInMapRecently(recentGuestTriggers, fromId, rawText);

  const wasHandledByBusinessRecently = (fromId: number | undefined, rawText: string): boolean =>
    wasHandledInMapRecently(recentBusinessTriggers, fromId, rawText);

  const findLinkedBusinessPair = (
    callerUserId: number,
    chatId: number
  ): { ownerUserId: number; peerChatId: number } | null => {
    if (callerUserId === chatId) return null;
    if (store.hasBusinessState(callerUserId, chatId)) {
      return { ownerUserId: callerUserId, peerChatId: chatId };
    }
    if (store.hasBusinessState(chatId, callerUserId)) {
      return { ownerUserId: chatId, peerChatId: callerUserId };
    }
    return null;
  };

  const resolvePersonaById = (personaId: string): { name: string; prompt: string } | null => {
    const item = personas.getById(personaId);
    return item ? { name: item.name, prompt: item.prompt } : null;
  };

  const resolveEffectivePrompt = (
    chatId: number,
    userId?: number,
    bizPersonaId?: string | null
  ) => {
    if (bizPersonaId) {
      const bizPersona = personas.getById(bizPersonaId);
      if (bizPersona) {
        return { prompt: bizPersona.prompt, source: "chat" as const, personaName: bizPersona.name };
      }
    }
    return store.resolveSystemPrompt(chatId, config.defaultSystemPrompt, userId, resolvePersonaById);
  };

  const appendSpeakerIdentity = (
    basePrompt: string,
    params: {
      userId?: number;
      displayName?: string;
      roleLabel: string;
    }
  ): string => {
    const rule = personas.getRule(params.userId)?.rule ?? null;
    const addendum = buildSpeakerIdentityAddendum({
      userId: params.userId,
      displayName: params.displayName,
      roleLabel: params.roleLabel,
      attitudeRule: rule,
    });
    return addendum ? `${basePrompt}\n\n${addendum}` : basePrompt;
  };

  const resolveBusinessOwnerId = async (
    ctx: Context,
    businessConnectionId: string
  ): Promise<number | undefined> => {
    const cached = businessConnectionOwners.get(businessConnectionId);
    if (cached !== undefined) {
      return cached;
    }
    try {
      const conn = await ctx.api.getBusinessConnection(businessConnectionId);
      if (!conn.is_enabled) {
        businessConnectionOwners.delete(businessConnectionId);
        return undefined;
      }
      businessConnectionOwners.set(businessConnectionId, conn.user.id);
      return conn.user.id;
    } catch (err) {
      console.warn("⚠️ 获取 Business Connection 信息失败：", err);
      return undefined;
    }
  };

  const maybeCompressBusinessSummary = async (
    ownerUserId: number,
    peerChatId: number,
    ownerModel: string
  ): Promise<BusinessChatState> => {
    const bizState = store.getBusinessState(ownerUserId, peerChatId);
    const overflowChars = bizState.pendingOverflow.reduce((sum, item) => sum + item.text.length, 0);
    const shouldCompress =
      bizState.pendingOverflow.length >= config.businessSummarizeBatchSize ||
      (bizState.pendingOverflow.length > 0 && overflowChars >= 6000);

    if (!shouldCompress) {
      return bizState;
    }

    const batch = [...bizState.pendingOverflow];
    const summaryModel = config.businessSummaryModel || ownerModel;
    try {
      const summaryResult = await gemini.streamReply({
        model: summaryModel,
        history: [],
        userText: buildBusinessSummaryPrompt(bizState.summary, batch),
        systemPrompt: "你是严谨、克制的聊天记录摘要器，只输出精炼中文前情提要。",
        searchEnabled: false,
        thinkingLevel: "low",
      });
      store.recordUsage(ownerUserId, summaryResult.inputTokens, summaryResult.outputTokens, summaryModel);
      return store.applyBusinessSummary(ownerUserId, peerChatId, summaryResult.text, batch.length);
    } catch (err) {
      console.warn("⚠️ Business 滚动前情摘要压缩失败（保留待压缩队列稍后重试）：", err);
      return bizState;
    }
  };

  const distillStyleForUser = async (
    targetUserId: number,
    usageOwnerId: number,
    ownerModel: string
  ) => {
    const profile = styles.get(targetUserId);
    if (profile.samples.length < 5) {
      throw new Error(`当前仅收集到 ${profile.samples.length} 条发言，至少需要 5 条样本才能提炼风格画像。`);
    }
    const summaryModel = config.businessSummaryModel || ownerModel;
    const res = await gemini.streamReply({
      model: summaryModel,
      history: [],
      userText: buildStyleDistillPrompt(profile),
      systemPrompt: "你是精准的语言风格分析专家，请严格按要求返回合法 JSON。",
      searchEnabled: false,
      thinkingLevel: "low",
    });
    store.recordUsage(usageOwnerId, res.inputTokens, res.outputTokens, summaryModel);
    const distilled = parseDistilledStyleResponse(res.text, profile.samples);
    return styles.applyDistilledResult(targetUserId, distilled);
  };

  const resolveStyleAddendum = async (
    binding: StyleBinding | undefined,
    usageOwnerId: number,
    ownerModel: string
  ): Promise<string> => {
    if (!binding?.enabled || !binding.targetUserId) {
      return "";
    }
    const targetId = binding.targetUserId;
    if (styles.needsAutoDistill(targetId)) {
      try {
        await distillStyleForUser(targetId, usageOwnerId, ownerModel);
      } catch (err) {
        console.warn("⚠️ 自动提炼说话风格失败（暂用已有画像/样本）：", err);
      }
    }
    return buildStylePromptAddendum(styles.get(targetId), binding.intensity);
  };

  const maybeRecordWatchedSample = (
    from: { id: number; first_name?: string; last_name?: string; username?: string } | undefined,
    rawText: string,
    ownerUserIdForLabel?: number
  ): void => {
    if (!from?.id || !styles.isWatching(from.id)) return;
    const stripped = stripBusinessTriggers(rawText, bot.botInfo?.username, config.businessTriggers);
    if (!stripped) return;
    const label = formatBusinessSenderName(from, ownerUserIdForLabel ?? from.id);
    styles.recordSample(from.id, stripped, label);
  };

  // /id 允许所有用户查询，方便部署者首次获取自己的 Telegram User ID
  bot.command("id", async (ctx) => {
    const userId = ctx.from?.id;
    const chatId = ctx.chat?.id;
    const allowed = isUserAllowed(config, userId);
    const admin = isUserAdmin(config, userId);
    await ctx.reply(
      `🆔 你的 Telegram User ID：<code>${userId ?? "未知"}</code>\n` +
        `💬 当前 Chat ID：<code>${chatId ?? "未知"}</code>\n` +
        `🔐 白名单状态：${allowed ? "✅ 已授权" : "⛔ 未授权（请将上方 User ID 加入 .env 的 ALLOWED_USER_IDS 并重启）"}\n` +
        `👑 管理员权限：${admin ? "✅ 管理员" : "👤 普通用户"}`,
      { parse_mode: "HTML" }
    );
  });

  // 白名单拦截中间件：未授权用户无法调用任何 Gemini 接口或管理命令
  bot.use(async (ctx, next) => {
    // Telegram Business 连接与消息由内部校验「Business 主人是否在白名单」，允许已授权主人和其好友正常互动
    if (ctx.update.business_connection || ctx.update.business_message) {
      await next();
      return;
    }

    const userId = ctx.from?.id;
    if (!isUserAllowed(config, userId)) {
      if (ctx.update.guest_message) {
        return;
      }
      if (ctx.inlineQuery) {
        await ctx.answerInlineQuery([], { cache_time: 5 }).catch(() => undefined);
        return;
      }
      if (ctx.chosenInlineResult) {
        return;
      }
      if (ctx.callbackQuery) {
        await ctx.answerCallbackQuery({
          text: "⛔ 未授权访问",
          show_alert: true,
        });
        return;
      }
      if (ctx.message) {
        if (isGroupChat(ctx) && !isBotAddressedInGroup(ctx)) {
          return;
        }
        const hint =
          config.allowedUserIds.size === 0 && config.adminUserIds.size === 0
            ? `机器人尚未配置白名单。\n你的 User ID 是 <code>${userId ?? "未知"}</code>，请将其填入 VPS 上 <code>.env</code> 的 <code>ALLOWED_USER_IDS</code> 后重启服务。`
            : `⛔ 抱歉，这是一个私人 Gemini 机器人（你的 User ID：<code>${userId ?? "未知"}</code>）。`;
        await ctx.reply(hint, { parse_mode: "HTML" });
      }
      return;
    }
    await next();
  });

  bot.command(["start", "help"], async (ctx) => {
    const state = store.get(ctx.chat.id);
    const memoryOwnerId = ctx.from?.id ?? ctx.chat.id;
    const memoryCount = store.get(memoryOwnerId).memories.length;
    const isAdmin = isUserAdmin(config, ctx.from?.id);
    const effectiveModel = resolveModelForRole(state.model, isAdmin);
    const resolvedPrompt = resolveEffectivePrompt(ctx.chat.id, ctx.from?.id);
    const helpText = [
      "🤖 <b>Gemini 私人助手已就绪</b>",
      "",
      `当前模型：<code>${escapeHtml(effectiveModel)}</code>`,
      `当前人格：${resolvedPrompt.personaName ? `🎭 <b>${escapeHtml(resolvedPrompt.personaName)}</b>` : "⚪ 默认提示词"}`,
      `思考深度：${escapeHtml(formatThinkingLevel(state.thinkingLevel))}`,
      `联网搜索：${state.searchEnabled ? "🟢 已开启" : "⚪ 已关闭"}`,
      `表情功能：${state.stickerEnabled ? "🟢 已开启" : "⚪ 已关闭"}`,
      `语音回复：${state.voiceEnabled ? "🎙️ 已开启" : "⚪ 已关闭"}${tts.isEnabled() ? "" : "（未配置 TTS）"}`,
      `长期记忆：${memoryCount} / ${config.maxMemories} 条`,
      "",
      "<b>常用命令：</b>",
      "• /reset — 清空当前多轮对话记忆（保留长期记忆）",
      "• /model — 查看并一键切换 Gemini 模型（也支持 <code>/model 模型名</code>，如 <code>/model 氦</code>）",
      "• /think — 调节思考深度（<code>minimal</code> / <code>low</code> / <code>medium</code> / <code>high</code> / <code>xhigh</code>）",
      "• /memory — 管理跨 /reset 保留的长期个人记忆（<code>add</code> / <code>list</code> / <code>del</code> / <code>clear</code>）",
      "• /remind — 定时提醒与每日 AI 早报（如 <code>/remind 30m 拿快递</code>、<code>/remind 每天 09:00 ai 早报</code>）",
      "• /dnf — 查询 DNF 实时金价（如 <code>/dnf 跨6</code>、<code>/dnf all</code>，别名 <code>/gold</code>）",
      "• /iv — 微信公众号链接转 Telegram 即时预览（<code>/iv 公众号链接</code> 或回复链接发 /iv）",
      "• /sum — 总结网页、GitHub 或 YouTube 链接（也可直接丢链接或回复链接发 /sum）",
      "• /dl — 搬运无水印视频或提取纯音频（<code>/dl 链接</code>、<code>/dl audio 链接</code>，或回复带链接消息发 /dl）",
      "• /say — 女仆音色朗读文本（支持中/日/英，如 <code>/say 主人欢迎回来</code> 或回复消息发 /say）",
      "• /voice — 开关对话自动附带语音回复（<code>/voice on</code> / <code>off</code>）",
      "• /search — 开关 Google 联网搜索（<code>/search on</code> 或 <code>off</code>）",
      "• /sticker — 开关表情包与动态表情（<code>/sticker on</code> / <code>off</code> / <code>status</code>）",
      ...(isAdmin
        ? [
            "• /persona — 录入与切换人格、后台隐身切好友人格与按 User ID 态度规则（仅管理员，别名 <code>/role</code>、<code>/p</code>）",
            "• /system — 管理全局及指定用户的系统提示词（仅管理员）",
            "• /style — 学习并模仿指定用户的说话方式（仅管理员）",
            "• /vps — 查看 VPS CPU/内存/磁盘/延迟探针与自动告警设置（仅管理员）",
            "• /nonamelog — 查看无名杀小程序访问登录日志（支持 <code>/nonamelog 30</code> / <code>users</code>，仅管理员）",
          ]
        : []),
      isAdmin
        ? "• /panel — 打开管理员图形控制台 Mini App"
        : "• /panel — 打开模型设置与 DNF 金价面板",
      isAdmin
        ? "• /usage — 查看 Token 消耗与美元估算（<code>/usage all</code> 查看全局账单）"
        : "• /usage — 查看累计 Token 消耗、美元估算与记忆轮数",
      "• /id — 查看你的 Telegram ID",
      "",
      "<b>直接发送即可对话：</b>",
      "支持纯文本、图片、语音条、音频、PDF/代码/文档、短视频与贴纸。",
    ].join("\n");

    await ctx.reply(helpText, { parse_mode: "HTML" });
  });

  bot.command(["reset", "clear"], async (ctx) => {
    store.resetHistory(ctx.chat.id);
    const memoryOwnerId = ctx.from?.id ?? ctx.chat.id;
    const memoryCount = store.get(memoryOwnerId).memories.length;
    const memoryHint =
      memoryCount > 0 ? `\n📌 你的 ${memoryCount} 条长期记忆已保留（发送 /memory 查看）。` : "";
    await ctx.reply(`🧹 对话上下文已清空，现在开始全新的对话（节省 Token 额度）。${memoryHint}`);
  });

  bot.command("think", async (ctx) => {
    const arg = ctx.match?.trim() ?? "";
    const state = store.get(ctx.chat.id);

    if (arg) {
      const parsed = parseExplicitThinkingLevel(arg);
      if (!parsed) {
        await ctx.reply(
          "⚠️ 无效的思考深度。可选值：<code>default</code> / <code>minimal</code> / <code>low</code> / <code>medium</code> / <code>high</code> / <code>xhigh</code>\n" +
            "例如：<code>/think minimal</code>（Gemini Helium 极速最省）或 <code>/think low</code>",
          { parse_mode: "HTML" }
        );
        return;
      }
      store.setThinkingLevel(ctx.chat.id, parsed);
      await ctx.reply(
        `✅ 当前会话思考深度已切换为：<b>${escapeHtml(formatThinkingLevel(parsed))}</b>`,
        { parse_mode: "HTML" }
      );
      return;
    }

    const levels: Array<{ id: ThinkingLevelSetting; label: string }> = [
      { id: "minimal", label: "🪶 Minimal（极速最省）" },
      { id: "low", label: "⚡ Low（省钱快速）" },
      { id: "medium", label: "⚖️ Medium（均衡）" },
      { id: "high", label: "🧠 High（深度）" },
      { id: "xhigh", label: "🚀 XHigh（极限）" },
      { id: "default", label: "🔄 默认（跟随模型）" },
    ];

    const keyboard = new InlineKeyboard();
    levels.forEach((item, idx) => {
      const text = item.id === state.thinkingLevel ? `✅ ${item.label}` : item.label;
      keyboard.text(text, `set_think:${item.id}`);
      if (idx % 2 === 1) {
        keyboard.row();
      }
    });

    const effectiveModel = resolveModelForRole(state.model, isUserAdmin(config, ctx.from?.id));
    await ctx.reply(
      [
        `🧠 <b>当前思考深度：</b>${escapeHtml(formatThinkingLevel(state.thinkingLevel))}`,
        `当前模型：<code>${escapeHtml(effectiveModel)}</code>`,
        "",
        "💡 <b>省钱提示：</b>Gemini Helium / 4 默认采用 High 深度思考，思考 Token 按输出单价计费；日常闲聊切 <b>Minimal</b>（Helium 专属）或 <b>Low</b> 回复更快、费用大降。",
        "<i>注：Minimal 仅 Gemini Helium / 3 系列原生支持（其他 Gemini 4 自动安全降级为 Low）；gemini-4-carbon 最高支持 High（选 XHigh 自动安全降级为 High）。</i>",
      ].join("\n"),
      {
        parse_mode: "HTML",
        reply_markup: keyboard,
      }
    );
  });

  bot.callbackQuery(/^set_think:(.+)$/, async (ctx) => {
    const level = parseThinkingLevel(ctx.match[1], "default");
    const chatId = ctx.chat?.id;
    if (!chatId) {
      await ctx.answerCallbackQuery({ text: "无法识别会话" });
      return;
    }

    store.setThinkingLevel(chatId, level);
    await ctx.answerCallbackQuery({ text: `思考深度已设为 ${level}` });

    const text = `✅ 当前会话思考深度已切换为：<b>${escapeHtml(formatThinkingLevel(level))}</b>`;
    try {
      await ctx.editMessageText(text, { parse_mode: "HTML" });
    } catch {
      await ctx.reply(text, { parse_mode: "HTML" });
    }
  });

  bot.command(["memory", "mem"], async (ctx) => {
    const ownerId = ctx.from?.id ?? ctx.chat.id;
    const arg = ctx.match?.trim() ?? "";

    const renderMemoryList = (): string => {
      const memories = store.get(ownerId).memories;
      const lines = [
        `🗂️ <b>你的长期个人记忆（${memories.length} / ${config.maxMemories} 条）</b>`,
        "<i>跨 /reset 与访客模式持久保留，自动注入对话背景。</i>",
        "",
      ];

      if (memories.length === 0) {
        lines.push("• （当前暂无长期记忆）");
      } else {
        memories.forEach((item, idx) => {
          lines.push(`${idx + 1}. ${escapeHtml(item.text)}`);
        });
      }

      lines.push(
        "",
        "<b>用法：</b>",
        "• <code>/memory add 我叫小明，常住上海，写代码优先用 TypeScript</code>（也可省略 add 直接写内容）",
        "• <code>/memory del 1</code> — 按序号删除某条记忆",
        "• <code>/memory clear</code> — 清空全部长期记忆"
      );
      return lines.join("\n");
    };

    if (!arg || arg.toLowerCase() === "list") {
      await ctx.reply(renderMemoryList(), { parse_mode: "HTML" });
      return;
    }

    const parsed = arg.match(/^(\S+)(?:\s+([\s\S]+))?$/);
    const sub = (parsed?.[1] ?? "").toLowerCase();
    const rest = (parsed?.[2] ?? "").trim();

    if (["clear", "reset"].includes(sub) && !rest) {
      const removedCount = store.clearMemories(ownerId);
      await ctx.reply(
        removedCount > 0
          ? `🧹 已清空你的全部 ${removedCount} 条长期记忆。`
          : "当前没有任何长期记忆需要清空。"
      );
      return;
    }

    if (["del", "rm", "delete", "remove"].includes(sub)) {
      const targetNum = Number.parseInt(rest, 10);
      if (!Number.isSafeInteger(targetNum) || targetNum <= 0) {
        await ctx.reply("⚠️ 请提供要删除的记忆编号，例如：<code>/memory del 1</code>", {
          parse_mode: "HTML",
        });
        return;
      }
      const removed = store.removeMemory(ownerId, targetNum);
      if (!removed) {
        await ctx.reply(`⚠️ 未找到编号为 ${targetNum} 的记忆，请先发 /memory 查看当前列表。`);
        return;
      }
      await ctx.reply(`🗑️ 已删除记忆：${escapeHtml(removed.text)}`, { parse_mode: "HTML" });
      return;
    }

    const contentToAdd = sub === "add" ? rest : arg;
    if (!contentToAdd) {
      await ctx.reply("⚠️ 请填写要记住的内容，例如：<code>/memory add 我偏好简短直接的中文回答</code>", {
        parse_mode: "HTML",
      });
      return;
    }

    try {
      const added = store.addMemory(ownerId, contentToAdd);
      if (added.duplicate) {
        await ctx.reply(`ℹ️ 这条长期记忆已经存在了：${escapeHtml(added.item.text)}`, {
          parse_mode: "HTML",
        });
        return;
      }
      await ctx.reply(
        `✅ 已写入长期记忆（${added.total} / ${added.max}）：\n• ${escapeHtml(added.item.text)}`,
        { parse_mode: "HTML" }
      );
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      await ctx.reply(`⚠️ ${msg}`);
    }
  });

  const handleRemindSubcommand = async (params: {
    rawArg: string;
    chatId: number;
    userId: number;
    businessConnectionId?: string;
    sendReply: (htmlText: string) => Promise<void>;
  }): Promise<void> => {
    const arg = params.rawArg.trim();
    const scopeChatId = params.businessConnectionId ? params.chatId : undefined;

    const renderList = (): string => {
      const items =
        scopeChatId !== undefined
          ? reminders.listByChat(scopeChatId, params.userId)
          : reminders.listByUser(params.userId);
      const loadedYears = holidays.getLoadedYears();
      const holidayStatus =
        loadedYears.length > 0
          ? `中国调休表已加载：${loadedYears.join(", ")}`
          : "中国调休表待联网同步（离线回退周一至周五）";
      const lines = [
        `⏰ <b>定时提醒与 AI 任务列表（${items.length} / ${config.maxRemindersPerUser}）</b>`,
        `<i>时区：${escapeHtml(config.timeZone)} · ${escapeHtml(holidayStatus)}</i>`,
        "",
      ];

      if (items.length === 0) {
        lines.push("• （当前暂无生效中的提醒）");
      } else {
        items.forEach((item, idx) => {
          const repeatBadge = formatRepeatBadge(item);
          const kindBadge = item.kind === "ai" ? "🤖 AI任务" : "🔔 提醒";
          const whenStr = formatZonedDateTime(item.nextRunAt, config.timeZone);
          lines.push(
            `${idx + 1}. [${repeatBadge} · ${kindBadge}] <code>${whenStr}</code>\n    ${escapeHtml(truncateText(item.text, 160))}`
          );
        });
      }

      lines.push(
        "",
        "<b>用法示例：</b>",
        "• <code>/remind 30m 拿快递</code>（支持 <code>10s</code> / <code>30m</code> / <code>2h</code> / <code>1h30m</code> / <code>半小时</code> / <code>1天</code>）",
        "• <code>/remind 18:30 下班打卡</code> / <code>/remind 明天 09:00 开会</code> / <code>/remind 2026-12-08 09:00 体检</code>",
        "• <code>/remind 工作日 09:00 打卡</code>（自动按<b>中国大陆法定节假日 + 调休补班</b>！）",
        "• <code>/remind 休息日 10:00 睡懒觉</code> / <code>/remind 周一至周五 09:00 写日报</code> / <code>/remind 周末 10:00 跑步</code>",
        "• <code>/remind 每周一三五 20:00 健身</code> / <code>/remind 每周五 17:30 交周报</code>",
        "• <code>/remind 每月1号 09:00 交房租</code> / <code>/remind 每月1,15日 10:00 对账</code> / <code>/remind 每月月底 18:00 写月报</code>",
        "• <code>/remind 工作日 08:30 ai 联网汇总今日 AI 科技热点</code>（加 <code>ai</code> 到点由 Gemini 自动生成）",
        "• <code>/remind del 1</code> 删除 / <code>/remind clear</code> 清空"
      );
      return lines.join("\n");
    };

    if (!arg || arg.toLowerCase() === "list") {
      await params.sendReply(renderList());
      return;
    }

    const parsedHead = arg.match(/^(\S+)(?:\s+([\s\S]+))?$/);
    const sub = (parsedHead?.[1] ?? "").toLowerCase();
    const rest = (parsedHead?.[2] ?? "").trim();

    if (["clear", "reset"].includes(sub) && !rest) {
      const removedCount = reminders.clearForUser(params.userId, scopeChatId);
      await params.sendReply(
        removedCount > 0 ? `🧹 已清空 ${removedCount} 条定时提醒。` : "当前没有任何定时提醒需要清空。"
      );
      return;
    }

    if (["del", "rm", "delete", "remove", "cancel"].includes(sub)) {
      const targetNum = Number.parseInt(rest, 10);
      if (!Number.isSafeInteger(targetNum) || targetNum <= 0) {
        await params.sendReply("⚠️ 请提供要删除的提醒编号，例如：<code>/remind del 1</code>");
        return;
      }
      const removed = reminders.remove(params.userId, targetNum, scopeChatId);
      if (!removed) {
        await params.sendReply(`⚠️ 未找到编号为 ${targetNum} 的提醒，请先发 /remind 查看当前列表。`);
        return;
      }
      await params.sendReply(`🗑️ 已取消提醒：${escapeHtml(removed.text)}`);
      return;
    }

    if (/(工作日|休息日|节假日|休假日|放假日|上班日|workday|offday|holiday)/i.test(arg)) {
      const nowYear = getZonedParts(Date.now(), config.timeZone).year;
      await holidays.ensureYearsLoaded([nowYear, nowYear + 1]).catch(() => undefined);
    }

    const spec = parseReminderSpec(arg, Date.now(), config.timeZone, holidays);
    if (!spec) {
      await params.sendReply(
        "⚠️ 未能识别提醒时间或时间已过期。\n" +
          "示例：<code>/remind 30m 拿快递</code>、<code>/remind 工作日 09:00 打卡</code>、<code>/remind 每周一三五 20:00 健身</code>、<code>/remind 每月1号 09:00 交房租</code>、<code>/remind 每月月底 18:00 写月报</code>、<code>/remind 每天 09:00 ai 联网总结今日热点</code>"
      );
      return;
    }

    try {
      const created = reminders.add({
        chatId: params.chatId,
        userId: params.userId,
        businessConnectionId: params.businessConnectionId,
        kind: spec.kind,
        repeat: spec.repeat,
        text: spec.text,
        dailyTime: spec.dailyTime,
        daysOfWeek: spec.daysOfWeek,
        daysOfMonth: spec.daysOfMonth,
        nextRunAt: spec.nextRunAt,
      });

      const whenStr = formatZonedDateTime(created.nextRunAt, config.timeZone);
      const modeLabel = formatRepeatBadge(created);
      const kindLabel = created.kind === "ai" ? "🤖 AI 定时生成" : "🔔 定时文字提醒";

      const nextParts = getZonedParts(created.nextRunAt, config.timeZone);
      const dayInfo =
        created.repeat === "cn_workday" || created.repeat === "cn_offday"
          ? holidays.getDayInfo(nextParts.year, nextParts.month, nextParts.day)
          : null;
      const holidayNote = dayInfo?.isMakeupWorkday
        ? `（调休补班：${dayInfo.holidayName ?? "补班"}）`
        : dayInfo?.holidayName && dayInfo.isOffDay
          ? `（${dayInfo.holidayName}）`
          : "";

      await params.sendReply(
        [
          `✅ <b>提醒已创建</b>（${modeLabel} · ${kindLabel}）`,
          `• 下次触发：<code>${whenStr}</code>（${escapeHtml(config.timeZone)}）${escapeHtml(holidayNote)}`,
          `• 内容：${escapeHtml(created.text)}`,
        ].join("\n")
      );
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      await params.sendReply(`⚠️ ${escapeHtml(msg)}`);
    }
  };

  const handleStyleSubcommand = async (params: {
    rawArg: string;
    actorUserId: number;
    usageOwnerId: number;
    peerUserId?: number;
    peerLabel?: string;
    actorLabel?: string;
    getBinding: () => StyleBinding | undefined;
    setBinding: (binding: StyleBinding | undefined) => void;
    sendReply: (htmlText: string) => Promise<void>;
  }): Promise<void> => {
    const arg = params.rawArg.trim();
    const binding = params.getBinding();

    const formatIntensity = (mode: StyleIntensity) =>
      mode === "full" ? "🎭 full（深度还原）" : "✨ light（微调语气）";

    const renderStatus = (): string => {
      const targetId = binding?.targetUserId ?? null;
      const profile = targetId ? styles.get(targetId) : null;
      const lines = [
        "🗣️ <b>说话风格学习（Style Learning）</b>",
        "",
        `• 当前状态：${binding?.enabled ? "🟢 已开启模仿" : "⚪ 已关闭"}`,
        `• 模仿强度：${formatIntensity(binding?.intensity ?? "light")}`,
        `• 目标用户：${
          profile
            ? `<code>${profile.targetUserId}</code>（${escapeHtml(profile.targetLabel)}）`
            : "未绑定"
        }`,
        `• 静默采集中：${profile?.watching ? "🟢 正在收集真实发言" : "⚪ 未开启"}`,
      ];

      if (profile) {
        lines.push(
          `• 已收集样本：<b>${profile.samples.length}</b> 条（距上次提炼新增 ${profile.newSamplesSinceLearn} / ${config.styleLearnBatchSize} 条）`
        );
        if (profile.summary) {
          lines.push(
            "",
            "<b>当前风格画像：</b>",
            escapeHtml(truncateText(profile.summary, 600))
          );
        } else {
          lines.push("• 风格画像：尚未提炼（攒够 5 条后发 <code>/style learn</code> 或开启模仿自动提炼）");
        }
      }

      lines.push(
        "",
        "<b>常用用法：</b>",
        params.peerUserId
          ? "• <code>/style watch 对方</code>（学好友）或 <code>/style watch 我</code>（学你自己）"
          : "• <code>/style watch me</code>（学你自己）或 <code>/style watch 用户ID</code>",
        "• <code>/style add 句子1\\n句子2</code> — 手动快速喂几条典型原话",
        "• <code>/style learn</code> — 立刻提炼/刷新说话风格画像",
        "• <code>/style on</code> / <code>/style off</code> — 开关模仿",
        "• <code>/style mode light</code>（微调语气）或 <code>/style mode full</code>（深度还原）",
        "• <code>/style unwatch</code>（停止采集但保留已学风格）/ <code>/style reset</code>（清空）"
      );

      return lines.join("\n");
    };

    if (!arg || arg.toLowerCase() === "status") {
      await params.sendReply(renderStatus());
      return;
    }

    const parsed = arg.match(/^(\S+)(?:\s+([\s\S]+))?$/);
    const sub = (parsed?.[1] ?? "").toLowerCase();
    const rest = (parsed?.[2] ?? "").trim();

    if (sub === "watch") {
      let targetId: number | null = null;
      let targetLabel: string | undefined;
      const lowerRest = rest.toLowerCase();

      if (["me", "self", "我", "自己"].includes(lowerRest)) {
        targetId = params.actorUserId;
        targetLabel = params.actorLabel;
      } else if (
        params.peerUserId &&
        (!lowerRest || ["peer", "friend", "对方", "好友", "ta"].includes(lowerRest))
      ) {
        targetId = params.peerUserId;
        targetLabel = params.peerLabel;
      } else if (/^\d+$/.test(rest)) {
        targetId = Number.parseInt(rest, 10);
      }

      if (!targetId || !Number.isSafeInteger(targetId) || targetId <= 0) {
        await params.sendReply(
          params.peerUserId
            ? "⚠️ 请指定目标：<code>/style watch 对方</code>、<code>/style watch 我</code> 或 <code>/style watch 用户ID</code>"
            : "⚠️ 请提供有效的目标用户 ID：<code>/style watch me</code> 或 <code>/style watch 123456789</code>"
        );
        return;
      }

      const profile = styles.setWatching(targetId, true, targetLabel);
      const nextBinding: StyleBinding = {
        enabled: binding?.enabled ?? false,
        intensity: binding?.intensity ?? "light",
        targetUserId: targetId,
      };
      params.setBinding(nextBinding);

      await params.sendReply(
        [
          `👀 <b>已开始静默学习目标用户的说话方式</b>`,
          `• 目标：<code>${profile.targetUserId}</code>（${escapeHtml(profile.targetLabel)}）`,
          `• 当前已有样本：<b>${profile.samples.length}</b> 条`,
          "",
          "平时聊天会自动收集该用户的自然发言（0 费用）；想立刻见效也可以用 <code>/style add</code> 粘贴几句原话，再发 <code>/style on</code> 开启模仿！",
        ].join("\n")
      );
      return;
    }

    if (sub === "unwatch") {
      const targetId = binding?.targetUserId;
      if (!targetId) {
        await params.sendReply("⚠️ 当前会话尚未绑定任何学习目标。");
        return;
      }
      styles.setWatching(targetId, false);
      await params.sendReply(
        `⏸️ 已停止采集 <code>${targetId}</code> 的新发言（已学到的风格画像和样本已保留）。`
      );
      return;
    }

    if (sub === "add") {
      const targetId = binding?.targetUserId ?? params.peerUserId ?? params.actorUserId;
      if (!rest) {
        await params.sendReply(
          "⚠️ 请在后面附上原话（支持换行一次喂多条）：\n<code>/style add 草，太离谱了吧\n确实哈哈哈哈</code>"
        );
        return;
      }
      const label =
        targetId === params.peerUserId
          ? params.peerLabel
          : targetId === params.actorUserId
            ? params.actorLabel
            : undefined;
      const result = styles.addManualSamples(targetId, rest, label);
      if (!binding?.targetUserId) {
        params.setBinding({
          enabled: false,
          intensity: "light",
          targetUserId: targetId,
        });
      }
      await params.sendReply(
        `✅ 已为 <code>${targetId}</code> 新增 <b>${result.addedCount}</b> 条原话样本（累计 <b>${result.totalSamples}</b> 条）。\n` +
          (result.totalSamples >= 5
            ? "可以发 <code>/style learn</code> 立刻提炼画像，或直接 <code>/style on</code> 开启模仿！"
            : `再补充 ${5 - result.totalSamples} 条即可提炼风格画像。`)
      );
      return;
    }

    if (sub === "learn") {
      const targetId = binding?.targetUserId;
      if (!targetId) {
        await params.sendReply("⚠️ 请先用 <code>/style watch</code> 绑定要学习的目标用户。");
        return;
      }
      const ownerModel = resolveModelForRole(
        store.get(params.usageOwnerId).model,
        isUserAdmin(config, params.usageOwnerId)
      );
      try {
        const updated = await distillStyleForUser(targetId, params.usageOwnerId, ownerModel);
        await params.sendReply(
          [
            `✨ <b>已提炼更新 <code>${targetId}</code> 的说话风格画像</b>（精选 ${updated.exemplars.length} 条代表原话）：`,
            "",
            escapeHtml(truncateText(updated.summary, 1500)),
            "",
            binding?.enabled
              ? "当前已处于开启模仿状态，下一条对话即按新画像回复。"
              : "发送 <code>/style on</code> 即可让机器人按这个风格说话！",
          ].join("\n")
        );
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        await params.sendReply(`⚠️ ${escapeHtml(msg)}`);
      }
      return;
    }

    if (["on", "enable", "开", "开启"].includes(sub)) {
      const targetId = binding?.targetUserId;
      if (!targetId) {
        await params.sendReply(
          "⚠️ 尚未绑定学习目标，请先执行 <code>/style watch</code>（并攒够样本或 <code>/style add</code> 喂几句原话）。"
        );
        return;
      }
      const profile = styles.get(targetId);
      if (!profile.summary && profile.samples.length === 0) {
        await params.sendReply(
          `⚠️ 目标 <code>${targetId}</code> 目前还没有任何发言样本，请先聊几句或用 <code>/style add</code> 喂几条原话再开启。`
        );
        return;
      }

      const nextBinding: StyleBinding = {
        enabled: true,
        intensity: binding?.intensity ?? "light",
        targetUserId: targetId,
      };
      params.setBinding(nextBinding);

      let extraNote = "";
      if (!profile.summary && profile.samples.length >= 5) {
        try {
          const ownerModel = resolveModelForRole(
            store.get(params.usageOwnerId).model,
            isUserAdmin(config, params.usageOwnerId)
          );
          await distillStyleForUser(targetId, params.usageOwnerId, ownerModel);
          extraNote = "\n✨ 已顺手提炼好首版风格画像！";
        } catch {
          extraNote = "\nℹ️ 暂先直接参考已收集的原话范例进行模仿。";
        }
      }

      await params.sendReply(
        `🟢 已开启模仿 <code>${targetId}</code>（${escapeHtml(profile.targetLabel)}）的说话方式，当前强度：${formatIntensity(nextBinding.intensity)}。${extraNote}`
      );
      return;
    }

    if (["off", "disable", "关", "关闭"].includes(sub)) {
      if (!binding) {
        await params.sendReply("⚪ 当前会话本来就没有开启风格模仿。");
        return;
      }
      params.setBinding({
        ...binding,
        enabled: false,
      });
      await params.sendReply("⚪ 已关闭当前会话的说话风格模仿（已学到的样本与画像仍保留）。");
      return;
    }

    if (sub === "mode" || sub === "intensity") {
      const lowerMode = rest.toLowerCase();
      let intensity: StyleIntensity | null = null;
      if (["light", "low", "轻", "轻度", "微调"].includes(lowerMode)) {
        intensity = "light";
      } else if (["full", "high", "deep", "重", "深", "深度", "还原"].includes(lowerMode)) {
        intensity = "full";
      }
      if (!intensity) {
        await params.sendReply(
          "⚠️ 可选模仿强度：<code>/style mode light</code>（微调语气）或 <code>/style mode full</code>（深度还原）。"
        );
        return;
      }
      if (!binding?.targetUserId) {
        await params.sendReply("⚠️ 请先用 <code>/style watch</code> 绑定目标用户。");
        return;
      }
      params.setBinding({
        ...binding,
        intensity,
      });
      await params.sendReply(`✅ 模仿强度已切换为：${formatIntensity(intensity)}`);
      return;
    }

    if (["reset", "clear"].includes(sub)) {
      const targetId = binding?.targetUserId;
      params.setBinding(undefined);
      if (targetId) {
        styles.reset(targetId);
      }
      await params.sendReply("🧹 已重置当前会话的风格绑定，并清空该目标的样本与风格画像。");
      return;
    }

    await params.sendReply(renderStatus());
  };

  bot.command("style", async (ctx) => {
    if (!isUserAdmin(config, ctx.from?.id)) {
      await ctx.reply("⛔ 仅管理员可使用 /style 管理说话风格学习。");
      return;
    }
    const actorId = ctx.from?.id ?? ctx.chat.id;
    const actorLabel = formatBusinessSenderName(ctx.from, actorId);
    await handleStyleSubcommand({
      rawArg: ctx.match?.trim() ?? "",
      actorUserId: actorId,
      usageOwnerId: actorId,
      actorLabel,
      getBinding: () => store.get(ctx.chat.id).style,
      setBinding: (binding) => {
        store.setStyleBinding(ctx.chat.id, binding);
      },
      sendReply: async (htmlText) => {
        await ctx.reply(htmlText, { parse_mode: "HTML" });
      },
    });
  });

  bot.command(["remind", "rem"], async (ctx) => {
    const userId = ctx.from?.id ?? ctx.chat.id;
    await handleRemindSubcommand({
      rawArg: ctx.match?.trim() ?? "",
      chatId: ctx.chat.id,
      userId,
      sendReply: async (htmlText) => {
        await ctx.reply(htmlText, { parse_mode: "HTML" });
      },
    });
  });

  const PERSONA_RESERVED_NAMES = new Set([
    "add",
    "new",
    "save",
    "edit",
    "录入",
    "新增",
    "保存",
    "use",
    "switch",
    "set",
    "切换",
    "off",
    "reset",
    "default",
    "clear",
    "默认",
    "关闭",
    "恢复默认",
    "list",
    "ls",
    "列表",
    "show",
    "view",
    "info",
    "查看",
    "del",
    "rm",
    "delete",
    "remove",
    "删除",
    "global",
    "全局",
    "biz",
    "friend",
    "friends",
    "好友",
    "rule",
    "rules",
    "attitude",
    "态度",
    "规则",
  ]);

  const getBizPeerDisplayName = (biz: BusinessChatState): string => {
    if (biz.peerLabel?.trim()) return biz.peerLabel.trim();
    const peerMsg = [...biz.recentMessages]
      .reverse()
      .find((m) => !m.isBot && m.senderId === biz.peerChatId);
    if (peerMsg?.senderName) return peerMsg.senderName;
    return `好友 ${biz.peerChatId}`;
  };

  const buildPersonaKeyboard = (activePersonaId?: string | null): InlineKeyboard => {
    const keyboard = new InlineKeyboard();
    const list = personas.list();
    list.forEach((item, idx) => {
      const label = activePersonaId === item.id ? `✅ ${item.name}` : `🎭 ${item.name}`;
      keyboard.text(label, `persona_use:${item.id}`);
      if (idx % 2 === 1) {
        keyboard.row();
      }
    });
    if (list.length % 2 === 1) {
      keyboard.row();
    }
    keyboard.text(
      !activePersonaId ? "✅ 恢复默认提示词" : "🔄 恢复默认提示词",
      "persona_use:default"
    );
    keyboard.row();
    keyboard.text("🤫 后台切好友人格", "persona_biz_list");
    keyboard.text("🎯 按人态度规则", "persona_rule_list");
    return keyboard;
  };

  const buildBizFriendsView = (
    ownerUserId: number
  ): { html: string; keyboard: InlineKeyboard } => {
    const chats = store.listBusinessChats(ownerUserId);
    const keyboard = new InlineKeyboard();
    const lines = [
      "🤫 <b>后台静默切换好友人格（对方聊天框零提示）</b>",
      "<i>在自己和机器人的私聊里操作，对面完全看不到任何指令或回执。</i>",
      "",
    ];

    if (chats.length === 0) {
      lines.push("• <i>（暂未记录到 Business 好友私聊；开启 Business Mode 并和好友发过一条消息后会自动出现在这里）</i>");
    } else {
      chats.slice(0, 16).forEach((biz, idx) => {
        const label = getBizPeerDisplayName(biz);
        const boundPersona = personas.getById(biz.activePersonaId);
        const hasRule = Boolean(personas.getRule(biz.peerChatId));
        lines.push(
          `${idx + 1}. <b>${escapeHtml(label)}</b>（ID: <code>${biz.peerChatId}</code>）— 人格：${boundPersona ? `🎭 <b>${escapeHtml(boundPersona.name)}</b>` : "⚪ 默认"}${hasRule ? " · 🎯已配态度" : ""}`
        );
        const btnLabel = `👤 ${truncateText(label, 12)}（${boundPersona ? truncateText(boundPersona.name, 8) : "默认"}）`;
        keyboard.text(btnLabel, `persona_biz_chat:${biz.peerChatId}`);
        if (idx % 2 === 1) {
          keyboard.row();
        }
      });
      if (Math.min(chats.length, 16) % 2 === 1) {
        keyboard.row();
      }
    }

    lines.push(
      "",
      "<b>快捷盲切命令：</b>",
      "• <code>/p biz 好友名或ID 人格名</code> — 静默切换该好友人格",
      "• <code>/p biz 好友名或ID off</code> — 静默恢复该好友为默认",
      "• <code>/p rule 好友名或ID 态度描述</code> — 静默配置该用户的专属态度"
    );
    keyboard.text("⬅️ 返回人格面板", "persona_home");
    return { html: lines.join("\n"), keyboard };
  };

  const buildBizFriendPersonaView = (
    ownerUserId: number,
    peerChatId: number,
    statusBanner?: string
  ): { html: string; keyboard: InlineKeyboard } => {
    const biz = store.getBusinessState(ownerUserId, peerChatId);
    const label = getBizPeerDisplayName(biz);
    const activePersona = personas.getById(biz.activePersonaId);
    const rule = personas.getRule(peerChatId);
    const list = personas.list();

    const keyboard = new InlineKeyboard();
    list.forEach((item, idx) => {
      const btnLabel = biz.activePersonaId === item.id ? `✅ ${item.name}` : `🎭 ${item.name}`;
      keyboard.text(btnLabel, `persona_biz_set:${peerChatId}:${item.id}`);
      if (idx % 2 === 1) {
        keyboard.row();
      }
    });
    if (list.length % 2 === 1) {
      keyboard.row();
    }
    keyboard.text(
      !biz.activePersonaId ? "✅ 恢复默认" : "🔄 恢复默认",
      `persona_biz_set:${peerChatId}:default`
    );
    keyboard.row();
    keyboard.text("⬅️ 返回好友列表", "persona_biz_list");

    const lines = [
      ...(statusBanner ? [statusBanner, ""] : []),
      `🤫 <b>后台控制好友：${escapeHtml(label)}</b>（ID: <code>${peerChatId}</code>）`,
      `• 当前专属人格：${activePersona ? `🎭 <b>${escapeHtml(activePersona.name)}</b>` : "⚪ 默认（跟随全局）"}`,
      `• 专属态度规则：${rule ? `🎯 ${escapeHtml(truncateText(rule.rule, 100))}` : "⚪ 未配置"}`,
      "",
      "点击下方按钮即可<b>静默切换</b>（对方聊天框无任何提示）：",
      `<i>配置此人专属态度：</i><code>/p rule ${peerChatId} 态度描述</code>`,
    ];
    return { html: lines.join("\n"), keyboard };
  };

  const renderUserRulesHtml = (ownerUserId: number): string => {
    const rules = personas.listRules();
    const bizByPeer = new Map(store.listBusinessChats(ownerUserId).map((b) => [b.peerChatId, b]));
    const lines = [
      `🎯 <b>按 User ID 专属态度规则（共 ${rules.length} 条）</b>`,
      "<i>独立于人格库，按说话人 User ID 自动叠加生效；在私聊中配置，对方全程不可见。</i>",
      "",
    ];

    if (rules.length === 0) {
      lines.push("• <i>（暂未配置任何按人态度规则）</i>");
    } else {
      rules.forEach((item, idx) => {
        const biz = bizByPeer.get(item.userId);
        const nameLabel =
          item.userId === ownerUserId
            ? "自己（主人）"
            : biz
              ? getBizPeerDisplayName(biz)
              : item.label || "用户";
        lines.push(
          `${idx + 1}. <b>${escapeHtml(nameLabel)}</b>（<code>${item.userId}</code>）：${escapeHtml(truncateText(item.rule, 160))}`
        );
      });
    }

    lines.push(
      "",
      "<b>管理员用法：</b>",
      "• <code>/p rule me 对我态度温柔热情、永远偏心夸夸</code> — 给自己配规则",
      "• <code>/p rule 好友名或UserID 对这个人态度敷衍、喜欢反驳</code> — 给指定用户配规则",
      "• <code>/p rule del 好友名或UserID</code> — 删除某人规则",
      "• <code>/p rule clear</code> — 清空全部按人态度规则"
    );
    return lines.join("\n");
  };

  const resolveUserTargetByRef = (
    ownerUserId: number,
    ref: string
  ):
    | { ok: true; userId: number; label?: string }
    | { ok: false; errorHtml: string } => {
    const clean = ref.trim();
    const lower = clean.toLowerCase();
    if (["me", "self", "我", "自己", "主人"].includes(lower)) {
      return { ok: true, userId: ownerUserId, label: "主人" };
    }
    if (/^\d+$/.test(clean)) {
      const uid = Number.parseInt(clean, 10);
      if (!Number.isSafeInteger(uid) || uid <= 0) {
        return { ok: false, errorHtml: "⚠️ 无效的数字 User ID。" };
      }
      const biz = store.hasBusinessState(ownerUserId, uid)
        ? store.getBusinessState(ownerUserId, uid)
        : null;
      return { ok: true, userId: uid, label: biz ? getBizPeerDisplayName(biz) : undefined };
    }

    const matches = store.findBusinessChatsByRef(ownerUserId, clean);
    if (matches.length === 1) {
      return {
        ok: true,
        userId: matches[0].peerChatId,
        label: getBizPeerDisplayName(matches[0]),
      };
    }
    if (matches.length > 1) {
      const choices = matches
        .slice(0, 8)
        .map((m) => `• <b>${escapeHtml(getBizPeerDisplayName(m))}</b>：<code>${m.peerChatId}</code>`)
        .join("\n");
      return {
        ok: false,
        errorHtml: `⚠️ 匹配到多位好友，请改用精确数字 User ID 以免配错：\n${choices}`,
      };
    }
    return {
      ok: false,
      errorHtml:
        `⚠️ 在你的 Business 好友记录中未找到「<code>${escapeHtml(clean)}</code>」。\n` +
        "请发送 <code>/p biz</code> 查看好友准确昵称与数字 User ID，或直接填数字 User ID。",
    };
  };

  const renderPersonaOverviewHtml = (params: {
    activePersonaId?: string | null;
    effectivePersonaName?: string;
    scopeLabel?: string;
  }): string => {
    const list = personas.list();
    const ruleCount = personas.listRules().length;
    const activeItem = personas.getById(params.activePersonaId);
    const activeLine = activeItem
      ? `🎭 <b>${escapeHtml(activeItem.name)}</b>（当前${params.scopeLabel ?? "会话"}专属）`
      : params.effectivePersonaName
        ? `🎭 <b>${escapeHtml(params.effectivePersonaName)}</b>（继承默认/全局）`
        : "⚪ 默认系统提示词";

    const lines = [
      `🎭 <b>人格库与切换（共 ${list.length} 个｜按人态度规则 ${ruleCount} 条）</b>`,
      `当前生效：${activeLine}`,
      "",
    ];

    if (list.length === 0) {
      lines.push("• <i>（暂未录入任何人设）</i>");
    } else {
      list.forEach((item, idx) => {
        const mark = activeItem?.id === item.id ? "✅ " : "";
        const preview = truncateText(item.prompt.replace(/\s+/g, " "), 36);
        lines.push(`${idx + 1}. ${mark}<b>${escapeHtml(item.name)}</b> — <i>${escapeHtml(preview)}</i>`);
      });
    }

    lines.push(
      "",
      "<b>管理员操作（仅管理员可用）：</b>",
      "• 点按钮或发 <code>/p 名字/编号</code> — 切换当前会话人格（<code>/p off</code> 恢复默认）",
      "• <code>/p biz</code> / <code>/p biz 好友名 人格名</code> — <b>私聊后台隐身切好友人格</b>（对面无感知）",
      "• <code>/p rule UserID或好友名 态度描述</code> — <b>按人叠加专属态度</b>（独立于人格）",
      "• <code>/p add 名字 人设内容</code> — 录入或更新人格（支持换行 / 回复消息录入）",
      "• <code>/p show 名字</code> / <code>/p del 名字</code> / <code>/p global 名字|off</code>"
    );
    return lines.join("\n");
  };

  const handlePersonaSubcommand = async (params: {
    rawArg: string;
    actorUserId: number;
    isAdmin: boolean;
    repliedText?: string;
    scopeLabel?: string;
    supportsButtons?: boolean;
    getActivePersonaId: () => string | null | undefined;
    getEffectivePersonaName: () => string | undefined;
    setActivePersonaId: (personaId: string | null) => void;
    sendReply: (htmlText: string, keyboard?: InlineKeyboard) => Promise<void>;
  }): Promise<void> => {
    if (!params.isAdmin) {
      await params.sendReply("⛔ 仅管理员可管理人格与按人态度规则。");
      return;
    }

    const arg = params.rawArg.trim();
    const withKeyboard = (activeId?: string | null) =>
      params.supportsButtons ? buildPersonaKeyboard(activeId) : undefined;

    if (!arg || ["list", "ls", "列表"].includes(arg.toLowerCase())) {
      const activeId = params.getActivePersonaId() ?? null;
      await params.sendReply(
        renderPersonaOverviewHtml({
          activePersonaId: activeId,
          effectivePersonaName: params.getEffectivePersonaName(),
          scopeLabel: params.scopeLabel,
        }),
        withKeyboard(activeId)
      );
      return;
    }

    const parsed = arg.match(/^(\S+)(?:[ \t\r\n]+([\s\S]+))?$/);
    const subRaw = parsed?.[1] ?? "";
    const sub = subRaw.toLowerCase();
    const rest = (parsed?.[2] ?? "").trim();

    // 1. 私聊后台静默切换好友人格：/p biz [好友名/ID] [人格名/off]
    if (["biz", "friend", "friends", "好友"].includes(sub)) {
      if (!rest) {
        const view = buildBizFriendsView(params.actorUserId);
        await params.sendReply(view.html, params.supportsButtons ? view.keyboard : undefined);
        return;
      }

      const bizMatch = rest.match(/^(\S+)(?:[ \t\r\n]+([\s\S]+))?$/);
      const targetRef = (bizMatch?.[1] ?? "").trim();
      const personaArg = (bizMatch?.[2] ?? "").trim();
      const targetResolved = resolveUserTargetByRef(params.actorUserId, targetRef);
      if (!targetResolved.ok) {
        await params.sendReply(targetResolved.errorHtml);
        return;
      }

      const peerChatId = targetResolved.userId;
      if (!personaArg) {
        const view = buildBizFriendPersonaView(params.actorUserId, peerChatId);
        await params.sendReply(view.html, params.supportsButtons ? view.keyboard : undefined);
        return;
      }

      const peerName =
        targetResolved.label ??
        getBizPeerDisplayName(store.getBusinessState(params.actorUserId, peerChatId));

      if (["off", "reset", "default", "默认", "关闭", "恢复默认"].includes(personaArg.toLowerCase())) {
        store.setBusinessPersona(params.actorUserId, peerChatId, null);
        const view = buildBizFriendPersonaView(
          params.actorUserId,
          peerChatId,
          `✅ 已静默将好友 <b>${escapeHtml(peerName)}</b>（<code>${peerChatId}</code>）恢复为默认提示词（对方聊天框无任何提示）。`
        );
        await params.sendReply(view.html, params.supportsButtons ? view.keyboard : undefined);
        return;
      }

      const persona = personas.findByRef(personaArg);
      if (!persona) {
        await params.sendReply(
          `⚠️ 未找到人格 <code>${escapeHtml(personaArg)}</code>，请先用 <code>/p list</code> 查看已录入人格。`
        );
        return;
      }

      store.setBusinessPersona(params.actorUserId, peerChatId, persona.id, targetResolved.label);
      const view = buildBizFriendPersonaView(
        params.actorUserId,
        peerChatId,
        `✅ 已静默将好友 <b>${escapeHtml(peerName)}</b>（<code>${peerChatId}</code>）切换为人格：🎭 <b>${escapeHtml(persona.name)}</b>（对方聊天框无任何提示）。`
      );
      await params.sendReply(view.html, params.supportsButtons ? view.keyboard : undefined);
      return;
    }

    // 2. 按 User ID 独立配置专属态度规则：/p rule ...
    if (["rule", "rules", "attitude", "态度", "规则"].includes(sub)) {
      if (!rest || ["list", "ls", "列表"].includes(rest.toLowerCase())) {
        const backBtn = params.supportsButtons
          ? new InlineKeyboard().text("🤫 后台好友列表", "persona_biz_list").text("⬅️ 返回人格面板", "persona_home")
          : undefined;
        await params.sendReply(renderUserRulesHtml(params.actorUserId), backBtn);
        return;
      }

      const ruleParsed = rest.match(/^(\S+)(?:[ \t\r\n]+([\s\S]+))?$/);
      const rSub = (ruleParsed?.[1] ?? "").toLowerCase();
      const rRest = (ruleParsed?.[2] ?? "").trim();

      if (["clear", "resetall", "清空"].includes(rSub)) {
        const count = personas.clearRules();
        await params.sendReply(`🧹 已清空全部 <b>${count}</b> 条按人态度规则。`);
        return;
      }

      if (["del", "rm", "delete", "remove", "off", "删除"].includes(rSub)) {
        if (!rRest) {
          await params.sendReply("⚠️ 请提供要删除规则的用户 ID 或好友名，例如：<code>/p rule del 123456789</code>");
          return;
        }
        const resolved = resolveUserTargetByRef(params.actorUserId, rRest);
        if (!resolved.ok) {
          await params.sendReply(resolved.errorHtml);
          return;
        }
        const removed = personas.removeRule(resolved.userId);
        if (!removed) {
          await params.sendReply(`⚠️ 用户 <code>${resolved.userId}</code> 当前没有配置专属态度规则。`);
          return;
        }
        await params.sendReply(
          `🗑️ 已删除 <b>${escapeHtml(resolved.label ?? removed.label ?? "用户")}</b>（<code>${resolved.userId}</code>）的专属态度规则。`
        );
        return;
      }

      const targetRef = (ruleParsed?.[1] ?? "").trim();
      const ruleBody = rRest || (params.repliedText ?? "").trim();
      if (!targetRef || !ruleBody) {
        await params.sendReply(
          [
            "⚠️ 请提供目标 User ID（或好友名 / <code>me</code>）以及态度规则内容：",
            "• <code>/p rule me 这是你的主人，态度温柔热情、永远偏心夸夸</code>",
            "• <code>/p rule 123456789 对这个人态度高冷敷衍、喜欢唱反调反驳</code>",
            "• <code>/p rule 小美 对她态度傲娇但嘴硬心软</code>",
          ].join("\n")
        );
        return;
      }

      const resolved = resolveUserTargetByRef(params.actorUserId, targetRef);
      if (!resolved.ok) {
        await params.sendReply(resolved.errorHtml);
        return;
      }

      try {
        const saved = personas.upsertRule(resolved.userId, ruleBody, resolved.label);
        const displayLabel = resolved.label ?? saved.item.label ?? "用户";
        await params.sendReply(
          [
            saved.updated
              ? `✅ 已更新 <b>${escapeHtml(displayLabel)}</b>（<code>${resolved.userId}</code>）的专属态度规则：`
              : `✅ 已新增 <b>${escapeHtml(displayLabel)}</b>（<code>${resolved.userId}</code>）的专属态度规则：`,
            "",
            escapeHtml(saved.item.rule),
            "",
            "<i>💡 该规则独立于人格库，会在该用户发言时自动叠加生效；随时可用 <code>/p rule del " +
              `${resolved.userId}</code> 删除。</i>`,
          ].join("\n")
        );
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        await params.sendReply(`⚠️ ${escapeHtml(msg)}`);
      }
      return;
    }

    if (["add", "new", "save", "edit", "录入", "新增", "保存"].includes(sub)) {
      const addMatch = rest.match(/^(\S+)(?:[ \t\r\n]+([\s\S]+))?$/);
      const name = (addMatch?.[1] ?? "").trim();
      const promptBody = (addMatch?.[2] ?? "").trim() || (params.repliedText ?? "").trim();

      if (!name || !promptBody) {
        await params.sendReply(
          [
            "⚠️ 请提供人格名称和人设内容（支持换行写长人设，或回复一条消息直接录入）：",
            "• 单行：<code>/persona add 猫娘 你是一只可爱的猫娘，每句话末尾带喵。</code>",
            "• 换行：<code>/persona add 毒舌闺蜜</code>（换行后写完整人设）",
            "• 回复录入：回复一段长人设文本并发送 <code>/persona add 傲娇大小姐</code>",
          ].join("\n")
        );
        return;
      }

      if (PERSONA_RESERVED_NAMES.has(name.toLowerCase())) {
        await params.sendReply(
          `⚠️ <code>${escapeHtml(name)}</code> 是保留指令名，请换一个更具体的人格名称。`
        );
        return;
      }

      try {
        const res = personas.upsert(name, promptBody, params.actorUserId);
        const quickBtn = params.supportsButtons
          ? new InlineKeyboard().text(`🎭 立即切换到「${res.item.name}」`, `persona_use:${res.item.id}`)
          : undefined;
        await params.sendReply(
          [
            res.updated
              ? `✅ 已更新人格 <b>${escapeHtml(res.item.name)}</b>（当前库中共 ${res.total} / ${res.max} 个）：`
              : `✅ 已录入新人格 <b>${escapeHtml(res.item.name)}</b>（当前库中共 ${res.total} / ${res.max} 个）：`,
            "",
            escapeHtml(truncateText(res.item.prompt, 600)),
            "",
            `💡 发送 <code>/persona ${escapeHtml(res.item.name)}</code>${params.supportsButtons ? " 或点下方按钮" : ""}即可立刻启用。`,
          ].join("\n"),
          quickBtn
        );
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        await params.sendReply(`⚠️ ${escapeHtml(msg)}`);
      }
      return;
    }

    if (["del", "rm", "delete", "remove", "删除"].includes(sub)) {
      if (!rest) {
        await params.sendReply("⚠️ 请指定要删除的人格名称或编号，例如：<code>/persona del 猫娘</code> 或 <code>/persona del 1</code>");
        return;
      }
      const removed = personas.removeByRef(rest);
      if (!removed) {
        await params.sendReply(`⚠️ 未找到名为或编号为 <code>${escapeHtml(rest)}</code> 的人格。`);
        return;
      }
      if (params.getActivePersonaId() === removed.id) {
        params.setActivePersonaId(null);
      }
      if (store.getGlobalPersonaId() === removed.id) {
        store.setGlobalPersona(null);
      }
      await params.sendReply(`🗑️ 已删除人格 <b>${escapeHtml(removed.name)}</b>。`);
      return;
    }

    if (["show", "view", "info", "查看"].includes(sub)) {
      if (!rest) {
        await params.sendReply("⚠️ 请指定要查看的人格名称或编号，例如：<code>/persona show 猫娘</code>");
        return;
      }
      const target = personas.findByRef(rest);
      if (!target) {
        await params.sendReply(`⚠️ 未找到名为或编号为 <code>${escapeHtml(rest)}</code> 的人格。`);
        return;
      }
      const quickBtn = params.supportsButtons
        ? new InlineKeyboard().text(`🎭 切换到「${target.name}」`, `persona_use:${target.id}`)
        : undefined;
      await params.sendReply(
        [
          `🎭 <b>人格详情：${escapeHtml(target.name)}</b>（ID: <code>${escapeHtml(target.id)}</code>）`,
          "",
          escapeHtml(truncateText(target.prompt, 3000)),
        ].join("\n"),
        quickBtn
      );
      return;
    }

    if (["off", "reset", "default", "clear", "默认", "关闭", "恢复默认"].includes(sub)) {
      params.setActivePersonaId(null);
      await params.sendReply(
        `🔄 已恢复当前${params.scopeLabel ?? "会话"}为默认系统提示词（不再使用自定义人格）。`,
        withKeyboard(null)
      );
      return;
    }

    if (["global", "全局"].includes(sub)) {
      if (!rest) {
        const globalId = store.getGlobalPersonaId();
        const globalItem = personas.getById(globalId);
        await params.sendReply(
          globalItem
            ? `🌐 当前全局默认人格：🎭 <b>${escapeHtml(globalItem.name)}</b>\n取消：<code>/persona global off</code>`
            : "🌐 当前未设置全局默认人格（跟随 /system 全局提示词或 .env 默认）。\n设置：<code>/persona global 名字</code>"
        );
        return;
      }
      if (["off", "reset", "default", "默认", "关闭"].includes(rest.toLowerCase())) {
        store.setGlobalPersona(null);
        await params.sendReply("✅ 已取消全局默认人格，恢复跟随默认系统提示词。");
        return;
      }
      const target = personas.findByRef(rest);
      if (!target) {
        await params.sendReply(`⚠️ 未找到名为或编号为 <code>${escapeHtml(rest)}</code> 的人格，请先用 <code>/persona list</code> 查看。`);
        return;
      }
      store.setGlobalPersona(target.id);
      await params.sendReply(
        `🌐 已将全局默认人格切换为：🎭 <b>${escapeHtml(target.name)}</b>\n<i>（未单独设置人格或专属提示词的会话都将默认生效）</i>`
      );
      return;
    }

    // 支持 /persona use <名称/编号> 或直接简写 /persona <名称/编号>
    const targetRef = ["use", "switch", "set", "切换"].includes(sub) ? rest : arg;
    if (!targetRef) {
      await params.sendReply("⚠️ 请提供要切换的人格名称或编号，例如：<code>/persona 猫娘</code>");
      return;
    }

    const target = personas.findByRef(targetRef);
    if (!target) {
      const activeId = params.getActivePersonaId() ?? null;
      await params.sendReply(
        `⚠️ 未找到人格 <code>${escapeHtml(targetRef)}</code>。\n请发 <code>/persona</code> 查看已录入的人格列表，或用 <code>/persona add 名字 设定</code> 录入新人格。`,
        withKeyboard(activeId)
      );
      return;
    }

    params.setActivePersonaId(target.id);
    await params.sendReply(
      [
        `🎭 已将当前${params.scopeLabel ?? "会话"}切换为人格：<b>${escapeHtml(target.name)}</b>`,
        `<i>${escapeHtml(truncateText(target.prompt.replace(/\s+/g, " "), 120))}</i>`,
        "",
        "💡 如希望彻底摆脱旧对话的语气惯性，可顺手发 <code>/reset</code> 清空当前上下文。",
      ].join("\n"),
      withKeyboard(target.id)
    );
  };

  bot.command(["persona", "role", "p"], async (ctx) => {
    if (!isUserAdmin(config, ctx.from?.id)) {
      await ctx.reply("⛔ 仅管理员可管理人格与按人态度规则。");
      return;
    }
    const actorId = ctx.from?.id ?? ctx.chat.id;
    const repliedText = (
      ctx.message?.reply_to_message?.text ??
      ctx.message?.reply_to_message?.caption ??
      ""
    ).trim();
    await handlePersonaSubcommand({
      rawArg: ctx.match?.trim() ?? "",
      actorUserId: actorId,
      isAdmin: true,
      repliedText,
      supportsButtons: true,
      getActivePersonaId: () => store.get(ctx.chat.id).activePersonaId,
      getEffectivePersonaName: () => resolveEffectivePrompt(ctx.chat.id, ctx.from?.id).personaName,
      setActivePersonaId: (personaId) => {
        store.setActivePersona(ctx.chat.id, personaId);
      },
      sendReply: async (htmlText, keyboard) => {
        await ctx.reply(htmlText, {
          parse_mode: "HTML",
          reply_markup: keyboard,
        });
      },
    });
  });

  bot.callbackQuery("persona_home", async (ctx) => {
    if (!isUserAdmin(config, ctx.from?.id)) {
      await ctx.answerCallbackQuery({ text: "⛔ 仅管理员可操作", show_alert: true }).catch(() => undefined);
      return;
    }
    const chatId = ctx.chat?.id;
    if (!chatId) return;
    await ctx.answerCallbackQuery().catch(() => undefined);
    const activeId = store.get(chatId).activePersonaId ?? null;
    const html = renderPersonaOverviewHtml({
      activePersonaId: activeId,
      effectivePersonaName: resolveEffectivePrompt(chatId, ctx.from?.id).personaName,
    });
    await ctx
      .editMessageText(html, {
        parse_mode: "HTML",
        reply_markup: buildPersonaKeyboard(activeId),
      })
      .catch(() => undefined);
  });

  bot.callbackQuery("persona_rule_list", async (ctx) => {
    if (!isUserAdmin(config, ctx.from?.id)) {
      await ctx.answerCallbackQuery({ text: "⛔ 仅管理员可操作", show_alert: true }).catch(() => undefined);
      return;
    }
    const adminId = ctx.from?.id ?? ctx.chat?.id;
    if (!adminId) return;
    await ctx.answerCallbackQuery().catch(() => undefined);
    const kb = new InlineKeyboard()
      .text("🤫 后台好友列表", "persona_biz_list")
      .text("⬅️ 返回人格面板", "persona_home");
    await ctx
      .editMessageText(renderUserRulesHtml(adminId), {
        parse_mode: "HTML",
        reply_markup: kb,
      })
      .catch(() => undefined);
  });

  bot.callbackQuery("persona_biz_list", async (ctx) => {
    if (!isUserAdmin(config, ctx.from?.id)) {
      await ctx.answerCallbackQuery({ text: "⛔ 仅管理员可操作", show_alert: true }).catch(() => undefined);
      return;
    }
    const adminId = ctx.from?.id ?? ctx.chat?.id;
    if (!adminId) return;
    await ctx.answerCallbackQuery().catch(() => undefined);
    const view = buildBizFriendsView(adminId);
    await ctx
      .editMessageText(view.html, {
        parse_mode: "HTML",
        reply_markup: view.keyboard,
      })
      .catch(() => undefined);
  });

  bot.callbackQuery(/^persona_biz_chat:(-?\d+)$/, async (ctx) => {
    if (!isUserAdmin(config, ctx.from?.id)) {
      await ctx.answerCallbackQuery({ text: "⛔ 仅管理员可操作", show_alert: true }).catch(() => undefined);
      return;
    }
    const adminId = ctx.from?.id ?? ctx.chat?.id;
    const peerChatId = Number.parseInt(ctx.match[1], 10);
    if (!adminId || !Number.isSafeInteger(peerChatId)) return;
    await ctx.answerCallbackQuery().catch(() => undefined);
    const view = buildBizFriendPersonaView(adminId, peerChatId);
    await ctx
      .editMessageText(view.html, {
        parse_mode: "HTML",
        reply_markup: view.keyboard,
      })
      .catch(() => undefined);
  });

  bot.callbackQuery(/^persona_biz_set:(-?\d+):(default|p\d+)$/, async (ctx) => {
    if (!isUserAdmin(config, ctx.from?.id)) {
      await ctx.answerCallbackQuery({ text: "⛔ 仅管理员可操作", show_alert: true }).catch(() => undefined);
      return;
    }
    const adminId = ctx.from?.id ?? ctx.chat?.id;
    const peerChatId = Number.parseInt(ctx.match[1], 10);
    const target = ctx.match[2];
    if (!adminId || !Number.isSafeInteger(peerChatId)) return;

    const peerName = getBizPeerDisplayName(store.getBusinessState(adminId, peerChatId));
    if (target === "default") {
      store.setBusinessPersona(adminId, peerChatId, null);
      await ctx.answerCallbackQuery({ text: `🤫 已静默恢复「${peerName}」为默认` }).catch(() => undefined);
      const view = buildBizFriendPersonaView(
        adminId,
        peerChatId,
        `✅ 已静默将好友 <b>${escapeHtml(peerName)}</b> 恢复为默认提示词（对方无任何提示）。`
      );
      await ctx
        .editMessageText(view.html, {
          parse_mode: "HTML",
          reply_markup: view.keyboard,
        })
        .catch(() => undefined);
      return;
    }

    const item = personas.getById(target);
    if (!item) {
      await ctx.answerCallbackQuery({ text: "⚠️ 该人格已被删除", show_alert: true }).catch(() => undefined);
      return;
    }

    store.setBusinessPersona(adminId, peerChatId, item.id);
    await ctx.answerCallbackQuery({ text: `🤫 已静默切换「${peerName}」→ ${item.name}` }).catch(() => undefined);
    const view = buildBizFriendPersonaView(
      adminId,
      peerChatId,
      `✅ 已静默将好友 <b>${escapeHtml(peerName)}</b> 切换为人格：🎭 <b>${escapeHtml(item.name)}</b>（对方无任何提示）。`
    );
    await ctx
      .editMessageText(view.html, {
        parse_mode: "HTML",
        reply_markup: view.keyboard,
      })
      .catch(() => undefined);
  });

  bot.callbackQuery(/^persona_use:(default|p\d+)$/, async (ctx) => {
    if (!isUserAdmin(config, ctx.from?.id)) {
      await ctx.answerCallbackQuery({ text: "⛔ 仅管理员可操作", show_alert: true }).catch(() => undefined);
      return;
    }
    const target = ctx.match[1];
    const chatId = ctx.chat?.id;
    if (!chatId) {
      await ctx.answerCallbackQuery({ text: "无法识别会话" }).catch(() => undefined);
      return;
    }

    if (target === "default") {
      store.setActivePersona(chatId, null);
      await ctx.answerCallbackQuery({ text: "🔄 已恢复默认提示词" }).catch(() => undefined);
      const html = renderPersonaOverviewHtml({
        activePersonaId: null,
        effectivePersonaName: resolveEffectivePrompt(chatId, ctx.from?.id).personaName,
      });
      await ctx
        .editMessageText(html, {
          parse_mode: "HTML",
          reply_markup: buildPersonaKeyboard(null),
        })
        .catch(async (err) => {
          const msg = err instanceof Error ? err.message : String(err);
          if (!msg.includes("message is not modified")) {
            await ctx.reply(html, {
              parse_mode: "HTML",
              reply_markup: buildPersonaKeyboard(null),
            });
          }
        });
      return;
    }

    const item = personas.getById(target);
    if (!item) {
      await ctx.answerCallbackQuery({ text: "⚠️ 该人格已被删除", show_alert: true }).catch(() => undefined);
      return;
    }

    store.setActivePersona(chatId, item.id);
    await ctx.answerCallbackQuery({ text: `🎭 已切换为：${item.name}` }).catch(() => undefined);
    const html = [
      `🎭 <b>已切换当前会话人格：${escapeHtml(item.name)}</b>`,
      `<i>${escapeHtml(truncateText(item.prompt.replace(/\s+/g, " "), 160))}</i>`,
      "",
      "💡 如需彻底摆脱旧对话的语气惯性，可发 <code>/reset</code> 清空上下文。",
    ].join("\n");
    await ctx
      .editMessageText(html, {
        parse_mode: "HTML",
        reply_markup: buildPersonaKeyboard(item.id),
      })
      .catch(async (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes("message is not modified")) {
          await ctx.reply(html, {
            parse_mode: "HTML",
            reply_markup: buildPersonaKeyboard(item.id),
          });
        }
      });
  });

  const buildDnfRegionKeyboard = (activeId?: string): InlineKeyboard => {
    const keyboard = new InlineKeyboard();
    DNF_REGIONS.forEach((region, idx) => {
      const label = activeId === region.id ? `✅ ${region.name}` : region.name;
      keyboard.text(label, `dnf_region:${region.id}`);
      if (idx % 2 === 1) {
        keyboard.row();
      }
    });
    if (DNF_REGIONS.length % 2 === 1) {
      keyboard.row();
    }
    keyboard.text(activeId === "all" ? "✅ 📊 全跨区总览" : "📊 全跨区总览", "dnf_region:all");
    if (activeId) {
      keyboard.text("🔄 刷新", `dnf_region:${activeId}:refresh`);
    }
    return keyboard;
  };

  const formatDnfQuoteHtml = (quote: DnfGoldQuote): string => {
    const lines = [
      `🪙 <b>DNF ${escapeHtml(quote.region.name)} 实时金价</b>（${escapeHtml(quote.region.sampleServer)}）`,
      ...(quote.mergedNote ? [`<i>ℹ️ ${escapeHtml(quote.mergedNote)}</i>`] : []),
      `📍 覆盖大区：${escapeHtml(quote.region.provinces)}`,
      "",
    ];

    if (quote.medianBuyScale) {
      lines.push(
        `💰 <b>买金参考（主流）：</b><code>${formatScale(quote.medianBuyScale)}</code> 万/元（约 <b>${yuanPer100m(quote.medianBuyScale)}</b> / 亿）`
      );
    }
    if (quote.bestBuyScale) {
      lines.push(
        `⚡ <b>买金最高挂单：</b><code>${formatScale(quote.bestBuyScale)}</code> 万/元（约 ${yuanPer100m(quote.bestBuyScale)} / 亿，<i>首单可能为小额引流</i>）`
      );
    }
    if (quote.bestSellScale) {
      lines.push(
        `🤝 <b>卖金最优收货：</b><code>${formatScale(quote.bestSellScale)}</code> 万/元（约 <b>${yuanPer100m(quote.bestSellScale)}</b> / 亿）`
      );
    }
    if (quote.buyScales.length > 0) {
      const topList = quote.buyScales
        .slice(0, 5)
        .map((s) => `<code>1:${s.toFixed(1)}</code>`)
        .join(" · ");
      lines.push(`📋 买金前 ${Math.min(5, quote.buyScales.length)} 挂单：${topList}`);
    }

    lines.push(
      "",
      `🕒 更新：${escapeHtml(formatZonedDateTime(quote.fetchedAt, config.timeZone))} · 来源：<a href="${escapeHtml(quote.sourceUrl)}">UU898 实时挂单</a>`
    );
    return lines.join("\n");
  };

  const formatDnfAllQuotesHtml = (quotes: DnfGoldQuote[]): string => {
    const latestFetchedAt = Math.max(...quotes.map((q) => q.fetchedAt));
    const lines = [
      "🪙 <b>DNF 全跨区实时金价总览</b>（UU898）",
      "<i>买金为主流中位比例｜收货为最优卖金比例（括号内为 1 亿金币折合人民币）</i>",
      "",
    ];
    for (const quote of quotes) {
      const buyRef = quote.medianBuyScale ?? quote.bestBuyScale;
      lines.push(
        `• <b>${escapeHtml(quote.region.name)}</b>：买 <code>${formatScale(buyRef)}</code> (${yuanPer100m(buyRef)}) ｜ 收 <code>${formatScale(quote.bestSellScale)}</code> (${yuanPer100m(quote.bestSellScale)})`
      );
    }
    lines.push(
      "",
      "💡 <i>注：原跨4已合入跨5，原跨8已合入跨6。</i>",
      `🕒 更新：${escapeHtml(formatZonedDateTime(latestFetchedAt, config.timeZone))}`
    );
    return lines.join("\n");
  };

  const fetchDnfQueryView = async (
    rawArg: string,
    options?: { forceRefresh?: boolean; defaultToAll?: boolean }
  ): Promise<{ html: string; activeId?: string }> => {
    const arg = rawArg.trim() || (options?.defaultToAll ? "all" : "");
    if (!arg) {
      return {
        html: [
          "🪙 <b>DNF 实时金价查询（UU898 实时挂单，零 AI 费用）</b>",
          "请点击下方跨区按钮，或直接发送：",
          "• <code>/dnf 跨6</code> / <code>/dnf 北京</code> — 查询指定跨区买金与收货价",
          "• <code>/dnf all</code> — 一次对比全部 7 个跨区金价",
          "",
          "<i>支持：跨1、跨2、跨3A、跨3B、跨5（含原跨4）、跨6（含原跨8）、跨7</i>",
        ].join("\n"),
      };
    }

    if (["all", "全部", "总览", "全跨区", "全区", "汇总"].includes(arg.toLowerCase())) {
      const quotes = await dnfGold.fetchAllRegions(Boolean(options?.forceRefresh));
      return {
        html: formatDnfAllQuotesHtml(quotes),
        activeId: "all",
      };
    }

    const resolved = resolveDnfRegion(arg);
    if (!resolved) {
      return {
        html: [
          `⚠️ 未识别的 DNF 跨区或大区：<code>${escapeHtml(arg)}</code>`,
          "请直接点击下方按钮，或输入：<code>跨1</code>、<code>跨2</code>、<code>跨3A</code>、<code>跨3B</code>、<code>跨5</code>、<code>跨6</code>、<code>跨7</code> 或 <code>all</code>（也支持省份名如 <code>广东</code>、<code>上海</code>、<code>北京</code>）。",
        ].join("\n"),
      };
    }

    const quote = await dnfGold.fetchRegion(resolved.region, {
      forceRefresh: Boolean(options?.forceRefresh),
      mergedNote: resolved.mergedNote,
    });
    return {
      html: formatDnfQuoteHtml(quote),
      activeId: resolved.region.id,
    };
  };

  bot.command(["dnf", "gold"], async (ctx) => {
    const arg = ctx.match?.trim() ?? "";
    if (!arg) {
      const view = await fetchDnfQueryView("");
      await ctx.reply(view.html, {
        parse_mode: "HTML",
        reply_markup: buildDnfRegionKeyboard(),
        link_preview_options: { is_disabled: true },
      });
      return;
    }

    const placeholder = await ctx.reply("🪙 正在拉取 UU898 实时金价...");
    try {
      const view = await fetchDnfQueryView(arg);
      await ctx.api
        .editMessageText(ctx.chat.id, placeholder.message_id, view.html, {
          parse_mode: "HTML",
          reply_markup: buildDnfRegionKeyboard(view.activeId),
          link_preview_options: { is_disabled: true },
        })
        .catch(async () => {
          await ctx.reply(view.html, {
            parse_mode: "HTML",
            reply_markup: buildDnfRegionKeyboard(view.activeId),
            link_preview_options: { is_disabled: true },
          });
        });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      await ctx.api
        .editMessageText(ctx.chat.id, placeholder.message_id, `⚠️ 查询 DNF 金价失败：${msg}`)
        .catch(async () => {
          await ctx.reply(`⚠️ 查询 DNF 金价失败：${msg}`);
        });
    }
  });

  bot.callbackQuery(/^dnf_region:([a-z0-9]+)(?::(refresh))?$/, async (ctx) => {
    const targetId = ctx.match[1];
    const forceRefresh = Boolean(ctx.match[2]);
    await ctx
      .answerCallbackQuery({ text: forceRefresh ? "🔄 正在刷新实时行情..." : "🪙 正在查询金价..." })
      .catch(() => undefined);

    try {
      const view = await fetchDnfQueryView(targetId, { forceRefresh });
      try {
        await ctx.editMessageText(view.html, {
          parse_mode: "HTML",
          reply_markup: buildDnfRegionKeyboard(view.activeId),
          link_preview_options: { is_disabled: true },
        });
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        if (!errMsg.includes("message is not modified")) {
          await ctx.reply(view.html, {
            parse_mode: "HTML",
            reply_markup: buildDnfRegionKeyboard(view.activeId),
            link_preview_options: { is_disabled: true },
          });
        }
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      await ctx.reply(`⚠️ 查询 DNF 金价失败：${msg}`);
    }
  });

  const buildVpsKeyboard = (): InlineKeyboard => {
    const alertCfg = vps.getAlertConfig();
    return new InlineKeyboard()
      .text("🔄 刷新状态", "vps_refresh:fast")
      .text("🌐 含测速刷新", "vps_refresh:net")
      .row()
      .text(alertCfg.enabled ? "🔕 关闭自动告警" : "🔔 开启自动告警", "vps_alert_toggle");
  };

  const formatVpsSnapshotHtml = (snapshot: VpsSnapshot): string => {
    const alertCfg = vps.getAlertConfig();
    const loadStr = snapshot.loadAvg.map((n) => n.toFixed(2)).join(" / ");
    const memSourceNote = snapshot.memory.source === "proc_meminfo" ? "" : "（系统估算）";
    const lines = [
      "🖥️ <b>VPS 实时状态探针</b>",
      "",
      `⚙️ <b>CPU：</b><code>${renderProgressBar(snapshot.cpuUsagePercent)}</code>（${snapshot.cpuCores} 核）`,
      `   负载：<code>${loadStr}</code>（1 / 5 / 15m）`,
      `🧠 <b>内存：</b><code>${renderProgressBar(snapshot.memory.usedPercent)}</code>${memSourceNote}`,
      `   已用 <code>${formatBytes(snapshot.memory.usedBytes)}</code> / <code>${formatBytes(snapshot.memory.totalBytes)}</code>（可用 <code>${formatBytes(snapshot.memory.availableBytes)}</code>）`,
    ];

    if (snapshot.disk) {
      lines.push(
        `💾 <b>磁盘：</b><code>${renderProgressBar(snapshot.disk.usedPercent)}</code>`,
        `   已用 <code>${formatBytes(snapshot.disk.usedBytes)}</code> / <code>${formatBytes(snapshot.disk.totalBytes)}</code>（剩余 <code>${formatBytes(snapshot.disk.availableBytes)}</code>）`
      );
    } else {
      lines.push("💾 <b>磁盘：</b><i>暂不可读取</i>");
    }

    lines.push(
      "",
      "🤖 <b>机器人与运行环境：</b>",
      `• 进程内存：<code>${formatBytes(snapshot.processRssBytes)}</code> RSS（Heap <code>${formatBytes(snapshot.processHeapUsedBytes)}</code>）`,
      `• 运行时长：Bot <code>${escapeHtml(formatDurationZh(snapshot.processUptimeSec))}</code> ｜ 系统 <code>${escapeHtml(formatDurationZh(snapshot.systemUptimeSec))}</code>`,
      `• 数据目录：<code>${formatBytes(snapshot.dataDir.totalBytes)}</code>（${snapshot.dataDir.fileCount} 个文件）`,
      `• 系统版本：<code>${escapeHtml(snapshot.platform)}/${escapeHtml(snapshot.arch)}</code> · Node <code>${escapeHtml(snapshot.nodeVersion)}</code>`
    );

    if (snapshot.network && snapshot.network.length > 0) {
      lines.push("", "🌐 <b>API 连通延迟：</b>");
      for (const probe of snapshot.network) {
        if (probe.ok && probe.latencyMs !== null) {
          const icon = probe.latencyMs < 200 ? "🟢" : probe.latencyMs < 600 ? "🟡" : "🟠";
          lines.push(`• ${escapeHtml(probe.name)}：${icon} <code>${probe.latencyMs} ms</code>`);
        } else {
          lines.push(`• ${escapeHtml(probe.name)}：🔴 <code>${escapeHtml(probe.error ?? "失败")}</code>`);
        }
      }
    }

    lines.push(
      "",
      `🔔 <b>自动告警：</b>${alertCfg.enabled ? `🟢 已开启（磁盘 ≥${alertCfg.diskThresholdPct}% ｜ 内存 ≥${alertCfg.memThresholdPct}%）` : "⚪ 已关闭"}`,
      `<i>调整阈值：<code>/vps alert disk 85</code> / <code>/vps alert mem 90</code> / <code>/vps alert off</code></i>`,
      `🕒 采样时间：${escapeHtml(formatZonedDateTime(snapshot.collectedAt, config.timeZone))}`
    );
    return lines.join("\n");
  };

  bot.command(["vps", "server", "sys"], async (ctx) => {
    if (!isUserAdmin(config, ctx.from?.id)) {
      await ctx.reply("⛔ 仅管理员可查看 VPS 探针状态与告警配置。");
      return;
    }

    const arg = ctx.match?.trim() ?? "";
    if (arg) {
      const parts = arg.split(/\s+/);
      const sub = parts[0].toLowerCase();

      if (["alert", "alarm", "告警", "报警"].includes(sub)) {
        const sub2 = (parts[1] ?? "").toLowerCase();
        const sub3 = parts[2];

        if (!sub2) {
          const cfg = vps.getAlertConfig();
          await ctx.reply(
            [
              `🔔 <b>VPS 自动告警设置：</b>${cfg.enabled ? "🟢 已开启" : "⚪ 已关闭"}`,
              `• 磁盘告警阈值：<b>${cfg.diskThresholdPct}%</b>`,
              `• 内存告警阈值：<b>${cfg.memThresholdPct}%</b>`,
              "",
              "<b>用法：</b>",
              "• <code>/vps alert on</code> / <code>/vps alert off</code>",
              "• <code>/vps alert disk 85</code>（范围 50~99）",
              "• <code>/vps alert mem 90</code>（范围 50~99）",
            ].join("\n"),
            { parse_mode: "HTML" }
          );
          return;
        }

        if (["on", "1", "true", "开", "开启"].includes(sub2)) {
          const cfg = vps.updateAlertConfig({ enabled: true });
          await ctx.reply(
            `🔔 已开启 VPS 自动告警（磁盘 ≥<b>${cfg.diskThresholdPct}%</b> 或 内存 ≥<b>${cfg.memThresholdPct}%</b> 时通知管理员，冷却 6 小时）。`,
            { parse_mode: "HTML" }
          );
          return;
        }

        if (["off", "0", "false", "关", "关闭"].includes(sub2)) {
          vps.updateAlertConfig({ enabled: false });
          await ctx.reply("🔕 已关闭 VPS 自动告警。");
          return;
        }

        if (["disk", "磁盘", "硬盘"].includes(sub2) && sub3) {
          const val = Number.parseInt(sub3.replace(/%$/, ""), 10);
          if (!Number.isSafeInteger(val) || val < 50 || val > 99) {
            await ctx.reply("⚠️ 磁盘告警阈值需在 50 ~ 99 之间，例如：<code>/vps alert disk 85</code>", {
              parse_mode: "HTML",
            });
            return;
          }
          const cfg = vps.updateAlertConfig({ diskThresholdPct: val, enabled: true });
          await ctx.reply(
            `✅ 磁盘告警阈值已设为 <b>${cfg.diskThresholdPct}%</b>（自动告警已开启）。`,
            { parse_mode: "HTML" }
          );
          return;
        }

        if (["mem", "memory", "ram", "内存"].includes(sub2) && sub3) {
          const val = Number.parseInt(sub3.replace(/%$/, ""), 10);
          if (!Number.isSafeInteger(val) || val < 50 || val > 99) {
            await ctx.reply("⚠️ 内存告警阈值需在 50 ~ 99 之间，例如：<code>/vps alert mem 90</code>", {
              parse_mode: "HTML",
            });
            return;
          }
          const cfg = vps.updateAlertConfig({ memThresholdPct: val, enabled: true });
          await ctx.reply(
            `✅ 内存告警阈值已设为 <b>${cfg.memThresholdPct}%</b>（自动告警已开启）。`,
            { parse_mode: "HTML" }
          );
          return;
        }

        await ctx.reply(
          "⚠️ 未识别的告警子命令。\n示例：<code>/vps alert on</code> / <code>/vps alert off</code> / <code>/vps alert disk 85</code> / <code>/vps alert mem 90</code>",
          { parse_mode: "HTML" }
        );
        return;
      }
    }

    const placeholder = await ctx.reply("🖥️ 正在采样 VPS 状态与网络延迟...");
    try {
      const snapshot = await vps.collectSnapshot({ includeNetwork: true });
      const html = formatVpsSnapshotHtml(snapshot);
      await ctx.api
        .editMessageText(ctx.chat.id, placeholder.message_id, html, {
          parse_mode: "HTML",
          reply_markup: buildVpsKeyboard(),
        })
        .catch(async () => {
          await ctx.reply(html, {
            parse_mode: "HTML",
            reply_markup: buildVpsKeyboard(),
          });
        });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      await ctx.api
        .editMessageText(ctx.chat.id, placeholder.message_id, `⚠️ 采集 VPS 状态失败：${msg}`)
        .catch(async () => {
          await ctx.reply(`⚠️ 采集 VPS 状态失败：${msg}`);
        });
    }
  });

  bot.callbackQuery(/^vps_refresh:(fast|net)$/, async (ctx) => {
    if (!isUserAdmin(config, ctx.from?.id)) {
      await ctx.answerCallbackQuery({ text: "⛔ 仅管理员可操作", show_alert: true }).catch(() => undefined);
      return;
    }
    const includeNetwork = ctx.match[1] === "net";
    await ctx
      .answerCallbackQuery({ text: includeNetwork ? "🌐 正在采样并测速..." : "🔄 正在刷新 VPS 状态..." })
      .catch(() => undefined);
    try {
      const snapshot = await vps.collectSnapshot({ includeNetwork });
      const html = formatVpsSnapshotHtml(snapshot);
      await ctx
        .editMessageText(html, {
          parse_mode: "HTML",
          reply_markup: buildVpsKeyboard(),
        })
        .catch(async (err) => {
          const msg = err instanceof Error ? err.message : String(err);
          if (!msg.includes("message is not modified")) {
            await ctx.reply(html, {
              parse_mode: "HTML",
              reply_markup: buildVpsKeyboard(),
            });
          }
        });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      await ctx.reply(`⚠️ 刷新 VPS 状态失败：${msg}`);
    }
  });

  bot.callbackQuery("vps_alert_toggle", async (ctx) => {
    if (!isUserAdmin(config, ctx.from?.id)) {
      await ctx.answerCallbackQuery({ text: "⛔ 仅管理员可操作", show_alert: true }).catch(() => undefined);
      return;
    }
    const next = vps.updateAlertConfig({ enabled: !vps.getAlertConfig().enabled });
    await ctx
      .answerCallbackQuery({ text: next.enabled ? "🔔 已开启自动告警" : "🔕 已关闭自动告警" })
      .catch(() => undefined);
    try {
      const snapshot = await vps.collectSnapshot({ includeNetwork: false });
      const html = formatVpsSnapshotHtml(snapshot);
      await ctx
        .editMessageText(html, {
          parse_mode: "HTML",
          reply_markup: buildVpsKeyboard(),
        })
        .catch(() => undefined);
    } catch {
      // ignore
    }
  });

  const buildNonameLogKeyboard = (mode: "recent" | "users", limit: number): InlineKeyboard => {
    const safeLimit = clampNonameLogLimit(limit);
    if (mode === "users") {
      return new InlineKeyboard()
        .text("🔄 刷新用户榜", "nonamelog:users")
        .text(`📋 最近${DEFAULT_NONAME_LOG_LIMIT}条`, `nonamelog:recent:${DEFAULT_NONAME_LOG_LIMIT}`);
    }
    return new InlineKeyboard()
      .text(`🔄 刷新最近${safeLimit}条`, `nonamelog:recent:${safeLimit}`)
      .text("👥 去重用户榜", "nonamelog:users");
  };

  bot.command("nonamelog", async (ctx) => {
    if (!isUserAdmin(config, ctx.from?.id)) {
      await ctx.reply("⛔ 仅管理员可查看无名杀小程序访问日志。");
      return;
    }

    const arg = ctx.match?.trim() ?? "";
    const lower = arg.toLowerCase();

    let mode: "recent" | "users" = "recent";
    let limit = DEFAULT_NONAME_LOG_LIMIT;

    if (!arg) {
      mode = "recent";
      limit = DEFAULT_NONAME_LOG_LIMIT;
    } else if (["users", "user", "u", "用户", "用户榜"].includes(lower)) {
      mode = "users";
    } else if (/^\d+$/.test(arg)) {
      mode = "recent";
      limit = clampNonameLogLimit(Number.parseInt(arg, 10));
    } else {
      await ctx.reply(
        [
          "⚠️ 无效参数。用法示例：",
          "• <code>/nonamelog</code> — 查看最近 15 条访问日志与统计汇总",
          "• <code>/nonamelog 30</code> — 查看最近 N 条访问日志（范围 1–50）",
          "• <code>/nonamelog users</code> — 按 UID 查看去重用户访问汇总",
        ].join("\n"),
        { parse_mode: "HTML" }
      );
      return;
    }

    const summary = readNonameLogSummary(config.nonameTgLogPath, {
      timeZone: config.timeZone,
    });
    const chunks =
      mode === "users"
        ? formatNonameUsersChunks(summary, { timeZone: config.timeZone })
        : formatNonameRecentChunks(summary, { limit, timeZone: config.timeZone });
    const keyboard = buildNonameLogKeyboard(mode, limit);

    for (let i = 0; i < chunks.length; i += 1) {
      await ctx.reply(chunks[i], {
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
        reply_markup: i === chunks.length - 1 ? keyboard : undefined,
      });
    }
  });

  bot.callbackQuery(/^nonamelog:(recent|users)(?::(\d+))?$/, async (ctx) => {
    if (!isUserAdmin(config, ctx.from?.id)) {
      await ctx.answerCallbackQuery({ text: "⛔ 仅管理员可操作", show_alert: true }).catch(() => undefined);
      return;
    }

    const mode = ctx.match[1] === "users" ? "users" : "recent";
    const limit = clampNonameLogLimit(
      ctx.match[2] ? Number.parseInt(ctx.match[2], 10) : DEFAULT_NONAME_LOG_LIMIT
    );
    await ctx
      .answerCallbackQuery({ text: mode === "users" ? "👥 正在刷新用户汇总..." : "🔄 正在刷新访问日志..." })
      .catch(() => undefined);

    const summary = readNonameLogSummary(config.nonameTgLogPath, {
      timeZone: config.timeZone,
    });
    const chunks =
      mode === "users"
        ? formatNonameUsersChunks(summary, { timeZone: config.timeZone })
        : formatNonameRecentChunks(summary, { limit, timeZone: config.timeZone });
    const keyboard = buildNonameLogKeyboard(mode, limit);

    await ctx
      .editMessageText(chunks[0], {
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
        reply_markup: chunks.length === 1 ? keyboard : undefined,
      })
      .catch(async (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes("message is not modified")) {
          await ctx.reply(chunks[0], {
            parse_mode: "HTML",
            link_preview_options: { is_disabled: true },
            reply_markup: chunks.length === 1 ? keyboard : undefined,
          });
        }
      });

    for (let i = 1; i < chunks.length; i += 1) {
      await ctx.reply(chunks[i], {
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
        reply_markup: i === chunks.length - 1 ? keyboard : undefined,
      });
    }
  });

  const buildWechatIvReply = async (
    rawArg: string,
    repliedText?: string
  ): Promise<{ ok: true; html: string; telegraphUrl: string } | { ok: false; html: string }> => {
    const urls = extractUrls(rawArg, repliedText);
    const wechatUrl = urls.webUrls.find((u) => isWechatArticleUrl(u));
    if (!wechatUrl) {
      return {
        ok: false,
        html: [
          "📖 <b>微信公众号即时预览（Instant View）用法：</b>",
          "• <code>/iv https://mp.weixin.qq.com/s/...</code>",
          "• 或者回复一条包含微信公众号链接的消息并发送 <code>/iv</code>",
          "",
          "<i>全程 0 AI 费用，生成 Telegram 官方 Telegraph 阅读页并自动弹出即时预览卡片。</i>",
        ].join("\n"),
      };
    }

    try {
      const page = await telegraph.createWechatInstantView(wechatUrl);
      const authorSuffix = page.accountName ? `（${escapeHtml(page.accountName)}）` : "";
      const html = [
        "📖 <b>Instant View 即时预览已生成</b>",
        "",
        `<b>${escapeHtml(page.title)}</b>${authorSuffix}`,
        `👉 <a href="${escapeHtml(page.url)}">${escapeHtml(page.url)}</a>`,
        "",
        "<i>点击下方预览卡片的「Instant View / 即时预览」即可在 Telegram 内秒开无广告阅读。</i>",
      ].join("\n");
      return { ok: true, html, telegraphUrl: page.url };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        html: `⚠️ 生成 Instant View 失败：${escapeHtml(msg)}`,
      };
    }
  };

  bot.command(["iv", "instantview"], async (ctx) => {
    const arg = ctx.match?.trim() ?? "";
    const repliedText = (
      ctx.message?.reply_to_message?.text ??
      ctx.message?.reply_to_message?.caption ??
      ""
    ).trim();

    const urls = extractUrls(arg, repliedText);
    if (!urls.webUrls.some((u) => isWechatArticleUrl(u))) {
      const usage = await buildWechatIvReply(arg, repliedText);
      await ctx.reply(usage.html, {
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
      });
      return;
    }

    const placeholder = await ctx.reply("📖 正在抓取公众号并生成 Instant View...");
    const result = await buildWechatIvReply(arg, repliedText);
    const previewOpts = result.ok
      ? { is_disabled: false, url: result.telegraphUrl, show_above_text: false }
      : { is_disabled: true };

    await ctx.api
      .editMessageText(ctx.chat.id, placeholder.message_id, result.html, {
        parse_mode: "HTML",
        link_preview_options: previewOpts,
      })
      .catch(async () => {
        await ctx.reply(result.html, {
          parse_mode: "HTML",
          link_preview_options: previewOpts,
        });
      });
  });

  bot.command(["panel", "console"], async (ctx) => {
    const isAdmin = isUserAdmin(config, ctx.from?.id);
    if (!config.webappUrl) {
      await ctx.reply(
        isAdmin
          ? "⚠️ 尚未配置控制台公网地址。\n请在 <code>.env</code> 中设置 <code>WEBAPP_ENABLED=true</code> 与 <code>WEBAPP_URL=https://你的域名</code> 后重启容器。"
          : "⚠️ 图形面板暂未启用。",
        { parse_mode: "HTML" }
      );
      return;
    }
    const btnText = isAdmin ? "🎛️ 打开管理员图形控制台" : "⚙️ 打开模型与金价面板";
    const promptText = isAdmin
      ? "🎛️ 点击下方按钮滑出管理员控制台："
      : "⚙️ 点击下方按钮打开模型设置与 DNF 金价面板：";
    const kb = new InlineKeyboard().webApp(btnText, config.webappUrl);
    await ctx.reply(promptText, {
      reply_markup: kb,
    });
  });

  bot.command(["sum", "summary"], async (ctx) => {
    const chatId = ctx.chat.id;
    const arg = ctx.match?.trim() ?? "";
    const repliedText = (
      ctx.message?.reply_to_message?.text ??
      ctx.message?.reply_to_message?.caption ??
      ""
    ).trim();
    const urls = extractUrls(arg, repliedText);

    if (urls.allUrls.length === 0) {
      await ctx.reply(
        [
          "🌐 <b>链接总结用法：</b>",
          "• <code>/sum https://example.com/article</code> — 总结网页、GitHub 或 YouTube 链接",
          "• <code>/sum https://... 用三句话讲重点</code> — 按指定要求总结",
          "• 回复一条包含链接的消息并发送 <code>/sum</code>",
          "",
          "💡 平时也可以直接把链接丢给机器人（或在朋友聊天框引用链接 <code>@机器人 总结一下</code>），会自动识别并读取！",
        ].join("\n"),
        { parse_mode: "HTML" }
      );
      return;
    }

    const extraInstruction = arg
      .replace(/https?:\/\/[^\s<>()[\]{}"'，。！？；：、]+/gi, "")
      .trim();
    const promptText = buildLinkSummaryPrompt(urls, extraInstruction);

    await withChatLock(chatId, async () => {
      await ctx.api.sendChatAction(chatId, "typing").catch(() => undefined);
      const placeholderText =
        urls.youtubeUrls.length > 0 && urls.webUrls.length === 0
          ? "🎬 正在解析 YouTube 视频..."
          : "🌐 正在读取链接并总结...";
      const placeholder = await ctx.reply(placeholderText);

      try {
        const state = store.get(chatId);
        const memoryOwnerId = ctx.from?.id ?? chatId;
        const effectiveModel = resolveModelForRole(state.model, isUserAdmin(config, ctx.from?.id));
        const userMemories =
          memoryOwnerId === chatId ? state.memories : store.get(memoryOwnerId).memories;
        const { prompt: resolvedSystemPrompt } = resolveEffectivePrompt(chatId, ctx.from?.id);
        const baseSystemPrompt = buildSystemPromptWithMemories(resolvedSystemPrompt, userMemories);
        const styleAddendum = await resolveStyleAddendum(state.style, memoryOwnerId, effectiveModel);
        const styledPrompt = styleAddendum
          ? `${baseSystemPrompt}\n\n${styleAddendum}`
          : baseSystemPrompt;
        const effectiveSystemPrompt = state.stickerEnabled
          ? `${styledPrompt}\n\n${stickers.buildPromptAddendum("chat")}`
          : styledPrompt;

        let lastEditTime = 0;
        let lastEditedLen = 0;

        const result = await gemini.streamReply({
          model: effectiveModel,
          history: state.history,
          userText: promptText,
          youtubeUrls: urls.youtubeUrls,
          webUrls: urls.webUrls,
          urlContextEnabled: urls.webUrls.length > 0,
          systemPrompt: effectiveSystemPrompt,
          searchEnabled: state.searchEnabled,
          thinkingLevel: state.thinkingLevel,
          onTextDelta: async (accumulated) => {
            const now = Date.now();
            if (
              now - lastEditTime < STREAM_EDIT_INTERVAL_MS ||
              accumulated.length - lastEditedLen < STREAM_MIN_DELTA_CHARS
            ) {
              return;
            }
            lastEditTime = now;
            lastEditedLen = accumulated.length;

            const cleanPreview = stripPendingControlTags(accumulated);
            const preview =
              cleanPreview.length > 3800
                ? `${cleanPreview.slice(0, 3800)}...\n\n⏳ 生成中...`
                : `${cleanPreview} ▌`;

            await ctx.api
              .editMessageText(chatId, placeholder.message_id, preview, {
                link_preview_options: { is_disabled: true },
              })
              .catch(() => undefined);
          },
        });

        const directives = extractReplyDirectives(result.text);
        const bodyText = directives.cleanText || directives.stickerEmoji || result.text;
        const finalMarkdown = `${bodyText}${formatSourcesMarkdown(result.sources)}`;
        await sendFormattedReply(
          ctx,
          finalMarkdown,
          stickers,
          state.stickerEnabled,
          placeholder.message_id
        );

        store.appendTurn(
          chatId,
          `[链接总结] ${urls.allUrls.join(" ")}${extraInstruction ? ` (${extraInstruction})` : ""}`,
          bodyText,
          result.inputTokens,
          result.outputTokens,
          effectiveModel
        );
      } catch (error) {
        const errText = formatGeminiError(error);
        await ctx.api
          .editMessageText(chatId, placeholder.message_id, errText)
          .catch(async () => {
            await ctx.reply(errText);
          });
      }
    });
  });

  bot.command("search", async (ctx) => {
    const arg = ctx.match?.trim().toLowerCase();
    const current = store.get(ctx.chat.id);

    let nextState = !current.searchEnabled;
    if (["on", "1", "true", "开", "开启"].includes(arg)) {
      nextState = true;
    } else if (["off", "0", "false", "关", "关闭"].includes(arg)) {
      nextState = false;
    }

    store.setSearchEnabled(ctx.chat.id, nextState);
    await ctx.reply(
      nextState
        ? "🔎 Google 联网搜索已 <b>开启</b>。回答时效性问题时将自动检索并附带参考来源。"
        : "⚪ Google 联网搜索已 <b>关闭</b>（日常问答关闭更省赠金）。",
      { parse_mode: "HTML" }
    );
  });

  bot.command("sticker", async (ctx) => {
    const arg = ctx.match?.trim().toLowerCase();
    const current = store.get(ctx.chat.id);
    const stats = stickers.getStats();

    if (arg === "status") {
      await ctx.reply(
        [
          `🎭 <b>表情包与动态表情状态：</b>${current.stickerEnabled ? "🟢 已开启" : "⚪ 已关闭"}`,
          `• 已加载贴纸包：${stats.loadedStickerSets.length > 0 ? stats.loadedStickerSets.map((s) => `<code>${escapeHtml(s)}</code>`).join(", ") : "无"}（共 ${stats.stickerCount} 张）`,
          `• 已加载动态表情包：${stats.loadedCustomEmojiSets.length > 0 ? stats.loadedCustomEmojiSets.map((s) => `<code>${escapeHtml(s)}</code>`).join(", ") : "无"}（共 ${stats.customEmojiCount} 个）`,
          "",
          "<b>访客模式直出贴纸触发示例：</b>",
          "• <code>@机器人 /st 开心</code> 或 <code>@机器人 /st 😂</code>",
          "• <code>@机器人 发个无语表情包</code>",
          "• <code>@机器人 😂</code>（纯发 1~2 个 Emoji）",
        ].join("\n"),
        { parse_mode: "HTML" }
      );
      return;
    }

    let nextState = !current.stickerEnabled;
    if (["on", "1", "true", "开", "开启"].includes(arg)) {
      nextState = true;
    } else if (["off", "0", "false", "关", "关闭"].includes(arg)) {
      nextState = false;
    }

    store.setStickerEnabled(ctx.chat.id, nextState);
    await ctx.reply(
      nextState
        ? `🎭 表情包与动态表情已 <b>开启</b>（已加载 ${stats.stickerCount} 张贴纸、${stats.customEmojiCount} 个动态表情）。`
        : "⚪ 表情包与动态表情已 <b>关闭</b>。",
      { parse_mode: "HTML" }
    );
  });

  bot.command("voice", async (ctx) => {
    const arg = ctx.match?.trim().toLowerCase() ?? "";
    const current = store.get(ctx.chat.id);

    if (arg === "status") {
      await ctx.reply(
        [
          `🎙️ <b>语音回复模式：</b>${current.voiceEnabled ? "🟢 已开启" : "⚪ 已关闭"}`,
          `• 离线 TTS 引擎：${tts.isEnabled() ? "🟢 已连接（maid-k2-3481 中/日/英）" : "⚪ 未配置 TTS_API_URL"}`,
          "• 开启后每次文字回复和定时提醒都会自动附发一条女仆音色语音条。",
          "• 也可随时发送 <code>/say 文本</code>（或回复消息发 <code>/say</code>）单次朗读。",
        ].join("\n"),
        { parse_mode: "HTML" }
      );
      return;
    }

    if (!tts.isEnabled()) {
      await ctx.reply("⚠️ 当前服务器尚未配置 <code>TTS_API_URL</code>，离线语音服务未启用。", {
        parse_mode: "HTML",
      });
      return;
    }

    let nextState = !current.voiceEnabled;
    if (["on", "1", "true", "开", "开启"].includes(arg)) {
      nextState = true;
    } else if (["off", "0", "false", "关", "关闭"].includes(arg)) {
      nextState = false;
    }

    store.setVoiceEnabled(ctx.chat.id, nextState);
    await ctx.reply(
      nextState
        ? "🎙️ 女仆语音回复已 <b>开启</b>：接下来文字回复和定时提醒都会自动附带中/日/英语音条（<code>/voice off</code> 可关闭）。"
        : "⚪ 语音回复已 <b>关闭</b>（仍可随时用 <code>/say 文本</code> 手动朗读）。",
      { parse_mode: "HTML" }
    );
  });

  const handleSayCommand = async (ctx: Context) => {
    if (!ctx.chat) return;
    if (!tts.isEnabled()) {
      await ctx.reply("⚠️ 当前服务器尚未配置 <code>TTS_API_URL</code>，离线语音服务未启用。", {
        parse_mode: "HTML",
      });
      return;
    }

    const rawArg = typeof ctx.match === "string" ? ctx.match.trim() : "";
    const parsed = parseSayCommandArgs(rawArg);
    const replyMsg = ctx.message?.reply_to_message;
    const replyText =
      (replyMsg && "text" in replyMsg && typeof replyMsg.text === "string" ? replyMsg.text : "") ||
      (replyMsg && "caption" in replyMsg && typeof replyMsg.caption === "string"
        ? replyMsg.caption
        : "");

    let targetText = parsed.text;
    let lang = parsed.lang;
    let speed = parsed.speed;

    // 允许“回复某条消息 + /say”或“回复消息 + /say ja”直接朗读被回复内容
    if (!targetText && replyText.trim()) {
      targetText = replyText.trim();
    } else if (/^(zh|cn|en|ja|jp)$/i.test(rawArg) && replyText.trim()) {
      const code = rawArg.toLowerCase();
      lang = code === "zh" || code === "cn" ? "zh" : code === "en" ? "en" : "ja";
      targetText = replyText.trim();
    }

    if (!targetText) {
      await ctx.reply(
        [
          "🎙️ <b>女仆音色语音合成（中/日/英）</b>",
          "",
          "<b>用法：</b>",
          "• <code>/say 主人欢迎回来，今天想聊点什么呢？</code>",
          "• <code>/say ja おかえりなさい、ご主人さま！</code>",
          "• <code>/say en 1.1x Welcome back!</code>",
          "• 回复任意一条消息发送 <code>/say</code> 直接朗读该消息",
        ].join("\n"),
        { parse_mode: "HTML" }
      );
      return;
    }

    await ctx.replyWithChatAction("record_voice").catch(() => undefined);
    try {
      const result = await tts.synthesizeOgg(targetText, { lang, speed, maxChars: 420 });
      await ctx.replyWithVoice(new InputFile(result.buffer, "maid-voice.ogg"), {
        duration: result.durationSec,
      });
    } catch (err) {
      await ctx.reply(`❌ 语音合成失败：${escapeHtml(err instanceof Error ? err.message : String(err))}`, {
        parse_mode: "HTML",
      });
    }
  };

  bot.command("say", handleSayCommand);
  bot.command("tts", handleSayCommand);

  const extractReplyLinkText = (replyMsg: unknown): string => {
    if (!replyMsg || typeof replyMsg !== "object") return "";
    const msgObj = replyMsg as Record<string, unknown>;
    const parts: string[] = [];
    if (typeof msgObj.text === "string" && msgObj.text.trim()) {
      parts.push(msgObj.text);
    }
    if (typeof msgObj.caption === "string" && msgObj.caption.trim()) {
      parts.push(msgObj.caption);
    }
    const entityLists = [
      ...(Array.isArray(msgObj.entities) ? msgObj.entities : []),
      ...(Array.isArray(msgObj.caption_entities) ? msgObj.caption_entities : []),
    ];
    for (const ent of entityLists) {
      if (
        ent &&
        typeof ent === "object" &&
        (ent as Record<string, unknown>).type === "text_link" &&
        typeof (ent as Record<string, unknown>).url === "string"
      ) {
        parts.push((ent as Record<string, unknown>).url as string);
      }
    }
    return parts.join(" ");
  };

  const buildDownloadedMediaCaption = (downloaded: DownloadedMedia): string => {
    const isAudio = downloaded.mode === "audio";
    const safeTitle =
      downloaded.title.length > 160 ? `${downloaded.title.slice(0, 160)}…` : downloaded.title;
    const metaParts: string[] = [];
    if (downloaded.uploader) {
      metaParts.push(`👤 ${escapeHtml(downloaded.uploader.slice(0, 60))}`);
    }
    if (downloaded.durationSec) {
      metaParts.push(`⏱ ${escapeHtml(formatDurationZh(downloaded.durationSec))}`);
    }
    metaParts.push(`📦 ${escapeHtml(formatBytes(downloaded.sizeBytes))}`);

    return [
      `${isAudio ? "🎵" : "🎬"} <b>${escapeHtml(safeTitle)}</b>`,
      metaParts.join(" · "),
      `<a href="${escapeHtml(downloaded.webpageUrl)}">原链接</a>`,
    ]
      .join("\n")
      .slice(0, 1000);
  };

  const handleDownloadCommand = async (ctx: Context) => {
    if (!ctx.chat) return;
    const rawArg = typeof ctx.match === "string" ? ctx.match.trim() : "";
    const replyLinkText = extractReplyLinkText(ctx.message?.reply_to_message);

    const parsed = parseDownloadCommandArgs(rawArg, replyLinkText);
    if (!parsed.url) {
      if (parsed.invalidReason) {
        await ctx.reply(`⛔ ${escapeHtml(parsed.invalidReason)}`, { parse_mode: "HTML" });
        return;
      }
      await ctx.reply(
        [
          "🎬 <b>视频搬运 / 音频提取（yt-dlp）</b>",
          "",
          "<b>用法：</b>",
          "• <code>/dl https://x.com/...</code> — 搬运无水印视频（优先 iPhone 兼容 H.264 MP4）",
          "• <code>/dl audio https://...</code> — 提取纯音频 MP3（也可写 <code>mp3</code> / <code>音频</code>）",
          "• 回复任意一条含链接的消息发送 <code>/dl</code> 或 <code>/dl audio</code>",
          "",
          "<i>支持 X (Twitter)、B站 (含 b23.tv)、Reddit、YouTube 等站点；单文件限制 ≤48 MB。</i>",
        ].join("\n"),
        { parse_mode: "HTML" }
      );
      return;
    }

    const isAudio = parsed.mode === "audio";
    const statusMsg = await ctx.reply(
      isAudio ? "⏳ 正在解析并提取音频，请稍候…" : "⏳ 正在解析并下载视频，请稍候…",
      {
        reply_parameters: ctx.message?.message_id
          ? { message_id: ctx.message.message_id }
          : undefined,
      }
    );

    const actionType = isAudio ? "upload_voice" : "upload_video";
    await ctx.replyWithChatAction(actionType).catch(() => undefined);

    let downloaded: DownloadedMedia | null = null;
    try {
      downloaded = await mediaDownloader.download(parsed.url, { mode: parsed.mode });
      await ctx.replyWithChatAction(actionType).catch(() => undefined);

      const caption = buildDownloadedMediaCaption(downloaded);
      const thumbnail = downloaded.thumbnailPath
        ? new InputFile(downloaded.thumbnailPath, "thumb.jpg")
        : undefined;

      if (isAudio) {
        await ctx.replyWithAudio(new InputFile(downloaded.filePath, downloaded.filename), {
          caption,
          parse_mode: "HTML",
          title: downloaded.title.slice(0, 100),
          performer: downloaded.uploader?.slice(0, 80),
          duration: downloaded.durationSec,
          thumbnail,
        });
      } else {
        await ctx.replyWithVideo(new InputFile(downloaded.filePath, downloaded.filename), {
          caption,
          parse_mode: "HTML",
          width: downloaded.width,
          height: downloaded.height,
          duration: downloaded.durationSec,
          supports_streaming: true,
          thumbnail,
        });
      }

      await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => undefined);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      await ctx.api
        .editMessageText(
          ctx.chat.id,
          statusMsg.message_id,
          `❌ ${isAudio ? "音频提取" : "视频搬运"}失败：${escapeHtml(reason)}`,
          { parse_mode: "HTML" }
        )
        .catch(async () => {
          await ctx.reply(`❌ ${isAudio ? "音频提取" : "视频搬运"}失败：${escapeHtml(reason)}`, {
            parse_mode: "HTML",
          });
        });
    } finally {
      if (downloaded) {
        await downloaded.cleanup().catch(() => undefined);
      }
    }
  };

  bot.command(["dl", "download"], handleDownloadCommand);

  bot.command("system", async (ctx) => {
    if (!isUserAdmin(config, ctx.from?.id)) {
      await ctx.reply("⛔ 仅管理员可使用 /system 管理系统提示词。");
      return;
    }

    const arg = ctx.match?.trim() ?? "";
    if (!arg) {
      const globalPrompt = store.getGlobalSystemPrompt();
      const globalPersona = personas.getById(store.getGlobalPersonaId());
      const resolved = resolveEffectivePrompt(ctx.chat.id, ctx.from?.id);
      const customCount = store.listCustomSystemPrompts().length;
      const lines = [
        `🌐 <b>全局系统提示词</b>（${globalPersona ? `全局人格：${escapeHtml(globalPersona.name)}` : globalPrompt ? "动态全局" : ".env 默认"}）：`,
        escapeHtml(truncateText(globalPersona?.prompt ?? globalPrompt ?? config.defaultSystemPrompt, 800)),
        "",
        `🧠 <b>当前会话生效提示词</b>（来源：${formatSystemPromptSource(resolved.source)}${resolved.personaName ? ` · 人格「${escapeHtml(resolved.personaName)}」` : ""}）：`,
        escapeHtml(truncateText(resolved.prompt, 800)),
        ...(customCount > 0
          ? ["", `📌 当前共有 <b>${customCount}</b> 个用户/群聊专属覆盖（发送 <code>/system list</code> 查看）`]
          : []),
        "",
        "<b>管理员用法：</b>",
        "• <code>/system global 提示词</code> — 设置全局系统提示词",
        "• <code>/system global reset</code> — 恢复全局为 .env 默认",
        "• <code>/system user 用户ID 提示词</code> — 控制指定用户/群聊提示词",
        "• <code>/system user 用户ID reset</code> — 清除指定用户专属（跟随全局）",
        "• <code>/system user 用户ID</code> — 查看指定用户当前提示词",
        "• <code>/system list</code> — 查看全局及全部专属列表",
        "• <code>/system resetall</code> — 清空所有专属，全体跟随全局",
        "• <code>/system 提示词</code> / <code>/system reset</code> — 设置或重置当前会话",
      ];
      await ctx.reply(lines.join("\n"), { parse_mode: "HTML" });
      return;
    }

    const parsed = arg.match(/^(\S+)(?:\s+([\s\S]+))?$/);
    const sub = (parsed?.[1] ?? "").toLowerCase();
    const rest = (parsed?.[2] ?? "").trim();

    if (sub === "global") {
      if (!rest) {
        const globalPrompt = store.getGlobalSystemPrompt();
        await ctx.reply(
          `🌐 <b>当前全局系统提示词</b>（${globalPrompt ? "动态全局" : ".env 默认"}）：\n` +
            `${escapeHtml(truncateText(globalPrompt ?? config.defaultSystemPrompt, 2000))}\n\n` +
            `修改：<code>/system global 你的全局提示词</code>\n` +
            `恢复默认：<code>/system global reset</code>`,
          { parse_mode: "HTML" }
        );
        return;
      }

      if (rest.toLowerCase() === "reset") {
        store.setGlobalSystemPrompt(null);
        await ctx.reply(
          `✅ 全局系统提示词已恢复为 .env 默认配置：\n${escapeHtml(truncateText(config.defaultSystemPrompt, 1500))}`,
          { parse_mode: "HTML" }
        );
        return;
      }

      store.setGlobalSystemPrompt(rest);
      const customCount = store.listCustomSystemPrompts().length;
      const overrideHint =
        customCount > 0
          ? `\n\n💡 当前仍有 <b>${customCount}</b> 个用户/群聊专属提示词优先级高于全局，如需全体统一覆盖可执行 <code>/system resetall</code>。`
          : "";
      await ctx.reply(
        `✅ 全局系统提示词已更新为：\n${escapeHtml(truncateText(rest, 2000))}${overrideHint}`,
        { parse_mode: "HTML" }
      );
      return;
    }

    if (sub === "user") {
      const targetMatch = rest.match(/^(-?\d+)(?:\s+([\s\S]+))?$/);
      const targetId = targetMatch ? Number.parseInt(targetMatch[1], 10) : Number.NaN;
      const targetArg = (targetMatch?.[2] ?? "").trim();

      if (!targetMatch || !Number.isSafeInteger(targetId) || targetId === 0) {
        await ctx.reply(
          "⚠️ 请提供有效的 Telegram User ID（或群聊 Chat ID）：\n" +
            "• 查看：<code>/system user 123456789</code>\n" +
            "• 设置：<code>/system user 123456789 你是一位资深架构师</code>\n" +
            "• 重置：<code>/system user 123456789 reset</code>",
          { parse_mode: "HTML" }
        );
        return;
      }

      if (!targetArg) {
        const targetState = store.get(targetId);
        const resolved = resolveEffectivePrompt(
          targetId,
          targetId > 0 ? targetId : undefined
        );
        const label = targetId > 0 ? "用户" : "群聊";
        await ctx.reply(
          [
            `👤 <b>${label} <code>${targetId}</code> 的系统提示词状态</b>`,
            `• 专属设置：${targetState.systemPrompt ? "已设置" : "未设置（跟随全局）"}`,
            `• 当前生效（${formatSystemPromptSource(resolved.source)}）：`,
            escapeHtml(truncateText(resolved.prompt, 2000)),
          ].join("\n"),
          { parse_mode: "HTML" }
        );
        return;
      }

      if (targetArg.toLowerCase() === "reset") {
        store.setSystemPrompt(targetId, null);
        await ctx.reply(
          `✅ 已清除 <code>${targetId}</code> 的专属系统提示词，现已恢复跟随全局设置。`,
          { parse_mode: "HTML" }
        );
        return;
      }

      store.setSystemPrompt(targetId, targetArg);
      await ctx.reply(
        `✅ 已更新 <code>${targetId}</code> 的专属系统提示词：\n${escapeHtml(truncateText(targetArg, 2000))}`,
        { parse_mode: "HTML" }
      );
      return;
    }

    if (sub === "list" && !rest) {
      const globalPrompt = store.getGlobalSystemPrompt();
      const customEntries = store.listCustomSystemPrompts();
      const customIdSet = new Set(customEntries.map((item) => item.chatId));
      const knownUsers = Array.from(new Set([...config.adminUserIds, ...config.allowedUserIds]));
      const followingGlobalUsers = knownUsers.filter((id) => !customIdSet.has(id));

      const lines = [
        `🌐 <b>全局系统提示词</b>（${globalPrompt ? "动态全局" : ".env 默认"}）：`,
        escapeHtml(truncateText(globalPrompt ?? config.defaultSystemPrompt, 600)),
        "",
        `📌 <b>专属系统提示词列表（${customEntries.length}）：</b>`,
      ];

      if (customEntries.length === 0) {
        lines.push("• （无，所有用户与会话均跟随全局设置）");
      } else {
        for (const entry of customEntries) {
          const kind = entry.chatId > 0 ? "用户" : "群聊";
          const preview = entry.systemPrompt.replace(/\s+/g, " ").trim();
          lines.push(
            `• ${kind} <code>${entry.chatId}</code>：${escapeHtml(truncateText(preview, 140))}`
          );
        }
      }

      if (followingGlobalUsers.length > 0) {
        lines.push(
          "",
          `👥 <b>当前跟随全局的白名单用户：</b>${followingGlobalUsers.map((id) => `<code>${id}</code>`).join(", ")}`
        );
      }

      await ctx.reply(truncateText(lines.join("\n"), 3900), { parse_mode: "HTML" });
      return;
    }

    if (sub === "resetall" && !rest) {
      const cleared = store.clearAllCustomSystemPrompts();
      await ctx.reply(
        `✅ 已清空 ${cleared} 个专属系统提示词，目前所有用户与会话均统一跟随全局系统提示词。`
      );
      return;
    }

    if (sub === "reset" && !rest) {
      store.setSystemPrompt(ctx.chat.id, null);
      await ctx.reply("✅ 已清除当前会话的专属系统提示词，现已恢复跟随全局设置。");
      return;
    }

    store.setSystemPrompt(ctx.chat.id, arg);
    await ctx.reply(
      `✅ 当前会话系统提示词已更新为：\n${escapeHtml(truncateText(arg, 2000))}`,
      { parse_mode: "HTML" }
    );
  });

  bot.command("usage", async (ctx) => {
    const arg = ctx.match?.trim().toLowerCase() ?? "";

    if (arg === "all") {
      if (!isUserAdmin(config, ctx.from?.id)) {
        await ctx.reply("⛔ 仅管理员可使用 <code>/usage all</code> 查看全局用量账单。", {
          parse_mode: "HTML",
        });
        return;
      }

      const allStates = store.listAllChatStates();
      const rows = allStates
        .map((s) => {
          const cost = estimateUsageCost(s.usage, s.model);
          const totalTokens = s.usage.totalInputTokens + s.usage.totalOutputTokens;
          return {
            state: s,
            totalTokens,
            costUsd: cost.totalCostUsd,
          };
        })
        .filter((r) => r.state.usage.requestCount > 0 || r.totalTokens > 0)
        .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens);

      const grandRequests = rows.reduce((sum, r) => sum + r.state.usage.requestCount, 0);
      const grandInput = rows.reduce((sum, r) => sum + r.state.usage.totalInputTokens, 0);
      const grandOutput = rows.reduce((sum, r) => sum + r.state.usage.totalOutputTokens, 0);
      const grandTokens = grandInput + grandOutput;
      const grandCost = rows.reduce((sum, r) => sum + r.costUsd, 0);

      const lines = [
        "💰 <b>全局用量账单汇总（仅管理员）</b>",
        "",
        `• 活跃会话/用户：<b>${rows.length}</b> 个`,
        `• 全局累计请求：<b>${grandRequests.toLocaleString()}</b> 次`,
        `• 全局输入 Token：<code>${grandInput.toLocaleString()}</code>`,
        `• 全局输出 Token：<code>${grandOutput.toLocaleString()}</code>`,
        `• 全局总 Token：<code>${grandTokens.toLocaleString()}</code>`,
        `• 估算总费用：<b>${formatUsd(grandCost)}</b>`,
        "",
        "<b>各用户/群聊消耗排行：</b>",
      ];

      if (rows.length === 0) {
        lines.push("• （暂无任何调用记录）");
      } else {
        for (const row of rows.slice(0, 20)) {
          const kind = row.state.chatId > 0 ? "用户" : "群聊";
          lines.push(
            `• ${kind} <code>${row.state.chatId}</code>：${row.state.usage.requestCount} 次 · ` +
              `<code>${row.totalTokens.toLocaleString()}</code> tok · <b>${formatUsd(row.costUsd)}</b> ` +
              `（<code>${escapeHtml(row.state.model)}</code>）`
          );
        }
        if (rows.length > 20) {
          lines.push(`• … 其余 ${rows.length - 20} 个会话已省略`);
        }
      }

      lines.push(
        "",
        "💡 提示：美元估算按官方公开单价计算（不含 Google 搜索附加费与免费层抵扣），精确余额请以 AI Studio / Cloud Billing 后台为准。"
      );

      await ctx.reply(truncateText(lines.join("\n"), 3900), { parse_mode: "HTML" });
      return;
    }

    const state = store.get(ctx.chat.id);
    const memoryOwnerId = ctx.from?.id ?? ctx.chat.id;
    const effectiveModel = resolveModelForRole(state.model, isUserAdmin(config, ctx.from?.id));
    const memoryCount = store.get(memoryOwnerId).memories.length;
    const turns = Math.floor(state.history.length / 2);
    const totalTokens = state.usage.totalInputTokens + state.usage.totalOutputTokens;
    const cost = estimateUsageCost(state.usage, effectiveModel);

    const lines = [
      "📊 <b>当前会话状态与用量统计</b>",
      "",
      `• 当前模型：<code>${escapeHtml(effectiveModel)}</code>`,
      `• 思考深度：${escapeHtml(formatThinkingLevel(state.thinkingLevel))}`,
      `• 联网搜索：${state.searchEnabled ? "🟢 开启" : "⚪ 关闭"}`,
      `• 表情功能：${state.stickerEnabled ? "🟢 开启" : "⚪ 关闭"}`,
      `• 语音回复：${state.voiceEnabled ? "🎙️ 开启" : "⚪ 关闭"}`,
      `• 长期记忆：${memoryCount} / ${config.maxMemories} 条（/memory）`,
      `• 记忆轮数：${turns} / ${config.maxHistoryTurns} 轮`,
      `• 累计请求：${state.usage.requestCount} 次`,
      `• 累计输入 Token：<code>${state.usage.totalInputTokens.toLocaleString()}</code>`,
      `• 累计输出 Token：<code>${state.usage.totalOutputTokens.toLocaleString()}</code>`,
      `• 累计总 Token：<code>${totalTokens.toLocaleString()}</code>`,
      `• 估算累计费用：<b>${formatUsd(cost.totalCostUsd)}</b>`,
    ];

    if (cost.byModel.length > 0) {
      lines.push("", "<b>分模型消耗明细：</b>");
      for (const item of cost.byModel.slice(0, 5)) {
        const modelTokens = item.stats.inputTokens + item.stats.outputTokens;
        lines.push(
          `• <code>${escapeHtml(item.model)}</code>：${item.stats.requestCount} 次 · ` +
            `<code>${modelTokens.toLocaleString()}</code> tok · <b>${formatUsd(item.costUsd)}</b>`
        );
      }
      if (cost.unattributedCostUsd > 0) {
        lines.push(`• 历史未分模型记录：约 <b>${formatUsd(cost.unattributedCostUsd)}</b>`);
      }
    }

    lines.push(
      "",
      isUserAdmin(config, ctx.from?.id)
        ? "💡 提示：赠金实时余额请以官方 Billing 后台为准；管理员可发 <code>/usage all</code> 查看全部用户账单，长对话后及时 /reset、闲聊开 <code>/think low</code> 可明显省钱。"
        : "💡 提示：赠金实时余额请以官方 Billing 后台为准；长对话后及时 /reset、日常闲聊开 <code>/think low</code> 可明显省 Token。"
    );

    await ctx.reply(lines.join("\n"), { parse_mode: "HTML" });
  });

  bot.command("model", async (ctx) => {
    const isAdmin = isUserAdmin(config, ctx.from?.id);
    const manualModelRaw = ctx.match?.trim();
    if (manualModelRaw) {
      const manualModel = resolveManualModelAlias(manualModelRaw);
      if (!/^[a-zA-Z0-9._-]+$/.test(manualModel)) {
        await ctx.reply("⚠️ 模型名称格式不正确，例如：`/model gemini-helium` 或 `/model 氦`");
        return;
      }
      if (!isAdmin && !isModelAllowedForNonAdmin(manualModel)) {
        await ctx.reply(
          `⛔ 仅管理员可使用高级模型（<code>${escapeHtml(manualModel)}</code>）。\n` +
            `普通用户最高仅限使用 <code>${NON_ADMIN_MAX_MODEL}</code>（氦）及以下 Hydrogen / Flash 模型。`,
          { parse_mode: "HTML" }
        );
        return;
      }
      store.setModel(ctx.chat.id, manualModel);
      await ctx.reply(`✅ 已切换模型为：<code>${escapeHtml(manualModel)}</code>`, {
        parse_mode: "HTML",
      });
      return;
    }

    const state = store.get(ctx.chat.id);
    const effectiveModel = resolveModelForRole(state.model, isAdmin);
    const allModels = await gemini.listAvailableModels();
    const visibleModels = isAdmin
      ? allModels
      : (() => {
          const filtered = allModels.filter(isModelAllowedForNonAdmin);
          return filtered.length > 0 ? filtered : FALLBACK_MODELS.filter(isModelAllowedForNonAdmin);
        })();
    const keyboard = new InlineKeyboard();

    visibleModels.forEach((modelId, idx) => {
      const label = modelId === effectiveModel ? `✅ ${modelId}` : modelId;
      keyboard.text(label, `set_model:${modelId}`);
      if (idx % 2 === 1) {
        keyboard.row();
      }
    });

    const limitHint = isAdmin
      ? ""
      : `\n<i>注：普通用户最高可使用 <code>${NON_ADMIN_MAX_MODEL}</code>（氦），高阶模型仅限管理员。</i>`;
    await ctx.reply(
      `🎛️ 当前模型：<code>${escapeHtml(effectiveModel)}</code>\n` +
        `点击下方按钮一键切换，或手动输入 <code>/model 模型ID</code>：${limitHint}`,
      {
        parse_mode: "HTML",
        reply_markup: keyboard,
      }
    );
  });

  bot.callbackQuery(/^set_model:(.+)$/, async (ctx) => {
    const nextModel = ctx.match[1];
    const chatId = ctx.chat?.id;
    if (!chatId) {
      await ctx.answerCallbackQuery({ text: "无法识别会话" });
      return;
    }
    if (!isUserAdmin(config, ctx.from?.id) && !isModelAllowedForNonAdmin(nextModel)) {
      await ctx.answerCallbackQuery({
        text: `⛔ 仅管理员可使用高级模型（最高仅限 ${NON_ADMIN_MAX_MODEL}）`,
        show_alert: true,
      });
      return;
    }

    store.setModel(chatId, nextModel);
    await ctx.answerCallbackQuery({ text: `已切换为 ${nextModel}` });

    try {
      await ctx.editMessageText(
        `✅ 已切换当前会话模型为：<code>${escapeHtml(nextModel)}</code>`,
        { parse_mode: "HTML" }
      );
    } catch {
      await ctx.reply(`✅ 已切换当前会话模型为：<code>${escapeHtml(nextModel)}</code>`, {
        parse_mode: "HTML",
      });
    }
  });

  bot.callbackQuery("inline_busy", async (ctx) => {
    await ctx.answerCallbackQuery({ text: "⏳ Gemini 正在生成回答，请稍候..." });
  });

  // 内联模式（类似 Mira Bot）：在任意私聊/群聊输入框打 "@机器人 问题" 即可召唤
  bot.on("inline_query", async (ctx) => {
    const query = ctx.inlineQuery.query.trim();
    if (!query) {
      await ctx.answerInlineQuery([], { cache_time: 0 });
      return;
    }

    const userId = ctx.from.id;
    const state = store.get(userId);
    const effectiveModel = resolveModelForRole(state.model, isUserAdmin(config, userId));
    const pendingKeyboard = new InlineKeyboard().text("⏳ Gemini 思考中...", "inline_busy");
    const placeholderHtml = `<b>💬 ${escapeHtml(query)}</b>\n\n⏳ Gemini（<code>${escapeHtml(effectiveModel)}</code>）思考中...`;

    await ctx.answerInlineQuery(
      [
        {
          type: "article",
          id: "ask_default",
          title: `🤖 问 Gemini（${effectiveModel}）`,
          description: query,
          input_message_content: {
            message_text: placeholderHtml,
            parse_mode: "HTML",
          },
          reply_markup: pendingKeyboard,
        },
        {
          type: "article",
          id: "ask_search",
          title: `🔎 联网问 Gemini（${effectiveModel}）`,
          description: `使用 Google 搜索回答：${query}`,
          input_message_content: {
            message_text: `<b>💬 ${escapeHtml(query)}</b>\n\n🔎 Gemini 正在联网检索...`,
            parse_mode: "HTML",
          },
          reply_markup: pendingKeyboard,
        },
      ],
      { cache_time: 0, is_personal: true }
    );
  });

  // 用户点选内联卡片后触发，真正调用 Gemini 并流式刷新到聊天框里
  bot.on("chosen_inline_result", async (ctx) => {
    const chosen = ctx.chosenInlineResult;
    const inlineMessageId = chosen.inline_message_id;
    const query = chosen.query.trim();
    if (!query) return;

    if (!inlineMessageId) {
      console.warn(
        "⚠️ 收到 chosen_inline_result 但缺少 inline_message_id：请在 @BotFather 开启 /setinlinefeedback -> 100%"
      );
      return;
    }

    const userId = chosen.from.id;
    const state = store.get(userId);
    const effectiveModel = resolveModelForRole(state.model, isUserAdmin(config, userId));
    const { prompt: resolvedSystemPrompt } = resolveEffectivePrompt(userId, userId);
    const baseSystemPrompt = appendSpeakerIdentity(
      buildSystemPromptWithMemories(resolvedSystemPrompt, state.memories),
      {
        userId,
        displayName: formatBusinessSenderName(chosen.from, userId),
        roleLabel: isUserAdmin(config, userId) ? "主人（管理员）" : "用户",
      }
    );
    const styleAddendum = await resolveStyleAddendum(state.style, userId, effectiveModel);
    const styledPrompt = styleAddendum
      ? `${baseSystemPrompt}\n\n${styleAddendum}`
      : baseSystemPrompt;
    const effectiveSystemPrompt = state.stickerEnabled
      ? `${styledPrompt}\n\n${stickers.buildPromptAddendum("guest")}`
      : styledPrompt;
    const searchEnabled = chosen.result_id === "ask_search" ? true : state.searchEnabled;
    const pendingKeyboard = new InlineKeyboard().text("⏳ Gemini 正在生成...", "inline_busy");
    const urls = extractUrls(query);
    const effectiveQuery =
      urls.allUrls.length > 0 && isBareUrlText(query) ? buildLinkSummaryPrompt(urls) : query;

    let lastEditTime = 0;
    let lastEditedLen = 0;

    try {
      const result = await gemini.streamReply({
        model: effectiveModel,
        history: [],
        userText: effectiveQuery,
        youtubeUrls: urls.youtubeUrls,
        webUrls: urls.webUrls,
        urlContextEnabled: urls.webUrls.length > 0,
        systemPrompt: effectiveSystemPrompt,
        searchEnabled,
        thinkingLevel: state.thinkingLevel,
        onTextDelta: async (accumulated) => {
          const now = Date.now();
          if (
            now - lastEditTime < STREAM_EDIT_INTERVAL_MS ||
            accumulated.length - lastEditedLen < STREAM_MIN_DELTA_CHARS
          ) {
            return;
          }
          lastEditTime = now;
          lastEditedLen = accumulated.length;

          const cleanPreview = stripPendingControlTags(accumulated);
          const preview = truncateText(`💬 ${query}\n\n${cleanPreview} ▌`, 3900);
          await ctx.api
            .editMessageTextInline(inlineMessageId, preview, {
              reply_markup: pendingKeyboard,
              link_preview_options: { is_disabled: true },
            })
            .catch(() => undefined);
        },
      });

      const directives = extractReplyDirectives(result.text);
      const bodyText = directives.cleanText || directives.stickerEmoji || result.text;
      const finalAnswer = `${bodyText}${formatSourcesMarkdown(result.sources)}`;
      const plainFinal = truncateText(`💬 ${query}\n\n${finalAnswer}`, 4050);
      const htmlHeader = `<b>💬 ${escapeHtml(query)}</b>\n\n`;
      const htmlAnswerMarkdown = truncateText(finalAnswer, Math.max(500, 3900 - query.length));
      const { primaryHtml: bodyPrimaryHtml, fallbackHtml: bodyFallbackHtml } = buildHtmlVariants(
        htmlAnswerMarkdown,
        stickers,
        state.stickerEnabled
      );

      await editInlineWithHtmlFallback(
        ctx,
        inlineMessageId,
        `${htmlHeader}${bodyPrimaryHtml}`,
        `${htmlHeader}${bodyFallbackHtml}`,
        plainFinal,
        { inline_keyboard: [] }
      );

      store.recordUsage(userId, result.inputTokens, result.outputTokens, effectiveModel);
    } catch (error) {
      const errText = `💬 ${query}\n\n${formatGeminiError(error)}`;
      await ctx.api
        .editMessageTextInline(inlineMessageId, truncateText(errText, 4050), {
          reply_markup: { inline_keyboard: [] },
        })
        .catch(() => undefined);
    }
  });

  // 访客模式（Telegram Bot API 10.0 Guest Mode，与 Mira Bot 一致）：
  // 在朋友私聊或任意群聊直接发 "@机器人 问题"，机器人以自身头像引用回复，无需拉群
  bot.on("guest_message", async (ctx) => {
    const msg = ctx.update.guest_message;
    const guestQueryId = msg.guest_query_id;
    if (!guestQueryId) return;

    const userId = msg.from?.id;
    if (!userId) return;

    const fullRawText = (msg.text ?? msg.caption ?? "").trim();
    if (wasHandledByBusinessRecently(userId, fullRawText)) {
      return;
    }
    markGuestTriggerHandled(userId, fullRawText);

    const rawText = stripBotMention(fullRawText, ctx.me.username);
    const replied = msg.reply_to_message;
    const quotedText = (replied?.text ?? replied?.caption ?? "").trim();

    const hasOwnMedia = Boolean(
      msg.photo || msg.voice || msg.audio || msg.document || msg.video || msg.video_note
    );
    const hasRepliedMedia = Boolean(
      replied &&
        (replied.photo ||
          replied.voice ||
          replied.audio ||
          replied.document ||
          replied.video ||
          replied.video_note)
    );

    const state = store.get(userId);

    // 访客模式双通道：命中明确贴纸指令/纯表情/短贴纸请求时，跳过文字占位直接回官方贴纸
    if (state.stickerEnabled && stickers.hasStickers() && !hasOwnMedia) {
      const stickerIntent = parseGuestStickerIntent(rawText);
      if (stickerIntent) {
        const stickerFileId = stickers.resolveStickerForQuery(stickerIntent.query, quotedText);
        if (stickerFileId) {
          try {
            await ctx.api.answerGuestQuery(guestQueryId, {
              type: "sticker",
              id: `guest_st_${msg.message_id}`,
              sticker_file_id: stickerFileId,
            });
            return;
          } catch (err) {
            console.warn("⚠️ 访客模式直出贴纸失败，回退为文字回复：", err);
          }
        }
      }
    }

    // 访客模式直发女仆语音条（@机器人 /say 文本 或回复消息发 @机器人 /say）
    const guestSayMatch = rawText.match(/^\/(?:say|tts)(?:\s+([\s\S]*))?$/i);
    if (guestSayMatch) {
      if (!tts.isEnabled() || !voiceClips || !config.webappUrl) {
        await ctx.api
          .answerGuestQuery(guestQueryId, {
            type: "article",
            id: `guest_say_disabled_${msg.message_id}`,
            title: "语音合成未就绪",
            input_message_content: {
              message_text:
                "⚠️ 访客模式语音合成需要同时启用 TTS_API_URL、WEBAPP_ENABLED 与 WEBAPP_URL。",
            },
          })
          .catch(() => undefined);
        return;
      }

      const rawArg = (guestSayMatch[1] ?? "").trim();
      const parsed = parseSayCommandArgs(rawArg);
      let targetText = parsed.text;
      let lang = parsed.lang;
      const speed = parsed.speed;

      if (!targetText && quotedText) {
        targetText = quotedText;
      } else if (/^(zh|cn|en|ja|jp)$/i.test(rawArg) && quotedText) {
        const code = rawArg.toLowerCase();
        lang = code === "zh" || code === "cn" ? "zh" : code === "en" ? "en" : "ja";
        targetText = quotedText;
      }

      if (!targetText) {
        await ctx.api
          .answerGuestQuery(guestQueryId, {
            type: "article",
            id: `guest_say_help_${msg.message_id}`,
            title: "语音合成用法",
            input_message_content: {
              message_text:
                "🎙️ 用法：@机器人 /say 主人欢迎回来（支持中/日/英，如 /say ja おかえりなさい，或回复某条消息发 @机器人 /say）",
            },
          })
          .catch(() => undefined);
        return;
      }

      try {
        const voice = await tts.synthesizeOgg(targetText, { lang, speed, maxChars: 420 });
        const { id: clipId, expiresAt } = voiceClips.put(voice.buffer);
        const signedUrl = voiceClips.buildSignedPublicUrl(
          config.webappUrl,
          clipId,
          expiresAt,
          config.telegramBotToken
        );
        const title = voice.spokenText.slice(0, 48) || "女仆语音";
        await ctx.api.answerGuestQuery(guestQueryId, {
          type: "voice",
          id: `guest_voice_${msg.message_id}`,
          voice_url: signedUrl,
          title,
          voice_duration: voice.durationSec,
        });
      } catch (err) {
        console.warn("⚠️ 访客模式直出语音条失败：", err);
        await ctx.api
          .answerGuestQuery(guestQueryId, {
            type: "article",
            id: `guest_say_err_${msg.message_id}`,
            title: "语音合成失败",
            input_message_content: {
              message_text: `❌ 语音合成失败：${err instanceof Error ? err.message : String(err)}`,
            },
          })
          .catch(() => undefined);
      }
      return;
    }

    // 访客模式直发搬运视频 / 提取纯音频（@机器人 /dl 链接 或回复消息发 @机器人 /dl）
    const guestDlMatch = rawText.match(/^\/(?:dl|download)(?:\s+([\s\S]*))?$/i);
    if (guestDlMatch) {
      if (!mediaClips || !config.webappUrl) {
        await ctx.api
          .answerGuestQuery(guestQueryId, {
            type: "article",
            id: `guest_dl_disabled_${msg.message_id}`,
            title: "视频搬运未就绪",
            input_message_content: {
              message_text:
                "⚠️ 访客模式视频搬运需要同时启用 WEBAPP_ENABLED 与 WEBAPP_URL。",
            },
          })
          .catch(() => undefined);
        return;
      }

      const rawArg = (guestDlMatch[1] ?? "").trim();
      const parsed = parseDownloadCommandArgs(rawArg, extractReplyLinkText(replied));
      if (!parsed.url) {
        await ctx.api
          .answerGuestQuery(guestQueryId, {
            type: "article",
            id: `guest_dl_help_${msg.message_id}`,
            title: "视频搬运用法",
            input_message_content: {
              message_text: parsed.invalidReason
                ? `⛔ ${parsed.invalidReason}`
                : "🎬 用法：@机器人 /dl https://x.com/... 或 @机器人 /dl audio 链接（也可回复含链接消息发 @机器人 /dl；访客模式受 Telegram 拉取限制单文件 ≤19 MB）",
            },
          })
          .catch(() => undefined);
        return;
      }

      const GUEST_MAX_MEDIA_BYTES = 19 * 1024 * 1024;
      let downloaded: DownloadedMedia | null = null;
      let storedClipId: string | null = null;
      try {
        downloaded = await mediaDownloader.download(parsed.url, {
          mode: parsed.mode,
          maxUploadBytes: GUEST_MAX_MEDIA_BYTES,
          allowTranscode: false,
          timeoutMs: 25_000,
        });
        const { id: clipId, expiresAt } = mediaClips.put(downloaded);
        storedClipId = clipId;
        const mediaUrl = mediaClips.buildSignedPublicUrl(
          config.webappUrl,
          clipId,
          "media",
          expiresAt,
          config.telegramBotToken
        );
        const caption = buildDownloadedMediaCaption(downloaded);
        const title = downloaded.title.slice(0, 80) || (parsed.mode === "audio" ? "音频" : "视频");

        if (parsed.mode === "audio") {
          await ctx.api.answerGuestQuery(guestQueryId, {
            type: "audio",
            id: `guest_audio_${msg.message_id}`,
            audio_url: mediaUrl,
            title,
            performer: downloaded.uploader?.slice(0, 60),
            audio_duration: downloaded.durationSec,
            caption,
            parse_mode: "HTML",
          });
        } else {
          if (!downloaded.thumbnailPath) {
            throw new Error("未能生成视频封面缩略图，访客模式无法直发，请改在私聊使用 /dl。");
          }
          const thumbUrl = mediaClips.buildSignedPublicUrl(
            config.webappUrl,
            clipId,
            "thumb",
            expiresAt,
            config.telegramBotToken
          );
          await ctx.api.answerGuestQuery(guestQueryId, {
            type: "video",
            id: `guest_video_${msg.message_id}`,
            video_url: mediaUrl,
            mime_type: "video/mp4",
            thumbnail_url: thumbUrl,
            title,
            video_width: downloaded.width,
            video_height: downloaded.height,
            video_duration: downloaded.durationSec,
            caption,
            parse_mode: "HTML",
          });
        }
      } catch (err) {
        if (storedClipId) {
          mediaClips.remove(storedClipId);
        } else if (downloaded) {
          await downloaded.cleanup().catch(() => undefined);
        }
        console.warn("⚠️ 访客模式视频搬运失败：", err);
        await ctx.api
          .answerGuestQuery(guestQueryId, {
            type: "article",
            id: `guest_dl_err_${msg.message_id}`,
            title: "视频搬运失败",
            input_message_content: {
              message_text: `❌ ${parsed.mode === "audio" ? "音频提取" : "视频搬运"}失败：${err instanceof Error ? err.message : String(err)}`,
            },
          })
          .catch(() => undefined);
      }
      return;
    }

    // 访客模式直查 DNF 实时金价（不走 Gemini API，零费用）
    const guestDnfMatch = rawText.match(/^\/(?:dnf|gold)(?:\s+([\s\S]*))?$/i);
    if (guestDnfMatch) {
      const sent = await ctx.api.answerGuestQuery(guestQueryId, {
        type: "article",
        id: `guest_dnf_${msg.message_id}`,
        title: "DNF 实时金价",
        input_message_content: {
          message_text: "🪙 正在拉取 UU898 实时金价...",
        },
      });
      try {
        const view = await fetchDnfQueryView(guestDnfMatch[1] ?? "", { defaultToAll: true });
        await ctx.api
          .editMessageTextInline(sent.inline_message_id, view.html, {
            parse_mode: "HTML",
            link_preview_options: { is_disabled: true },
          })
          .catch(() => undefined);
      } catch (error) {
        const errText = `⚠️ 查询 DNF 金价失败：${error instanceof Error ? error.message : String(error)}`;
        await ctx.api.editMessageTextInline(sent.inline_message_id, errText).catch(() => undefined);
      }
      return;
    }

    // 访客模式生成微信公众号 Instant View（不走 Gemini API，零费用）
    const guestIvMatch = rawText.match(/^\/(?:iv|instantview)(?:\s+([\s\S]*))?$/i);
    if (guestIvMatch) {
      const sent = await ctx.api.answerGuestQuery(guestQueryId, {
        type: "article",
        id: `guest_iv_${msg.message_id}`,
        title: "Instant View",
        input_message_content: {
          message_text: "📖 正在生成 Instant View...",
        },
      });
      const res = await buildWechatIvReply(guestIvMatch[1] ?? "", quotedText);
      await ctx.api
        .editMessageTextInline(sent.inline_message_id, res.html, {
          parse_mode: "HTML",
          link_preview_options: res.ok
            ? { is_disabled: false, url: res.telegraphUrl, show_above_text: false }
            : { is_disabled: true },
        })
        .catch(() => undefined);
      return;
    }

    // 访客模式直查或切换人格（不走 Gemini API，零费用）
    const guestPersonaMatch = rawText.match(/^\/(?:persona|role|p)(?:\s+([\s\S]*))?$/i);
    if (guestPersonaMatch) {
      const sent = await ctx.api.answerGuestQuery(guestQueryId, {
        type: "article",
        id: `guest_persona_${msg.message_id}`,
        title: "人格切换",
        input_message_content: {
          message_text: "🎭 正在处理人格指令...",
        },
      });
      await handlePersonaSubcommand({
        rawArg: guestPersonaMatch[1] ?? "",
        actorUserId: userId,
        isAdmin: isUserAdmin(config, userId),
        repliedText: quotedText,
        scopeLabel: "个人",
        supportsButtons: false,
        getActivePersonaId: () => store.get(userId).activePersonaId,
        getEffectivePersonaName: () => resolveEffectivePrompt(userId, userId).personaName,
        setActivePersonaId: (personaId) => {
          store.setActivePersona(userId, personaId);
        },
        sendReply: async (htmlText) => {
          await ctx.api
            .editMessageTextInline(sent.inline_message_id, htmlText, {
              parse_mode: "HTML",
              link_preview_options: { is_disabled: true },
            })
            .catch(() => undefined);
        },
      });
      return;
    }

    const linkedBiz = findLinkedBusinessPair(userId, msg.chat.id);
    const bizStatePre = linkedBiz
      ? store.getBusinessState(linkedBiz.ownerUserId, linkedBiz.peerChatId)
      : null;
    const { prompt: resolvedSystemPrompt } = resolveEffectivePrompt(
      userId,
      userId,
      bizStatePre?.activePersonaId
    );
    const guestRoleLabel = linkedBiz
      ? userId === linkedBiz.ownerUserId
        ? "你的主人"
        : "对方好友"
      : isUserAdmin(config, userId)
        ? "主人（管理员）"
        : "用户";
    const baseSystemPrompt = appendSpeakerIdentity(
      buildSystemPromptWithMemories(resolvedSystemPrompt, state.memories),
      {
        userId,
        displayName: formatBusinessSenderName(msg.from, linkedBiz?.ownerUserId ?? userId),
        roleLabel: guestRoleLabel,
      }
    );
    const effectiveModel = resolveModelForRole(state.model, isUserAdmin(config, userId));
    const guestStyleAddendum = await resolveStyleAddendum(
      bizStatePre?.style ?? state.style,
      userId,
      effectiveModel
    );
    const guestStyledPrompt = guestStyleAddendum
      ? `${baseSystemPrompt}\n\n${guestStyleAddendum}`
      : baseSystemPrompt;
    const effectiveSystemPrompt = state.stickerEnabled
      ? `${guestStyledPrompt}\n\n${stickers.buildPromptAddendum("guest")}`
      : guestStyledPrompt;

    const urls = extractUrls(rawText, quotedText);
    const guestPlaceholderText =
      urls.allUrls.length > 0 && !hasOwnMedia && !hasRepliedMedia
        ? urls.youtubeUrls.length > 0 && urls.webUrls.length === 0
          ? "🎬 正在解析 YouTube 视频..."
          : "🌐 正在读取链接并分析..."
        : "⏳ 思考中...";

    // 先立刻占位回复，拿到 inline_message_id 后再流式刷新
    const sent = await ctx.api.answerGuestQuery(guestQueryId, {
      type: "article",
      id: `guest_${msg.message_id}`,
      title: "Gemini",
      input_message_content: {
        message_text: guestPlaceholderText,
      },
    });

    const inlineMessageId = sent.inline_message_id;

    try {
      const attachment = hasOwnMedia
        ? await extractMediaAttachment(ctx, config, msg)
        : hasRepliedMedia
          ? await extractMediaAttachment(ctx, config, replied)
          : undefined;

      const bizState = linkedBiz
        ? await maybeCompressBusinessSummary(
            linkedBiz.ownerUserId,
            linkedBiz.peerChatId,
            effectiveModel
          )
        : null;

      let baseQuestion = rawText;
      if (urls.allUrls.length > 0 && (!rawText || isBareUrlText(rawText))) {
        baseQuestion = buildLinkSummaryPrompt(urls);
      } else if (!baseQuestion) {
        baseQuestion = attachment
          ? "请分析这张图片或文件并简洁回复。"
          : "你好！对方刚才 @ 了你但没写具体内容，请自然简短地打个招呼。";
      }

      let promptText = baseQuestion;
      if (bizState && (bizState.summary || bizState.recentMessages.length > 0)) {
        const callerName = formatBusinessSenderName(msg.from, linkedBiz!.ownerUserId);
        promptText = buildBusinessContextPrompt(
          bizState,
          callerName,
          baseQuestion,
          quotedText || undefined,
          userId
        );
      } else if (quotedText && !(urls.allUrls.length > 0 && (!rawText || isBareUrlText(rawText)))) {
        promptText = `[引用的聊天消息：${quotedText}]\n\n${rawText || "请根据上方引用的消息回复。"}`;
      }

      let lastEditTime = 0;
      let lastEditedLen = 0;

      const result = await gemini.streamReply({
        model: effectiveModel,
        history: [],
        userText: promptText,
        attachment,
        youtubeUrls: urls.youtubeUrls,
        webUrls: urls.webUrls,
        urlContextEnabled: urls.webUrls.length > 0,
        systemPrompt: effectiveSystemPrompt,
        searchEnabled: state.searchEnabled,
        thinkingLevel: state.thinkingLevel,
        onTextDelta: async (accumulated) => {
          const now = Date.now();
          if (
            now - lastEditTime < STREAM_EDIT_INTERVAL_MS ||
            accumulated.length - lastEditedLen < STREAM_MIN_DELTA_CHARS
          ) {
            return;
          }
          lastEditTime = now;
          lastEditedLen = accumulated.length;

          const cleanPreview = stripPendingControlTags(accumulated);
          const preview = truncateText(`${cleanPreview} ▌`, 3900);
          await ctx.api
            .editMessageTextInline(inlineMessageId, preview, {
              link_preview_options: { is_disabled: true },
            })
            .catch(() => undefined);
        },
      });

      const directives = extractReplyDirectives(result.text);
      const bodyText = directives.cleanText || directives.stickerEmoji || result.text;
      const finalAnswer = `${bodyText}${formatSourcesMarkdown(result.sources)}`;
      const plainFinal = truncateText(finalAnswer, 4050);
      const { primaryHtml, fallbackHtml } = buildHtmlVariants(
        truncateText(finalAnswer, 3900),
        stickers,
        state.stickerEnabled
      );

      await editInlineWithHtmlFallback(ctx, inlineMessageId, primaryHtml, fallbackHtml, plainFinal);

      // 若当前聊天已绑定 Business 静默记忆，同步记录本轮问答以便后续连贯接话
      if (linkedBiz) {
        const callerName = formatBusinessSenderName(msg.from, linkedBiz.ownerUserId);
        const guestLog = describeBusinessMessageForLog(msg);
        if (guestLog) {
          store.appendBusinessMessage(linkedBiz.ownerUserId, linkedBiz.peerChatId, {
            senderId: userId,
            senderName: callerName,
            isBot: false,
            text: guestLog,
            timestamp: Date.now(),
          });
        }
        store.appendBusinessMessage(linkedBiz.ownerUserId, linkedBiz.peerChatId, {
          senderName: ctx.me.first_name || "AI",
          isBot: true,
          text: bodyText,
          timestamp: Date.now(),
        });
      }

      store.recordUsage(userId, result.inputTokens, result.outputTokens, effectiveModel);
    } catch (error) {
      const errText = truncateText(formatGeminiError(error), 4050);
      await ctx.api.editMessageTextInline(inlineMessageId, errText).catch(() => undefined);
    }
  });

  // 处理普通文本及多模态附件（图片/语音/音频/文档/视频）
  bot.on("message", async (ctx) => {
    const msg = ctx.message;
    const chatId = ctx.chat.id;

    // 群聊中只有 @机器人 或回复机器人消息时才触发，平时聊天不打扰
    if (isGroupChat(ctx) && !isBotAddressedInGroup(ctx)) {
      return;
    }

    // 跳过未识别的斜杠命令
    if (msg.text?.startsWith("/")) {
      await ctx.reply("❓ 未知命令，发送 /help 查看可用命令。");
      return;
    }

    const hasSupportedMedia = Boolean(
      msg.photo || msg.voice || msg.audio || msg.document || msg.video || msg.video_note
    );
    const hasUserSticker = Boolean(msg.sticker);
    const rawText = isGroupChat(ctx)
      ? stripBotMention(msg.text ?? msg.caption ?? "", ctx.me.username)
      : (msg.text ?? msg.caption ?? "").trim();

    if (!rawText && !hasSupportedMedia && !hasUserSticker) {
      if (!isGroupChat(ctx)) {
        await ctx.reply("暂不支持这种消息类型，请发送文字、图片、语音、音频、文档、短视频或贴纸。");
      }
      return;
    }

    await withChatLock(chatId, async () => {
      await ctx.api.sendChatAction(chatId, "typing").catch(() => undefined);
      const repliedText = (
        msg.reply_to_message?.text ??
        msg.reply_to_message?.caption ??
        ""
      ).trim();
      const urls = extractUrls(rawText, repliedText);
      const placeholderText =
        urls.allUrls.length > 0 && !hasSupportedMedia && !hasUserSticker
          ? urls.youtubeUrls.length > 0 && urls.webUrls.length === 0
            ? "🎬 正在解析 YouTube 视频..."
            : "🌐 正在读取链接并分析..."
          : "⏳ 思考中...";
      const placeholder = await ctx.reply(placeholderText);

      try {
        const attachment = hasSupportedMedia
          ? await extractMediaAttachment(ctx, config)
          : undefined;

        const stickerPrompt = hasUserSticker
          ? `[用户发送了一张贴纸${msg.sticker?.emoji ? `（对应表情：${msg.sticker.emoji}）` : ""}${msg.sticker?.set_name ? `，来自贴纸包 ${msg.sticker.set_name}` : ""}] 请自然回应这张表情包。`
          : "";

        let promptText =
          rawText ||
          stickerPrompt ||
          (msg.voice || msg.audio
            ? "请听懂并准确回应这段语音/音频内容。"
            : "请分析我发送的这个文件或图片，并给出清晰总结。");

        if (!hasSupportedMedia && !hasUserSticker && urls.allUrls.length > 0) {
          if (isBareUrlText(rawText)) {
            promptText = buildLinkSummaryPrompt(urls);
          } else if (repliedText && extractUrls(rawText).allUrls.length === 0) {
            promptText = `[引用的聊天消息：${repliedText}]\n\n${rawText}`;
          }
        }

        const state = store.get(chatId);
        const memoryOwnerId = ctx.from?.id ?? chatId;
        const effectiveModel = resolveModelForRole(state.model, isUserAdmin(config, ctx.from?.id));
        const userMemories =
          memoryOwnerId === chatId ? state.memories : store.get(memoryOwnerId).memories;
        const { prompt: resolvedSystemPrompt } = resolveEffectivePrompt(chatId, ctx.from?.id);
        const baseSystemPrompt = appendSpeakerIdentity(
          buildSystemPromptWithMemories(resolvedSystemPrompt, userMemories),
          {
            userId: ctx.from?.id,
            displayName: ctx.from ? formatBusinessSenderName(ctx.from, memoryOwnerId) : undefined,
            roleLabel: isUserAdmin(config, ctx.from?.id)
              ? "主人（管理员）"
              : isGroupChat(ctx)
                ? "群成员"
                : "用户",
          }
        );
        const styleAddendum = await resolveStyleAddendum(state.style, memoryOwnerId, effectiveModel);
        const styledPrompt = styleAddendum
          ? `${baseSystemPrompt}\n\n${styleAddendum}`
          : baseSystemPrompt;
        const effectiveSystemPrompt = state.stickerEnabled
          ? `${styledPrompt}\n\n${stickers.buildPromptAddendum("chat")}`
          : styledPrompt;

        let lastEditTime = 0;
        let lastEditedLen = 0;

        const result = await gemini.streamReply({
          model: effectiveModel,
          history: state.history,
          userText: promptText,
          attachment,
          youtubeUrls: urls.youtubeUrls,
          webUrls: urls.webUrls,
          urlContextEnabled: urls.webUrls.length > 0,
          systemPrompt: effectiveSystemPrompt,
          searchEnabled: state.searchEnabled,
          thinkingLevel: state.thinkingLevel,
          onTextDelta: async (accumulated) => {
            const now = Date.now();
            if (
              now - lastEditTime < STREAM_EDIT_INTERVAL_MS ||
              accumulated.length - lastEditedLen < STREAM_MIN_DELTA_CHARS
            ) {
              return;
            }
            lastEditTime = now;
            lastEditedLen = accumulated.length;

            // 流式预览仅展示前 3800 字符纯文本，避免半截 Markdown 标签导致 HTML 报错
            const cleanPreview = stripPendingControlTags(accumulated);
            const preview =
              cleanPreview.length > 3800
                ? `${cleanPreview.slice(0, 3800)}...\n\n⏳ 生成中...`
                : `${cleanPreview} ▌`;

            await ctx.api
              .editMessageText(chatId, placeholder.message_id, preview, {
                link_preview_options: { is_disabled: true },
              })
              .catch(() => undefined);
          },
        });

        const directives = extractReplyDirectives(result.text);
        const stickerFileId =
          state.stickerEnabled && directives.stickerEmoji
            ? stickers.pickStickerByEmoji(directives.stickerEmoji)
            : undefined;
        const bodyText = directives.cleanText || (!stickerFileId ? directives.stickerEmoji || result.text : "");

        if (bodyText) {
          const finalMarkdown = `${bodyText}${formatSourcesMarkdown(result.sources)}`;
          await sendFormattedReply(
            ctx,
            finalMarkdown,
            stickers,
            state.stickerEnabled,
            placeholder.message_id
          );
        } else {
          await ctx.api.deleteMessage(chatId, placeholder.message_id).catch(() => undefined);
        }

        if (stickerFileId) {
          await ctx.replyWithSticker(stickerFileId).catch(() => undefined);
        }

        if (state.voiceEnabled && tts.isEnabled() && bodyText) {
          try {
            await ctx.replyWithChatAction("record_voice").catch(() => undefined);
            const voice = await tts.synthesizeOgg(bodyText, { maxChars: 240 });
            await ctx.replyWithVoice(new InputFile(voice.buffer, "maid-voice.ogg"), {
              duration: voice.durationSec,
            });
          } catch (voiceErr) {
            console.error("[Auto Voice Reply Error]", voiceErr);
          }
        }

        if (state.stickerEnabled && directives.reactEmoji) {
          await ctx.api
            .setMessageReaction(chatId, msg.message_id, [
              { type: "emoji", emoji: directives.reactEmoji as never },
            ])
            .catch(() => undefined);
        }

        // 历史记录里仅保存紧凑的附件占位符，避免后续每轮重复携带大文件烧 Token
        const historyUserEntry = attachment
          ? `${attachment.label}${rawText ? ` ${rawText}` : ""}`
          : promptText;
        const historyModelEntry = directives.cleanText || directives.stickerEmoji || result.text;

        store.appendTurn(
          chatId,
          historyUserEntry,
          historyModelEntry,
          result.inputTokens,
          result.outputTokens,
          effectiveModel
        );

        if (rawText) {
          maybeRecordWatchedSample(ctx.from, rawText, ctx.from?.id);
        }
      } catch (error) {
        const errText = formatGeminiError(error);
        await ctx.api
          .editMessageText(chatId, placeholder.message_id, errText)
          .catch(async () => {
            await ctx.reply(errText);
          });
      }
    });
  });

  // Telegram Business / Secretary Mode 连接事件：缓存连接归属主人
  bot.on("business_connection", (ctx) => {
    const conn = ctx.update.business_connection;
    if (conn.is_enabled) {
      businessConnectionOwners.set(conn.id, conn.user.id);
      console.log(`💼 Telegram Business 已连接：user=${conn.user.id}, conn=${conn.id}`);
    } else {
      businessConnectionOwners.delete(conn.id);
      console.log(`💼 Telegram Business 已断开：user=${conn.user.id}, conn=${conn.id}`);
    }
  });

  // Telegram Business / Secretary Mode：静默记录双方私聊原文 + 滚动压缩前情摘要，
  // 仅在出现触发词（@哈基米 / @ai / @机器人用户名）或引用回复机器人气泡时接话
  bot.on("business_message", async (ctx) => {
    const msg = ctx.update.business_message;
    const businessConnectionId = msg.business_connection_id;
    if (!businessConnectionId) return;

    // 防止机器人回复自身产生死循环
    if (msg.sender_business_bot?.id === ctx.me.id) {
      return;
    }

    const ownerUserId = await resolveBusinessOwnerId(ctx, businessConnectionId);
    if (!ownerUserId || !isUserAllowed(config, ownerUserId)) {
      return;
    }

    const peerChatId = msg.chat.id;
    const senderName = formatBusinessSenderName(msg.from, ownerUserId);
    const rawText = (msg.text ?? msg.caption ?? "").trim();
    const replied = msg.reply_to_message;
    const isReplyToBusinessBot = replied?.sender_business_bot?.id === ctx.me.id;
    const isReplyToGuestBot = Boolean(
      replied && replied.from?.id === ctx.me.id && !replied.sender_business_bot
    );
    const isReplyToBot = isReplyToBusinessBot || isReplyToGuestBot;
    const isTriggered =
      isReplyToBot || matchesBusinessTrigger(rawText, ctx.me.username, config.businessTriggers);

    const logText = describeBusinessMessageForLog(msg);
    const peerUsername = msg.chat.username ? `@${msg.chat.username}` : undefined;
    const peerLabel =
      [msg.chat.first_name, msg.chat.last_name].filter(Boolean).join(" ").trim() ||
      peerUsername;

    // 平时正常私聊：静默记录原文缓冲（及已关注用户的说话样本），不调 Gemini，零费用
    if (!isTriggered) {
      if (logText) {
        store.appendBusinessMessage(
          ownerUserId,
          peerChatId,
          {
            senderId: msg.from?.id,
            senderName,
            isBot: false,
            text: logText,
            timestamp: Date.now(),
          },
          peerLabel,
          peerUsername
        );
      } else if (peerLabel || peerUsername) {
        store.touchBusinessPeerLabel(ownerUserId, peerChatId, peerLabel, peerUsername);
      }
      if (rawText) {
        maybeRecordWatchedSample(msg.from, rawText, ownerUserId);
      }
      return;
    }

    const executeBusinessReply = async (): Promise<void> => {
      if (wasHandledByGuestRecently(msg.from?.id, rawText)) {
        return;
      }
      markBusinessTriggerHandled(msg.from?.id, rawText);

      const cleanedQuestion = stripBusinessTriggers(rawText, ctx.me.username, config.businessTriggers);
      const lowerCmd = cleanedQuestion.toLowerCase();

      // 支持在好友私聊框里直接用 "@哈基米 /style ..." 控制说话风格学习（仅 Business 主人可执行）
      const bizStyleMatch = cleanedQuestion.match(/^\/style(?:\s+([\s\S]*))?$/i);
      if (bizStyleMatch) {
        if (msg.from?.id !== ownerUserId) {
          await ctx.api
            .sendMessage(peerChatId, "⛔ 仅账号主人可管理说话风格学习。", {
              business_connection_id: businessConnectionId,
              reply_parameters: { message_id: msg.message_id },
            })
            .catch(() => undefined);
          return;
        }
        const peerLabel =
          [msg.chat.first_name, msg.chat.last_name].filter(Boolean).join(" ").trim() ||
          (msg.chat.username ? `@${msg.chat.username}` : `好友 ${peerChatId}`);
        await handleStyleSubcommand({
          rawArg: bizStyleMatch[1] ?? "",
          actorUserId: ownerUserId,
          usageOwnerId: ownerUserId,
          peerUserId: peerChatId,
          peerLabel,
          actorLabel: senderName,
          getBinding: () => store.getBusinessState(ownerUserId, peerChatId).style,
          setBinding: (binding) => {
            store.setBusinessStyleBinding(ownerUserId, peerChatId, binding);
          },
          sendReply: async (htmlText) => {
            await ctx.api
              .sendMessage(peerChatId, htmlText, {
                business_connection_id: businessConnectionId,
                parse_mode: "HTML",
                reply_parameters: { message_id: msg.message_id },
              })
              .catch(() => undefined);
          },
        });
        return;
      }

      // 支持在好友私聊框里直接用 "@哈基米 /persona ..." 录入/查看/切换当前好友专属人格（零 AI 费用）
      const bizPersonaMatch = cleanedQuestion.match(/^\/(?:persona|role|p)(?:\s+([\s\S]*))?$/i);
      if (bizPersonaMatch) {
        const quotedForAdd =
          replied && !isReplyToBot ? (replied.text ?? replied.caption ?? "").trim() : "";
        await handlePersonaSubcommand({
          rawArg: bizPersonaMatch[1] ?? "",
          actorUserId: msg.from?.id ?? ownerUserId,
          isAdmin: msg.from?.id === ownerUserId && isUserAdmin(config, ownerUserId),
          repliedText: quotedForAdd,
          scopeLabel: "好友私聊",
          supportsButtons: false,
          getActivePersonaId: () => store.getBusinessState(ownerUserId, peerChatId).activePersonaId,
          getEffectivePersonaName: () =>
            resolveEffectivePrompt(
              peerChatId,
              ownerUserId,
              store.getBusinessState(ownerUserId, peerChatId).activePersonaId
            ).personaName,
          setActivePersonaId: (personaId) => {
            store.setBusinessPersona(ownerUserId, peerChatId, personaId);
          },
          sendReply: async (htmlText) => {
            await ctx.api
              .sendMessage(peerChatId, htmlText, {
                business_connection_id: businessConnectionId,
                parse_mode: "HTML",
                link_preview_options: { is_disabled: true },
                reply_parameters: { message_id: msg.message_id },
              })
              .catch(() => undefined);
          },
        });
        return;
      }

      // 支持在好友私聊框里直接用 "@哈基米 /iv 公众号链接"（或回复链接发 "@哈基米 /iv"）生成即时预览（零 AI 费用）
      const bizIvMatch = cleanedQuestion.match(/^\/(?:iv|instantview)(?:\s+([\s\S]*))?$/i);
      if (bizIvMatch) {
        const quotedForIv =
          replied && !isReplyToBot ? (replied.text ?? replied.caption ?? "").trim() : "";
        const res = await buildWechatIvReply(bizIvMatch[1] ?? "", quotedForIv);
        await ctx.api
          .sendMessage(peerChatId, res.html, {
            business_connection_id: businessConnectionId,
            parse_mode: "HTML",
            link_preview_options: res.ok
              ? { is_disabled: false, url: res.telegraphUrl, show_above_text: false }
              : { is_disabled: true },
            reply_parameters: { message_id: msg.message_id },
          })
          .catch(() => undefined);
        return;
      }

      // 支持在好友私聊框里直接用 "@哈基米 /dnf 跨6" 或 "@哈基米 /dnf all" 查实时金价（零 AI 费用）
      const bizDnfMatch = cleanedQuestion.match(/^\/(?:dnf|gold)(?:\s+([\s\S]*))?$/i);
      if (bizDnfMatch) {
        try {
          const view = await fetchDnfQueryView(bizDnfMatch[1] ?? "", { defaultToAll: true });
          await ctx.api
            .sendMessage(peerChatId, view.html, {
              business_connection_id: businessConnectionId,
              parse_mode: "HTML",
              link_preview_options: { is_disabled: true },
              reply_parameters: { message_id: msg.message_id },
            })
            .catch(() => undefined);
        } catch (error) {
          const errMsg = error instanceof Error ? error.message : String(error);
          await ctx.api
            .sendMessage(peerChatId, `⚠️ 查询 DNF 金价失败：${errMsg}`, {
              business_connection_id: businessConnectionId,
              reply_parameters: { message_id: msg.message_id },
            })
            .catch(() => undefined);
        }
        return;
      }

      // 支持在好友私聊框里直接用 "@哈基米 /remind 30m 拿外卖" 设置/查看/删除提醒
      const bizRemindMatch = cleanedQuestion.match(/^\/(?:remind|rem)(?:\s+([\s\S]*))?$/i);
      if (bizRemindMatch) {
        await handleRemindSubcommand({
          rawArg: bizRemindMatch[1] ?? "",
          chatId: peerChatId,
          userId: ownerUserId,
          businessConnectionId,
          sendReply: async (htmlText) => {
            await ctx.api
              .sendMessage(peerChatId, htmlText, {
                business_connection_id: businessConnectionId,
                parse_mode: "HTML",
                reply_parameters: { message_id: msg.message_id },
              })
              .catch(() => undefined);
          },
        });
        return;
      }

      // 快捷查看该好友私聊的旁听记忆状态
      if (["/status", "状态", "记忆状态"].includes(lowerCmd)) {
        const bizState = store.getBusinessState(ownerUserId, peerChatId);
        const summaryInfo = bizState.summary
          ? `已生成（约 ${bizState.summary.length} 字）`
          : "暂无（超过上限自动压缩生成）";
        await ctx.api
          .sendMessage(
            peerChatId,
            [
              "📊 <b>当前私聊共享记忆状态</b>",
              `• 近期原文缓冲：<b>${bizState.recentMessages.length}</b> / ${config.businessMaxRecentMessages} 条`,
              `• 待压缩溢出队列：<b>${bizState.pendingOverflow.length}</b> / ${config.businessSummarizeBatchSize} 条`,
              `• 远期前情提要：${summaryInfo}`,
              `• 当前触发词：${[...config.businessTriggers, ctx.me.username ? `@${ctx.me.username}` : ""].filter(Boolean).map((t) => `<code>${escapeHtml(t)}</code>`).join(" / ")}`,
            ].join("\n"),
            {
              business_connection_id: businessConnectionId,
              parse_mode: "HTML",
              reply_parameters: { message_id: msg.message_id },
            }
          )
          .catch(() => undefined);
        return;
      }

      // 清空该好友私聊的旁听缓冲与前情摘要（仅 Business 主人可执行）
      if (["/reset", "/clear", "清空记忆", "重置记忆"].includes(lowerCmd)) {
        if (msg.from?.id !== ownerUserId) {
          await ctx.api
            .sendMessage(peerChatId, "⛔ 仅账号主人可以清空当前私聊的共享记忆。", {
              business_connection_id: businessConnectionId,
              reply_parameters: { message_id: msg.message_id },
            })
            .catch(() => undefined);
          return;
        }
        store.resetBusinessState(ownerUserId, peerChatId);
        await ctx.api
          .sendMessage(peerChatId, "🧹 已清空当前私聊的旁听记录与前情提要。", {
            business_connection_id: businessConnectionId,
            reply_parameters: { message_id: msg.message_id },
          })
          .catch(() => undefined);
        return;
      }

      await withKeyLock(`biz:${ownerUserId}:${peerChatId}`, async () => {
        const ownerState = store.get(ownerUserId);
        const quotedText =
          replied && !isReplyToBot ? (replied.text ?? replied.caption ?? "").trim() : "";

        // Business 好友私聊模式直发女仆语音条（如 @哈基米 /say 文本）
        const bizSayMatch = cleanedQuestion.match(/^\/(?:say|tts)(?:\s+([\s\S]*))?$/i);
        if (bizSayMatch) {
          if (!tts.isEnabled()) {
            await ctx.api
              .sendMessage(peerChatId, "⚠️ 离线语音合成服务未启用。", {
                business_connection_id: businessConnectionId,
                reply_parameters: { message_id: msg.message_id },
              })
              .catch(() => undefined);
            return;
          }
          const rawArg = (bizSayMatch[1] ?? "").trim();
          const parsed = parseSayCommandArgs(rawArg);
          let targetText = parsed.text;
          let lang = parsed.lang;
          const speed = parsed.speed;
          if (!targetText && quotedText) {
            targetText = quotedText;
          } else if (/^(zh|cn|en|ja|jp)$/i.test(rawArg) && quotedText) {
            const code = rawArg.toLowerCase();
            lang = code === "zh" || code === "cn" ? "zh" : code === "en" ? "en" : "ja";
            targetText = quotedText;
          }
          if (!targetText) {
            await ctx.api
              .sendMessage(
                peerChatId,
                "🎙️ 用法：@哈基米 /say 主人欢迎回来（支持中/日/英，或回复消息发 /say）",
                {
                  business_connection_id: businessConnectionId,
                  reply_parameters: { message_id: msg.message_id },
                }
              )
              .catch(() => undefined);
            return;
          }
          await ctx.api
            .sendChatAction(peerChatId, "record_voice", {
              business_connection_id: businessConnectionId,
            })
            .catch(() => undefined);
          try {
            const voice = await tts.synthesizeOgg(targetText, { lang, speed, maxChars: 420 });
            await ctx.api.sendVoice(peerChatId, new InputFile(voice.buffer, "maid-voice.ogg"), {
              business_connection_id: businessConnectionId,
              reply_parameters: { message_id: msg.message_id },
              duration: voice.durationSec,
            });
          } catch (err) {
            await ctx.api
              .sendMessage(
                peerChatId,
                `❌ 语音合成失败：${err instanceof Error ? err.message : String(err)}`,
                {
                  business_connection_id: businessConnectionId,
                  reply_parameters: { message_id: msg.message_id },
                }
              )
              .catch(() => undefined);
          }
          return;
        }

        // Business 好友私聊模式直发搬运视频 / 提取纯音频（如 @哈基米 /dl 链接 或回复消息发 @哈基米 /dl）
        const bizDlMatch = cleanedQuestion.match(/^\/(?:dl|download)(?:\s+([\s\S]*))?$/i);
        if (bizDlMatch) {
          const rawArg = (bizDlMatch[1] ?? "").trim();
          const parsed = parseDownloadCommandArgs(rawArg, extractReplyLinkText(replied));
          if (!parsed.url) {
            await ctx.api
              .sendMessage(
                peerChatId,
                parsed.invalidReason
                  ? `⛔ ${parsed.invalidReason}`
                  : "🎬 用法：@哈基米 /dl https://x.com/... 或 @哈基米 /dl audio 链接（也可回复含链接消息发 /dl）",
                {
                  business_connection_id: businessConnectionId,
                  reply_parameters: { message_id: msg.message_id },
                }
              )
              .catch(() => undefined);
            return;
          }

          const isAudio = parsed.mode === "audio";
          const actionType = isAudio ? "upload_voice" : "upload_video";
          const statusMsg = await ctx.api
            .sendMessage(
              peerChatId,
              isAudio ? "⏳ 正在解析并提取音频，请稍候…" : "⏳ 正在解析并下载视频，请稍候…",
              {
                business_connection_id: businessConnectionId,
                reply_parameters: { message_id: msg.message_id },
              }
            )
            .catch(() => null);

          await ctx.api
            .sendChatAction(peerChatId, actionType, {
              business_connection_id: businessConnectionId,
            })
            .catch(() => undefined);

          let downloaded: DownloadedMedia | null = null;
          try {
            downloaded = await mediaDownloader.download(parsed.url, { mode: parsed.mode });
            const caption = buildDownloadedMediaCaption(downloaded);
            const thumbnail = downloaded.thumbnailPath
              ? new InputFile(downloaded.thumbnailPath, "thumb.jpg")
              : undefined;

            if (isAudio) {
              await ctx.api.sendAudio(
                peerChatId,
                new InputFile(downloaded.filePath, downloaded.filename),
                {
                  business_connection_id: businessConnectionId,
                  reply_parameters: { message_id: msg.message_id },
                  caption,
                  parse_mode: "HTML",
                  title: downloaded.title.slice(0, 100),
                  performer: downloaded.uploader?.slice(0, 80),
                  duration: downloaded.durationSec,
                  thumbnail,
                }
              );
            } else {
              await ctx.api.sendVideo(
                peerChatId,
                new InputFile(downloaded.filePath, downloaded.filename),
                {
                  business_connection_id: businessConnectionId,
                  reply_parameters: { message_id: msg.message_id },
                  caption,
                  parse_mode: "HTML",
                  width: downloaded.width,
                  height: downloaded.height,
                  duration: downloaded.durationSec,
                  supports_streaming: true,
                  thumbnail,
                }
              );
            }

            if (statusMsg) {
              await ctx.api
                .deleteBusinessMessages(businessConnectionId, [statusMsg.message_id])
                .catch(() => undefined);
            }
          } catch (err) {
            const errText = `❌ ${isAudio ? "音频提取" : "视频搬运"}失败：${err instanceof Error ? err.message : String(err)}`;
            if (statusMsg) {
              await ctx.api
                .editMessageText(peerChatId, statusMsg.message_id, errText, {
                  business_connection_id: businessConnectionId,
                })
                .catch(async () => {
                  await ctx.api
                    .sendMessage(peerChatId, errText, {
                      business_connection_id: businessConnectionId,
                      reply_parameters: { message_id: msg.message_id },
                    })
                    .catch(() => undefined);
                });
            } else {
              await ctx.api
                .sendMessage(peerChatId, errText, {
                  business_connection_id: businessConnectionId,
                  reply_parameters: { message_id: msg.message_id },
                })
                .catch(() => undefined);
            }
          } finally {
            if (downloaded) {
              await downloaded.cleanup().catch(() => undefined);
            }
          }
          return;
        }

        const hasOwnMedia = Boolean(
          msg.photo || msg.voice || msg.audio || msg.document || msg.video || msg.video_note
        );
        const hasRepliedMedia = Boolean(
          replied &&
            (replied.photo ||
              replied.voice ||
              replied.audio ||
              replied.document ||
              replied.video ||
              replied.video_note)
        );

        const urls = extractUrls(cleanedQuestion, quotedText);
        const placeholderText =
          urls.allUrls.length > 0 && !hasOwnMedia && !hasRepliedMedia
            ? urls.youtubeUrls.length > 0 && urls.webUrls.length === 0
              ? "🎬 正在解析 YouTube 视频..."
              : "🌐 正在读取链接并分析..."
            : "⏳ 思考中...";

        await ctx.api
          .sendChatAction(peerChatId, "typing", { business_connection_id: businessConnectionId })
          .catch(() => undefined);

        const placeholder = await ctx.api.sendMessage(peerChatId, placeholderText, {
          business_connection_id: businessConnectionId,
          reply_parameters: { message_id: msg.message_id },
        });

        try {
          const effectiveOwnerModel = resolveModelForRole(
            ownerState.model,
            isUserAdmin(config, ownerUserId)
          );
          // 先检查溢出旧消息是否达到压缩批次，达到则顺手压缩合并进前情提要
          const bizState = await maybeCompressBusinessSummary(
            ownerUserId,
            peerChatId,
            effectiveOwnerModel
          );

          const attachment = hasOwnMedia
            ? await extractMediaAttachment(ctx, config, msg)
            : hasRepliedMedia
              ? await extractMediaAttachment(ctx, config, replied)
              : undefined;

          let effectiveQuestion = cleanedQuestion;
          if (urls.allUrls.length > 0 && (!cleanedQuestion || isBareUrlText(cleanedQuestion))) {
            effectiveQuestion = buildLinkSummaryPrompt(urls);
          } else if (!effectiveQuestion) {
            effectiveQuestion = attachment
              ? "请结合聊天语境分析这张图片或文件并自然回复。"
              : "对方刚才叫了你但没写具体问题，请结合上面的聊天语境自然简短地接一句。";
          }

          const { prompt: resolvedSystemPrompt } = resolveEffectivePrompt(
            peerChatId,
            ownerUserId,
            bizState.activePersonaId
          );
          const withMemory = buildSystemPromptWithMemories(resolvedSystemPrompt, ownerState.memories);
          const styleAddendum = await resolveStyleAddendum(
            bizState.style ?? ownerState.style,
            ownerUserId,
            effectiveOwnerModel
          );
          const styledBase = styleAddendum ? `${withMemory}\n\n${styleAddendum}` : withMemory;
          const withSpeaker = appendSpeakerIdentity(styledBase, {
            userId: msg.from?.id,
            displayName: senderName,
            roleLabel: msg.from?.id === ownerUserId ? "你的主人" : "对方好友",
          });
          const businessRolePrompt = `${withSpeaker}\n\n[聊天助手说明] 你正在两位好友的私聊中作为聊天助手接话。你会看到「前情提要」和「近期私聊记录」（其中已标注谁是「主人」、谁是「对方好友」及对应 User ID），请结合上下文与当前说话人身份自然、简明地回应，不要机械复述聊天记录。`;
          const effectiveSystemPrompt = ownerState.stickerEnabled
            ? `${businessRolePrompt}\n\n${stickers.buildPromptAddendum("chat")}`
            : businessRolePrompt;

          const promptText = buildBusinessContextPrompt(
            bizState,
            senderName,
            effectiveQuestion,
            quotedText || undefined,
            msg.from?.id
          );

          let lastEditTime = 0;
          let lastEditedLen = 0;

          const result = await gemini.streamReply({
            model: effectiveOwnerModel,
            history: [],
            userText: promptText,
            attachment,
            youtubeUrls: urls.youtubeUrls,
            webUrls: urls.webUrls,
            urlContextEnabled: urls.webUrls.length > 0,
            systemPrompt: effectiveSystemPrompt,
            searchEnabled: ownerState.searchEnabled,
            thinkingLevel: ownerState.thinkingLevel,
            onTextDelta: async (accumulated) => {
              const now = Date.now();
              if (
                now - lastEditTime < STREAM_EDIT_INTERVAL_MS ||
                accumulated.length - lastEditedLen < STREAM_MIN_DELTA_CHARS
              ) {
                return;
              }
              lastEditTime = now;
              lastEditedLen = accumulated.length;

              const cleanPreview = stripPendingControlTags(accumulated);
              const preview =
                cleanPreview.length > 3800
                  ? `${cleanPreview.slice(0, 3800)}...\n\n⏳ 生成中...`
                  : `${cleanPreview} ▌`;

              await ctx.api
                .editMessageText(peerChatId, placeholder.message_id, preview, {
                  business_connection_id: businessConnectionId,
                  link_preview_options: { is_disabled: true },
                })
                .catch(() => undefined);
            },
          });

          const directives = extractReplyDirectives(result.text);
          const stickerFileId =
            ownerState.stickerEnabled && directives.stickerEmoji
              ? stickers.pickStickerByEmoji(directives.stickerEmoji)
              : undefined;
          const bodyText =
            directives.cleanText || (!stickerFileId ? directives.stickerEmoji || result.text : "");

          if (bodyText) {
            const finalMarkdown = `${bodyText}${formatSourcesMarkdown(result.sources)}`;
            await sendBusinessFormattedReply(
              ctx,
              peerChatId,
              businessConnectionId,
              finalMarkdown,
              stickers,
              ownerState.stickerEnabled,
              placeholder.message_id
            );
          } else {
            await ctx.api
              .editMessageText(peerChatId, placeholder.message_id, directives.stickerEmoji || "✨", {
                business_connection_id: businessConnectionId,
              })
              .catch(() => undefined);
          }

          if (stickerFileId) {
            await ctx.api
              .sendSticker(peerChatId, stickerFileId, {
                business_connection_id: businessConnectionId,
              })
              .catch(() => undefined);
          }

          if (ownerState.voiceEnabled && tts.isEnabled() && bodyText) {
            try {
              await ctx.api
                .sendChatAction(peerChatId, "record_voice", {
                  business_connection_id: businessConnectionId,
                })
                .catch(() => undefined);
              const voice = await tts.synthesizeOgg(bodyText, { maxChars: 240 });
              await ctx.api.sendVoice(peerChatId, new InputFile(voice.buffer, "maid-voice.ogg"), {
                business_connection_id: businessConnectionId,
                duration: voice.durationSec,
              });
            } catch (voiceErr) {
              console.error("[Business Auto Voice Error]", voiceErr);
            }
          }

          // 把本轮触发消息和机器人回复都记入共享原文缓冲，方便后续追问
          if (logText) {
            store.appendBusinessMessage(
              ownerUserId,
              peerChatId,
              {
                senderId: msg.from?.id,
                senderName,
                isBot: false,
                text: logText,
                timestamp: Date.now(),
              },
              peerLabel,
              peerUsername
            );
          } else if (peerLabel || peerUsername) {
            store.touchBusinessPeerLabel(ownerUserId, peerChatId, peerLabel, peerUsername);
          }
          if (cleanedQuestion) {
            maybeRecordWatchedSample(msg.from, cleanedQuestion, ownerUserId);
          }
          const botReplyLog = directives.cleanText || directives.stickerEmoji || result.text;
          store.appendBusinessMessage(ownerUserId, peerChatId, {
            senderName: ctx.me.first_name || "AI",
            isBot: true,
            text: botReplyLog,
            timestamp: Date.now(),
          });

          store.recordUsage(ownerUserId, result.inputTokens, result.outputTokens, effectiveOwnerModel);
        } catch (error) {
          const errText = formatGeminiError(error);
          await ctx.api
            .editMessageText(peerChatId, placeholder.message_id, errText, {
              business_connection_id: businessConnectionId,
            })
            .catch(async () => {
              await ctx.api
                .sendMessage(peerChatId, errText, { business_connection_id: businessConnectionId })
                .catch(() => undefined);
            });
        }
      });
    };

    // 若消息包含 @机器人用户名 或 回复的是 Guest Mode 气泡，Telegram 很可能同时推送 guest_message：
    // 采用「非阻塞短延时让位」——不卡住 grammy 轮询队列，让紧随其后的 guest_message 抢先完成去重；
    // 若 Guest Mode 未开启或调用者不在白名单导致 guest_message 未接管，延时后自动由 Business Mode 兜底回复。
    const mentionsBotUsername = Boolean(
      ctx.me.username && new RegExp(`@${escapeRegExp(ctx.me.username)}\\b`, "i").test(rawText)
    );
    if (mentionsBotUsername || isReplyToGuestBot) {
      if (wasHandledByGuestRecently(msg.from?.id, rawText)) {
        return;
      }
      setTimeout(() => {
        void executeBusinessReply().catch((err) => {
          console.error("[Business Deferred Reply Error]", err);
        });
      }, GUEST_WAIT_WINDOW_MS);
      return;
    }

    await executeBusinessReply();
  });

  bot.catch((err) => {
    console.error("[Bot Error]", err.error);
  });

  return bot;
}

export async function processDueReminders(
  bot: Bot,
  deps: Required<Pick<BotDependencies, "config" | "store" | "gemini" | "reminders">> & {
    stickers?: StickerCatalog;
    holidays?: CnHolidayCalendar;
    personas?: PersonaStore;
    tts?: TtsClientLike;
  },
  nowMs: number = Date.now()
): Promise<number> {
  const {
    config,
    store,
    gemini,
    reminders,
    stickers = new StickerCatalog(),
    holidays,
    personas = new PersonaStore({ dataDir: config.dataDir }),
    tts = new TtsService({ baseUrl: config.ttsApiUrl ?? null }),
  } = deps;
  if (holidays) {
    const nowYear = getZonedParts(nowMs, config.timeZone).year;
    await holidays.ensureYearsLoaded([nowYear, nowYear + 1]).catch(() => undefined);
  }
  const dueItems = reminders.takeDue(nowMs);
  if (dueItems.length === 0) return 0;

  for (const item of dueItems) {
    const baseOpts = item.businessConnectionId
      ? { business_connection_id: item.businessConnectionId }
      : {};

    try {
      if (item.kind === "plain") {
        const prefix =
          item.repeat === "once"
            ? "⏰ <b>定时提醒</b>"
            : `<b>${escapeHtml(formatRepeatBadge(item))}</b>`;
        await bot.api.sendMessage(item.chatId, `${prefix}\n\n${escapeHtml(item.text)}`, {
          ...baseOpts,
          parse_mode: "HTML",
        });
        const reminderChatState = store.get(item.chatId);
        if (reminderChatState.voiceEnabled && tts.isEnabled()) {
          try {
            const voice = await tts.synthesizeOgg(`主人，提醒时间到啦：${item.text}`, {
              maxChars: 220,
            });
            await bot.api.sendVoice(item.chatId, new InputFile(voice.buffer, "reminder.ogg"), {
              ...baseOpts,
              duration: voice.durationSec,
            });
          } catch (voiceErr) {
            console.error(`[Reminder #${item.id} Voice Error]`, voiceErr);
          }
        }
        continue;
      }

      // AI 定时任务 / 每日早报
      const userState = store.get(item.userId);
      const effectiveModel = resolveModelForRole(
        userState.model,
        isUserAdmin(config, item.userId)
      );
      const { prompt: resolvedSystemPrompt } = store.resolveSystemPrompt(
        item.chatId,
        config.defaultSystemPrompt,
        item.userId,
        (personaId) => {
          const found = personas.getById(personaId);
          return found ? { name: found.name, prompt: found.prompt } : null;
        }
      );
      const effectiveSystemPrompt = buildSystemPromptWithMemories(
        resolvedSystemPrompt,
        userState.memories
      );
      const enableSearch =
        userState.searchEnabled || shouldEnableSearchForAiReminder(item.text);
      const urls = extractUrls(item.text);

      const result = await gemini.streamReply({
        model: effectiveModel,
        history: [],
        userText: item.text,
        youtubeUrls: urls.youtubeUrls,
        webUrls: urls.webUrls,
        urlContextEnabled: urls.webUrls.length > 0,
        systemPrompt: effectiveSystemPrompt,
        searchEnabled: enableSearch,
        thinkingLevel: userState.thinkingLevel === "default" ? "low" : userState.thinkingLevel,
      });

      const directives = extractReplyDirectives(result.text);
      const bodyText = directives.cleanText || result.text;
      const header =
        item.repeat === "once"
          ? "🤖 **AI 定时任务完成**\n\n"
          : `🌅 **${formatRepeatBadge(item)} · AI 定时推送**\n\n`;
      const fullMarkdown = `${header}${bodyText}${formatSourcesMarkdown(result.sources)}`;
      const chunks = splitTextChunks(fullMarkdown);

      for (const chunk of chunks) {
        const { primaryHtml, fallbackHtml } = buildHtmlVariants(
          chunk,
          stickers,
          userState.stickerEnabled
        );
        let sent = false;
        for (const html of primaryHtml === fallbackHtml ? [primaryHtml] : [primaryHtml, fallbackHtml]) {
          try {
            await bot.api.sendMessage(item.chatId, html, {
              ...baseOpts,
              parse_mode: "HTML",
              link_preview_options: { is_disabled: true },
            });
            sent = true;
            break;
          } catch {
            continue;
          }
        }
        if (!sent) {
          await bot.api.sendMessage(item.chatId, chunk, {
            ...baseOpts,
            link_preview_options: { is_disabled: true },
          });
        }
      }

      store.recordUsage(item.userId, result.inputTokens, result.outputTokens, effectiveModel);
    } catch (error) {
      console.error(`[Reminder #${item.id} Error]`, error);
      const errText =
        item.kind === "ai"
          ? `⚠️ 定时 AI 任务执行失败（${item.text.slice(0, 60)}）：\n${formatGeminiError(error)}`
          : `⏰ 定时提醒：${item.text}`;
      await bot.api.sendMessage(item.chatId, errText, baseOpts).catch(() => undefined);
    }
  }

  return dueItems.length;
}

export function startReminderScheduler(
  bot: Bot,
  deps: Required<Pick<BotDependencies, "config" | "store" | "gemini" | "reminders">> & {
    stickers?: StickerCatalog;
    holidays?: CnHolidayCalendar;
    personas?: PersonaStore;
    tts?: TtsClientLike;
  },
  intervalMs: number = 15_000
): () => void {
  let ticking = false;
  const tick = async () => {
    if (ticking) return;
    ticking = true;
    try {
      await processDueReminders(bot, deps);
    } catch (err) {
      console.error("[Reminder Scheduler Error]", err);
    } finally {
      ticking = false;
    }
  };

  void tick();
  const timer = setInterval(() => {
    void tick();
  }, intervalMs);

  return () => {
    clearInterval(timer);
  };
}

export async function processVpsAlerts(
  bot: Bot,
  deps: { config: AppConfig; vps: VpsMonitor },
  nowMs: number = Date.now()
): Promise<number> {
  const { config, vps } = deps;
  if (!vps.getAlertConfig().enabled || config.adminUserIds.size === 0) {
    return 0;
  }

  const snapshot = await vps.collectSnapshot({ includeNetwork: false });
  const events = vps.evaluateAlerts(snapshot, nowMs);
  if (events.length === 0) return 0;

  const body = [
    "🚨 <b>VPS 资源告警</b>",
    "",
    ...events.map((ev) => `• ${ev.summary}`),
    "",
    `🤖 机器人进程内存：<code>${formatBytes(snapshot.processRssBytes)}</code> ｜ 数据目录：<code>${formatBytes(snapshot.dataDir.totalBytes)}</code>`,
    `🕒 检测时间：${escapeHtml(formatZonedDateTime(snapshot.collectedAt, config.timeZone))}`,
    "<i>发送 /vps 查看完整探针，或 /vps alert off 暂停告警（同类告警 6 小时冷却）。</i>",
  ].join("\n");

  for (const adminId of config.adminUserIds) {
    await bot.api
      .sendMessage(adminId, body, { parse_mode: "HTML" })
      .catch((err) => console.error(`[VPS Alert Send Error -> ${adminId}]`, err));
  }

  return events.length;
}

export function startVpsAlertScheduler(
  bot: Bot,
  deps: { config: AppConfig; vps: VpsMonitor },
  intervalMs: number = 5 * 60 * 1000
): () => void {
  let ticking = false;
  const tick = async () => {
    if (ticking) return;
    ticking = true;
    try {
      await processVpsAlerts(bot, deps);
    } catch (err) {
      console.error("[VPS Alert Scheduler Error]", err);
    } finally {
      ticking = false;
    }
  };

  const timer = setInterval(() => {
    void tick();
  }, intervalMs);

  return () => {
    clearInterval(timer);
  };
}

export const USER_BOT_COMMANDS: Array<{ command: string; description: string }> = [
  { command: "help", description: "查看使用帮助与当前状态" },
  { command: "reset", description: "清空多轮对话记忆（保留长期记忆）" },
  { command: "model", description: "查看并一键切换 Gemini 模型" },
  { command: "think", description: "调节思考深度（minimal / low / medium / high / xhigh）" },
  { command: "memory", description: "管理跨 /reset 保留的长期个人记忆" },
  { command: "remind", description: "定时提醒与每日 AI 早报（如 30m / 18:30 / 每天 09:00）" },
  { command: "sum", description: "总结网页、GitHub 或 YouTube 链接内容" },
  { command: "dl", description: "搬运视频或提取音频（/dl 链接 或 /dl audio 链接）" },
  { command: "iv", description: "微信公众号链接转 Telegram 即时预览（Instant View）" },
  { command: "dnf", description: "查询 DNF 跨一～跨七实时金价（UU898 买金/收货）" },
  { command: "search", description: "开关 Google 联网搜索" },
  { command: "sticker", description: "开关表情包与动态表情功能" },
  { command: "say", description: "女仆音色朗读文本（中/日/英语音条）" },
  { command: "voice", description: "开关对话自动附带语音回复" },
  { command: "panel", description: "打开模型设置与 DNF 金价面板" },
  { command: "usage", description: "查看累计 Token 用量与美元估算" },
  { command: "id", description: "查看我的 Telegram User ID" },
];

export const ADMIN_BOT_COMMANDS: Array<{ command: string; description: string }> = [
  { command: "help", description: "查看使用帮助与当前状态" },
  { command: "reset", description: "清空多轮对话记忆（保留长期记忆）" },
  { command: "model", description: "查看并一键切换 Gemini 模型" },
  { command: "persona", description: "人格库、后台切好友人格与按人态度规则（仅管理员）" },
  { command: "think", description: "调节思考深度（minimal / low / medium / high / xhigh）" },
  { command: "memory", description: "管理跨 /reset 保留的长期个人记忆" },
  { command: "remind", description: "定时提醒与每日 AI 早报（如 30m / 18:30 / 每天 09:00）" },
  { command: "sum", description: "总结网页、GitHub 或 YouTube 链接内容" },
  { command: "dl", description: "搬运视频或提取音频（/dl 链接 或 /dl audio 链接）" },
  { command: "iv", description: "微信公众号链接转 Telegram 即时预览（Instant View）" },
  { command: "dnf", description: "查询 DNF 跨一～跨七实时金价（UU898 买金/收货）" },
  { command: "search", description: "开关 Google 联网搜索" },
  { command: "sticker", description: "开关表情包与动态表情功能" },
  { command: "say", description: "女仆音色朗读文本（中/日/英语音条）" },
  { command: "voice", description: "开关对话自动附带语音回复" },
  { command: "system", description: "管理全局及指定用户系统提示词（仅管理员）" },
  { command: "style", description: "学习并模仿指定用户的说话方式（仅管理员）" },
  { command: "vps", description: "VPS 探针监控（CPU/内存/磁盘/API延迟与告警，仅管理员）" },
  { command: "nonamelog", description: "查看无名杀小程序访问登录日志（仅管理员）" },
  { command: "panel", description: "打开管理员图形控制台 Mini App（仅管理员）" },
  { command: "usage", description: "查看 Token 用量与美元估算（管理员支持 /usage all）" },
  { command: "id", description: "查看我的 Telegram User ID" },
];

export async function syncBotCommands(bot: Bot, config: AppConfig): Promise<void> {
  // 1. 默认全局菜单：仅展示普通用户命令，彻底对非管理员隐藏管理指令
  await bot.api.setMyCommands(USER_BOT_COMMANDS);

  // 2. 为每位管理员私聊单独下发完整管理菜单（若管理员尚未与机器人发过消息则安全忽略）
  for (const adminId of config.adminUserIds) {
    await bot.api
      .setMyCommands(ADMIN_BOT_COMMANDS, {
        scope: { type: "chat", chat_id: adminId },
      })
      .catch((err) => {
        console.warn(`⚠️ 为管理员 ${adminId} 设置专属菜单失败（可能尚未私聊过机器人）：`, err);
      });

    if (config.webappUrl) {
      await bot.api
        .setChatMenuButton({
          chat_id: adminId,
          menu_button: {
            type: "web_app",
            text: "控制台",
            web_app: { url: config.webappUrl },
          },
        })
        .catch((err) => {
          console.warn(`⚠️ 为管理员 ${adminId} 设置 WebApp 菜单按钮失败：`, err);
        });
    }
  }

  // 3. 清理非管理员白名单用户可能残留的旧私聊专属菜单（例如曾经是管理员后降权）
  for (const userId of config.allowedUserIds) {
    if (config.adminUserIds.has(userId)) continue;
    await bot.api
      .deleteMyCommands({
        scope: { type: "chat", chat_id: userId },
      })
      .catch(() => undefined);

    if (config.webappUrl) {
      await bot.api
        .setChatMenuButton({
          chat_id: userId,
          menu_button: {
            type: "web_app",
            text: "面板",
            web_app: { url: config.webappUrl },
          },
        })
        .catch(() => undefined);
    }
  }
}
