import crypto from "node:crypto";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ADMIN_BOT_COMMANDS,
  USER_BOT_COMMANDS,
  buildBusinessContextPrompt,
  buildBusinessSummaryPrompt,
  createBot,
  matchesBusinessTrigger,
  processDueReminders,
  processVpsAlerts,
  stripBusinessTriggers,
  syncBotCommands,
} from "../src/bot.js";
import {
  loadConfig,
  parseAdminUserIds,
  parseAllowedUserIds,
  parseStickerSetList,
} from "../src/config.js";
import {
  DnfGoldService,
  parseUu898GoldHtml,
  resolveDnfRegion,
  yuanPer100m,
} from "../src/dnf.js";
import { DnfHistoryStore } from "../src/dnfHistory.js";
import {
  TtsService,
  VoiceClipStore,
  detectSpeechLanguage,
  parseSayCommandArgs,
  sanitizeTextForSpeech,
  verifyVoiceClipSignature,
  type TtsClientLike,
} from "../src/tts.js";
import {
  formatSourcesMarkdown,
  markdownToTelegramHtml,
  splitTextChunks,
} from "../src/formatting.js";
import {
  FALLBACK_MODELS,
  NON_ADMIN_MAX_MODEL,
  VERTEX_EXPRESS_MODELS,
  buildThinkingConfig,
  formatGeminiError,
  isModelAllowedForNonAdmin,
  resolveModelForRole,
  type GeminiClientLike,
  type StreamReplyInput,
} from "../src/gemini.js";
import { CnHolidayCalendar } from "../src/holidays.js";
import {
  MediaClipStore,
  formatMediaDownloadError,
  parseDownloadCommandArgs,
  validateMediaUrl,
  verifyMediaClipSignature,
  type MediaDownloaderLike,
} from "../src/mediaDownloader.js";
import {
  aggregateNonameDailyTrends,
  analyzeNonameLogContent,
  clampNonameLogLimit,
  formatNonameRecentChunks,
  formatNonameUsersChunks,
  parseNonameVisitLine,
  readNonameLogSummary,
} from "../src/nonameLog.js";
import { PersonaStore, buildSpeakerIdentityAddendum } from "../src/personas.js";
import { estimateModelCostUsd, estimateUsageCost, formatUsd } from "../src/pricing.js";
import {
  ReminderStore,
  formatRepeatBadge,
  formatZonedDateTime,
  parseReminderSpec,
  shouldEnableSearchForAiReminder,
} from "../src/reminders.js";
import {
  StyleStore,
  parseDistilledStyleResponse,
  sanitizeStyleSample,
} from "../src/styles.js";
import {
  TelegraphService,
  buildImageProxyUrl,
  buildWechatImageProxyUrl,
  webClipToTelegraphNodes,
  wechatArticleToTelegraphNodes,
} from "../src/telegraph.js";
import {
  buildLinkSummaryPrompt,
  extractUrls,
  formatFetchedTweetContext,
  isBareUrlText,
  isPrivateOrUnsafeHost,
  isWechatArticleUrl,
  isYouTubeUrl,
  loadBilibiliCookieHeader,
  parseBilibiliVideoUrl,
  parseFxTwitterPayload,
  parseTwitterStatusUrl,
  parseVxTwitterPayload,
  parseWechatArticleHtml,
  prefetchSupportedWebUrls,
  prefetchTwitterUrls,
} from "../src/urls.js";
import {
  StickerCatalog,
  extractReplyDirectives,
  parseGuestStickerIntent,
  stripPendingControlTags,
} from "../src/stickers.js";
import { ChatStore, trimHistory } from "../src/storage.js";
import type { AppConfig, GeminiReplyResult } from "../src/types.js";
import {
  VpsMonitor,
  computeCpuPercentFromSamples,
  formatBytes,
  formatDurationZh,
  parseLinuxMeminfo,
  renderProgressBar,
} from "../src/vps.js";
import { createWebappServer, verifyTelegramInitData } from "../src/webappServer.js";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tg-gemini-bot-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("config & formatting utilities", () => {
  it("parses comma-separated allowlist user IDs safely", () => {
    const ids = parseAllowedUserIds("12345, 67890, invalid, -1, 0, 999");
    expect(Array.from(ids)).toEqual([12345, 67890, 999]);
  });

  it("defaults ADMIN_USER_IDS to the first allowed user when unset and honors explicit ADMIN_USER_IDS", () => {
    const allowed = parseAllowedUserIds("111, 222, 333");
    expect(Array.from(parseAdminUserIds(undefined, allowed))).toEqual([111]);
    expect(Array.from(parseAdminUserIds("  ", allowed))).toEqual([111]);
    expect(Array.from(parseAdminUserIds("222, 333", allowed))).toEqual([222, 333]);
    expect(Array.from(parseAdminUserIds(undefined, new Set()))).toEqual([]);

    const cfgDefaultAdmin = loadConfig({
      TELEGRAM_BOT_TOKEN: "123:abc",
      GEMINI_API_KEY: "AQ.test",
      ALLOWED_USER_IDS: "111,222",
    });
    expect(Array.from(cfgDefaultAdmin.adminUserIds)).toEqual([111]);

    const cfgExplicitAdmin = loadConfig({
      TELEGRAM_BOT_TOKEN: "123:abc",
      GEMINI_API_KEY: "AQ.test",
      ALLOWED_USER_IDS: "111,222",
      ADMIN_USER_IDS: "222,999",
    });
    expect(Array.from(cfgExplicitAdmin.adminUserIds)).toEqual([222, 999]);
  });

  it("uses Google AI Studio by default for AQ. keys and switches to Vertex AI when explicitly enabled", () => {
    const studioCfg = loadConfig({
      TELEGRAM_BOT_TOKEN: "123:abc",
      GEMINI_API_KEY: "AQ.Ab8RN6-ai-studio-key",
    });
    expect(studioCfg.useVertexAi).toBe(false);
    expect(studioCfg.defaultModel).toBe("gemini-flash-latest");

    const vertexCfg = loadConfig({
      TELEGRAM_BOT_TOKEN: "123:abc",
      GEMINI_API_KEY: "AQ.Ab8RN6-vertex-key",
      GEMINI_USE_VERTEXAI: "true",
      DEFAULT_MODEL: "gemini-flash-latest",
    });
    expect(vertexCfg.useVertexAi).toBe(true);
    expect(vertexCfg.defaultModel).toBe("gemini-2.5-flash");
  });

  it("converts Markdown to safe Telegram HTML without breaking code blocks", () => {
    const md = [
      "# Title",
      "Hello **world** and *italic* with <tag> & `a < b`.",
      "```ts",
      "const x = 1 < 2 && 3 > 1;",
      "```",
      "[Google](https://google.com)",
    ].join("\n");

    const html = markdownToTelegramHtml(md);
    expect(html).toContain("<b>Title</b>");
    expect(html).toContain("<b>world</b>");
    expect(html).toContain("<i>italic</i>");
    expect(html).toContain("&lt;tag&gt; &amp; <code>a &lt; b</code>");
    expect(html).toContain('<pre><code class="language-ts">const x = 1 &lt; 2 &amp;&amp; 3 &gt; 1;</code></pre>');
    expect(html).toContain('<a href="https://google.com">Google</a>');
  });

  it("splits long text cleanly into Telegram-safe chunks", () => {
    const paragraph = "这是一段很长的测试文本。".repeat(250);
    const full = `${paragraph}\n\n${paragraph}`;
    const chunks = splitTextChunks(full, 1000);
    expect(chunks.length).toBeGreaterThan(2);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(1000);
    }
    expect(chunks.join("").replace(/\s+/g, "")).toBe(full.replace(/\s+/g, ""));
  });

  it("formats grounding sources markdown", () => {
    const md = formatSourcesMarkdown([
      { title: "AI Studio", uri: "https://aistudio.google.com" },
    ]);
    expect(md).toContain("参考来源");
    expect(md).toContain("[AI Studio](https://aistudio.google.com)");
  });

  it("maps Gemini errors to readable Chinese hints", () => {
    expect(formatGeminiError(new Error("402 Your prepayment credits are depleted"))).toContain("402");
    expect(formatGeminiError(new Error("503 Service Unavailable"))).toContain("503");
    expect(formatGeminiError(new Error("429 RESOURCE_EXHAUSTED"))).toContain("429");
    expect(formatGeminiError(new Error("API_KEY_INVALID"))).toContain("API Key");
    expect(formatGeminiError(new Error("User location is not supported"))).toContain("地区");
  });
});

describe("ChatStore & history trimming", () => {
  it("persists state, accumulates tokens, and trims history by turn & char limits", () => {
    const dataDir = createTempDir();
    const store = new ChatStore({
      dataDir,
      defaultModel: "gemini-flash-latest",
      defaultSearchEnabled: false,
      maxHistoryTurns: 2,
      maxHistoryChars: 500,
    });

    store.appendTurn(1001, "q1", "a1", 10, 20);
    store.appendTurn(1001, "q2", "a2", 15, 25);
    store.appendTurn(1001, "q3", "a3", 30, 40);

    const reloaded = store.get(1001);
    expect(reloaded.history.map((m) => m.text)).toEqual(["q2", "a2", "q3", "a3"]);
    expect(reloaded.usage).toMatchObject({
      totalInputTokens: 55,
      totalOutputTokens: 85,
      requestCount: 3,
    });
    expect(reloaded.usage.byModel?.["gemini-flash-latest"]).toEqual({
      inputTokens: 55,
      outputTokens: 85,
      requestCount: 3,
    });

    store.resetHistory(1001);
    expect(store.get(1001).history).toEqual([]);
  });

  it("trims by character budget while keeping leading user role", () => {
    const history = trimHistory(
      [
        { role: "model", text: "orphan", timestamp: 1 },
        { role: "user", text: "a".repeat(100), timestamp: 2 },
        { role: "model", text: "b".repeat(100), timestamp: 3 },
        { role: "user", text: "short-q", timestamp: 4 },
        { role: "model", text: "short-a", timestamp: 5 },
      ],
      10,
      50
    );
    expect(history.map((m) => m.text)).toEqual(["short-q", "short-a"]);
  });

  it("persists global system prompt and resolves priority chat > user > global > default", () => {
    const dataDir = createTempDir();
    const storeOptions = {
      dataDir,
      defaultModel: "gemini-flash-latest",
      defaultSearchEnabled: false,
      maxHistoryTurns: 10,
      maxHistoryChars: 20000,
    };
    const store = new ChatStore(storeOptions);

    expect(store.resolveSystemPrompt(222, "env默认", 222)).toEqual({
      prompt: "env默认",
      source: "default",
    });

    store.setGlobalSystemPrompt("全局人设");
    // 重新实例化验证持久化到 global.json
    const reloadedStore = new ChatStore(storeOptions);
    expect(reloadedStore.getGlobalSystemPrompt()).toBe("全局人设");
    expect(reloadedStore.resolveSystemPrompt(222, "env默认", 222)).toEqual({
      prompt: "全局人设",
      source: "global",
    });

    reloadedStore.setSystemPrompt(222, "用户222专属");
    expect(reloadedStore.resolveSystemPrompt(222, "env默认", 222)).toEqual({
      prompt: "用户222专属",
      source: "user",
    });
    // 群聊无专属时回落到发言用户的专属设置
    expect(reloadedStore.resolveSystemPrompt(-1001, "env默认", 222)).toEqual({
      prompt: "用户222专属",
      source: "user",
    });
    // 群聊有专属时优先使用群聊专属
    reloadedStore.setSystemPrompt(-1001, "群聊专属");
    expect(reloadedStore.resolveSystemPrompt(-1001, "env默认", 222)).toEqual({
      prompt: "群聊专属",
      source: "chat",
    });

    expect(reloadedStore.listCustomSystemPrompts().map((e) => e.chatId)).toEqual([222, -1001]);
    expect(reloadedStore.clearAllCustomSystemPrompts()).toBe(2);
    expect(reloadedStore.listCustomSystemPrompts()).toEqual([]);
    expect(reloadedStore.resolveSystemPrompt(-1001, "env默认", 222)).toEqual({
      prompt: "全局人设",
      source: "global",
    });

    reloadedStore.setGlobalSystemPrompt(null);
    expect(reloadedStore.resolveSystemPrompt(222, "env默认", 222)).toEqual({
      prompt: "env默认",
      source: "default",
    });
  });
});

describe("Telegram bot integration", () => {
  function setupTestBot(
    allowedUserIds: number[],
    options?: {
      adminUserIds?: number[];
      geminiOverride?: Partial<GeminiClientLike>;
      stickers?: StickerCatalog;
      dnfGold?: DnfGoldService;
      vps?: VpsMonitor;
      telegraph?: TelegraphService;
      nonameTgLogPath?: string;
      businessMaxRecentMessages?: number;
      businessSummarizeBatchSize?: number;
      onApiCall?: (method: string, payload: Record<string, unknown>) => unknown | Promise<unknown>;
    }
  ) {
    const dataDir = createTempDir();
    const adminIds =
      options?.adminUserIds ?? (allowedUserIds.length > 0 ? [allowedUserIds[0]] : []);
    const config: AppConfig = {
      telegramBotToken: "123456:TEST_TOKEN",
      geminiApiKey: "test-key",
      useVertexAi: false,
      allowedUserIds: new Set(allowedUserIds),
      adminUserIds: new Set(adminIds),
      defaultModel: "gemini-flash-latest",
      defaultThinkingLevel: "default",
      maxHistoryTurns: 10,
      maxHistoryChars: 20000,
      maxMemories: 20,
      maxFileBytes: 10 * 1024 * 1024,
      defaultSearchEnabled: false,
      defaultStickerEnabled: true,
      stickerSetNames: ["AnimatedEmojies"],
      customEmojiSetNames: ["RestrictedEmoji"],
      defaultSystemPrompt: "默认提示词",
      businessTriggers: ["@哈基米", "@ai"],
      businessMaxRecentMessages: options?.businessMaxRecentMessages ?? 80,
      businessSummarizeBatchSize: options?.businessSummarizeBatchSize ?? 30,
      businessSummaryModel: null,
      timeZone: "Asia/Shanghai",
      maxRemindersPerUser: 30,
      styleLearnBatchSize: 30,
      dataDir,
      nonameTgLogPath: options?.nonameTgLogPath ?? path.join(dataDir, "noname-tg-visits.log"),
    };

    const store = new ChatStore({
      dataDir,
      defaultModel: config.defaultModel,
      defaultThinkingLevel: config.defaultThinkingLevel,
      defaultSearchEnabled: config.defaultSearchEnabled,
      defaultStickerEnabled: config.defaultStickerEnabled,
      maxHistoryTurns: config.maxHistoryTurns,
      maxHistoryChars: config.maxHistoryChars,
      maxMemories: config.maxMemories,
      businessMaxRecentMessages: config.businessMaxRecentMessages,
      businessSummarizeBatchSize: config.businessSummarizeBatchSize,
    });

    const streamCalls: StreamReplyInput[] = [];
    const gemini: GeminiClientLike = {
      streamReply: vi.fn(async (input: StreamReplyInput): Promise<GeminiReplyResult> => {
        streamCalls.push(input);
        await input.onTextDelta?.("你好，这是流式回复内容。");
        return {
          text: "你好，这是 **Gemini** 的回复。",
          sources: input.searchEnabled
            ? [{ title: "Google", uri: "https://www.google.com" }]
            : [],
          inputTokens: 42,
          outputTokens: 18,
        };
      }),
      listAvailableModels: vi.fn(async () => ["gemini-flash-latest", "gemini-2.5-pro"]),
      ...options?.geminiOverride,
    };

    const holidays = new CnHolidayCalendar({
      dataDir,
      fetcher: async () => [],
    });

    const reminders = new ReminderStore({
      dataDir,
      timeZone: config.timeZone,
      maxRemindersPerUser: config.maxRemindersPerUser,
      calendar: holidays,
    });

    const styles = new StyleStore({
      dataDir,
      learnBatchSize: config.styleLearnBatchSize,
    });

    const personas = new PersonaStore({ dataDir });

    const dnfGold =
      options?.dnfGold ??
      new DnfGoldService({
        fetcher: async () =>
          [
            '<h6 title="每一元人民币对应的物品数量。"><span>1元=68.50万金</span></h6>',
            '<h6 title="每一元人民币对应的物品数量。"><span>1元=66.20万金</span></h6>',
            '<h6 title="每一元人民币对应的物品数量。"><span>1元=66.00万金</span></h6>',
            '<label>收货比例：</label><span>1元=70.50万金</span>',
          ].join("\n"),
      });

    const vps =
      options?.vps ??
      new VpsMonitor({
        dataDir,
        cpuSampleMs: 5,
        probeFn: async (name) => ({
          name,
          ok: true,
          latencyMs: name.includes("Telegram") ? 32 : 58,
          statusCode: 200,
        }),
      });

    const bot = createBot({
      config,
      store,
      gemini,
      stickers: options?.stickers,
      holidays,
      reminders,
      styles,
      personas,
      dnfGold,
      vps,
      telegraph: options?.telegraph,
    });
    bot.botInfo = {
      id: 999999,
      is_bot: true,
      first_name: "GeminiTestBot",
      username: "gemini_test_bot",
      can_join_groups: true,
      can_read_all_group_messages: false,
      supports_inline_queries: false,
      can_connect_to_business: false,
      has_main_web_app: false,
    };

    const apiCalls: Array<{ method: string; payload: Record<string, unknown> }> = [];
    let nextMessageId = 100;

    bot.api.config.use(async (_prev, method, payload) => {
      const typedPayload = payload as Record<string, unknown>;
      apiCalls.push({ method, payload: typedPayload });
      if (options?.onApiCall) {
        const customResult = await options.onApiCall(method, typedPayload);
        if (customResult !== undefined) {
          return customResult as never;
        }
      }
      if (method === "sendMessage" || method === "sendSticker") {
        return {
          ok: true,
          result: {
            message_id: nextMessageId++,
            date: Math.floor(Date.now() / 1000),
            chat: { id: (typedPayload as { chat_id: number }).chat_id, type: "private" },
            text: (typedPayload as { text?: string }).text,
          },
        } as never;
      }
      if (method === "answerGuestQuery") {
        return {
          ok: true,
          result: {
            inline_message_id: "guest_inline_msg_1",
          },
        } as never;
      }
      if (method === "getBusinessConnection") {
        const connId = (payload as { business_connection_id: string }).business_connection_id;
        return {
          ok: true,
          result: {
            id: connId,
            user: { id: connId === "bc_unauth" ? 888 : 111, is_bot: false, first_name: "Owner" },
            user_chat_id: connId === "bc_unauth" ? 888 : 111,
            date: Math.floor(Date.now() / 1000),
            is_enabled: true,
          },
        } as never;
      }
      return { ok: true, result: true } as never;
    });

    return { bot, config, store, gemini, reminders, styles, personas, dnfGold, vps, streamCalls, apiCalls };
  }

  function makeTextUpdate(updateId: number, userId: number, text: string) {
    return {
      update_id: updateId,
      message: {
        message_id: updateId,
        date: Math.floor(Date.now() / 1000),
        chat: { id: userId, type: "private" as const, first_name: "User" },
        from: { id: userId, is_bot: false, first_name: "User" },
        text,
        entities: text.startsWith("/")
          ? [{ offset: 0, length: text.split(" ")[0].length, type: "bot_command" as const }]
          : undefined,
      },
    };
  }

  it("blocks unauthorized users from calling Gemini while allowing /id", async () => {
    const { bot, gemini, apiCalls } = setupTestBot([111]);

    await bot.handleUpdate(makeTextUpdate(1, 222, "你好 Gemini"));
    expect(gemini.streamReply).not.toHaveBeenCalled();
    expect(apiCalls.some((c) => String(c.payload.text).includes("222"))).toBe(true);

    await bot.handleUpdate(makeTextUpdate(2, 222, "/id"));
    expect(apiCalls.some((c) => String(c.payload.text).includes("未授权"))).toBe(true);
  });

  it("handles model switch, search toggle, chat flow, citations, and /reset", async () => {
    const { bot, store, streamCalls, apiCalls } = setupTestBot([111]);

    await bot.handleUpdate(makeTextUpdate(1, 111, "/model gemini-2.5-pro"));
    expect(store.get(111).model).toBe("gemini-2.5-pro");

    await bot.handleUpdate(makeTextUpdate(2, 111, "/search on"));
    expect(store.get(111).searchEnabled).toBe(true);

    await bot.handleUpdate(makeTextUpdate(3, 111, "今天有什么科技新闻？"));
    expect(streamCalls).toHaveLength(1);
    expect(streamCalls[0].model).toBe("gemini-2.5-pro");
    expect(streamCalls[0].searchEnabled).toBe(true);

    const editedReply = apiCalls.find(
      (c) => c.method === "editMessageText" && String(c.payload.text).includes("参考来源")
    );
    expect(editedReply).toBeDefined();
    expect(String(editedReply?.payload.text)).toContain("<b>Gemini</b>");

    expect(store.get(111).history).toHaveLength(2);
    expect(store.get(111).usage.totalInputTokens).toBe(42);

    await bot.handleUpdate(makeTextUpdate(4, 111, "/reset"));
    expect(store.get(111).history).toHaveLength(0);
  });

  it("supports inline mode (like Mira Bot) and group @mention triggering", async () => {
    const { bot, store, streamCalls, apiCalls } = setupTestBot([111]);

    // 1. 内联输入时不直接调用 Gemini，只返回两张快捷卡片
    await bot.handleUpdate({
      update_id: 10,
      inline_query: {
        id: "iq_1",
        from: { id: 111, is_bot: false, first_name: "User" },
        query: "今天上海天气",
        offset: "",
      },
    });
    expect(streamCalls).toHaveLength(0);
    const inlineAnswer = apiCalls.find((c) => c.method === "answerInlineQuery");
    expect(inlineAnswer).toBeDefined();
    expect((inlineAnswer?.payload.results as unknown[]).length).toBe(2);

    // 2. 点击内联卡片后触发 Gemini 并流式刷新到聊天框，且不污染私聊历史
    await bot.handleUpdate({
      update_id: 11,
      chosen_inline_result: {
        result_id: "ask_search",
        from: { id: 111, is_bot: false, first_name: "User" },
        inline_message_id: "inline_msg_abc",
        query: "今天上海天气",
      },
    });
    expect(streamCalls).toHaveLength(1);
    expect(streamCalls[0].searchEnabled).toBe(true);
    expect(streamCalls[0].history).toEqual([]);
    const inlineEdit = apiCalls.find(
      (c) =>
        c.method === "editMessageText" &&
        c.payload.inline_message_id === "inline_msg_abc" &&
        String(c.payload.text).includes("参考来源")
    );
    expect(inlineEdit).toBeDefined();
    expect(store.get(111).history).toHaveLength(0);
    expect(store.get(111).usage.requestCount).toBe(1);

    // 3. 群聊中未 @机器人 时安静忽略，@机器人 时去掉 @ 正常回复
    await bot.handleUpdate({
      update_id: 12,
      message: {
        message_id: 12,
        date: Math.floor(Date.now() / 1000),
        chat: { id: -1001, type: "supergroup", title: "Friends" },
        from: { id: 111, is_bot: false, first_name: "User" },
        text: "晚上吃什么",
      },
    });
    expect(streamCalls).toHaveLength(1);

    await bot.handleUpdate({
      update_id: 13,
      message: {
        message_id: 13,
        date: Math.floor(Date.now() / 1000),
        chat: { id: -1001, type: "supergroup", title: "Friends" },
        from: { id: 111, is_bot: false, first_name: "User" },
        text: "@gemini_test_bot 推荐一家火锅",
      },
    });
    expect(streamCalls).toHaveLength(2);
    expect(streamCalls[1].userText).toBe("推荐一家火锅");
  });

  it("supports Telegram Guest Mode (guest_message + answerGuestQuery, like Mira Bot)", async () => {
    const { bot, store, streamCalls, apiCalls } = setupTestBot([111]);

    // 未授权用户的 guest_message 直接忽略
    await bot.handleUpdate({
      update_id: 20,
      guest_message: {
        message_id: 20,
        date: Math.floor(Date.now() / 1000),
        guest_query_id: "gq_unauth",
        chat: { id: 999, type: "private", first_name: "Friend" },
        from: { id: 222, is_bot: false, first_name: "Stranger" },
        text: "@gemini_test_bot 你好",
      },
    });
    expect(streamCalls).toHaveLength(0);

    // 授权用户在朋友私聊中 @机器人（并引用朋友消息），调用 answerGuestQuery 并流式刷新
    await bot.handleUpdate({
      update_id: 21,
      guest_message: {
        message_id: 21,
        date: Math.floor(Date.now() / 1000),
        guest_query_id: "gq_ok_1",
        chat: { id: 999, type: "private", first_name: "Friend" },
        from: { id: 111, is_bot: false, first_name: "Owner" },
        text: "@gemini_test_bot 翻译成英文",
        reply_to_message: {
          message_id: 19,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 999, type: "private", first_name: "Friend" },
          from: { id: 999, is_bot: false, first_name: "Friend" },
          text: "今天天气真好",
        },
      },
    });

    expect(apiCalls.some((c) => c.method === "answerGuestQuery" && c.payload.guest_query_id === "gq_ok_1")).toBe(
      true
    );
    expect(streamCalls).toHaveLength(1);
    expect(streamCalls[0].userText).toContain("今天天气真好");
    expect(streamCalls[0].userText).toContain("翻译成英文");

    const guestEdit = apiCalls.find(
      (c) =>
        c.method === "editMessageText" &&
        c.payload.inline_message_id === "guest_inline_msg_1" &&
        String(c.payload.text).includes("<b>Gemini</b>")
    );
    expect(guestEdit).toBeDefined();
    expect(store.get(111).usage.requestCount).toBe(1);
  });

  it("supports Guest Mode direct sticker replies without calling Gemini", async () => {
    const stickers = new StickerCatalog();
    await stickers.loadSets(
      {
        getStickerSet: async (name) => ({
          name,
          sticker_type: "regular",
          stickers: [
            { file_id: "sticker_laugh_1", emoji: "😂" },
            { file_id: "sticker_thumb_1", emoji: "👍" },
          ],
        }),
      },
      ["AnimatedEmojies"],
      []
    );

    const { bot, streamCalls, apiCalls } = setupTestBot([111], { stickers });

    await bot.handleUpdate({
      update_id: 30,
      guest_message: {
        message_id: 30,
        date: Math.floor(Date.now() / 1000),
        guest_query_id: "gq_st_1",
        chat: { id: 999, type: "private", first_name: "Friend" },
        from: { id: 111, is_bot: false, first_name: "Owner" },
        text: "@gemini_test_bot 发个笑死表情包",
      },
    });

    await bot.handleUpdate({
      update_id: 31,
      guest_message: {
        message_id: 31,
        date: Math.floor(Date.now() / 1000),
        guest_query_id: "gq_st_2",
        chat: { id: 999, type: "private", first_name: "Friend" },
        from: { id: 111, is_bot: false, first_name: "Owner" },
        text: "@gemini_test_bot /st 赞",
      },
    });

    expect(streamCalls).toHaveLength(0);
    const st1 = apiCalls.find(
      (c) => c.method === "answerGuestQuery" && c.payload.guest_query_id === "gq_st_1"
    );
    const st2 = apiCalls.find(
      (c) => c.method === "answerGuestQuery" && c.payload.guest_query_id === "gq_st_2"
    );
    expect(st1?.payload.result).toMatchObject({
      type: "sticker",
      sticker_file_id: "sticker_laugh_1",
    });
    expect(st2?.payload.result).toMatchObject({
      type: "sticker",
      sticker_file_id: "sticker_thumb_1",
    });
  });

  it("enhances Guest Mode text with <tg-emoji> and falls back cleanly if Telegram rejects custom emoji", async () => {
    const stickers = new StickerCatalog();
    await stickers.loadSets(
      {
        getStickerSet: async (name) => ({
          name,
          sticker_type: "custom_emoji",
          stickers: [{ file_id: "ce_file_1", emoji: "😂", custom_emoji_id: "999888777" }],
        }),
      },
      [],
      ["RestrictedEmoji"]
    );

    const { bot, apiCalls } = setupTestBot([111], {
      stickers,
      geminiOverride: {
        streamReply: vi.fn(async () => ({
          text: "哈哈 😂 这确实很棒",
          sources: [],
          inputTokens: 10,
          outputTokens: 12,
        })),
      },
      onApiCall: (method, payload) => {
        if (method === "editMessageText" && String(payload.text).includes("<tg-emoji")) {
          return {
            ok: false,
            error_code: 400,
            description: "Bad Request: CUSTOM_EMOJI_INVALID",
          };
        }
        return undefined;
      },
    });

    await bot.handleUpdate({
      update_id: 40,
      guest_message: {
        message_id: 40,
        date: Math.floor(Date.now() / 1000),
        guest_query_id: "gq_ce_1",
        chat: { id: 999, type: "private", first_name: "Friend" },
        from: { id: 111, is_bot: false, first_name: "Owner" },
        text: "@gemini_test_bot 讲个笑话",
      },
    });

    const edits = apiCalls.filter(
      (c) => c.method === "editMessageText" && c.payload.inline_message_id === "guest_inline_msg_1"
    );
    expect(edits.some((c) => String(c.payload.text).includes('<tg-emoji emoji-id="999888777">😂'))).toBe(
      true
    );
    const fallbackEdit = edits.find(
      (c) =>
        c.payload.parse_mode === "HTML" &&
        !String(c.payload.text).includes("<tg-emoji") &&
        String(c.payload.text).includes("哈哈 😂 这确实很棒")
    );
    expect(fallbackEdit).toBeDefined();
  });

  it("handles private chat sticker/reaction directives, incoming user stickers, and /sticker off", async () => {
    const stickers = new StickerCatalog();
    await stickers.loadSets(
      {
        getStickerSet: async (name) => ({
          name,
          sticker_type: "regular",
          stickers: [{ file_id: "st_laugh_99", emoji: "😂" }],
        }),
      },
      ["AnimatedEmojies"],
      []
    );

    const { bot, store, streamCalls, apiCalls } = setupTestBot([111], {
      stickers,
      geminiOverride: {
        streamReply: vi.fn(async (input) => {
          streamCalls.push(input);
          await input.onTextDelta?.("太逗了 [[sticker:😂");
          return {
            text: "太逗了！\n[[sticker:😂]] [[react:👍]]",
            sources: [],
            inputTokens: 15,
            outputTokens: 10,
          };
        }),
      },
    });

    // 1. 普通私聊：解析贴纸+表态，并确保预览和历史都不带控制标签
    await bot.handleUpdate(makeTextUpdate(50, 111, "讲个冷笑话"));
    expect(apiCalls.some((c) => c.method === "sendSticker" && c.payload.sticker === "st_laugh_99")).toBe(
      true
    );
    expect(
      apiCalls.some(
        (c) =>
          c.method === "setMessageReaction" &&
          c.payload.message_id === 50 &&
          JSON.stringify(c.payload.reaction).includes("👍")
      )
    ).toBe(true);
    const previews = apiCalls.filter(
      (c) => c.method === "editMessageText" && String(c.payload.text).includes("▌")
    );
    expect(previews.every((p) => !String(p.payload.text).includes("[["))).toBe(true);
    expect(store.get(111).history[1].text).toBe("太逗了！");

    // 2. 用户直接发来一张贴纸
    await bot.handleUpdate({
      update_id: 51,
      message: {
        message_id: 51,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 111, type: "private", first_name: "User" },
        from: { id: 111, is_bot: false, first_name: "User" },
        sticker: {
          file_id: "user_st_1",
          file_unique_id: "uniq_1",
          type: "regular",
          width: 512,
          height: 512,
          is_animated: true,
          is_video: false,
          emoji: "🦆",
          set_name: "Duck",
        },
      },
    });
    expect(streamCalls).toHaveLength(2);
    expect(streamCalls[1].userText).toContain("🦆");
    expect(streamCalls[1].userText).toContain("Duck");

    // 3. /sticker off 关闭后不再发送贴纸与表态
    const stickerCountBefore = apiCalls.filter((c) => c.method === "sendSticker").length;
    await bot.handleUpdate(makeTextUpdate(52, 111, "/sticker off"));
    expect(store.get(111).stickerEnabled).toBe(false);
    await bot.handleUpdate(makeTextUpdate(53, 111, "再来一个"));
    expect(apiCalls.filter((c) => c.method === "sendSticker").length).toBe(stickerCountBefore);
  });

  it("matches synonym emojis in higher-priority sticker set for Guest Mode phrases and falls back on sticker API error", async () => {
    const stickers = new StickerCatalog();
    await stickers.loadSets(
      {
        getStickerSet: async (name) => {
          if (name === "ccpyyds") {
            return {
              name,
              sticker_type: "regular",
              stickers: [{ file_id: "ccp_cat_scared", emoji: "🙀" }],
            };
          }
          return {
            name,
            sticker_type: "regular",
            stickers: [{ file_id: "official_scared", emoji: "😱" }],
          };
        },
      },
      ["ccpyyds", "AnimatedEmojies"],
      []
    );

    const { bot, streamCalls, apiCalls } = setupTestBot([111], { stickers });
    await bot.handleUpdate({
      update_id: 60,
      guest_message: {
        message_id: 60,
        date: Math.floor(Date.now() / 1000),
        guest_query_id: "gq_scared_1",
        chat: { id: 999, type: "private", first_name: "Friend" },
        from: { id: 111, is_bot: false, first_name: "Owner" },
        text: "@gemini_test_bot 发个害怕的表情",
      },
    });

    expect(streamCalls).toHaveLength(0);
    const scaredCall = apiCalls.find(
      (c) => c.method === "answerGuestQuery" && c.payload.guest_query_id === "gq_scared_1"
    );
    expect(scaredCall?.payload.result).toMatchObject({
      type: "sticker",
      sticker_file_id: "ccp_cat_scared",
    });

    // 若 answerGuestQuery(sticker) 失败，自动回退为正常文字回复
    const fallbackSetup = setupTestBot([111], {
      stickers,
      onApiCall: (method, payload) => {
        const res = payload.result as { type?: string } | undefined;
        if (method === "answerGuestQuery" && res?.type === "sticker") {
          return {
            ok: false,
            error_code: 400,
            description: "Bad Request: STICKER_DOCUMENT_INVALID",
          };
        }
        return undefined;
      },
    });
    await fallbackSetup.bot.handleUpdate({
      update_id: 61,
      guest_message: {
        message_id: 61,
        date: Math.floor(Date.now() / 1000),
        guest_query_id: "gq_scared_fallback",
        chat: { id: 999, type: "private", first_name: "Friend" },
        from: { id: 111, is_bot: false, first_name: "Owner" },
        text: "@gemini_test_bot 发个害怕的表情",
      },
    });

    expect(fallbackSetup.streamCalls).toHaveLength(1);
    expect(
      fallbackSetup.apiCalls.some(
        (c) =>
          c.method === "answerGuestQuery" &&
          c.payload.guest_query_id === "gq_scared_fallback" &&
          (c.payload.result as { type?: string }).type === "article"
      )
    ).toBe(true);
  });

  it("restricts /system to admins and lets admin manage global and per-user system prompts", async () => {
    const { bot, store, streamCalls, apiCalls } = setupTestBot([111, 222, 333], {
      adminUserIds: [111],
    });

    // 1. 普通白名单用户 222 无法使用 /system（包括查看、全局、指定用户）
    await bot.handleUpdate(makeTextUpdate(100, 222, "/system"));
    await bot.handleUpdate(makeTextUpdate(101, 222, "/system global 越权修改"));
    await bot.handleUpdate(makeTextUpdate(102, 222, "/system user 333 越权修改"));
    expect(store.getGlobalSystemPrompt()).toBeNull();
    expect(store.get(333).systemPrompt).toBeNull();
    expect(
      apiCalls.filter(
        (c) => c.method === "sendMessage" && String(c.payload.text).includes("仅管理员可使用 /system")
      ).length
    ).toBe(3);

    // /id 显示管理员与普通用户标识；/help 对普通用户隐藏 /system
    await bot.handleUpdate(makeTextUpdate(103, 111, "/id"));
    await bot.handleUpdate(makeTextUpdate(104, 222, "/id"));
    await bot.handleUpdate(makeTextUpdate(105, 222, "/help"));
    expect(
      apiCalls.some(
        (c) =>
          c.method === "sendMessage" &&
          c.payload.chat_id === 111 &&
          String(c.payload.text).includes("管理员")
      )
    ).toBe(true);
    const nonAdminHelp = apiCalls.find(
      (c) =>
        c.method === "sendMessage" &&
        c.payload.chat_id === 222 &&
        String(c.payload.text).includes("常用命令")
    );
    expect(String(nonAdminHelp?.payload.text)).not.toContain("/system");

    // 2. 管理员 111 设置多行全局 system，所有用户（私聊/群聊/内联/访客模式）均立即生效
    await bot.handleUpdate(makeTextUpdate(106, 111, "/system global 第一行全局规则\n第二行全局规则"));
    expect(store.getGlobalSystemPrompt()).toBe("第一行全局规则\n第二行全局规则");

    await bot.handleUpdate(makeTextUpdate(107, 222, "你好"));
    expect(streamCalls[0].systemPrompt).toContain("第一行全局规则\n第二行全局规则");

    // 3. 管理员 111 为用户 222 设置专属 system，用户 222 在私聊、访客模式、内联和无专属群聊中均生效，而 333 仍使用全局
    await bot.handleUpdate(makeTextUpdate(108, 111, "/system user 222 你是用户222的专属助手"));
    expect(store.get(222).systemPrompt).toBe("你是用户222的专属助手");

    await bot.handleUpdate(makeTextUpdate(109, 222, "测试私聊专属"));
    expect(streamCalls[1].systemPrompt).toContain("你是用户222的专属助手");

    await bot.handleUpdate({
      update_id: 110,
      guest_message: {
        message_id: 110,
        date: Math.floor(Date.now() / 1000),
        guest_query_id: "gq_sys_222",
        chat: { id: 888, type: "private", first_name: "Friend" },
        from: { id: 222, is_bot: false, first_name: "User222" },
        text: "@gemini_test_bot 访客模式测试",
      },
    });
    expect(streamCalls[2].systemPrompt).toContain("你是用户222的专属助手");

    await bot.handleUpdate({
      update_id: 111,
      chosen_inline_result: {
        result_id: "ask_default",
        from: { id: 222, is_bot: false, first_name: "User222" },
        inline_message_id: "inline_sys_222",
        query: "内联模式测试",
      },
    });
    expect(streamCalls[3].systemPrompt).toContain("你是用户222的专属助手");

    await bot.handleUpdate(makeTextUpdate(112, 333, "测试用户333跟随全局"));
    expect(streamCalls[4].systemPrompt).toContain("第一行全局规则\n第二行全局规则");

    // 4. 管理员设置群聊 -1001 专属后，群内优先使用群聊专属；/system list 能完整展示
    await bot.handleUpdate(makeTextUpdate(113, 111, "/system user -1001 群聊专属人设"));
    await bot.handleUpdate({
      update_id: 114,
      message: {
        message_id: 114,
        date: Math.floor(Date.now() / 1000),
        chat: { id: -1001, type: "supergroup", title: "Team" },
        from: { id: 222, is_bot: false, first_name: "User222" },
        text: "@gemini_test_bot 群里你好",
      },
    });
    expect(streamCalls[5].systemPrompt).toContain("群聊专属人设");

    await bot.handleUpdate(makeTextUpdate(115, 111, "/system list"));
    const listReply = apiCalls
      .filter((c) => c.method === "sendMessage" && c.payload.chat_id === 111)
      .at(-1);
    expect(String(listReply?.payload.text)).toContain("222");
    expect(String(listReply?.payload.text)).toContain("-1001");
    expect(String(listReply?.payload.text)).toContain("333");

    // 5. 清除用户 222 专属 -> 恢复全局；resetall 清空剩余专属；global reset 恢复 .env 默认
    await bot.handleUpdate(makeTextUpdate(116, 111, "/system user 222 reset"));
    expect(store.get(222).systemPrompt).toBeNull();
    await bot.handleUpdate(makeTextUpdate(117, 222, "清除后测试"));
    expect(streamCalls[6].systemPrompt).toContain("第一行全局规则\n第二行全局规则");

    await bot.handleUpdate(makeTextUpdate(118, 111, "/system resetall"));
    expect(store.listCustomSystemPrompts()).toEqual([]);

    await bot.handleUpdate(makeTextUpdate(119, 111, "/system global reset"));
    expect(store.getGlobalSystemPrompt()).toBeNull();
    await bot.handleUpdate(makeTextUpdate(120, 222, "全部重置后测试"));
    expect(streamCalls[7].systemPrompt).toContain("默认提示词");
  });

  it("supports switching to gemini-helium via aliases and /think minimal", async () => {
    const { bot, store, streamCalls } = setupTestBot([111]);

    await bot.handleUpdate(makeTextUpdate(1, 111, "/model 氦"));
    expect(store.get(111).model).toBe("gemini-helium");

    await bot.handleUpdate(makeTextUpdate(2, 111, "/model gemini-4-helium"));
    expect(store.get(111).model).toBe("gemini-helium");

    await bot.handleUpdate(makeTextUpdate(3, 111, "/model helium"));
    expect(store.get(111).model).toBe("gemini-helium");

    await bot.handleUpdate(makeTextUpdate(4, 111, "/think minimal"));
    expect(store.get(111).thinkingLevel).toBe("minimal");

    await bot.handleUpdate(makeTextUpdate(5, 111, "测试氦模型"));
    expect(streamCalls).toHaveLength(1);
    expect(streamCalls[0].model).toBe("gemini-helium");
    expect(streamCalls[0].thinkingLevel).toBe("minimal");
  });

  it("caps non-admin users at gemini-helium across /model menu, manual input, callbacks, and runtime calls", async () => {
    const { bot, store, streamCalls, apiCalls } = setupTestBot([111, 222], {
      adminUserIds: [111],
      geminiOverride: {
        listAvailableModels: vi.fn(async () => [
          "gemini-helium",
          "gemini-4-hydrogen",
          "gemini-4-neon",
          "gemini-4-argon",
          "gemini-4-carbon",
          "gemini-2.5-pro",
          "gemini-2.5-flash",
        ]),
      },
    });

    // 1. 管理员 111 可以切换到任意高阶模型，且 /model 菜单能看到全部模型
    await bot.handleUpdate(makeTextUpdate(1, 111, "/model gemini-4-neon"));
    expect(store.get(111).model).toBe("gemini-4-neon");

    apiCalls.length = 0;
    await bot.handleUpdate(makeTextUpdate(2, 111, "/model"));
    const adminMenuMarkup = JSON.stringify(apiCalls[apiCalls.length - 1]?.payload.reply_markup);
    expect(adminMenuMarkup).toContain("gemini-4-neon");
    expect(adminMenuMarkup).toContain("gemini-4-carbon");
    expect(adminMenuMarkup).toContain("gemini-2.5-pro");

    // 2. 普通用户 222 只能看到 <= 氦 的模型，手输高阶模型或别名会被拦截
    apiCalls.length = 0;
    await bot.handleUpdate(makeTextUpdate(3, 222, "/model"));
    const userMenuMarkup = JSON.stringify(apiCalls[apiCalls.length - 1]?.payload.reply_markup);
    expect(userMenuMarkup).toContain("gemini-helium");
    expect(userMenuMarkup).toContain("gemini-4-hydrogen");
    expect(userMenuMarkup).toContain("gemini-2.5-flash");
    expect(userMenuMarkup).not.toContain("gemini-4-neon");
    expect(userMenuMarkup).not.toContain("gemini-4-argon");
    expect(userMenuMarkup).not.toContain("gemini-4-carbon");
    expect(userMenuMarkup).not.toContain("gemini-2.5-pro");

    await bot.handleUpdate(makeTextUpdate(4, 222, "/model gemini-4-neon"));
    await bot.handleUpdate(makeTextUpdate(5, 222, "/model 碳"));
    await bot.handleUpdate(makeTextUpdate(6, 222, "/model gemini-2.5-pro"));
    expect(store.get(222).model).toBe("gemini-flash-latest");

    // 可以正常切换到氦模型
    await bot.handleUpdate(makeTextUpdate(7, 222, "/model 氦"));
    expect(store.get(222).model).toBe("gemini-helium");

    // 3. 普通用户点击历史消息中的高阶模型回调按钮会被弹窗拦截
    apiCalls.length = 0;
    await bot.handleUpdate({
      update_id: 8,
      callback_query: {
        id: "cb_block_neon",
        from: { id: 222, is_bot: false, first_name: "User222" },
        chat_instance: "ci_222",
        message: {
          message_id: 99,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 222, type: "private", first_name: "User222" },
          text: "model menu",
        },
        data: "set_model:gemini-4-neon",
      },
    });
    expect(store.get(222).model).toBe("gemini-helium");
    expect(
      apiCalls.some(
        (c) =>
          c.method === "answerCallbackQuery" &&
          c.payload.show_alert === true &&
          String(c.payload.text).includes("仅管理员")
      )
    ).toBe(true);

    // 4. 即使历史存档中已有高阶模型，普通用户在私聊、内联、访客和群聊中也会在运行时自动封顶为 gemini-helium
    store.setModel(222, "gemini-4-carbon");
    await bot.handleUpdate(makeTextUpdate(9, 222, "私聊测试封顶"));
    expect(streamCalls[0].model).toBe(NON_ADMIN_MAX_MODEL);

    await bot.handleUpdate({
      update_id: 10,
      guest_message: {
        message_id: 10,
        date: Math.floor(Date.now() / 1000),
        guest_query_id: "gq_cap_222",
        chat: { id: 888, type: "private", first_name: "Friend" },
        from: { id: 222, is_bot: false, first_name: "User222" },
        text: "@gemini_test_bot 访客测试封顶",
      },
    });
    expect(streamCalls[1].model).toBe(NON_ADMIN_MAX_MODEL);

    await bot.handleUpdate({
      update_id: 11,
      chosen_inline_result: {
        result_id: "ask_default",
        from: { id: 222, is_bot: false, first_name: "User222" },
        inline_message_id: "inline_cap_222",
        query: "内联测试封顶",
      },
    });
    expect(streamCalls[2].model).toBe(NON_ADMIN_MAX_MODEL);

    // 群聊被管理员设为 gemini-4-neon：管理员发消息用 neon，普通用户在同群发消息自动封顶为 helium
    store.setModel(-10099, "gemini-4-neon");
    await bot.handleUpdate({
      update_id: 12,
      message: {
        message_id: 12,
        date: Math.floor(Date.now() / 1000),
        chat: { id: -10099, type: "supergroup", title: "Group" },
        from: { id: 111, is_bot: false, first_name: "Admin" },
        text: "@gemini_test_bot 管理员群聊",
      },
    });
    expect(streamCalls[3].model).toBe("gemini-4-neon");

    await bot.handleUpdate({
      update_id: 13,
      message: {
        message_id: 13,
        date: Math.floor(Date.now() / 1000),
        chat: { id: -10099, type: "supergroup", title: "Group" },
        from: { id: 222, is_bot: false, first_name: "User222" },
        text: "@gemini_test_bot 普通用户群聊",
      },
    });
    expect(streamCalls[4].model).toBe(NON_ADMIN_MAX_MODEL);
  });

  it("supports /think level switching, /memory persistence across /reset, and admin /usage all", async () => {
    const { bot, store, streamCalls, apiCalls } = setupTestBot([111, 222], {
      adminUserIds: [111],
    });

    // 1. 切换模型与思考深度，确认透传给 Gemini
    await bot.handleUpdate(makeTextUpdate(1, 111, "/model gemini-4-hydrogen"));
    await bot.handleUpdate(makeTextUpdate(2, 111, "/think low"));
    expect(store.get(111).thinkingLevel).toBe("low");

    // 2. 添加长期记忆，验证跨 /reset 保留并注入私聊与访客模式
    await bot.handleUpdate(makeTextUpdate(3, 111, "/memory add 我叫阿明，常住上海"));
    await bot.handleUpdate(makeTextUpdate(4, 111, "/memory 写代码优先用 TypeScript"));
    expect(store.get(111).memories).toHaveLength(2);

    await bot.handleUpdate(makeTextUpdate(5, 111, "帮我写个工具函数"));
    expect(streamCalls).toHaveLength(1);
    expect(streamCalls[0].thinkingLevel).toBe("low");
    expect(streamCalls[0].systemPrompt).toContain("我叫阿明，常住上海");
    expect(streamCalls[0].systemPrompt).toContain("写代码优先用 TypeScript");

    // /reset 清空历史，但不清空长期记忆
    await bot.handleUpdate(makeTextUpdate(6, 111, "/reset"));
    expect(store.get(111).history).toHaveLength(0);
    expect(store.get(111).memories).toHaveLength(2);

    // 访客模式同样携带思考深度与长期记忆，并按模型记录用量
    await bot.handleUpdate({
      update_id: 7,
      guest_message: {
        message_id: 7,
        date: Math.floor(Date.now() / 1000),
        guest_query_id: "gq_mem_1",
        chat: { id: 999, type: "private", first_name: "Friend" },
        from: { id: 111, is_bot: false, first_name: "Admin" },
        text: "@gemini_test_bot 推荐个周末去处",
      },
    });
    expect(streamCalls).toHaveLength(2);
    expect(streamCalls[1].thinkingLevel).toBe("low");
    expect(streamCalls[1].systemPrompt).toContain("我叫阿明，常住上海");

    // 删除第 1 条记忆
    await bot.handleUpdate(makeTextUpdate(8, 111, "/memory del 1"));
    expect(store.get(111).memories.map((m) => m.text)).toEqual(["写代码优先用 TypeScript"]);

    // 用户 222 发一次消息产生用量，然后测试 /usage all 权限与账单汇总
    await bot.handleUpdate(makeTextUpdate(9, 222, "/model gemini-helium"));
    await bot.handleUpdate(makeTextUpdate(10, 222, "你好"));

    apiCalls.length = 0;
    await bot.handleUpdate(makeTextUpdate(11, 222, "/usage all"));
    expect(String(apiCalls[apiCalls.length - 1]?.payload.text)).toContain("仅管理员");

    apiCalls.length = 0;
    await bot.handleUpdate(makeTextUpdate(12, 111, "/usage all"));
    const globalBillingText = String(apiCalls[apiCalls.length - 1]?.payload.text);
    expect(globalBillingText).toContain("全局用量账单汇总");
    expect(globalBillingText).toContain("111");
    expect(globalBillingText).toContain("222");
    expect(globalBillingText).toContain("$");

    // 个人 /usage 显示估算费用与分模型明细
    apiCalls.length = 0;
    await bot.handleUpdate(makeTextUpdate(13, 111, "/usage"));
    const personalUsageText = String(apiCalls[apiCalls.length - 1]?.payload.text);
    expect(personalUsageText).toContain("估算累计费用");
    expect(personalUsageText).toContain("gemini-4-hydrogen");
    expect(personalUsageText).toContain("思考深度");
  });

  it("summarizes web & YouTube links via /sum, bare links, and Guest Mode quoted links", async () => {
    const { bot, streamCalls, apiCalls } = setupTestBot([111]);

    // 1. 直接丢一条纯网页链接 -> 自动启用 urlContext 并注入结构化总结提示词
    await bot.handleUpdate(makeTextUpdate(1, 111, "https://example.com/blog/ai-2026"));
    expect(streamCalls).toHaveLength(1);
    expect(streamCalls[0].urlContextEnabled).toBe(true);
    expect(streamCalls[0].youtubeUrls).toEqual([]);
    expect(streamCalls[0].userText).toContain("一句话核心结论");
    expect(
      apiCalls.some((c) => c.method === "sendMessage" && String(c.payload.text).includes("正在读取链接"))
    ).toBe(true);

    // 2. /sum 总结 YouTube 链接 + 补充要求 -> 通过 youtubeUrls (fileData) 传入
    await bot.handleUpdate(
      makeTextUpdate(2, 111, "/sum https://youtu.be/dQw4w9WgXcQ 用三句话讲重点")
    );
    expect(streamCalls).toHaveLength(2);
    expect(streamCalls[1].urlContextEnabled).toBe(false);
    expect(streamCalls[1].youtubeUrls).toEqual(["https://youtu.be/dQw4w9WgXcQ"]);
    expect(streamCalls[1].userText).toContain("用三句话讲重点");

    // 3. 访客模式引用朋友发的一条网页链接 + @机器人 总结一下
    await bot.handleUpdate({
      update_id: 3,
      guest_message: {
        message_id: 3,
        date: Math.floor(Date.now() / 1000),
        guest_query_id: "gq_url_1",
        chat: { id: 999, type: "private", first_name: "Friend" },
        from: { id: 111, is_bot: false, first_name: "Owner" },
        text: "@gemini_test_bot 帮我总结一下这篇",
        reply_to_message: {
          message_id: 2,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 999, type: "private", first_name: "Friend" },
          from: { id: 999, is_bot: false, first_name: "Friend" },
          text: "快看这个开源项目 https://github.com/64xi/telegram-gemini-bot",
        },
      },
    });
    expect(streamCalls).toHaveLength(3);
    expect(streamCalls[2].urlContextEnabled).toBe(true);
    expect(streamCalls[2].userText).toContain("https://github.com/64xi/telegram-gemini-bot");
  });

  it("supports Telegram Business Mode with @哈基米 trigger, silent buffering, and rolling summary compression", async () => {
    const { bot, store, streamCalls, apiCalls } = setupTestBot([111], {
      businessMaxRecentMessages: 4,
      businessSummarizeBatchSize: 2,
      geminiOverride: {
        streamReply: vi.fn(async (input: StreamReplyInput): Promise<GeminiReplyResult> => {
          streamCalls.push(input);
          if (input.userText.includes("新增需要压缩的旧对话")) {
            return {
              text: "前情提要：Owner 和小美约好周五晚上一起去吃重庆火锅。",
              sources: [],
              inputTokens: 20,
              outputTokens: 15,
            };
          }
          return {
            text: "没问题，记住你们周五吃重庆火锅！",
            sources: [],
            inputTokens: 50,
            outputTokens: 20,
          };
        }),
      },
    });

    const makeBizMsg = (
      updateId: number,
      from: { id: number; first_name: string },
      text: string,
      extra?: Record<string, unknown>
    ) => ({
      update_id: updateId,
      business_message: {
        message_id: updateId,
        date: Math.floor(Date.now() / 1000),
        business_connection_id: "bc_owner_111",
        chat: { id: 555, type: "private" as const, first_name: "小美" },
        from: { ...from, is_bot: false },
        text,
        ...extra,
      },
    });

    // 1. 机器人自身发出的消息与未授权 Business 主人直接忽略
    await bot.handleUpdate(
      makeBizMsg(1, { id: 111, first_name: "Owner" }, "@哈基米 自循环测试", {
        sender_business_bot: { id: 999999, is_bot: true, first_name: "GeminiTestBot" },
      })
    );
    await bot.handleUpdate({
      update_id: 2,
      business_message: {
        message_id: 2,
        date: Math.floor(Date.now() / 1000),
        business_connection_id: "bc_unauth",
        chat: { id: 777, type: "private", first_name: "Other" },
        from: { id: 888, is_bot: false, first_name: "Stranger" },
        text: "@哈基米 你好",
      },
    });
    expect(streamCalls).toHaveLength(0);

    // 2. 双方正常私聊 6 条（超过 4 条原文窗口 -> 溢出 2 条进入待压缩队列，但平时不调 Gemini，0 费用）
    await bot.handleUpdate(makeBizMsg(10, { id: 111, first_name: "Owner" }, "周五晚上吃什么？"));
    await bot.handleUpdate(makeBizMsg(11, { id: 555, first_name: "小美" }, "我想吃重庆火锅！"));
    await bot.handleUpdate(makeBizMsg(12, { id: 111, first_name: "Owner" }, "行，那我订七点的位子"));
    await bot.handleUpdate(makeBizMsg(13, { id: 555, first_name: "小美" }, "好呀，别点太辣的锅底"));
    await bot.handleUpdate(makeBizMsg(14, { id: 111, first_name: "Owner" }, "鸳鸯锅没问题"));
    await bot.handleUpdate(makeBizMsg(15, { id: 555, first_name: "小美" }, "顺便带杯奶茶"));
    expect(streamCalls).toHaveLength(0);
    expect(store.getBusinessState(111, 555).recentMessages).toHaveLength(4);
    expect(store.getBusinessState(111, 555).pendingOverflow).toHaveLength(2);

    // 3. 好友（不在白名单，但处于授权主人的 Business 私聊里）发 "@哈基米" 召唤
    // 应先自动触发 low 深度滚动摘要压缩，再带着「前情提要 + 近期原文」回复并透传 business_connection_id
    await bot.handleUpdate(
      makeBizMsg(16, { id: 555, first_name: "小美" }, "@哈基米 总结一下我们周五的安排")
    );
    expect(streamCalls).toHaveLength(2);
    expect(streamCalls[0].thinkingLevel).toBe("low");
    expect(streamCalls[0].userText).toContain("重庆火锅");
    expect(streamCalls[1].userText).toContain("更早的前情提要");
    expect(streamCalls[1].userText).toContain("周五晚上一起去吃重庆火锅");
    expect(streamCalls[1].userText).toContain("鸳鸯锅没问题");
    expect(streamCalls[1].userText).toContain("总结一下我们周五的安排");

    const bizEdit = apiCalls.find(
      (c) =>
        c.method === "editMessageText" &&
        c.payload.business_connection_id === "bc_owner_111" &&
        String(c.payload.text).includes("重庆火锅")
    );
    expect(bizEdit).toBeDefined();

    // 压缩后 pendingOverflow 应清空（本轮 2 条新记录再触发 2 条溢出，summary 已持久化）
    const afterState = store.getBusinessState(111, 555);
    expect(afterState.summary).toContain("重庆火锅");
    expect(afterState.recentMessages.at(-1)?.isBot).toBe(true);

    // 4. @哈基米 /status 查看状态；非主人发 @哈基米 /reset 被拦截；主人发 @哈基米 /reset 成功清空
    apiCalls.length = 0;
    await bot.handleUpdate(makeBizMsg(17, { id: 555, first_name: "小美" }, "@哈基米 /status"));
    expect(String(apiCalls.at(-1)?.payload.text)).toContain("当前私聊共享记忆状态");

    await bot.handleUpdate(makeBizMsg(18, { id: 555, first_name: "小美" }, "@哈基米 /reset"));
    expect(store.getBusinessState(111, 555).summary).toContain("重庆火锅");

    await bot.handleUpdate(makeBizMsg(19, { id: 111, first_name: "Owner" }, "@哈基米 /reset"));
    expect(store.getBusinessState(111, 555).summary).toBe("");
    expect(store.getBusinessState(111, 555).recentMessages).toEqual([]);
  });

  it("deduplicates @bot mentions when both Guest Mode and Business Mode fire, while sharing Business memory", async () => {
    const { bot, store, streamCalls } = setupTestBot([111]);

    // 先由 Business 模式静默记录 2 条私聊原文
    await bot.handleUpdate({
      update_id: 1,
      business_message: {
        message_id: 1,
        date: Math.floor(Date.now() / 1000),
        business_connection_id: "bc_owner_111",
        chat: { id: 555, type: "private", first_name: "小美" },
        from: { id: 555, is_bot: false, first_name: "小美" },
        text: "今晚九点打瓦罗兰特",
      },
    });
    expect(streamCalls).toHaveLength(0);

    // 模拟真实 grammy 顺序轮询：business_message 先到达，紧接着 guest_message 到达
    await bot.handleUpdate({
      update_id: 2,
      business_message: {
        message_id: 2,
        date: Math.floor(Date.now() / 1000),
        business_connection_id: "bc_owner_111",
        chat: { id: 555, type: "private", first_name: "小美" },
        from: { id: 111, is_bot: false, first_name: "Owner" },
        text: "@gemini_test_bot 今晚几点打游戏",
      },
    });
    await bot.handleUpdate({
      update_id: 3,
      guest_message: {
        message_id: 2,
        date: Math.floor(Date.now() / 1000),
        guest_query_id: "gq_dedup_1",
        chat: { id: 555, type: "private", first_name: "小美" },
        from: { id: 111, is_bot: false, first_name: "Owner" },
        text: "@gemini_test_bot 今晚几点打游戏",
      },
    });

    // 同时测试「直接引用回复 Guest Mode 气泡（不含 @机器人）」且 business_message 先到达的场景
    await bot.handleUpdate({
      update_id: 4,
      business_message: {
        message_id: 4,
        date: Math.floor(Date.now() / 1000),
        business_connection_id: "bc_owner_111",
        chat: { id: 555, type: "private", first_name: "小美" },
        from: { id: 111, is_bot: false, first_name: "Owner" },
        text: "好的喵",
        reply_to_message: {
          message_id: 3,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 555, type: "private", first_name: "小美" },
          from: { id: 999999, is_bot: true, first_name: "GeminiTestBot" },
          text: "别慌别慌",
        },
      },
    });
    await bot.handleUpdate({
      update_id: 5,
      guest_message: {
        message_id: 4,
        date: Math.floor(Date.now() / 1000),
        guest_query_id: "gq_dedup_2",
        chat: { id: 555, type: "private", first_name: "小美" },
        from: { id: 111, is_bot: false, first_name: "Owner" },
        text: "好的喵",
        reply_to_message: {
          message_id: 3,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 555, type: "private", first_name: "小美" },
          from: { id: 999999, is_bot: true, first_name: "GeminiTestBot" },
          text: "别慌别慌",
        },
      },
    });

    // 等待超过非阻塞让位窗口（500ms），确认 business_message 不会补发第二次回复
    await new Promise((resolve) => setTimeout(resolve, 600));

    // 两轮都只应各调用 Gemini 1 次（总计 2 次，绝不双回复），且 Guest Mode 回复里能看到 Business 旁听记录！
    expect(streamCalls).toHaveLength(2);
    expect(streamCalls[0].userText).toContain("今晚九点打瓦罗兰特");
    expect(store.getBusinessState(111, 555).recentMessages.at(-1)?.isBot).toBe(true);
  });

  it("creates, lists, deletes, and fires plain & daily AI reminders (including Business Mode)", async () => {
    const { bot, config, store, gemini, reminders, streamCalls, apiCalls } = setupTestBot([111]);

    // 1. 普通单次提醒
    await bot.handleUpdate(makeTextUpdate(1, 111, "/remind 10m 取楼下快递"));
    // 2. 每日 AI 早报提醒
    await bot.handleUpdate(makeTextUpdate(2, 111, "/remind 每天 08:30 ai 联网汇总今日 AI 热点"));
    // 3. 在好友私聊 Business 模式中用 @哈基米 /remind 创建提醒
    await bot.handleUpdate({
      update_id: 3,
      business_message: {
        message_id: 3,
        date: Math.floor(Date.now() / 1000),
        business_connection_id: "bc_owner_111",
        chat: { id: 555, type: "private", first_name: "小美" },
        from: { id: 111, is_bot: false, first_name: "Owner" },
        text: "@哈基米 /remind 5m 提醒点奶茶",
      },
    });

    expect(reminders.listByUser(111)).toHaveLength(3);

    // 列表查看
    apiCalls.length = 0;
    await bot.handleUpdate(makeTextUpdate(4, 111, "/remind list"));
    const listText = String(apiCalls.at(-1)?.payload.text);
    expect(listText).toContain("取楼下快递");
    expect(listText).toContain("联网汇总今日 AI 热点");
    expect(listText).toContain("提醒点奶茶");

    // 模拟未来时间一次性到期触发所有 3 条提醒
    apiCalls.length = 0;
    const futureMs = Date.now() + 48 * 60 * 60 * 1000;
    const fired = await processDueReminders(
      bot,
      { config, store, gemini, reminders },
      futureMs
    );
    expect(fired).toBe(3);

    // 普通提醒和 Business 提醒都已发出，且每日 AI 早报触发了 Gemini + 自动开启搜索 + 推进到下一天
    expect(
      apiCalls.some(
        (c) => c.method === "sendMessage" && c.payload.chat_id === 111 && String(c.payload.text).includes("取楼下快递")
      )
    ).toBe(true);
    expect(
      apiCalls.some(
        (c) =>
          c.method === "sendMessage" &&
          c.payload.chat_id === 555 &&
          c.payload.business_connection_id === "bc_owner_111" &&
          String(c.payload.text).includes("提醒点奶茶")
      )
    ).toBe(true);
    expect(streamCalls).toHaveLength(1);
    expect(streamCalls[0].searchEnabled).toBe(true);
    expect(streamCalls[0].thinkingLevel).toBe("low");

    // 两条单次提醒已自动清除，每日循环提醒已推进到未来时间继续保留
    const remaining = reminders.listByUser(111);
    expect(remaining).toHaveLength(1);
    expect(remaining[0].repeat).toBe("daily");
    expect(remaining[0].nextRunAt).toBeGreaterThan(futureMs);

    // 删除剩余提醒
    await bot.handleUpdate(makeTextUpdate(5, 111, "/remind del 1"));
    expect(reminders.listByUser(111)).toHaveLength(0);
  });

  it("learns a user's speaking style via Business passive watch, /style add, auto-distill, and injects exemplars", async () => {
    const { bot, styles, streamCalls, apiCalls } = setupTestBot([111, 222], {
      adminUserIds: [111],
      geminiOverride: {
        streamReply: vi.fn(async (input: StreamReplyInput): Promise<GeminiReplyResult> => {
          streamCalls.push(input);
          if (input.userText.includes("真实发言样本")) {
            return {
              text: JSON.stringify({
                summary: "说话短平快，不用句号，爱说「草」「离谱」「确实」和连发哈哈哈哈",
                exemplars: ["草 这也太离谱了吧", "确实 哈哈哈哈"],
              }),
              sources: [],
              inputTokens: 30,
              outputTokens: 25,
            };
          }
          return {
            text: "草 这波确实离谱哈哈哈哈",
            sources: [],
            inputTokens: 40,
            outputTokens: 15,
          };
        }),
      },
    });

    // 非管理员无法使用 /style
    await bot.handleUpdate(makeTextUpdate(1, 222, "/style watch me"));
    expect(String(apiCalls.at(-1)?.payload.text)).toContain("仅管理员");

    const makeBiz = (updateId: number, from: { id: number; first_name: string }, text: string) => ({
      update_id: updateId,
      business_message: {
        message_id: updateId,
        date: Math.floor(Date.now() / 1000),
        business_connection_id: "bc_owner_111",
        chat: { id: 555, type: "private" as const, first_name: "小美" },
        from: { ...from, is_bot: false },
        text,
      },
    });

    // 1. 主人在好友私聊框开启监听对方（555）
    await bot.handleUpdate(makeBiz(2, { id: 111, first_name: "Owner" }, "@哈基米 /style watch 对方"));
    expect(styles.isWatching(555)).toBe(true);

    // 2. 好友正常私聊发 3 条自然语句（静默采集，0 费用）+ 主人用 /style add 手动再喂 2 条凑满 5 条
    await bot.handleUpdate(makeBiz(3, { id: 555, first_name: "小美" }, "草 这也太离谱了吧"));
    await bot.handleUpdate(makeBiz(4, { id: 555, first_name: "小美" }, "确实 哈哈哈哈"));
    await bot.handleUpdate(makeBiz(5, { id: 555, first_name: "小美" }, "我直接裂开"));
    expect(streamCalls).toHaveLength(0);
    expect(styles.get(555).samples).toHaveLength(3);

    await bot.handleUpdate(
      makeBiz(6, { id: 111, first_name: "Owner" }, "@哈基米 /style add 下班冲火锅\n笑死我了真的")
    );
    expect(styles.get(555).samples).toHaveLength(5);

    // 3. 开启模仿（自动提炼首版风格画像）并切到 full 深度模式
    await bot.handleUpdate(makeBiz(7, { id: 111, first_name: "Owner" }, "@哈基米 /style on"));
    await bot.handleUpdate(makeBiz(8, { id: 111, first_name: "Owner" }, "@哈基米 /style mode full"));
    expect(streamCalls).toHaveLength(1);
    expect(styles.get(555).summary).toContain("不用句号");

    // 4. 召唤 @哈基米，确认系统提示词已注入风格画像与真实原话范例
    await bot.handleUpdate(makeBiz(9, { id: 111, first_name: "Owner" }, "@哈基米 你觉得今晚加班怎么样"));
    expect(streamCalls).toHaveLength(2);
    expect(streamCalls[1].systemPrompt).toContain("深度模仿");
    expect(streamCalls[1].systemPrompt).toContain("草 这也太离谱了吧");

    // 5. 重置清空
    await bot.handleUpdate(makeBiz(10, { id: 111, first_name: "Owner" }, "@哈基米 /style reset"));
    expect(styles.isWatching(555)).toBe(false);
    expect(styles.get(555).samples).toEqual([]);
  });

  it("queries real-time DNF gold prices via /dnf, inline refresh buttons, Business Mode, and Guest Mode with zero Gemini cost", async () => {
    const fetcher = vi.fn(async (url: string) => {
      if (url.includes("2323-s25076")) {
        // 跨6
        return [
          '<h6 title="每一元人民币对应的物品数量。"><span>1元=69.00万金</span></h6>',
          '<h6 title="每一元人民币对应的物品数量。"><span>1元=65.50万金</span></h6>',
          '<h6 title="每一元人民币对应的物品数量。"><span>1元=65.00万金</span></h6>',
          '<label>收货比例：</label><span>1元=68.00万金</span>',
        ].join("\n");
      }
      return [
        '<h6 title="每一元人民币对应的物品数量。"><span>1元=67.00万金</span></h6>',
        '<h6 title="每一元人民币对应的物品数量。"><span>1元=64.00万金</span></h6>',
        '<label>收货比例：</label><span>1元=70.00万金</span>',
      ].join("\n");
    });

    const dnfGold = new DnfGoldService({ fetcher });
    const { bot, streamCalls, apiCalls } = setupTestBot([111], { dnfGold });

    // 1. /dnf 跨6 -> 展示主流买金比例、最高挂单、最优收货及每亿约价
    await bot.handleUpdate(makeTextUpdate(1, 111, "/dnf 跨6"));
    const kua6Edit = apiCalls.find((c) => c.method === "editMessageText");
    expect(String(kua6Edit?.payload.text)).toContain("DNF 跨6 实时金价");
    expect(String(kua6Edit?.payload.text)).toContain("1:65.50");
    expect(String(kua6Edit?.payload.text)).toContain("1:68.00");
    expect(String(kua6Edit?.payload.text)).toContain("¥152.67");
    expect(streamCalls).toHaveLength(0);

    // 2. /dnf 跨4 -> 自动映射到跨5并提示合区说明
    apiCalls.length = 0;
    await bot.handleUpdate(makeTextUpdate(2, 111, "/dnf 跨4"));
    const kua4Edit = apiCalls.find((c) => c.method === "editMessageText");
    expect(String(kua4Edit?.payload.text)).toContain("DNF 跨5 实时金价");
    expect(String(kua4Edit?.payload.text)).toContain("原跨4已合入跨5");

    // 3. /dnf all -> 一次返回全部 7 个跨区总览
    apiCalls.length = 0;
    await bot.handleUpdate(makeTextUpdate(3, 111, "/dnf all"));
    const allEdit = apiCalls.find((c) => c.method === "editMessageText");
    expect(String(allEdit?.payload.text)).toContain("DNF 全跨区实时金价总览");
    expect(String(allEdit?.payload.text)).toContain("跨1");
    expect(String(allEdit?.payload.text)).toContain("跨7");

    // 4. 点击刷新按钮强制绕过缓存重新抓取跨1
    const fetchCountBeforeRefresh = fetcher.mock.calls.length;
    await bot.handleUpdate({
      update_id: 4,
      callback_query: {
        id: "cb_dnf_refresh",
        from: { id: 111, is_bot: false, first_name: "Alice" },
        chat_instance: "inst_1",
        data: "dnf_region:kua1:refresh",
        message: {
          message_id: 105,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 111, type: "private" as const, first_name: "Alice" },
          text: "old",
        },
      },
    });
    expect(fetcher.mock.calls.length).toBe(fetchCountBeforeRefresh + 1);

    // 5. Business Mode: 好友私聊里 @哈基米 /dnf 跨6 -> 零 Gemini 调用直出金价
    apiCalls.length = 0;
    await bot.handleUpdate({
      update_id: 5,
      business_message: {
        message_id: 5,
        date: Math.floor(Date.now() / 1000),
        business_connection_id: "bc_owner_111",
        chat: { id: 555, type: "private" as const, first_name: "小美" },
        from: { id: 555, is_bot: false, first_name: "小美" },
        text: "@哈基米 /dnf 跨6",
      },
    });
    const bizReply = apiCalls.find(
      (c) => c.method === "sendMessage" && c.payload.business_connection_id === "bc_owner_111"
    );
    expect(String(bizReply?.payload.text)).toContain("DNF 跨6 实时金价");

    // 6. Guest Mode: @gemini_test_bot /dnf 跨6 -> 零 Gemini 调用直出金价
    apiCalls.length = 0;
    await bot.handleUpdate({
      update_id: 6,
      guest_message: {
        guest_query_id: "gq_dnf_1",
        message_id: 6,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 555, type: "private" as const, first_name: "小美" },
        from: { id: 111, is_bot: false, first_name: "Owner" },
        text: "@gemini_test_bot /dnf 跨6",
      },
    } as never);
    const guestEdit = apiCalls.find(
      (c) => c.method === "editMessageText" && c.payload.inline_message_id === "guest_inline_msg_1"
    );
    expect(String(guestEdit?.payload.text)).toContain("DNF 跨6 实时金价");
    expect(streamCalls).toHaveLength(0);
  });

  it("supports admin-only persona management, stealth backstage Business switching, per-UserID attitude rules, and speaker identity tags", async () => {
    const { bot, personas, streamCalls, apiCalls } = setupTestBot([111, 222], {
      adminUserIds: [111],
    });

    // 1. 管理员录入人格（单行 + 回复长文本录入）
    await bot.handleUpdate(
      makeTextUpdate(1, 111, "/persona add 猫娘 你是一只可爱的猫娘，每句话末尾都带喵。")
    );
    expect(personas.list()).toHaveLength(1);
    expect(personas.list()[0].name).toBe("猫娘");

    await bot.handleUpdate({
      update_id: 2,
      message: {
        message_id: 2,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 111, type: "private" as const, first_name: "Admin" },
        from: { id: 111, is_bot: false, first_name: "Admin" },
        text: "/persona add 毒舌闺蜜",
        entities: [{ type: "bot_command" as const, offset: 0, length: 8 }],
        reply_to_message: {
          message_id: 1,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 111, type: "private" as const, first_name: "Admin" },
          from: { id: 111, is_bot: false, first_name: "Admin" },
          text: "你是我相爱相杀的毒舌闺蜜，嘴硬心软爱吐槽。",
        },
      },
    });
    expect(personas.list()).toHaveLength(2);
    expect(personas.findByRef("毒舌闺蜜")?.prompt).toContain("嘴硬心软");

    // 2. 非管理员（222）完全无法操作 /persona、/p、按钮及 Business 内的 /p
    await bot.handleUpdate(makeTextUpdate(3, 222, "/persona add 恶意覆盖 哈哈"));
    expect(String(apiCalls.at(-1)?.payload.text)).toContain("仅管理员");

    await bot.handleUpdate(makeTextUpdate(4, 222, "/p 猫娘"));
    expect(String(apiCalls.at(-1)?.payload.text)).toContain("仅管理员");

    await bot.handleUpdate(makeTextUpdate(5, 222, "/p rule 111 乱改态度"));
    expect(String(apiCalls.at(-1)?.payload.text)).toContain("仅管理员");

    const p2Id = personas.findByRef("毒舌闺蜜")!.id;
    apiCalls.length = 0;
    await bot.handleUpdate({
      update_id: 6,
      callback_query: {
        id: "cb_non_admin_deny",
        from: { id: 222, is_bot: false, first_name: "Bob" },
        chat_instance: "inst_p",
        data: `persona_use:${p2Id}`,
        message: {
          message_id: 100,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 222, type: "private" as const, first_name: "Bob" },
          text: "old",
        },
      },
    });
    expect(
      apiCalls.some(
        (c) =>
          c.method === "answerCallbackQuery" && String(c.payload.text).includes("仅管理员")
      )
    ).toBe(true);

    // 3. 管理员点击按钮切换自己私聊人格，并且原地更新人格内容后自动生效
    await bot.handleUpdate({
      update_id: 7,
      callback_query: {
        id: "cb_persona_use",
        from: { id: 111, is_bot: false, first_name: "Admin" },
        chat_instance: "inst_p",
        data: `persona_use:${p2Id}`,
        message: {
          message_id: 100,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 111, type: "private" as const, first_name: "Admin" },
          text: "old",
        },
      },
    });
    await bot.handleUpdate(
      makeTextUpdate(8, 111, "/persona add 毒舌闺蜜 更新版毒舌闺蜜，超级犀利但很护短。")
    );
    await bot.handleUpdate(makeTextUpdate(9, 111, "今天不想上班"));
    expect(streamCalls).toHaveLength(1);
    expect(streamCalls[0].systemPrompt).toContain("更新版毒舌闺蜜");
    expect(streamCalls[0].systemPrompt).toContain("User ID：111");

    // 4. 好友先在 Business 私聊发一条普通消息（自动记录 peerLabel="小美" 与 senderId=555）
    await bot.handleUpdate({
      update_id: 10,
      business_message: {
        message_id: 10,
        date: Math.floor(Date.now() / 1000),
        business_connection_id: "bc_owner_111",
        chat: { id: 555, type: "private" as const, first_name: "小美" },
        from: { id: 555, is_bot: false, first_name: "小美" },
        text: "今晚一起打本吗",
      },
    });

    // 5. 管理员在「自己与机器人的私聊」里后台隐身切换好友「小美」的人格（对方聊天框零消息！）
    apiCalls.length = 0;
    await bot.handleUpdate(makeTextUpdate(11, 111, "/p biz 小美 猫娘"));
    expect(apiCalls.some((c) => c.payload.chat_id === 555)).toBe(false);
    expect(String(apiCalls.at(-1)?.payload.text)).toContain("已静默将好友");
    expect(String(apiCalls.at(-1)?.payload.text)).toContain("猫娘");

    // 6. 管理员在私聊里给「自己」和「小美」配置独立于人格库的按 User ID 态度规则
    await bot.handleUpdate(makeTextUpdate(12, 111, "/p rule me 这是你的主人，温柔热情、无条件偏心"));
    await bot.handleUpdate(makeTextUpdate(13, 111, "/p rule 小美 对这个人态度高冷敷衍、喜欢唱反调反驳"));
    expect(personas.getRule(111)?.rule).toContain("无条件偏心");
    expect(personas.getRule(555)?.rule).toContain("唱反调反驳");

    // 7. 同一个「猫娘」人格下：主人开口 vs 小美开口 -> 注入不同身份与不同态度规则
    await bot.handleUpdate({
      update_id: 14,
      business_message: {
        message_id: 14,
        date: Math.floor(Date.now() / 1000),
        business_connection_id: "bc_owner_111",
        chat: { id: 555, type: "private" as const, first_name: "小美" },
        from: { id: 111, is_bot: false, first_name: "Admin" },
        text: "@哈基米 我今天帅吗",
      },
    });
    expect(streamCalls).toHaveLength(2);
    expect(streamCalls[1].systemPrompt).toContain("每句话末尾都带喵");
    expect(streamCalls[1].systemPrompt).toContain("身份：你的主人");
    expect(streamCalls[1].systemPrompt).toContain("User ID：111");
    expect(streamCalls[1].systemPrompt).toContain("无条件偏心");
    expect(streamCalls[1].systemPrompt).not.toContain("唱反调反驳");
    expect(streamCalls[1].userText).toContain("小美(对方好友, ID:555)");

    await bot.handleUpdate({
      update_id: 15,
      business_message: {
        message_id: 15,
        date: Math.floor(Date.now() / 1000),
        business_connection_id: "bc_owner_111",
        chat: { id: 555, type: "private" as const, first_name: "小美" },
        from: { id: 555, is_bot: false, first_name: "小美" },
        text: "@哈基米 晚上吃什么",
      },
    });
    expect(streamCalls).toHaveLength(3);
    expect(streamCalls[2].systemPrompt).toContain("每句话末尾都带喵");
    expect(streamCalls[2].systemPrompt).toContain("身份：对方好友");
    expect(streamCalls[2].systemPrompt).toContain("User ID：555");
    expect(streamCalls[2].systemPrompt).toContain("唱反调反驳");
    expect(streamCalls[2].systemPrompt).not.toContain("无条件偏心");

    // 8. 好友在 Business 私聊里尝试自己执行 /p 也会被管理员权限拦截
    apiCalls.length = 0;
    await bot.handleUpdate({
      update_id: 16,
      business_message: {
        message_id: 16,
        date: Math.floor(Date.now() / 1000),
        business_connection_id: "bc_owner_111",
        chat: { id: 555, type: "private" as const, first_name: "小美" },
        from: { id: 555, is_bot: false, first_name: "小美" },
        text: "@哈基米 /p off",
      },
    });
    expect(String(apiCalls.at(-1)?.payload.text)).toContain("仅管理员");

    // 9. 删除态度规则独立于人格；删除人格后自动安全回退
    await bot.handleUpdate(makeTextUpdate(17, 111, "/p rule del 小美"));
    expect(personas.getRule(555)).toBeNull();
    expect(personas.findByRef("猫娘")).not.toBeNull();

    await bot.handleUpdate(makeTextUpdate(18, 111, "/persona global 猫娘"));
    expect(String(apiCalls.at(-1)?.payload.text)).toContain("全局默认人格切换为");
    await bot.handleUpdate(makeTextUpdate(19, 111, "/persona del 猫娘"));
    expect(personas.findByRef("猫娘")).toBeNull();
    await bot.handleUpdate(makeTextUpdate(20, 222, "删掉之后还能正常聊吗"));
    expect(streamCalls).toHaveLength(4);
    expect(streamCalls[3].systemPrompt).toContain("默认提示词");
  });

  it("exposes admin-only /vps probe dashboard, alert threshold controls, and proactive alert dispatch with cooldown", async () => {
    const { bot, config, vps, streamCalls, apiCalls } = setupTestBot([111, 222], {
      adminUserIds: [111],
    });

    // 1. 非管理员无权调用 /vps 及探针按钮
    await bot.handleUpdate(makeTextUpdate(1, 222, "/vps"));
    expect(String(apiCalls.at(-1)?.payload.text)).toContain("仅管理员");

    apiCalls.length = 0;
    await bot.handleUpdate({
      update_id: 2,
      callback_query: {
        id: "cb_vps_deny",
        from: { id: 222, is_bot: false, first_name: "Bob" },
        chat_instance: "inst_vps",
        data: "vps_refresh:fast",
        message: {
          message_id: 100,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 222, type: "private" as const, first_name: "Bob" },
          text: "old",
        },
      },
    });
    expect(
      apiCalls.some(
        (c) =>
          c.method === "answerCallbackQuery" && String(c.payload.text).includes("仅管理员")
      )
    ).toBe(true);

    // 2. 管理员调用 /vps -> 输出 CPU/内存/磁盘/延迟，零 Gemini 调用
    apiCalls.length = 0;
    await bot.handleUpdate(makeTextUpdate(3, 111, "/vps"));
    const vpsEdit = apiCalls.find((c) => c.method === "editMessageText");
    const vpsText = String(vpsEdit?.payload.text);
    expect(vpsText).toContain("VPS 实时状态探针");
    expect(vpsText).toContain("Telegram API");
    expect(vpsText).toContain("32 ms");
    expect(vpsText).toContain("Gemini API");
    expect(vpsText).toContain("58 ms");
    expect(streamCalls).toHaveLength(0);

    // 3. 管理员调整阈值与开关告警
    await bot.handleUpdate(makeTextUpdate(4, 111, "/vps alert disk 80"));
    expect(vps.getAlertConfig().diskThresholdPct).toBe(80);
    await bot.handleUpdate(makeTextUpdate(5, 111, "/vps alert mem 88"));
    expect(vps.getAlertConfig().memThresholdPct).toBe(88);
    await bot.handleUpdate(makeTextUpdate(6, 111, "/vps alert off"));
    expect(vps.getAlertConfig().enabled).toBe(false);
    await bot.handleUpdate(makeTextUpdate(7, 111, "/vps alert on"));
    expect(vps.getAlertConfig().enabled).toBe(true);

    // 4. 后台巡检触发磁盘/内存告警并通知管理员（且冷却期内不重复发送）
    const fakeSnapshot = await vps.collectSnapshot({ includeNetwork: false });
    fakeSnapshot.memory.usedPercent = 95;
    if (fakeSnapshot.disk) {
      fakeSnapshot.disk.usedPercent = 91;
    }
    vi.spyOn(vps, "collectSnapshot").mockResolvedValue(fakeSnapshot);

    apiCalls.length = 0;
    const t0 = Date.now();
    const firedCount = await processVpsAlerts(bot, { config, vps }, t0);
    expect(firedCount).toBeGreaterThanOrEqual(1);
    const alertSend = apiCalls.find(
      (c) => c.method === "sendMessage" && c.payload.chat_id === 111
    );
    expect(String(alertSend?.payload.text)).toContain("VPS 资源告警");

    // 1 分钟后再次巡检 -> 命中 6 小时冷却，不重复发消息
    apiCalls.length = 0;
    const firedAgain = await processVpsAlerts(bot, { config, vps }, t0 + 60_000);
    expect(firedAgain).toBe(0);
    expect(apiCalls).toHaveLength(0);
  });

  it("handles admin-only /nonamelog command with missing/empty fallback, recent/N/users views, malformed lines, and callbacks", async () => {
    const logDir = createTempDir();
    const logPath = path.join(logDir, "tg-visits.log");
    const { bot, streamCalls, apiCalls } = setupTestBot([111, 222], {
      adminUserIds: [111],
      nonameTgLogPath: logPath,
    });

    // 1. 非管理员无权调用 /nonamelog 及按钮
    await bot.handleUpdate(makeTextUpdate(1, 222, "/nonamelog"));
    expect(String(apiCalls.at(-1)?.payload.text)).toContain("仅管理员");

    apiCalls.length = 0;
    await bot.handleUpdate({
      update_id: 2,
      callback_query: {
        id: "cb_noname_deny",
        from: { id: 222, is_bot: false, first_name: "Bob" },
        chat_instance: "inst_nn",
        data: "nonamelog:users",
        message: {
          message_id: 100,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 222, type: "private" as const, first_name: "Bob" },
          text: "old",
        },
      },
    });
    expect(
      apiCalls.some(
        (c) =>
          c.method === "answerCallbackQuery" && String(c.payload.text).includes("仅管理员")
      )
    ).toBe(true);

    // 2. 日志文件不存在或为空时友好提示，不抛异常
    apiCalls.length = 0;
    await bot.handleUpdate(makeTextUpdate(3, 111, "/nonamelog"));
    expect(String(apiCalls.at(-1)?.payload.text)).toContain("暂无无名杀小程序访问记录");

    fs.writeFileSync(logPath, "   \n\n", "utf8");
    apiCalls.length = 0;
    await bot.handleUpdate(makeTextUpdate(4, 111, "/nonamelog users"));
    expect(String(apiCalls.at(-1)?.payload.text)).toContain("暂无无名杀小程序访问记录");

    // 3. 写入真实格式日志（含 user=- / user=@alice / 可选字段 / 异常损坏行）
    const logLines = [
      '[2026-12-20 09:12:00 +08:00] uid=10001 user=@alice name="Alice Wang" platform=android ver=10.1 lang=zh-hans tier=free chat=private ip=1.2.3.4 verified=ok',
      "CORRUPTED GARBAGE LINE WITHOUT TIMESTAMP",
      '[2026-12-21 08:30:05 +08:00] uid=1238618934 user=- name="FFDBFFB47B9B0534" platform=ios ver=9.6 lang=zh-hans tier=premium chat=private ip=188.253.116.77 verified=unconfigured start=room42 auth_date=1797821137',
      '[2026-12-21 10:45:39 +08:00] uid=10001 user=@alice name="Alice New" platform=tdesktop ver=5.8 lang=zh-hans tier=premium chat=group ip=5.6.7.8 verified=ok auth_date=1797829999',
    ];
    fs.writeFileSync(logPath, logLines.join("\n"), "utf8");

    // 4. 默认 /nonamelog -> 展示最近记录（最新在前）及汇总
    apiCalls.length = 0;
    await bot.handleUpdate(makeTextUpdate(5, 111, "/nonamelog"));
    const recentText = String(apiCalls.at(-1)?.payload.text);
    expect(recentText).toContain("无名杀小程序访问日志");
    expect(recentText).toContain("总访问：<b>3</b> 次");
    expect(recentText).toContain("去重用户：<b>2</b> 人");
    expect(recentText).toContain("已安全跳过 1 行异常格式");
    expect(recentText.indexOf("Alice New")).toBeLessThan(recentText.indexOf("FFDBFFB47B9B0534"));
    expect(recentText).toContain("start=room42");
    expect(streamCalls).toHaveLength(0);

    // 5. /nonamelog 1 -> 仅展示最新 1 条
    apiCalls.length = 0;
    await bot.handleUpdate(makeTextUpdate(6, 111, "/nonamelog 1"));
    const oneText = String(apiCalls.at(-1)?.payload.text);
    expect(oneText).toContain("展示最近 1 条");
    expect(oneText).toContain("Alice New");
    expect(oneText).not.toContain("FFDBFFB47B9B0534");

    // 6. /nonamelog users -> 按 UID 去重汇总
    apiCalls.length = 0;
    await bot.handleUpdate(makeTextUpdate(7, 111, "/nonamelog users"));
    const usersText = String(apiCalls.at(-1)?.payload.text);
    expect(usersText).toContain("无名杀小程序访问用户汇总（共 2 人）");
    expect(usersText).toContain("Alice New");
    expect(usersText).toContain("@alice");
    expect(usersText).toContain("访问 <b>2</b> 次");
    expect(usersText).toContain("FFDBFFB47B9B0534");
    expect(usersText).toContain("无用户名");
    expect(usersText).toContain("1238618934");

    // 7. 非法参数 -> 给出用法提示
    apiCalls.length = 0;
    await bot.handleUpdate(makeTextUpdate(8, 111, "/nonamelog invalid_arg"));
    expect(String(apiCalls.at(-1)?.payload.text)).toContain("无效参数");

    // 8. 管理员点击按钮切换去重用户榜
    apiCalls.length = 0;
    await bot.handleUpdate({
      update_id: 9,
      callback_query: {
        id: "cb_noname_users",
        from: { id: 111, is_bot: false, first_name: "Admin" },
        chat_instance: "inst_nn",
        data: "nonamelog:users",
        message: {
          message_id: 105,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 111, type: "private" as const, first_name: "Admin" },
          text: "old",
        },
      },
    });
    const cbEdit = apiCalls.find((c) => c.method === "editMessageText");
    expect(String(cbEdit?.payload.text)).toContain("无名杀小程序访问用户汇总");
    expect(streamCalls).toHaveLength(0);
  });

  it("syncs tiered bot command menus hiding admin commands from default scope while granting admins chat-scoped menu", async () => {
    const { bot, config, apiCalls } = setupTestBot([111, 222], {
      adminUserIds: [111],
    });
    config.webappUrl = "https://panel.xitv.win";

    await syncBotCommands(bot, config);

    const defaultSet = apiCalls.find(
      (c) => c.method === "setMyCommands" && c.payload.scope === undefined
    );
    const defaultNames = (
      (defaultSet?.payload.commands as Array<{ command: string }>) ?? []
    ).map((c) => c.command);
    expect(defaultNames).toEqual(USER_BOT_COMMANDS.map((c) => c.command));
    expect(defaultNames).not.toContain("persona");
    expect(defaultNames).not.toContain("system");
    expect(defaultNames).not.toContain("style");
    expect(defaultNames).not.toContain("vps");
    expect(defaultNames).not.toContain("nonamelog");

    const adminSet = apiCalls.find(
      (c) =>
        c.method === "setMyCommands" &&
        (c.payload.scope as { type?: string; chat_id?: number } | undefined)?.chat_id === 111
    );
    const adminNames = (
      (adminSet?.payload.commands as Array<{ command: string }>) ?? []
    ).map((c) => c.command);
    expect(adminNames).toEqual(ADMIN_BOT_COMMANDS.map((c) => c.command));
    expect(adminNames).toContain("persona");
    expect(adminNames).toContain("vps");
    expect(adminNames).toContain("nonamelog");

    const regularDelete = apiCalls.find(
      (c) =>
        c.method === "deleteMyCommands" &&
        (c.payload.scope as { type?: string; chat_id?: number } | undefined)?.chat_id === 222
    );
    expect(regularDelete).toBeDefined();

    const adminMenuBtn = apiCalls.find(
      (c) => c.method === "setChatMenuButton" && c.payload.chat_id === 111
    );
    expect(adminMenuBtn?.payload.menu_button).toMatchObject({
      type: "web_app",
      web_app: { url: "https://panel.xitv.win" },
    });

    const regularMenuBtn = apiCalls.find(
      (c) => c.method === "setChatMenuButton" && c.payload.chat_id === 222
    );
    expect(regularMenuBtn?.payload.menu_button).toMatchObject({
      type: "web_app",
      web_app: { url: "https://panel.xitv.win" },
    });
  });

  it("converts WeChat articles into Telegram Instant View links via /iv (direct & Business reply) with link preview enabled and zero Gemini calls", async () => {
    const dataDir = createTempDir();
    const mockFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "https://mp.weixin.qq.com/s/iv_demo") {
        return new Response(
          [
            "<html><body>",
            '<h1 id="activity-name">测试公众号文章</h1>',
            '<a id="js_name">测试号</a>',
            '<div id="js_content"><h2>小节一</h2><p>这是正文第一段。</p><img data-src="https://mmbiz.qpic.cn/mmbiz_jpg/pic1/640" /></div>',
            "</body></html>",
          ].join("\n"),
          { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }
        );
      }
      if (url === "https://api.telegra.ph/createAccount") {
        return new Response(
          JSON.stringify({ ok: true, result: { access_token: "tok_demo_123" } }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (url === "https://api.telegra.ph/createPage") {
        return new Response(
          JSON.stringify({
            ok: true,
            result: { url: "https://telegra.ph/Test-Article-12-21", path: "Test-Article-12-21" },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;

    const telegraph = new TelegraphService({ dataDir, fetchFn: mockFetch });
    const { bot, streamCalls, apiCalls } = setupTestBot([111], { telegraph });

    // 1. 不带链接 -> 提示用法
    await bot.handleUpdate(makeTextUpdate(1, 111, "/iv"));
    expect(String(apiCalls.at(-1)?.payload.text)).toContain("微信公众号即时预览");

    // 2. 私聊 /iv 公众号链接 -> 生成 Telegraph 链接且显式开启链接预览
    apiCalls.length = 0;
    await bot.handleUpdate(makeTextUpdate(2, 111, "/iv https://mp.weixin.qq.com/s/iv_demo"));
    const ivEdit = apiCalls.find((c) => c.method === "editMessageText");
    expect(String(ivEdit?.payload.text)).toContain("https://telegra.ph/Test-Article-12-21");
    expect(ivEdit?.payload.link_preview_options).toMatchObject({
      is_disabled: false,
      url: "https://telegra.ph/Test-Article-12-21",
    });

    // 3. Business Mode 回复好友发的公众号链接发 "@哈基米 /iv" -> 命中缓存直接回 Instant View
    apiCalls.length = 0;
    await bot.handleUpdate({
      update_id: 3,
      business_message: {
        message_id: 3,
        date: Math.floor(Date.now() / 1000),
        business_connection_id: "bc_owner_111",
        chat: { id: 555, type: "private" as const, first_name: "小美" },
        from: { id: 111, is_bot: false, first_name: "Owner" },
        text: "@哈基米 /iv",
        reply_to_message: {
          message_id: 2,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 555, type: "private" as const, first_name: "小美" },
          from: { id: 555, is_bot: false, first_name: "小美" },
          text: "看看这篇 https://mp.weixin.qq.com/s/iv_demo",
        },
      },
    });
    const bizIv = apiCalls.find(
      (c) => c.method === "sendMessage" && c.payload.business_connection_id === "bc_owner_111"
    );
    expect(String(bizIv?.payload.text)).toContain("https://telegra.ph/Test-Article-12-21");
    expect(bizIv?.payload.link_preview_options).toMatchObject({
      is_disabled: false,
      url: "https://telegra.ph/Test-Article-12-21",
    });
    expect(streamCalls).toHaveLength(0);
    // createAccount 与 createPage 都只被调过一次（第二次命中 24h 缓存）
    expect(mockFetch.mock.calls.filter((c) => String(c[0]).includes("createAccount"))).toHaveLength(1);
    expect(mockFetch.mock.calls.filter((c) => String(c[0]).includes("createPage"))).toHaveLength(1);
  });
});

describe("StickerCatalog & intent utilities", () => {
  it("parses sticker set lists from names or t.me URLs", () => {
    expect(parseStickerSetList(undefined, ["AnimatedEmojies"])).toEqual(["AnimatedEmojies"]);
    expect(parseStickerSetList("  ", ["AnimatedEmojies"])).toEqual([]);
    expect(
      parseStickerSetList(
        "https://t.me/addstickers/AnimatedEmojies, t.me/addemoji/RestrictedEmoji/, Animals, Animals",
        []
      )
    ).toEqual(["AnimatedEmojies", "RestrictedEmoji", "Animals"]);
  });

  it("detects Guest Mode sticker intent without hijacking normal questions", () => {
    expect(parseGuestStickerIntent("/st 无语")).toEqual({ query: "无语" });
    expect(parseGuestStickerIntent("/sticker 😂")).toEqual({ query: "😂" });
    expect(parseGuestStickerIntent("😂")).toEqual({ query: "😂" });
    expect(parseGuestStickerIntent("发个搞笑表情包")).toEqual({ query: "搞笑" });
    expect(parseGuestStickerIntent("发个害怕的表情")).toEqual({ query: "害怕" });
    expect(parseGuestStickerIntent("来个无语表情吧")).toEqual({ query: "无语" });
    expect(parseGuestStickerIntent("给我整一个开心的表情")).toEqual({ query: "开心" });
    expect(parseGuestStickerIntent("Telegram 表情包怎么制作？")).toBeNull();
    expect(parseGuestStickerIntent("这个贴纸是什么梗")).toBeNull();
    expect(parseGuestStickerIntent("这个表情是什么意思")).toBeNull();
    expect(parseGuestStickerIntent("帮我解释一下这个表情")).toBeNull();
  });

  it("strips pending control tags and extracts directives cleanly", () => {
    expect(stripPendingControlTags("你好呀 [[sticker:😂")).toBe("你好呀");
    expect(stripPendingControlTags("你好呀 [[sticker:😂]]")).toBe("你好呀");
    expect(extractReplyDirectives("太棒了！\n[[sticker:🎉]] [[react:❤️]]")).toEqual({
      cleanText: "太棒了！",
      stickerEmoji: "🎉",
      reactEmoji: "❤️",
    });
  });

  it("enhances HTML with <tg-emoji> without touching code blocks or HTML attributes", async () => {
    const catalog = new StickerCatalog();
    await catalog.loadSets(
      {
        getStickerSet: async (name) => ({
          name,
          sticker_type: "custom_emoji",
          stickers: [{ file_id: "f1", emoji: "😂", custom_emoji_id: "123456" }],
        }),
      },
      [],
      ["RestrictedEmoji"]
    );

    const html = '<b>哈哈 😂</b> <code>const e = "😂";</code> <pre>😂</pre>';
    const enhanced = catalog.enhanceHtmlWithCustomEmojis(html);
    expect(enhanced).toBe(
      '<b>哈哈 <tg-emoji emoji-id="123456">😂</tg-emoji></b> <code>const e = "😂";</code> <pre>😂</pre>'
    );
  });

  it("includes ccpyyds first by default and prioritizes earlier sticker sets", async () => {
    const cfg = loadConfig({
      TELEGRAM_BOT_TOKEN: "123:abc",
      GEMINI_API_KEY: "AQ.test",
    });
    expect(cfg.stickerSetNames[0]).toBe("ccpyyds");

    const catalog = new StickerCatalog();
    await catalog.loadSets(
      {
        getStickerSet: async (name) => {
          if (name === "ccpyyds") {
            return {
              name,
              sticker_type: "regular",
              stickers: [{ file_id: "ccp_laugh", emoji: "😂" }],
            };
          }
          return {
            name,
            sticker_type: "regular",
            stickers: [
              { file_id: "official_laugh", emoji: "😂" },
              { file_id: "official_party", emoji: "🎉" },
            ],
          };
        },
      },
      ["ccpyyds", "AnimatedEmojies"],
      []
    );

    for (let i = 0; i < 10; i += 1) {
      expect(catalog.pickStickerByEmoji("😂")).toBe("ccp_laugh");
      expect(catalog.resolveStickerForQuery("")).toBe("ccp_laugh");
    }
    expect(catalog.pickStickerByEmoji("🎉")).toBe("official_party");
  });

  it("builds safe thinkingConfig across Gemini Helium, Gemini 4, Carbon, and 2.5 models", () => {
    expect(FALLBACK_MODELS[0]).toBe("gemini-helium");
    expect(VERTEX_EXPRESS_MODELS[0]).toBe("gemini-helium");

    expect(buildThinkingConfig("gemini-helium", "default")).toBeUndefined();
    expect(buildThinkingConfig("gemini-helium", "minimal")).toEqual({ thinkingLevel: "MINIMAL" });
    expect(buildThinkingConfig("gemini-helium", "low")).toEqual({ thinkingLevel: "LOW" });
    expect(buildThinkingConfig("gemini-helium", "high")).toEqual({ thinkingLevel: "HIGH" });
    expect(buildThinkingConfig("gemini-helium", "xhigh")).toEqual({ thinkingLevel: "XHIGH" });

    expect(buildThinkingConfig("gemini-4-hydrogen", "default")).toBeUndefined();
    // 非 Helium 的 Gemini 4 选 minimal 时安全降级为 LOW
    expect(buildThinkingConfig("gemini-4-hydrogen", "minimal")).toEqual({ thinkingLevel: "LOW" });
    expect(buildThinkingConfig("gemini-4-hydrogen", "low")).toEqual({ thinkingLevel: "LOW" });
    expect(buildThinkingConfig("gemini-4-neon", "xhigh")).toEqual({ thinkingLevel: "XHIGH" });
    // gemini-4-carbon 最高支持 HIGH，选择 xhigh 时自动安全降级
    expect(buildThinkingConfig("gemini-4-carbon", "xhigh")).toEqual({ thinkingLevel: "HIGH" });
    expect(buildThinkingConfig("gemini-2.5-flash", "minimal")).toEqual({ thinkingBudget: 512 });
    expect(buildThinkingConfig("gemini-2.5-flash", "low")).toEqual({ thinkingBudget: 1024 });
    expect(buildThinkingConfig("gemini-1.5-pro", "low")).toBeUndefined();
  });

  it("enforces non-admin model allowlist capped at gemini-helium", () => {
    expect(isModelAllowedForNonAdmin("gemini-helium")).toBe(true);
    expect(isModelAllowedForNonAdmin("gemini-4-hydrogen")).toBe(true);
    expect(isModelAllowedForNonAdmin("gemini-flash-latest")).toBe(true);
    expect(isModelAllowedForNonAdmin("gemini-3.8-flash")).toBe(true);
    expect(isModelAllowedForNonAdmin("gemini-2.5-flash-lite")).toBe(true);

    expect(isModelAllowedForNonAdmin("gemini-4-neon")).toBe(false);
    expect(isModelAllowedForNonAdmin("gemini-4-argon")).toBe(false);
    expect(isModelAllowedForNonAdmin("gemini-4-carbon")).toBe(false);
    expect(isModelAllowedForNonAdmin("gemini-pro-latest")).toBe(false);
    expect(isModelAllowedForNonAdmin("gemini-3.1-pro-preview")).toBe(false);
    expect(isModelAllowedForNonAdmin("gemini-2.5-pro")).toBe(false);
    expect(isModelAllowedForNonAdmin("gemini-5-oxygen")).toBe(false);

    expect(resolveModelForRole("gemini-4-neon", true)).toBe("gemini-4-neon");
    expect(resolveModelForRole("gemini-4-neon", false)).toBe("gemini-helium");
    expect(resolveModelForRole("gemini-2.5-flash", false)).toBe("gemini-2.5-flash");
  });

  it("estimates per-model USD cost accurately including legacy unattributed tokens", () => {
    // 1M input ($1.50) + 1M output ($7.50) = $9.00 on gemini-helium and gemini-4-hydrogen
    expect(estimateModelCostUsd("gemini-helium", 1_000_000, 1_000_000)).toBeCloseTo(9.0, 6);
    expect(estimateModelCostUsd("gemini-4-hydrogen", 1_000_000, 1_000_000)).toBeCloseTo(9.0, 6);
    // 1M input ($3.00) + 1M output ($15.00) = $18.00 on gemini-4-neon
    expect(estimateModelCostUsd("gemini-4-neon", 1_000_000, 1_000_000)).toBeCloseTo(18.0, 6);

    const breakdown = estimateUsageCost(
      {
        totalInputTokens: 200_000,
        totalOutputTokens: 100_000,
        requestCount: 10,
        byModel: {
          "gemini-4-hydrogen": {
            inputTokens: 100_000,
            outputTokens: 50_000,
            requestCount: 5,
          },
        },
      },
      "gemini-4-neon"
    );
    // tracked: 0.1*1.5 + 0.05*7.5 = 0.525; remainder: 0.1*3 + 0.05*15 = 1.05; total = 1.575
    expect(breakdown.totalCostUsd).toBeCloseTo(1.575, 6);
    expect(breakdown.unattributedCostUsd).toBeCloseTo(1.05, 6);
    expect(formatUsd(breakdown.totalCostUsd)).toBe("$1.58");
    expect(formatUsd(0.0042)).toBe("$0.0042");
  });

  it("extracts public web & YouTube URLs safely while blocking private/SSRF hosts", () => {
    expect(isYouTubeUrl("https://www.youtube.com/watch?v=abc123")).toBe(true);
    expect(isYouTubeUrl("https://youtu.be/abc123")).toBe(true);
    expect(isYouTubeUrl("https://youtube.com/shorts/xyz789")).toBe(true);
    expect(isYouTubeUrl("https://github.com/64xi/telegram-gemini-bot")).toBe(false);

    expect(isPrivateOrUnsafeHost("localhost")).toBe(true);
    expect(isPrivateOrUnsafeHost("127.0.0.1")).toBe(true);
    expect(isPrivateOrUnsafeHost("169.254.169.254")).toBe(true);
    expect(isPrivateOrUnsafeHost("192.168.1.10")).toBe(true);
    expect(isPrivateOrUnsafeHost("example.com")).toBe(false);

    const extracted = extractUrls(
      "看看 https://example.com/post，还有 http://127.0.0.1:8080/secret 和 https://youtu.be/abc123。"
    );
    expect(extracted.webUrls).toEqual(["https://example.com/post"]);
    expect(extracted.youtubeUrls).toEqual(["https://youtu.be/abc123"]);
    expect(isBareUrlText("https://example.com/post")).toBe(true);
    expect(isBareUrlText("https://example.com/post 这篇靠谱吗")).toBe(false);
  });

  it("matches and strips Business triggers cleanly without false positives on emails", () => {
    const triggers = ["@哈基米", "@ai"];
    expect(matchesBusinessTrigger("@哈基米 帮我评评理", "hachimi_ai_bot", triggers)).toBe(true);
    expect(matchesBusinessTrigger("喂@哈基米你说呢", "hachimi_ai_bot", triggers)).toBe(true);
    expect(matchesBusinessTrigger("@ai 你好", "hachimi_ai_bot", triggers)).toBe(true);
    expect(matchesBusinessTrigger("@hachimi_ai_bot hi", "hachimi_ai_bot", triggers)).toBe(true);
    expect(matchesBusinessTrigger("我的邮箱是 test@ai.com", "hachimi_ai_bot", triggers)).toBe(false);

    expect(stripBusinessTriggers("@哈基米 帮我评评理", "hachimi_ai_bot", triggers)).toBe("帮我评评理");
    expect(stripBusinessTriggers("@AI 今天天气", "hachimi_ai_bot", triggers)).toBe("今天天气");
  });

  it("parses relative, absolute, daily, and AI reminder specs accurately in Asia/Shanghai", () => {
    // 2026-12-07 15:00:00+08:00 == 2026-12-07T07:00:00Z
    const nowMs = Date.parse("2026-12-07T07:00:00Z");

    const rel = parseReminderSpec("1h30m 关火", nowMs, "Asia/Shanghai");
    expect(rel).not.toBeNull();
    expect(rel?.repeat).toBe("once");
    expect(rel?.kind).toBe("plain");
    expect(rel?.text).toBe("关火");
    expect(formatZonedDateTime(rel!.nextRunAt, "Asia/Shanghai")).toBe("2026-12-07 16:30");

    const clockLater = parseReminderSpec("18:30 下班打卡", nowMs, "Asia/Shanghai");
    expect(formatZonedDateTime(clockLater!.nextRunAt, "Asia/Shanghai")).toBe("2026-12-07 18:30");

    // 09:00 今天已过 -> 自动顺延明天 09:00
    const dailyAi = parseReminderSpec("每天 09:00 [ai] 联网总结今日科技新闻", nowMs, "Asia/Shanghai");
    expect(dailyAi?.repeat).toBe("daily");
    expect(dailyAi?.kind).toBe("ai");
    expect(dailyAi?.dailyTime).toBe("09:00");
    expect(formatZonedDateTime(dailyAi!.nextRunAt, "Asia/Shanghai")).toBe("2026-12-08 09:00");
    expect(shouldEnableSearchForAiReminder(dailyAi!.text)).toBe(true);

    const explicitDate = parseReminderSpec("2026-12-10 10:15 牙医复诊", nowMs, "Asia/Shanghai");
    expect(formatZonedDateTime(explicitDate!.nextRunAt, "Asia/Shanghai")).toBe("2026-12-10 10:15");
  });

  it("supports China mainland holiday & makeup workday rules, weekly days, and disk caching", async () => {
    const dataDir = createTempDir();
    const fetcher = vi.fn(async (year: number) => {
      if (year !== 2026) return [];
      return [
        { name: "国庆节", date: "2026-10-01", isOffDay: true },
        { name: "国庆节", date: "2026-10-02", isOffDay: true },
        { name: "国庆节", date: "2026-10-03", isOffDay: true },
        { name: "国庆节", date: "2026-10-04", isOffDay: true },
        { name: "国庆节", date: "2026-10-05", isOffDay: true },
        { name: "国庆节", date: "2026-10-06", isOffDay: true },
        { name: "国庆节", date: "2026-10-07", isOffDay: true },
        // 2026-10-10 周六为国庆调休补班日
        { name: "国庆节", date: "2026-10-10", isOffDay: false },
      ];
    });

    const calendar = new CnHolidayCalendar({ dataDir, fetcher });
    await calendar.ensureYearLoaded(2026);
    expect(fetcher).toHaveBeenCalledTimes(1);

    // 重新实例化命中本地缓存 data/holidays/2026.json，不再重复发网络请求
    const cachedCalendar = new CnHolidayCalendar({ dataDir, fetcher });
    await cachedCalendar.ensureYearLoaded(2026);
    expect(fetcher).toHaveBeenCalledTimes(1);

    // 1. 2026-09-30 10:00 (周三) 设置「工作日 09:00」 -> 跳过 10/1~10/7 国庆长假，直达 2026-10-08 09:00
    const sep30 = Date.parse("2026-09-30T02:00:00Z"); // 10:00+08:00
    const cnWorkdayHolidaySkip = parseReminderSpec("工作日 09:00 打卡", sep30, "Asia/Shanghai", cachedCalendar);
    expect(cnWorkdayHolidaySkip?.repeat).toBe("cn_workday");
    expect(formatZonedDateTime(cnWorkdayHolidaySkip!.nextRunAt, "Asia/Shanghai")).toBe("2026-10-08 09:00");

    // 2. 2026-10-09 10:00 (周五) 设置「工作日 09:00」 -> 命中周六调休补班日 2026-10-10 09:00
    const oct09 = Date.parse("2026-10-09T02:00:00Z"); // 10:00+08:00
    const cnWorkdayMakeup = parseReminderSpec("工作日 09:00 打卡", oct09, "Asia/Shanghai", cachedCalendar);
    expect(formatZonedDateTime(cnWorkdayMakeup!.nextRunAt, "Asia/Shanghai")).toBe("2026-10-10 09:00");
    expect(cachedCalendar.getDayInfo(2026, 10, 10).isMakeupWorkday).toBe(true);

    // 对比：纯「周一至周五 09:00」（不调休）则跳过周六直达周一 2026-10-12 09:00
    const plainWeekday = parseReminderSpec("周一至周五 09:00 写日报", oct09, "Asia/Shanghai", cachedCalendar);
    expect(plainWeekday?.repeat).toBe("weekday");
    expect(formatZonedDateTime(plainWeekday!.nextRunAt, "Asia/Shanghai")).toBe("2026-10-12 09:00");

    // 3. 2026-10-09 10:00 (周五) 设置「休息日 10:00」 -> 跳过周六补班日，直达周日 2026-10-11 10:00
    const cnOffday = parseReminderSpec("休息日 10:00 睡懒觉", oct09, "Asia/Shanghai", cachedCalendar);
    expect(cnOffday?.repeat).toBe("cn_offday");
    expect(formatZonedDateTime(cnOffday!.nextRunAt, "Asia/Shanghai")).toBe("2026-10-11 10:00");

    // 4. 每周一三五 20:00（2026-10-09 为周五 10:00 -> 当晚 20:00；再过一天推进到下周一 10-12 20:00）
    const weekly = parseReminderSpec("每周一三五 20:00 健身", oct09, "Asia/Shanghai", cachedCalendar);
    expect(weekly?.repeat).toBe("weekly");
    expect(weekly?.daysOfWeek).toEqual([1, 3, 5]);
    expect(formatZonedDateTime(weekly!.nextRunAt, "Asia/Shanghai")).toBe("2026-10-09 20:00");
  });

  it("supports monthly reminders (single day, multi-day, spaced syntax, month-end, and 31st clamping in Feb/Apr)", () => {
    // 2026-01-31 10:00+08:00 == 2026-01-31T02:00:00Z
    const jan31Morning = Date.parse("2026-01-31T02:00:00Z");

    // 1. 每月1号 09:00 -> 2026-02-01 09:00
    const firstOfMonth = parseReminderSpec("每月1号 09:00 交房租", jan31Morning, "Asia/Shanghai");
    expect(firstOfMonth?.repeat).toBe("monthly");
    expect(firstOfMonth?.daysOfMonth).toEqual([1]);
    expect(formatRepeatBadge(firstOfMonth!)).toBe("🔁 每月1日 09:00");
    expect(formatZonedDateTime(firstOfMonth!.nextRunAt, "Asia/Shanghai")).toBe("2026-02-01 09:00");

    // 2. 带空格写法 + 多日期：每月 1,15日 10:00 对账 -> 先到 2026-02-01 10:00
    const multiDay = parseReminderSpec("每月 1,15日 10:00 对账", jan31Morning, "Asia/Shanghai");
    expect(multiDay?.repeat).toBe("monthly");
    expect(multiDay?.daysOfMonth).toEqual([1, 15]);
    expect(formatRepeatBadge(multiDay!)).toBe("🔁 每月1日、15日 10:00");
    expect(formatZonedDateTime(multiDay!.nextRunAt, "Asia/Shanghai")).toBe("2026-02-01 10:00");

    // 3. 每月31号 09:00（1月31日10:00已过09:00 -> 自动落入2月最后一天 2026-02-28 09:00）
    const day31 = parseReminderSpec("每月31号 09:00 交话费", jan31Morning, "Asia/Shanghai");
    expect(day31?.daysOfMonth).toEqual([31]);
    expect(formatZonedDateTime(day31!.nextRunAt, "Asia/Shanghai")).toBe("2026-02-28 09:00");

    // 4. 每月月底 18:00 写月报（1月31日10:00未过18:00 -> 当天 2026-01-31 18:00；触发后推进到 2026-02-28 18:00）
    const dataDir = createTempDir();
    const store = new ReminderStore({ dataDir, timeZone: "Asia/Shanghai" });
    const monthEnd = parseReminderSpec("每月月底 18:00 写月报", jan31Morning, "Asia/Shanghai");
    expect(monthEnd?.repeat).toBe("monthly");
    expect(monthEnd?.daysOfMonth).toEqual([-1]);
    expect(formatRepeatBadge(monthEnd!)).toBe("🔁 每月月底 18:00");
    expect(formatZonedDateTime(monthEnd!.nextRunAt, "Asia/Shanghai")).toBe("2026-01-31 18:00");

    store.add({
      chatId: 111,
      userId: 111,
      kind: monthEnd!.kind,
      repeat: monthEnd!.repeat,
      text: monthEnd!.text,
      dailyTime: monthEnd!.dailyTime,
      daysOfMonth: monthEnd!.daysOfMonth,
      nextRunAt: monthEnd!.nextRunAt,
    });
    const dueJan = store.takeDue(monthEnd!.nextRunAt);
    expect(dueJan).toHaveLength(1);
    const nextAfterJan = store.listByUser(111)[0];
    expect(formatZonedDateTime(nextAfterJan.nextRunAt, "Asia/Shanghai")).toBe("2026-02-28 18:00");

    // 2028 闰年2月 -> 应准确落在 2028-02-29 18:00
    const feb2028 = Date.parse("2028-02-01T02:00:00Z");
    const leapMonthEnd = parseReminderSpec("每月 最后一天 18:00 闰年对账", feb2028, "Asia/Shanghai");
    expect(formatZonedDateTime(leapMonthEnd!.nextRunAt, "Asia/Shanghai")).toBe("2028-02-29 18:00");
  });

  it("sanitizes style samples and parses distilled JSON safely", () => {
    expect(sanitizeStyleSample("/reset")).toBeNull();
    expect(sanitizeStyleSample("https://example.com")).toBeNull();
    expect(sanitizeStyleSample("123456")).toBeNull();
    expect(sanitizeStyleSample("草 这波太离谱了 https://example.com")).toBe("草 这波太离谱了");

    const parsed = parseDistilledStyleResponse(
      '```json\n{"summary":"短句风，爱吐槽","exemplars":["草 太离谱","确实"]}\n```',
      []
    );
    expect(parsed.summary).toBe("短句风，爱吐槽");
    expect(parsed.exemplars).toEqual(["草 太离谱", "确实"]);
  });

  it("resolves DNF cross-regions, parses UU898 buy/sell HTML, and respects 60s caching", async () => {
    expect(resolveDnfRegion("跨6")?.region.id).toBe("kua6");
    expect(resolveDnfRegion("北京1区")?.region.id).toBe("kua6");
    expect(resolveDnfRegion("跨三A")?.region.id).toBe("kua3a");
    expect(resolveDnfRegion("跨4")).toMatchObject({
      region: { id: "kua5" },
      mergedNote: "原跨4已合入跨5",
    });
    expect(resolveDnfRegion("跨八")).toMatchObject({
      region: { id: "kua6" },
      mergedNote: "原跨8已合入跨6",
    });
    expect(resolveDnfRegion("火星区")).toBeNull();

    const parsed = parseUu898GoldHtml(
      [
        '<h6 title="每一元人民币对应的物品数量。"><span>1元=68.20万金</span></h6>',
        '<h6 title="每一元人民币对应的物品数量。"><span>1元=64.00万金</span></h6>',
        '<label>收货比例：</label><span class="red">1元=67.50万金</span>',
      ].join("\n")
    );
    expect(parsed.buyScales).toEqual([68.2, 64]);
    expect(parsed.sellScales).toEqual([67.5]);
    expect(yuanPer100m(50)).toBe("¥200.00");

    const mockFetcher = vi.fn(
      async () =>
        '<h6 title="每一元人民币对应的物品数量。"><span>1元=65.00万金</span></h6><label>收货比例：</label><span>1元=68.00万金</span>'
    );
    const service = new DnfGoldService({ fetcher: mockFetcher, cacheTtlMs: 60_000 });
    const kua6 = resolveDnfRegion("跨6")!.region;
    await service.fetchRegion(kua6);
    await service.fetchRegion(kua6);
    expect(mockFetcher).toHaveBeenCalledTimes(1);
    await service.fetchRegion(kua6, { forceRefresh: true });
    expect(mockFetcher).toHaveBeenCalledTimes(2);
  });

  it("persists personas, supports lookup by index/id/name, and updates in place", () => {
    const dataDir = createTempDir();
    const store1 = new PersonaStore({ dataDir });
    const created = store1.upsert("猫娘", "软萌猫娘设定", 111);
    expect(created.updated).toBe(false);
    expect(created.item.id).toBe("p1");

    const updated = store1.upsert("猫娘", "升级版猫娘设定", 111);
    expect(updated.updated).toBe(true);
    expect(updated.item.id).toBe("p1");

    store1.upsert("Architect", "Senior system architect", 111);

    const store2 = new PersonaStore({ dataDir });
    expect(store2.list()).toHaveLength(2);
    expect(store2.findByRef("1")?.name).toBe("猫娘");
    expect(store2.findByRef("p1")?.prompt).toBe("升级版猫娘设定");
    expect(store2.findByRef("architect")?.id).toBe("p2");

    const removed = store2.removeByRef("2");
    expect(removed?.name).toBe("Architect");
    expect(store2.list()).toHaveLength(1);

    // 按 User ID 态度规则持久化与增删
    const ruleCreated = store2.upsertRule(555, "喜欢唱反调", "小美");
    expect(ruleCreated.updated).toBe(false);
    const store3 = new PersonaStore({ dataDir });
    expect(store3.getRule(555)?.rule).toBe("喜欢唱反调");
    expect(store3.getRule(555)?.label).toBe("小美");

    const addendum = buildSpeakerIdentityAddendum({
      userId: 555,
      displayName: "小美",
      roleLabel: "对方好友",
      attitudeRule: store3.getRule(555)?.rule,
    });
    expect(addendum).toContain("User ID：555");
    expect(addendum).toContain("对方好友");
    expect(addendum).toContain("喜欢唱反调");

    expect(store3.removeRule(555)?.userId).toBe(555);
    expect(store3.getRule(555)).toBeNull();
  });

  it("parses Linux /proc/meminfo accurately and formats VPS probe metrics cleanly", () => {
    const mem = parseLinuxMeminfo(
      [
        "MemTotal:        2048000 kB",
        "MemFree:          102400 kB",
        "MemAvailable:    1024000 kB",
        "Buffers:          200000 kB",
        "Cached:           700000 kB",
      ].join("\n")
    );
    expect(mem).not.toBeNull();
    expect(mem?.usedPercent).toBeCloseTo(50, 1);
    expect(mem?.source).toBe("proc_meminfo");

    expect(computeCpuPercentFromSamples({ idle: 100, total: 200 }, { idle: 175, total: 300 })).toBeCloseTo(25, 4);
    expect(formatBytes(1536)).toBe("1.50 KB");
    expect(formatBytes(2 * 1024 * 1024 * 1024)).toBe("2.00 GB");
    expect(formatDurationZh(90061)).toBe("1天1小时1分");
    expect(renderProgressBar(50, 10)).toBe("█████░░░░░ 50.0%");
  });

  it("parses noname TG miniapp visit logs, computes Asia/Shanghai daily stats, handles malformed lines, and chunks safely", () => {
    const cfgDefault = loadConfig({
      TELEGRAM_BOT_TOKEN: "123:abc",
      GEMINI_API_KEY: "AQ.test",
    });
    expect(cfgDefault.nonameTgLogPath).toBe("/app/noname-logs/tg-visits.log");

    const cfgCustom = loadConfig({
      TELEGRAM_BOT_TOKEN: "123:abc",
      GEMINI_API_KEY: "AQ.test",
      NONAME_TG_LOG_PATH: "/custom/tg-visits.log",
    });
    expect(cfgCustom.nonameTgLogPath).toBe("/custom/tg-visits.log");

    const sampleLine =
      '[2026-12-21 10:45:39 +08:00] uid=1238618934 user=- name="FFDBFFB47B9B0534" platform=ios ver=9.6 lang=zh-hans tier=premium chat=private ip=188.253.116.77 verified=unconfigured auth_date=1797821137';
    const parsed = parseNonameVisitLine(sampleLine);
    expect(parsed).not.toBeNull();
    expect(parsed?.uid).toBe("1238618934");
    expect(parsed?.username).toBeNull();
    expect(parsed?.name).toBe("FFDBFFB47B9B0534");
    expect(parsed?.platform).toBe("ios");
    expect(parsed?.ver).toBe("9.6");
    expect(parsed?.tier).toBe("premium");
    expect(parsed?.ip).toBe("188.253.116.77");
    expect(parsed?.authDate).toBe("1797821137");
    expect(parseNonameVisitLine("totally broken line")).toBeNull();

    // 2026-12-21 12:00:00+08:00 == 2026-12-21T04:00:00Z
    const nowMs = Date.parse("2026-12-21T04:00:00Z");
    const content = [
      '[2026-12-20 23:59:59 +08:00] uid=1001 user=@u1 name="User 1" platform=android ver=10.0 lang=zh-hans tier=free chat=private ip=1.1.1.1 verified=ok',
      '[2026-12-21 00:00:05 +08:00] uid=1001 user=@u1 name="User 1" platform=ios ver=9.6 lang=zh-hans tier=premium chat=private ip=1.1.1.2 verified=ok',
      sampleLine,
      "bad line",
    ].join("\n");

    const summary = analyzeNonameLogContent(content, { timeZone: "Asia/Shanghai", nowMs });
    expect(summary.totalVisits).toBe(3);
    expect(summary.uniqueUsers).toBe(2);
    expect(summary.todayVisits).toBe(2);
    expect(summary.malformedLines).toBe(1);
    expect(summary.users[0].uid).toBe("1238618934");
    expect(summary.users[1].uid).toBe("1001");
    expect(summary.users[1].visitCount).toBe(2);

    // 限制范围 1-50
    expect(clampNonameLogLimit(0)).toBe(1);
    expect(clampNonameLogLimit(100)).toBe(50);
    expect(clampNonameLogLimit(20)).toBe(20);

    // 缺失文件安全兜底
    const missing = readNonameLogSummary(path.join(createTempDir(), "does-not-exist.log"));
    expect(missing.fileExists).toBe(false);
    expect(formatNonameRecentChunks(missing, { limit: 15, timeZone: "Asia/Shanghai" })[0]).toContain(
      "暂无无名杀小程序访问记录"
    );

    // 50 条长日志分片不超 Telegram 4096 限制
    const manyLines = Array.from({ length: 50 }, (_, idx) =>
      `[2026-12-21 10:${String(idx % 60).padStart(2, "0")}:00 +08:00] uid=${20000 + idx} user=@user_${idx} name="超长测试玩家昵称_${idx}_ABCDE" platform=ios ver=9.6 lang=zh-hans tier=premium chat=private ip=188.253.116.${idx} start=invite_${idx}`
    ).join("\n");
    const bigSummary = analyzeNonameLogContent(manyLines, { timeZone: "Asia/Shanghai", nowMs });
    const recentChunks = formatNonameRecentChunks(bigSummary, { limit: 50, timeZone: "Asia/Shanghai" });
    const usersChunks = formatNonameUsersChunks(bigSummary, { timeZone: "Asia/Shanghai" });
    expect(recentChunks.length).toBeGreaterThanOrEqual(2);
    expect(usersChunks.length).toBeGreaterThanOrEqual(2);
    for (const chunk of [...recentChunks, ...usersChunks]) {
      expect(chunk.length).toBeLessThanOrEqual(3800);
    }
  });

  it("parses X/Twitter status URLs, extracts fxtwitter articles/quotes, and falls back to vxtwitter with safe image fetching", async () => {
    expect(parseTwitterStatusUrl("https://x.com/khen11758192/status/2134585488627654863")).toMatchObject({
      screenName: "khen11758192",
      tweetId: "2134585488627654863",
      canonicalUrl: "https://x.com/khen11758192/status/2134585488627654863",
    });
    expect(
      parseTwitterStatusUrl("https://api.fxtwitter.com/khen11758192/status/2134585488627654863/zh")
    ).toMatchObject({
      screenName: "khen11758192",
      tweetId: "2134585488627654863",
      canonicalUrl: "https://x.com/khen11758192/status/2134585488627654863",
    });
    expect(parseTwitterStatusUrl("https://fixupx.com/i/status/1234567890/photo/1")).toMatchObject({
      screenName: "i",
      tweetId: "1234567890",
    });
    expect(parseTwitterStatusUrl("https://x.com/home")).toBeNull();
    expect(parseTwitterStatusUrl("https://example.com/status/1234567890")).toBeNull();

    const ref = parseTwitterStatusUrl("https://x.com/dev/status/1234567890123")!;
    const fxTweet = parseFxTwitterPayload(
      {
        code: 200,
        tweet: {
          author: { name: "Dev Author", screen_name: "dev" },
          created_at: "Mon Dec 21 06:00:00 +0000 2026",
          text: "分享一篇长文",
          article: {
            title: "2026 AI 工程实践",
            content: {
              blocks: [{ text: "第一段核心内容" }, { text: "第二段关键数据" }],
            },
          },
          quote: {
            author: { name: "Quoted", screen_name: "quoted_user" },
            text: "这是被引用的原推文",
          },
          media: {
            photos: [{ url: "https://pbs.twimg.com/media/test.jpg", altText: "架构图" }],
          },
          likes: 120,
          views: 5000,
        },
      },
      ref
    );
    expect(fxTweet).not.toBeNull();
    const formatted = formatFetchedTweetContext(fxTweet!);
    expect(formatted).toContain("Dev Author (@dev)");
    expect(formatted).toContain("2026 AI 工程实践");
    expect(formatted).toContain("第一段核心内容");
    expect(formatted).toContain("这是被引用的原推文");
    expect(formatted).toContain("架构图");

    const vxTweet = parseVxTwitterPayload(
      {
        user_name: "Fallback User",
        user_screen_name: "fb_user",
        date: "2026-12-21",
        text: "来自 vxtwitter 的正文",
        media_extended: [{ type: "image", url: "https://pbs.twimg.com/media/vx.png" }],
      },
      ref
    );
    expect(vxTweet?.sourceApi).toBe("vxtwitter");
    expect(vxTweet?.text).toBe("来自 vxtwitter 的正文");

    // 模拟 fxtwitter 403 -> 自动回退 vxtwitter，并安全下载公开配图（跳过私网图片）
    const fakePng = Uint8Array.from([137, 80, 78, 71]);
    const mockFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("api.fxtwitter.com")) {
        return new Response("Forbidden", { status: 403 });
      }
      if (url.includes("api.vxtwitter.com")) {
        return new Response(
          JSON.stringify({
            user_name: "Khen",
            user_screen_name: "khen11758192",
            date: "2026-12-21",
            text: "这是一条回退抓取成功的推文正文",
            media_extended: [
              { type: "image", url: "http://127.0.0.1/secret.png" },
              { type: "image", url: "https://pbs.twimg.com/media/ok.png" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (url === "https://pbs.twimg.com/media/ok.png") {
        return new Response(fakePng, {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      }
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;

    const prefetched = await prefetchTwitterUrls(
      [
        "https://api.fxtwitter.com/khen11758192/status/2134585488627654863/zh",
        "https://x.com/khen11758192/status/2134585488627654863",
      ],
      { fetchFn: mockFetch }
    );
    expect(prefetched.contextText).toContain("这是一条回退抓取成功的推文正文");
    expect(prefetched.handledOriginalUrls.size).toBe(2);
    expect(prefetched.sources).toEqual([
      {
        uri: "https://x.com/khen11758192/status/2134585488627654863",
        title: "X (@khen11758192)",
      },
    ]);
    expect(prefetched.attachments).toHaveLength(1);
    expect(prefetched.attachments[0].mimeType).toBe("image/png");
    expect(buildLinkSummaryPrompt(extractUrls("https://x.com/a/status/12345678"))).toContain(
      "https://x.com/a/status/12345678"
    );
  });

  it("parses WeChat articles (nested divs, verify-page detection, token-saving image strategy) and Bilibili videos (short URL, hot comments, optional subtitles)", async () => {
    expect(isWechatArticleUrl("https://mp.weixin.qq.com/s/AbCdEf123")).toBe(true);
    expect(isWechatArticleUrl("https://mp.weixin.qq.com/s?__biz=MzA=&mid=1&idx=1&sn=abc")).toBe(true);
    expect(isWechatArticleUrl("https://weixin.qq.com/s/AbCdEf")).toBe(false);

    expect(parseBilibiliVideoUrl("https://www.bilibili.com/video/BV1xx411c7mD/?p=2")).toMatchObject({
      bvid: "BV1xx411c7mD",
    });
    expect(parseBilibiliVideoUrl("https://m.bilibili.com/video/av170001")).toMatchObject({
      aid: "170001",
    });
    expect(parseBilibiliVideoUrl("https://b23.tv/abc1234")).toMatchObject({
      isShortUrl: true,
    });
    expect(parseBilibiliVideoUrl("https://www.bilibili.com/")).toBeNull();

    // 1. 公众号嵌套 div 提取 + 微信验证页识别
    const wechatHtml = [
      "<html><head><title>x</title></head><body>",
      '<h1 id="activity-name">深度解析 2026 AI 架构</h1>',
      '<a id="js_name">极客前线</a>',
      "<script>var createTime = '2026-12-21 15:00';</script>",
      '<div class="rich_media_content" id="js_content">',
      '<div><p>第一段：嵌套 div 里的核心正文内容。</p></div>',
      '<section><p>第二段：完整的结论与数据，不会被第一个闭合 div 截断。' + "补充详尽正文内容".repeat(45) + "</p></section>",
      '<img data-src="https://mmbiz.qpic.cn/mmbiz_png/demo1/640" />',
      "</div></body></html>",
    ].join("\n");
    const parsedWechat = parseWechatArticleHtml(wechatHtml, "https://mp.weixin.qq.com/s/test1");
    expect(parsedWechat.blockedByVerify).toBe(false);
    expect(parsedWechat.title).toBe("深度解析 2026 AI 架构");
    expect(parsedWechat.accountName).toBe("极客前线");
    expect(parsedWechat.publishTime).toBe("2026-12-21 15:00");
    expect(parsedWechat.content).toContain("不会被第一个闭合 div 截断");
    expect(parsedWechat.imageUrls).toEqual(["https://mmbiz.qpic.cn/mmbiz_png/demo1/640"]);

    const verifyHtml = '<html><body><div class="weui-msg__title">当前环境异常，请完成验证</div></body></html>';
    const parsedVerify = parseWechatArticleHtml(verifyHtml, "https://mp.weixin.qq.com/s/verify1");
    expect(parsedVerify.blockedByVerify).toBe(true);

    // 2. 端到端 prefetchSupportedWebUrls：长文公众号（省Token不拉图） + B站 b23.tv 短链（详情+分P+热评+字幕）
    let receivedSessdataCookie = "";
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (url === "https://mp.weixin.qq.com/s/test1") {
        return new Response(wechatHtml, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      if (url === "https://b23.tv/shortBV") {
        const res = new Response("", { status: 200 });
        Object.defineProperty(res, "url", {
          value: "https://www.bilibili.com/video/BV1xx411c7mD/?spm_id_from=333",
        });
        return res;
      }
      if (url.includes("api.bilibili.com/x/web-interface/view?bvid=BV1xx411c7mD")) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              bvid: "BV1xx411c7mD",
              aid: 170001,
              cid: 998877,
              title: "十分钟讲透分布式缓存",
              tname: "科技",
              duration: 615,
              pubdate: 1797821137,
              desc: "本期视频详细讲解 Redis 与本地缓存的常见坑点。",
              owner: { name: "硬核UP主" },
              stat: { view: 123456, like: 8800, coin: 3200, favorite: 5100, reply: 420, danmaku: 900 },
              pages: [
                { part: "为什么需要缓存" },
                { part: "缓存穿透与击穿" },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (url.includes("api.bilibili.com/x/v2/reply")) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              hots: [
                {
                  member: { uname: "课代表" },
                  like: 520,
                  content: { message: "省流总结：布隆过滤器防穿透，互斥锁防击穿。" },
                },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (url.includes("api.bilibili.com/x/player/wbi/v2")) {
        receivedSessdataCookie = headers.Cookie ?? "";
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              subtitle: {
                subtitles: [
                  { lan: "ai-zh", subtitle_url: "//aisubtitle.hdslb.com/bfs/ai_subtitle/demo.json" },
                ],
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (url === "https://aisubtitle.hdslb.com/bfs/ai_subtitle/demo.json") {
        return new Response(
          JSON.stringify({
            body: [{ content: "大家好，今天聊聊缓存穿透。" }, { content: "核心方案是空值缓存和布隆过滤器。" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;

    const res = await prefetchSupportedWebUrls(
      ["https://mp.weixin.qq.com/s/test1", "https://b23.tv/shortBV"],
      { fetchFn: mockFetch, bilibiliSessdata: "mock_sess_123" }
    );
    expect(res.handledOriginalUrls.size).toBe(2);
    expect(res.attachments).toHaveLength(0); // 长文本公众号 & B站默认不拉图，省 Token
    expect(res.contextText).toContain("深度解析 2026 AI 架构");
    expect(res.contextText).toContain("十分钟讲透分布式缓存");
    expect(res.contextText).toContain("P2: 缓存穿透与击穿");
    expect(res.contextText).toContain("省流总结：布隆过滤器防穿透");
    expect(res.contextText).toContain("核心方案是空值缓存和布隆过滤器");
    expect(receivedSessdataCookie).toBe("SESSDATA=mock_sess_123");
    expect(res.sources).toEqual([
      { uri: "https://mp.weixin.qq.com/s/test1", title: "极客前线：深度解析 2026 AI 架构" },
      { uri: "https://www.bilibili.com/video/BV1xx411c7mD", title: "B站：十分钟讲透分布式缓存" },
    ]);
  });

  it("converts WeChat HTML to Telegraph nodes with wsrv.nl image proxy and preserves formatting", () => {
    expect(buildWechatImageProxyUrl("https://mmbiz.qpic.cn/mmbiz_png/abc/640")).toContain(
      "https://wsrv.nl/?url="
    );
    expect(buildWechatImageProxyUrl("https://example.com/photo.jpg")).toBe(
      "https://example.com/photo.jpg"
    );

    const article = parseWechatArticleHtml(
      [
        "<html><body>",
        '<h1 id="activity-name">测试标题</h1>',
        '<a id="js_name">测试公众号</a>',
        "<script>var createTime = '2026-12-19 07:32';</script>",
        '<div id="js_content">',
        '<p style="text-align: center;"><span style="color: rgb(0, 122, 170); font-weight: bold;">国服韩服差异明显</span></p>',
        '<p style="text-align: center;"><span style="color: rgb(0, 122, 170); font-weight: bold;">以下内容国服不一定照搬</span></p>',
        '<p><span style="color: rgb(0, 122, 170); font-weight: bold;">120版本上线时间</span></p>',
        "<p><strong>韩服：</strong>预约120版本送一套时装。</p>",
        "<h2>一、背景</h2>",
        "<blockquote>重要引言内容</blockquote>",
        '<img data-src="https://mmbiz.qpic.cn/mmbiz_jpg/abc/640" />',
        "</div></body></html>",
      ].join("\n"),
      "https://mp.weixin.qq.com/s/node_test"
    );
    const nodes = wechatArticleToTelegraphNodes(article);
    const json = JSON.stringify(nodes);
    expect(json).toContain('"tag":"h3"');
    expect(json).toContain('{"tag":"h4","children":["120版本上线时间"]}');
    expect(json).toContain('"tag":"blockquote"');
    expect(json).toContain('"tag":"br"');
    expect(json).toContain('{"tag":"strong","children":["韩服："]}');
    expect(json).toContain("https://wsrv.nl/?url=");
    expect(json).toContain("https://mp.weixin.qq.com/s/node_test");

    // 兼容壹伴/秀米等 <section> 深度嵌套正文 + 结尾仅有 1 个 <p> 的公众号排版，绝不丢失正文
    const sectionArticle = parseWechatArticleHtml(
      `<html><body>
        <h1 id="activity-name">策划回应：秘宝补偿</h1>
        <a id="js_name">红发专栏</a>
        <div id="js_content">
          <section data-mpa-powered-by="yiban.io"><section style="text-align: center;"><section><span style="color: rgb(255,255,255);"><strong><em>回应</em></strong></span></section></section></section>
          <section><span>勇士们好，社区讨论我们一直在关注。</span></section>
          <section><span style="color: rgb(0, 82, 255); font-weight: bold;">&nbsp;一、登仙录体验优化 接下来会做这些调整：&nbsp;</span></section>
          <section><span style="text-decoration: underline;">&nbsp;2、奖励投放调整：100%必出普通拍卖；</span><span>个人结算保底史诗。</span></section>
          <section><img data-src="https://mmbiz.qpic.cn/mmbiz_png/sec_pic/640" /></section>
          <p><strong>结尾吐槽一句。</strong></p>
        </div>
      </body></html>`,
      "https://mp.weixin.qq.com/s/section_test"
    );
    const secNodes = wechatArticleToTelegraphNodes(sectionArticle);
    const secJson = JSON.stringify(secNodes);
    expect(secJson).toContain("勇士们好，社区讨论我们一直在关注。");
    expect(secJson).toContain('{"tag":"h4","children":["一、登仙录体验优化 接下来会做这些调整："]}');
    expect(secJson).toContain('{"tag":"u","children":["2、奖励投放调整：100%必出普通拍卖；"]}');
    expect(secJson).toContain("个人结算保底史诗。");
    expect(secJson).toContain("sec_pic");
    expect(secJson).toContain("结尾吐槽一句。");
  });

  it("verifies Telegram WebApp initData HMAC-SHA256 signatures (valid, expired, tampered, non-admin)", () => {
    const botToken = "123456:TEST_WEBAPP_TOKEN";
    const admins = new Set([111]);
    const nowSec = 1_800_000_000;

    const signInitData = (fields: Record<string, string>) => {
      const pairs = Object.entries(fields).sort(([a], [b]) => a.localeCompare(b));
      const dataCheckString = pairs.map(([k, v]) => `${k}=${v}`).join("\n");
      const secretKey = crypto.createHmac("sha256", "WebAppData").update(botToken).digest();
      const hash = crypto.createHmac("sha256", secretKey).update(dataCheckString).digest("hex");
      const params = new URLSearchParams({ ...fields, hash });
      return params.toString();
    };

    // 1. 合法管理员
    const validAdmin = signInitData({
      auth_date: String(nowSec - 120),
      query_id: "AAE123",
      user: JSON.stringify({ id: 111, first_name: "Admin", username: "admin_u" }),
    });
    const okRes = verifyTelegramInitData(validAdmin, botToken, admins, { nowSec });
    expect(okRes).toMatchObject({
      ok: true,
      user: { id: 111, firstName: "Admin", username: "admin_u" },
    });

    // 2. 过期 (>24h)
    const expired = signInitData({
      auth_date: String(nowSec - 25 * 3600),
      user: JSON.stringify({ id: 111, first_name: "Admin" }),
    });
    expect(verifyTelegramInitData(expired, botToken, admins, { nowSec })).toMatchObject({
      ok: false,
      status: 401,
    });

    // 3. 篡改 user 内容导致签名不匹配
    const tampered = validAdmin.replace("Admin", "Hacker");
    expect(verifyTelegramInitData(tampered, botToken, admins, { nowSec })).toMatchObject({
      ok: false,
      status: 401,
    });

    // 4. 合法签名但非管理员 -> 403
    const nonAdmin = signInitData({
      auth_date: String(nowSec - 60),
      user: JSON.stringify({ id: 222, first_name: "Guest" }),
    });
    expect(verifyTelegramInitData(nonAdmin, botToken, admins, { nowSec })).toMatchObject({
      ok: false,
      status: 403,
    });

    // 5. 缺失 initData -> 401
    expect(verifyTelegramInitData("", botToken, admins, { nowSec })).toMatchObject({
      ok: false,
      status: 401,
    });
  });

  it("persists DNF gold history with 60-day pruning and aggregates noname daily PV/UV trends", () => {
    const dataDir = createTempDir();
    const history = new DnfHistoryStore({
      dataDir,
      timeZone: "Asia/Shanghai",
      retentionDays: 60,
    });
    const kua6 = resolveDnfRegion("跨6")!;
    const dayOld = Date.parse("2026-09-01T04:00:00Z"); // >60 days before Dec 22
    const dayRecent1 = Date.parse("2026-12-20T04:00:00Z");
    const dayRecent2 = Date.parse("2026-12-22T04:00:00Z");

    const makeQuote = (scale: number, fetchedAt: number) => ({
      region: kua6.region,
      buyScales: [scale],
      sellScales: [scale + 2],
      bestBuyScale: scale,
      medianBuyScale: scale,
      bestSellScale: scale + 2,
      sourceUrl: "https://www.uu898.com/test",
      fetchedAt,
    });

    history.recordQuotes([makeQuote(80, dayOld)], dayOld);
    history.recordQuotes([makeQuote(90, dayRecent1)], dayRecent1);
    history.recordQuotes([makeQuote(100, dayRecent2)], dayRecent2);

    // 重新实例化验证持久化与 60 天自动裁剪
    const reloaded = new DnfHistoryStore({ dataDir, timeZone: "Asia/Shanghai", retentionDays: 60 });
    const report = reloaded.getReport(30, dayRecent2);
    const kua6Report = report.regions.find((r) => r.id === "kua6")!;
    expect(kua6Report.points.map((p) => p.date)).toEqual(["2026-12-20", "2026-12-22"]);
    expect(kua6Report.minYuanPer100m).toBeCloseTo(100, 1);
    expect(kua6Report.maxYuanPer100m).toBeCloseTo(111.11, 1);

    // 无名杀每日 PV/UV 趋势聚合
    const logContent = [
      '[2026-12-20 10:00:00 +08:00] uid=101 user=@a name="A" platform=ios ver=9.6 lang=zh-hans tier=free chat=private ip=1.1.1.1 verified=ok',
      '[2026-12-20 11:00:00 +08:00] uid=101 user=@a name="A" platform=ios ver=9.6 lang=zh-hans tier=free chat=private ip=1.1.1.1 verified=ok',
      '[2026-12-22 09:30:00 +08:00] uid=101 user=@a name="A" platform=ios ver=9.6 lang=zh-hans tier=free chat=private ip=1.1.1.1 verified=ok',
      '[2026-12-22 10:30:00 +08:00] uid=202 user=- name="B" platform=android ver=10.0 lang=zh-hans tier=premium chat=private ip=2.2.2.2 verified=ok',
    ].join("\n");
    const summary = analyzeNonameLogContent(logContent, {
      timeZone: "Asia/Shanghai",
      nowMs: dayRecent2,
    });
    const trends = aggregateNonameDailyTrends(summary, {
      days: 3,
      timeZone: "Asia/Shanghai",
      nowMs: dayRecent2,
    });
    expect(trends.daily).toEqual([
      { date: "2026-12-20", pv: 2, uv: 1 },
      { date: "2026-12-21", pv: 0, uv: 0 },
      { date: "2026-12-22", pv: 2, uv: 2 },
    ]);
    expect(trends.recentVisits[0].uid).toBe("202");
  });

  it("serves admin Mini App HTTP API with strict initData auth across personas, dnf, vps, noname, billing, and reminders", async () => {
    const dataDir = createTempDir();
    const logPath = path.join(dataDir, "tg-visits.log");
    fs.writeFileSync(
      logPath,
      '[2026-12-22 10:00:00 +08:00] uid=999 user=@player name="Player1" platform=ios ver=9.6 lang=zh-hans tier=premium chat=private ip=1.2.3.4 verified=ok\n',
      "utf8"
    );

    const config = loadConfig({
      TELEGRAM_BOT_TOKEN: "123456:WEBAPP_TEST_TOKEN",
      GEMINI_API_KEY: "AQ.test",
      ALLOWED_USER_IDS: "111,222",
      ADMIN_USER_IDS: "111",
      DATA_DIR: dataDir,
      NONAME_TG_LOG_PATH: logPath,
      WEBAPP_ENABLED: "true",
      WEBAPP_PORT: "8090",
    });
    expect(config.webappEnabled).toBe(true);
    expect(config.webappPort).toBe(8090);

    const store = new ChatStore({
      dataDir,
      defaultModel: "gemini-helium",
      defaultSearchEnabled: false,
      maxHistoryTurns: 10,
      maxHistoryChars: 10000,
    });
    store.appendTurn(111, "hi", "hello", 1000, 500, "gemini-helium");
    store.appendBusinessMessage(
      111,
      555,
      { senderId: 555, senderName: "小美", isBot: false, text: "在吗", timestamp: Date.now() },
      "小美"
    );

    const personas = new PersonaStore({ dataDir });
    const reminders = new ReminderStore({ dataDir, timeZone: "Asia/Shanghai" });
    const createdRem = reminders.add({
      chatId: 111,
      userId: 111,
      kind: "plain",
      repeat: "monthly",
      daysOfMonth: [1],
      dailyTime: "09:00",
      text: "交房租",
      nextRunAt: Date.now() + 3600_000,
    });
    const vps = new VpsMonitor({ dataDir, cpuSampleMs: 5 });
    const dnfGold = new DnfGoldService({
      fetcher: async () =>
        '<h6 title="每一元人民币对应的物品数量。"><span>1元=88.00万金</span></h6><label>收货比例：</label><span>1元=90.00万金</span>',
    });
    const dnfHistory = new DnfHistoryStore({ dataDir, timeZone: "Asia/Shanghai" });

    const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const server = createWebappServer({
      config,
      store,
      personas,
      reminders,
      vps,
      dnfGold,
      dnfHistory,
      lookupTelegramChat: async (chatId) => {
        if (chatId === 555) {
          return {
            id: 555,
            displayName: "小美",
            username: "xiaomei_tg",
            type: "private",
            avatarFileId: "avatar_555_file",
          };
        }
        if (chatId === 111) {
          return {
            id: 111,
            displayName: "主人大人",
            username: "boss_admin",
            type: "private",
            avatarFileId: "avatar_111_file",
          };
        }
        return null;
      },
      fetchTelegramAvatar: async (fileId) =>
        fileId.startsWith("avatar_") ? { data: fakeJpeg, contentType: "image/jpeg" } : null,
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const signHeader = (userId: number) => {
      const fields = {
        auth_date: String(Math.floor(Date.now() / 1000)),
        user: JSON.stringify({ id: userId, first_name: userId === 111 ? "Admin" : "User" }),
      };
      const pairs = Object.entries(fields).sort(([a], [b]) => a.localeCompare(b));
      const dcs = pairs.map(([k, v]) => `${k}=${v}`).join("\n");
      const secret = crypto.createHmac("sha256", "WebAppData").update(config.telegramBotToken).digest();
      const hash = crypto.createHmac("sha256", secret).update(dcs).digest("hex");
      return new URLSearchParams({ ...fields, hash }).toString();
    };

    const adminHeaders = {
      "Content-Type": "application/json",
      "X-Telegram-Init-Data": signHeader(111),
    };
    const userHeaders = {
      "Content-Type": "application/json",
      "X-Telegram-Init-Data": signHeader(222),
    };
    const strangerHeaders = {
      "Content-Type": "application/json",
      "X-Telegram-Init-Data": signHeader(999),
    };

    try {
      // 1. /api/health 无需鉴权
      const healthRes = await fetch(`${baseUrl}/api/health`);
      expect(healthRes.status).toBe(200);

      // 2. 静态首页可加载（Vite 内容哈希防缓存）；未携带凭证 401；非管理员 403
      const htmlRes = await fetch(`${baseUrl}/`);
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers.get("cache-control")).toContain("no-store");
      const htmlBody = await htmlRes.text();
      expect(htmlBody).toContain("Gemini Bot 管理员控制台");
      const jsMatch = htmlBody.match(/\.\/(assets\/[^"']+\.js)/);
      const cssMatch = htmlBody.match(/\.\/(assets\/[^"']+\.css)/);
      expect(jsMatch).not.toBeNull();
      expect(cssMatch).not.toBeNull();
      const assetRes = await fetch(`${baseUrl}/${jsMatch![1]}`);
      expect(assetRes.status).toBe(200);
      expect(assetRes.headers.get("cache-control")).toContain("immutable");

      expect((await fetch(`${baseUrl}/api/personas`)).status).toBe(401);
      expect((await fetch(`${baseUrl}/api/personas`, { headers: userHeaders })).status).toBe(403);
      expect((await fetch(`${baseUrl}/api/me`, { headers: strangerHeaders })).status).toBe(403);
      expect((await fetch(`${baseUrl}/api/dnf/history?days=30`, { headers: strangerHeaders })).status).toBe(403);

      // 2.5. 白名单普通用户权限校验：可查 /api/me、可改自己受限模型与思考深度、可查 DNF 金价，不可选 argon/neon/carbon、不可改他人、不可进管理接口
      const userMeRes = await fetch(`${baseUrl}/api/me`, { headers: userHeaders });
      expect(userMeRes.status).toBe(200);
      const userMeJson = (await userMeRes.json()) as {
        role: string;
        availableModels: string[];
        selfSettings: { chatId: number; model: string };
      };
      expect(userMeJson.role).toBe("user");
      expect(userMeJson.selfSettings.chatId).toBe(222);
      expect(userMeJson.availableModels.some((m) => /argon|neon|carbon|pro/i.test(m))).toBe(false);
      expect(userMeJson.availableModels).toContain("gemini-helium");
      expect(userMeJson.availableModels).toContain("gemini-4-hydrogen");

      // 允许白名单用户修改自己的普通模型与思考深度
      const userOkSettings = await fetch(`${baseUrl}/api/chat/settings`, {
        method: "POST",
        headers: userHeaders,
        body: JSON.stringify({
          chatId: 222,
          model: "gemini-4-hydrogen",
          thinkingLevel: "low",
          searchEnabled: true,
        }),
      });
      expect(userOkSettings.status).toBe(200);
      expect(store.get(222).model).toBe("gemini-4-hydrogen");
      expect(store.get(222).thinkingLevel).toBe("low");
      expect(store.get(222).searchEnabled).toBe(true);

      // 拒绝白名单用户选择 argon / neon / carbon 高阶模型，或越权改他人会话
      for (const blockedModel of ["gemini-4-argon", "gemini-4-neon", "gemini-4-carbon"]) {
        const resBlocked = await fetch(`${baseUrl}/api/chat/settings`, {
          method: "POST",
          headers: userHeaders,
          body: JSON.stringify({ chatId: 222, model: blockedModel }),
        });
        expect(resBlocked.status).toBe(403);
      }
      const resCrossUser = await fetch(`${baseUrl}/api/chat/settings`, {
        method: "POST",
        headers: userHeaders,
        body: JSON.stringify({ chatId: 111, thinkingLevel: "high" }),
      });
      expect(resCrossUser.status).toBe(403);

      // 白名单用户可查看 DNF 金价，但不可手动触发采样或查看 VPS / 账单 / 提醒
      expect((await fetch(`${baseUrl}/api/dnf/history?days=30`, { headers: userHeaders })).status).toBe(200);
      expect((await fetch(`${baseUrl}/api/dnf/sample`, { method: "POST", headers: userHeaders })).status).toBe(403);
      expect((await fetch(`${baseUrl}/api/vps/metrics`, { headers: userHeaders })).status).toBe(403);
      expect((await fetch(`${baseUrl}/api/billing/summary`, { headers: userHeaders })).status).toBe(403);
      expect((await fetch(`${baseUrl}/api/reminders`, { headers: userHeaders })).status).toBe(403);

      // 3. 管理员 CRUD 人格并静默切换 Business 好友人格
      const createP = await fetch(`${baseUrl}/api/personas`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ name: "猫娘", prompt: "说话带喵" }),
      });
      expect(createP.status).toBe(201);
      const createdJson = (await createP.json()) as { item: { id: string } };
      const pid = createdJson.item.id;

      const updateP = await fetch(`${baseUrl}/api/personas/${pid}`, {
        method: "PUT",
        headers: adminHeaders,
        body: JSON.stringify({ name: "傲娇猫娘", prompt: "傲娇且带喵" }),
      });
      expect(updateP.status).toBe(200);

      const switchBiz = await fetch(`${baseUrl}/api/personas/switch`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ scope: "business", businessKey: "111_555", personaId: pid }),
      });
      expect(switchBiz.status).toBe(200);
      expect(store.getBusinessState(111, 555).activePersonaId).toBe(pid);

      // 3.2. 实时拉取好友昵称、@用户名与签名头像代理校验
      const personasListRes = await fetch(`${baseUrl}/api/personas?refresh=1`, { headers: adminHeaders });
      expect(personasListRes.status).toBe(200);
      const personasListJson = (await personasListRes.json()) as {
        businessChats: Array<{ peerChatId: number; peerLabel: string; peerUsername: string | null; avatarUrl: string | null }>;
        chats: Array<{ chatId: number; chatLabel: string; chatUsername: string | null; avatarUrl: string | null }>;
      };
      const biz555 = personasListJson.businessChats.find((b) => b.peerChatId === 555);
      expect(biz555?.peerLabel).toBe("小美");
      expect(biz555?.peerUsername).toBe("@xiaomei_tg");
      expect(biz555?.avatarUrl).toMatch(/^\.\/api\/avatar\/555\?exp=\d+&sig=[0-9a-f]{32}$/);

      const chat111 = personasListJson.chats.find((c) => c.chatId === 111);
      expect(chat111?.chatLabel).toBe("主人大人");
      expect(chat111?.chatUsername).toBe("@boss_admin");

      // 未签名或篡改签名的头像请求一律拒绝 403；合法签名返回 200 图片二进制
      expect((await fetch(`${baseUrl}/api/avatar/555`)).status).toBe(403);
      expect((await fetch(`${baseUrl}/api/avatar/555?exp=9999999999&sig=${"a".repeat(32)}`)).status).toBe(403);
      const avatarPath = biz555!.avatarUrl!.replace(/^\./, "");
      const avatarOkRes = await fetch(`${baseUrl}${avatarPath}`);
      expect(avatarOkRes.status).toBe(200);
      expect(avatarOkRes.headers.get("content-type")).toBe("image/jpeg");
      expect(Buffer.from(await avatarOkRes.arrayBuffer())).toEqual(fakeJpeg);

      // 3.5. 切换会话模型、思考深度、联网搜索与表情包开关
      const settingsRes = await fetch(`${baseUrl}/api/chat/settings`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          chatId: 111,
          model: "gemini-4-neon",
          thinkingLevel: "minimal",
          searchEnabled: true,
          stickerEnabled: false,
        }),
      });
      expect(settingsRes.status).toBe(200);
      const updatedChat = store.get(111);
      expect(updatedChat.model).toBe("gemini-4-neon");
      expect(updatedChat.thinkingLevel).toBe("minimal");
      expect(updatedChat.searchEnabled).toBe(true);
      expect(updatedChat.stickerEnabled).toBe(false);

      const badThinkRes = await fetch(`${baseUrl}/api/chat/settings`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ chatId: 111, thinkingLevel: "ultra_invalid" }),
      });
      expect(badThinkRes.status).toBe(400);

      // 4. DNF 采样与历史接口
      const sampleRes = await fetch(`${baseUrl}/api/dnf/sample`, {
        method: "POST",
        headers: adminHeaders,
      });
      expect(sampleRes.status).toBe(200);
      const dnfJson = (await sampleRes.json()) as { regions: Array<{ latest: { scaleWanPerYuan: number } | null }> };
      expect(dnfJson.regions.every((r) => r.latest?.scaleWanPerYuan === 88)).toBe(true);

      // 5. VPS & 无名杀趋势
      const vpsRes = await fetch(`${baseUrl}/api/vps/metrics`, { headers: adminHeaders });
      expect(vpsRes.status).toBe(200);
      const vpsJson = (await vpsRes.json()) as { snapshot: { cpuCores: number }; history: unknown[] };
      expect(vpsJson.snapshot.cpuCores).toBeGreaterThanOrEqual(1);
      expect(vpsJson.history.length).toBeGreaterThanOrEqual(1);

      const nnRes = await fetch(`${baseUrl}/api/noname/trends?days=14`, { headers: adminHeaders });
      expect(nnRes.status).toBe(200);
      const nnJson = (await nnRes.json()) as { totalVisits: number; daily: unknown[] };
      expect(nnJson.totalVisits).toBe(1);
      expect(nnJson.daily).toHaveLength(14);

      // 6. 账单汇总 & 提醒查询/删除
      const billRes = await fetch(`${baseUrl}/api/billing/summary`, { headers: adminHeaders });
      expect(billRes.status).toBe(200);
      const billJson = (await billRes.json()) as { totals: { totalTokens: number }; models: Array<{ model: string }> };
      expect(billJson.totals.totalTokens).toBe(1500);
      expect(billJson.models[0].model).toBe("gemini-helium");

      const remListRes = await fetch(`${baseUrl}/api/reminders`, { headers: adminHeaders });
      const remListJson = (await remListRes.json()) as { items: Array<{ id: number }> };
      expect(remListJson.items).toHaveLength(1);

      const remDelRes = await fetch(`${baseUrl}/api/reminders/${createdRem.id}`, {
        method: "DELETE",
        headers: adminHeaders,
      });
      expect(remDelRes.status).toBe(200);
      expect(reminders.listAll()).toHaveLength(0);

      // 7. 删除人格
      const delP = await fetch(`${baseUrl}/api/personas/${pid}`, {
        method: "DELETE",
        headers: adminHeaders,
      });
      expect(delP.status).toBe(200);
      expect(personas.list()).toHaveLength(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("converts Discuz/COLG web clips and plain text into Telegraph nodes with image proxy and noise filtering", () => {
    // 1. 校验防盗链图片代理与内网 IP 防护
    expect(buildImageProxyUrl("https://pic1.zhimg.com/v2-abc.jpg")).toContain("https://wsrv.nl/?url=");
    expect(buildImageProxyUrl("https://wx1.sinaimg.cn/large/abc.jpg")).toContain("https://wsrv.nl/?url=");
    expect(buildImageProxyUrl("https://i0.hdslb.com/bfs/article/a.png")).toContain("https://wsrv.nl/?url=");
    expect(buildImageProxyUrl("https://img.nga.178.com/attachments/mon_202612/a.jpg")).toContain("https://wsrv.nl/?url=");
    expect(buildImageProxyUrl("https://mmbiz.qpic.cn/sz_mmbiz_jpg/test/640")).toContain("https://wsrv.nl/?url=");
    expect(buildImageProxyUrl("https://img.colg.cn/forum/202612/boss.jpg")).toBe(
      "https://img.colg.cn/forum/202612/boss.jpg"
    );
    expect(buildImageProxyUrl("http://127.0.0.1:8080/internal.png")).toBe(
      "http://127.0.0.1:8080/internal.png"
    );
    expect(buildImageProxyUrl("http://192.168.1.10/lan.png")).toBe(
      "http://192.168.1.10/lan.png"
    );

    // 2. 校验 Discuz/COLG 懒加载属性优先级、相对路径补全与表情/占位/头像图过滤
    const colHtml = [
      "<h2>120 级团本开荒机制汇总</h2>",
      '<p>查看 <a href="/thread-888888-1-1.html">前置攻略帖</a> 或 <a href="javascript:void(0)">无效脚本</a>。</p>',
      '<p><a href="javascript:;"><img id="aimg_1" src="static/image/common/none.gif" zoomfile="data/attachment/forum/202612/boss_zoom.jpg" file="data/attachment/forum/202612/boss_file.jpg" /></a></p>',
      '<p><img src="static/image/common/none.gif" file="//img.colg.cn/forum/202612/phase2.png" /></p>',
      '<p><img data-original="https://i0.hdslb.com/bfs/article/guide.jpg" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" /></p>',
      '<p><img src="static/image/smiley/default/smile.gif" smilieid="1" />',
      '<img src="https://bbs.colg.cn/smilies/colg/01.gif" />',
      '<img src="https://bbs.colg.cn/uc_server/avatar.php?uid=123" />',
      '<img src="static/image/common/none.gif" /></p>',
    ].join("\n");

    const nodes = webClipToTelegraphNodes({
      url: "https://bbs.colg.cn/thread-999999-1-1.html",
      title: "120 级团本开荒机制汇总",
      author: "COLG攻略组",
      html: colHtml,
    });
    const json = JSON.stringify(nodes);

    // zoomfile 优先于 file/src 且自动补全相对路径
    expect(json).toContain("https://bbs.colg.cn/data/attachment/forum/202612/boss_zoom.jpg");
    expect(json).not.toContain("boss_file.jpg");
    // protocol-relative file 补全为 https://
    expect(json).toContain("https://img.colg.cn/forum/202612/phase2.png");
    // data-original 防盗链图走 wsrv.nl 代理
    expect(json).toContain(
      `https://wsrv.nl/?url=${encodeURIComponent("https://i0.hdslb.com/bfs/article/guide.jpg")}`
    );
    // 相对路径超链接补全；javascript: 链接不会生成 <a>
    expect(json).toContain('{"tag":"a","attrs":{"href":"https://bbs.colg.cn/thread-888888-1-1.html"},"children":["前置攻略帖"]}');
    expect(json).not.toContain("javascript:");
    // 表情、占位图、头像与 data: 全部被过滤
    expect(json).not.toContain("none.gif");
    expect(json).not.toContain("smile.gif");
    expect(json).not.toContain("smilies/");
    expect(json).not.toContain("avatar.php");
    expect(json).not.toContain("data:image/gif");
    // 保留文末原文链接
    expect(json).toContain("原文链接：");
    expect(json).toContain("https://bbs.colg.cn/thread-999999-1-1.html");

    // 3. 仅传纯文本 text 时按段落降级为 <p> 节点
    const textOnlyNodes = webClipToTelegraphNodes({
      url: "https://example.com/note",
      title: "纯文本笔记",
      text: "第一段内容。\n\n第二段内容。\n第三段内容。",
    });
    expect(textOnlyNodes[0]).toEqual({ tag: "p", children: ["第一段内容。"] });
    expect(textOnlyNodes[1]).toEqual({ tag: "p", children: ["第二段内容。"] });
    expect(textOnlyNodes[2]).toEqual({ tag: "p", children: ["第三段内容。"] });
    expect(JSON.stringify(textOnlyNodes)).toContain("https://example.com/note");
  });

  it("serves POST/OPTIONS /api/clip-iv with token auth, 4MB body support, caching, and Telegram push", async () => {
    const dataDir = createTempDir();
    const cfgLoaded = loadConfig({
      TELEGRAM_BOT_TOKEN: "123:tok",
      GEMINI_API_KEY: "AQ.key",
      WEBAPP_ENABLED: "true",
      WEBAPP_CLIP_TOKEN: "clip_secret_xyz",
    });
    expect(cfgLoaded.webappClipToken).toBe("clip_secret_xyz");

    const baseConfig: AppConfig = {
      telegramBotToken: "123456:CLIP_TEST_TOKEN",
      geminiApiKey: "AQ.test-key",
      useVertexAi: false,
      allowedUserIds: new Set([111, 222]),
      adminUserIds: new Set([111]),
      defaultModel: "gemini-helium",
      defaultThinkingLevel: "default",
      maxHistoryTurns: 10,
      maxHistoryChars: 20000,
      maxMemories: 20,
      maxFileBytes: 10 * 1024 * 1024,
      defaultSearchEnabled: false,
      defaultStickerEnabled: true,
      stickerSetNames: [],
      customEmojiSetNames: [],
      defaultSystemPrompt: "默认提示词",
      businessTriggers: ["@哈基米"],
      businessMaxRecentMessages: 80,
      businessSummarizeBatchSize: 30,
      businessSummaryModel: null,
      timeZone: "Asia/Shanghai",
      maxRemindersPerUser: 30,
      styleLearnBatchSize: 30,
      dataDir,
      nonameTgLogPath: path.join(dataDir, "noname.log"),
      webappEnabled: true,
      webappPort: 0,
      webappUrl: null,
      webappClipToken: null,
    };

    const store = new ChatStore({
      dataDir,
      defaultModel: baseConfig.defaultModel,
      defaultSearchEnabled: false,
      maxHistoryTurns: 10,
      maxHistoryChars: 20000,
    });
    const personas = new PersonaStore({ dataDir });
    const reminders = new ReminderStore({ dataDir, timeZone: "Asia/Shanghai" });
    const vps = new VpsMonitor({ dataDir, cpuSampleMs: 5 });
    const dnfGold = new DnfGoldService();
    const dnfHistory = new DnfHistoryStore({ dataDir, timeZone: "Asia/Shanghai" });

    let createPageCalls = 0;
    const mockFetch = vi.fn(async (input: string | URL) => {
      const urlStr = String(input);
      if (urlStr.endsWith("/createAccount")) {
        return new Response(
          JSON.stringify({ ok: true, result: { access_token: "tgph_clip_token_1" } }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (urlStr.endsWith("/createPage")) {
        createPageCalls += 1;
        return new Response(
          JSON.stringify({
            ok: true,
            result: {
              url: `https://telegra.ph/COLG-Guide-${createPageCalls}`,
              path: `COLG-Guide-${createPageCalls}`,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("not found", { status: 404 });
    });
    const telegraph = new TelegraphService({ dataDir, fetchFn: mockFetch as unknown as typeof fetch });
    const pushedMessages: Array<{ chatId: number; html: string }> = [];

    // 1. 未配置 WEBAPP_CLIP_TOKEN 时返回 503
    const disabledServer = createWebappServer({
      config: baseConfig,
      store,
      personas,
      reminders,
      vps,
      dnfGold,
      dnfHistory,
      telegraph,
      sendTelegramMessage: async (chatId, html) => {
        pushedMessages.push({ chatId, html });
      },
    });
    await new Promise<void>((resolve) => disabledServer.listen(0, "127.0.0.1", resolve));
    const disabledPort = (disabledServer.address() as AddressInfo).port;
    try {
      const res503 = await fetch(`http://127.0.0.1:${disabledPort}/api/clip-iv`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Clip-Token": "any" },
        body: JSON.stringify({ url: "https://bbs.colg.cn/thread-1-1-1.html", title: "测试", text: "正文" }),
      });
      expect(res503.status).toBe(503);
    } finally {
      await new Promise<void>((resolve) => disabledServer.close(() => resolve()));
    }

    // 2. 开启 WEBAPP_ENABLED + WEBAPP_CLIP_TOKEN 后测试预检、鉴权、大 HTML 与推送
    const enabledServer = createWebappServer({
      config: { ...baseConfig, webappClipToken: "super_secret_clip_token_2026" },
      store,
      personas,
      reminders,
      vps,
      dnfGold,
      dnfHistory,
      telegraph,
      sendTelegramMessage: async (chatId, html) => {
        pushedMessages.push({ chatId, html });
      },
    });
    await new Promise<void>((resolve) => enabledServer.listen(0, "127.0.0.1", resolve));
    const port = (enabledServer.address() as AddressInfo).port;
    const clipUrl = `http://127.0.0.1:${port}/api/clip-iv`;

    try {
      // OPTIONS CORS 预检
      const optRes = await fetch(clipUrl, { method: "OPTIONS" });
      expect(optRes.status).toBe(204);
      expect(optRes.headers.get("access-control-allow-origin")).toBe("*");
      expect(optRes.headers.get("access-control-allow-headers")).toContain("X-Clip-Token");

      // 错误或缺失 Token 返回 401
      const noTokRes = await fetch(clipUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: "https://bbs.colg.cn/thread-1-1-1.html", title: "测试", text: "正文" }),
      });
      expect(noTokRes.status).toBe(401);

      const badTokRes = await fetch(clipUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Clip-Token": "wrong_token" },
        body: JSON.stringify({ url: "https://bbs.colg.cn/thread-1-1-1.html", title: "测试", text: "正文" }),
      });
      expect(badTokRes.status).toBe(401);

      // 非白名单 chatId 返回 403；无效 url / 缺正文返回 400
      const badChatRes = await fetch(clipUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Clip-Token": "super_secret_clip_token_2026",
        },
        body: JSON.stringify({
          url: "https://bbs.colg.cn/thread-1-1-1.html",
          title: "测试",
          text: "正文",
          chatId: 999999,
        }),
      });
      expect(badChatRes.status).toBe(403);

      const badUrlRes = await fetch(clipUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Clip-Token": "super_secret_clip_token_2026",
        },
        body: JSON.stringify({ url: "javascript:alert(1)", title: "测试", text: "正文" }),
      });
      expect(badUrlRes.status).toBe(400);

      // 超过 64KB（约 250KB）的大 HTML 帖子正常接收、生成 Telegraph 并自动推送给默认管理员 111
      const largeHtml =
        "<h2>COLG 大型攻略帖</h2>" +
        '<p><img src="static/image/common/none.gif" zoomfile="data/attachment/forum/big.jpg" /></p>' +
        `<p>${"这是一段详细的副本机制解析内容，包含配装与伤害测算。".repeat(3200)}</p>`;
      expect(Buffer.byteLength(largeHtml, "utf8")).toBeGreaterThan(200 * 1024);

      const okRes = await fetch(clipUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Clip-Token": "super_secret_clip_token_2026",
        },
        body: JSON.stringify({
          url: "https://bbs.colg.cn/thread-123456-1-1.html",
          title: "COLG 大型攻略帖",
          author: "DNF大佬",
          html: largeHtml,
        }),
      });
      expect(okRes.status).toBe(200);
      expect(okRes.headers.get("access-control-allow-origin")).toBe("*");
      const okJson = (await okRes.json()) as {
        ok: boolean;
        title: string;
        telegraphUrl: string;
        sourceUrl: string;
        cached: boolean;
      };
      expect(okJson).toEqual({
        ok: true,
        title: "COLG 大型攻略帖",
        telegraphUrl: "https://telegra.ph/COLG-Guide-1",
        sourceUrl: "https://bbs.colg.cn/thread-123456-1-1.html",
        cached: false,
      });
      expect(createPageCalls).toBe(1);
      expect(pushedMessages).toHaveLength(1);
      expect(pushedMessages[0].chatId).toBe(111);
      expect(pushedMessages[0].html).toContain("COLG 大型攻略帖");
      expect(pushedMessages[0].html).toContain("https://telegra.ph/COLG-Guide-1");
      expect(pushedMessages[0].html).toContain("https://bbs.colg.cn/thread-123456-1-1.html");

      // 使用 Authorization: Bearer 重复提交同内容命中 24h 缓存，并推送至指定白名单 chatId=222
      const cachedRes = await fetch(clipUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer super_secret_clip_token_2026",
        },
        body: JSON.stringify({
          url: "https://bbs.colg.cn/thread-123456-1-1.html",
          title: "COLG 大型攻略帖",
          author: "DNF大佬",
          html: largeHtml,
          chatId: 222,
        }),
      });
      expect(cachedRes.status).toBe(200);
      const cachedJson = (await cachedRes.json()) as { cached: boolean; telegraphUrl: string };
      expect(cachedJson.cached).toBe(true);
      expect(cachedJson.telegraphUrl).toBe("https://telegra.ph/COLG-Guide-1");
      expect(createPageCalls).toBe(1);
      expect(pushedMessages).toHaveLength(2);
      expect(pushedMessages[1].chatId).toBe(222);
    } finally {
      await new Promise<void>((resolve) => enabledServer.close(() => resolve()));
    }
  });

  it("sanitizes Markdown for speech, parses /say args, and handles /say & /voice commands", async () => {
    expect(detectSpeechLanguage("おかえりなさい、ご主人さま！")).toBe("ja");
    expect(detectSpeechLanguage("主人欢迎回来")).toBe("zh");
    expect(detectSpeechLanguage("Welcome back!")).toBe("en");

    expect(parseSayCommandArgs("主人欢迎回来")).toEqual({
      lang: "auto",
      speed: 1.0,
      text: "主人欢迎回来",
    });
    expect(parseSayCommandArgs("ja 1.1x おかえりなさい")).toEqual({
      lang: "ja",
      speed: 1.1,
      text: "おかえりなさい",
    });

    const clean = sanitizeTextForSpeech(
      "### 标题\n**你好**，访问 [主页](https://example.com) 看代码 `x=1`\n```js\nconsole.log(1)\n```\n欢迎回来！😊",
      100
    );
    expect(clean).not.toContain("```");
    expect(clean).not.toContain("https://");
    expect(clean).toContain("你好");
    expect(clean).toContain("欢迎回来");

    const mockFetch = vi.fn(async () => {
      return new Response(new Uint8Array([0x4f, 0x67, 0x67, 0x53, 1, 2, 3]), {
        status: 200,
        headers: {
          "content-type": "audio/ogg",
          "x-audio-duration": "3",
          "x-audio-language": "zh",
        },
      });
    });
    const ttsSvc = new TtsService({
      baseUrl: "http://maid-tts:8095",
      fetchFn: mockFetch as unknown as typeof fetch,
    });
    expect(ttsSvc.isEnabled()).toBe(true);
    const synth = await ttsSvc.synthesizeOgg("**主人**欢迎回来！");
    expect(synth.durationSec).toBe(3);
    expect(synth.language).toBe("zh");
    expect(synth.buffer.subarray(0, 4).toString()).toBe("OggS");

    // /voice toggle & /say command integration
    const dir = createTempDir();
    const store = new ChatStore({
      dataDir: dir,
      defaultModel: "gemini-flash-latest",
      defaultSearchEnabled: false,
      maxHistoryTurns: 10,
      maxHistoryChars: 20_000,
    });
    const voiceCalls: Array<{ text: string; lang?: string; speed?: number }> = [];
    const mockTts: TtsClientLike = {
      isEnabled: () => true,
      async synthesizeOgg(text, opts) {
        voiceCalls.push({ text, lang: opts?.lang, speed: opts?.speed });
        return {
          buffer: Buffer.from("OggS-mock"),
          durationSec: 2,
          language: "zh",
          spokenText: text,
        };
      },
    };
    const fakeGemini: GeminiClientLike = {
      async streamReply() {
        return { text: "主人好呀，一切准备就绪！", sources: [], inputTokens: 10, outputTokens: 12 };
      },
      async listModels() {
        return [];
      },
    };
    const cfg = {
      ...loadConfig({
        TELEGRAM_BOT_TOKEN: "123456:TEST_TOKEN",
        GEMINI_API_KEY: "test_key",
        ALLOWED_USER_IDS: "111",
        ADMIN_USER_IDS: "111",
        TTS_API_URL: "http://maid-tts:8095",
      }),
      dataDir: dir,
    };
    const bot = createBot({ config: cfg, store, gemini: fakeGemini, tts: mockTts });
    const apiCalls: Array<{ method: string; payload: Record<string, unknown> }> = [];
    bot.api.config.use(async (_prev, method, payload) => {
      apiCalls.push({ method, payload: payload as Record<string, unknown> });
      if (method === "getMe") {
        return { ok: true, result: { id: 999, is_bot: true, first_name: "Bot", username: "test_bot" } } as never;
      }
      return { ok: true, result: { message_id: apiCalls.length + 1 } } as never;
    });
    await bot.init();

    // /voice on
    await bot.handleUpdate({
      update_id: 1,
      message: {
        message_id: 10,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 111, type: "private", first_name: "Me" },
        from: { id: 111, is_bot: false, first_name: "Me" },
        text: "/voice on",
        entities: [{ offset: 0, length: 6, type: "bot_command" }],
      },
    });
    expect(store.get(111).voiceEnabled).toBe(true);

    // /say ja おかえりなさい
    await bot.handleUpdate({
      update_id: 2,
      message: {
        message_id: 11,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 111, type: "private", first_name: "Me" },
        from: { id: 111, is_bot: false, first_name: "Me" },
        text: "/say ja おかえりなさい",
        entities: [{ offset: 0, length: 4, type: "bot_command" }],
      },
    });
    expect(voiceCalls).toHaveLength(1);
    expect(voiceCalls[0]).toMatchObject({ text: "おかえりなさい", lang: "ja", speed: 1 });
    expect(apiCalls.some((c) => c.method === "sendVoice")).toBe(true);
    expect(USER_BOT_COMMANDS.some((c) => c.command === "say")).toBe(true);
    expect(ADMIN_BOT_COMMANDS.some((c) => c.command === "voice")).toBe(true);

    // 访客模式（Guest Mode）直出女仆语音条：@test_bot /say ja おかえりなさい + 签名临时音频接口
    const voiceClips = new VoiceClipStore();
    const guestCfg = {
      ...cfg,
      webappEnabled: true,
      webappUrl: "https://panel.xitv.win",
    };
    const guestBot = createBot({
      config: guestCfg,
      store,
      gemini: fakeGemini,
      tts: mockTts,
      voiceClips,
    });
    const guestApiCalls: Array<{ method: string; payload: Record<string, unknown> }> = [];
    guestBot.api.config.use(async (_prev, method, payload) => {
      guestApiCalls.push({ method, payload: payload as Record<string, unknown> });
      if (method === "getMe") {
        return {
          ok: true,
          result: { id: 999, is_bot: true, first_name: "Bot", username: "test_bot" },
        } as never;
      }
      return { ok: true, result: { inline_message_id: "inl_voice_1" } } as never;
    });
    await guestBot.init();

    await guestBot.handleUpdate({
      update_id: 3,
      guest_message: {
        message_id: 20,
        guest_query_id: "gq_voice_1",
        date: Math.floor(Date.now() / 1000),
        chat: { id: 222, type: "private", first_name: "Friend" },
        from: { id: 111, is_bot: false, first_name: "Me" },
        text: "@test_bot /say ja おかえりなさい",
      },
    } as never);

    const guestVoiceCall = guestApiCalls.find((c) => c.method === "answerGuestQuery");
    expect(guestVoiceCall).toBeTruthy();
    const guestVoiceResult = guestVoiceCall?.payload.result as {
      type: string;
      voice_url: string;
      voice_duration: number;
    };
    expect(guestVoiceResult.type).toBe("voice");
    expect(guestVoiceResult.voice_duration).toBe(2);
    expect(guestVoiceResult.voice_url).toMatch(/^https:\/\/panel\.xitv\.win\/api\/voice-clip\/[0-9a-f]+\?exp=\d+&sig=[0-9a-f]{32}$/);

    // 通过 webappServer 实测签名临时音频下载接口（错误签名 403，合法签名 200 audio/ogg）
    const parsedSigned = new URL(guestVoiceResult.voice_url);
    const clipId = parsedSigned.pathname.split("/").pop()!;
    expect(
      verifyVoiceClipSignature(
        clipId,
        parsedSigned.searchParams.get("exp"),
        parsedSigned.searchParams.get("sig"),
        guestCfg.telegramBotToken
      )
    ).toBe(true);

    const clipServer = createWebappServer({
      config: guestCfg,
      store,
      personas: new PersonaStore({ dataDir: dir }),
      reminders: new ReminderStore({ dataDir: dir, timeZone: "Asia/Shanghai" }),
      vps: new VpsMonitor({ dataDir: dir }),
      dnfGold: new DnfGoldService(),
      dnfHistory: new DnfHistoryStore({ dataDir: dir, timeZone: "Asia/Shanghai" }),
      voiceClips,
    });
    await new Promise<void>((resolve) => clipServer.listen(0, "127.0.0.1", resolve));
    const clipPort = (clipServer.address() as AddressInfo).port;
    try {
      const badSigRes = await fetch(
        `http://127.0.0.1:${clipPort}${parsedSigned.pathname}?exp=${parsedSigned.searchParams.get("exp")}&sig=${"0".repeat(32)}`
      );
      expect(badSigRes.status).toBe(403);

      const okClipRes = await fetch(
        `http://127.0.0.1:${clipPort}${parsedSigned.pathname}${parsedSigned.search}`
      );
      expect(okClipRes.status).toBe(200);
      expect(okClipRes.headers.get("content-type")).toBe("audio/ogg");
      const okBuf = Buffer.from(await okClipRes.arrayBuffer());
      expect(okBuf.toString()).toBe("OggS-mock");
    } finally {
      await new Promise<void>((resolve) => clipServer.close(() => resolve()));
    }
  });
});

describe("mediaDownloader & /dl command", () => {
  it("parses /dl video/audio arguments, reply links, and blocks SSRF/private URLs", () => {
    expect(parseDownloadCommandArgs("https://x.com/user/status/123456")).toEqual({
      mode: "video",
      url: "https://x.com/user/status/123456",
    });

    expect(parseDownloadCommandArgs("audio https://www.bilibili.com/video/BV1xx411c7mD")).toEqual({
      mode: "audio",
      url: "https://www.bilibili.com/video/BV1xx411c7mD",
    });

    expect(parseDownloadCommandArgs("https://b23.tv/abc123 mp3")).toEqual({
      mode: "audio",
      url: "https://b23.tv/abc123",
    });

    expect(parseDownloadCommandArgs("音频", "快看这个视频 https://x.com/foo/status/999")).toEqual({
      mode: "audio",
      url: "https://x.com/foo/status/999",
    });

    const ssrf = parseDownloadCommandArgs("http://127.0.0.1:8090/api/health");
    expect(ssrf.url).toBeNull();
    expect(ssrf.invalidReason).toContain("内网");

    expect(validateMediaUrl("file:///etc/passwd").ok).toBe(false);
    expect(validateMediaUrl("http://192.168.1.1/test").ok).toBe(false);
    expect(validateMediaUrl("https://x.com/a/status/1").ok).toBe(true);

    expect(formatMediaDownloadError("ERROR: Sign in to confirm you're not a bot")).toContain("cookies.txt");
    expect(formatMediaDownloadError("File is larger than max-filesize")).toContain("/dl audio");
    expect(formatMediaDownloadError("ERROR: Unsupported URL: https://example.com")).toContain("暂不支持");
  });

  it("handles /dl video and /dl audio via reply text_link and always cleans up temp files", async () => {
    const dir = createTempDir();
    const fakeVideoPath = path.join(dir, "sample.mp4");
    const fakeAudioPath = path.join(dir, "sample.mp3");
    fs.writeFileSync(fakeVideoPath, Buffer.from("fake-mp4-bytes"));
    fs.writeFileSync(fakeAudioPath, Buffer.from("fake-mp3-bytes"));

    const cfg = loadConfig({
      TELEGRAM_BOT_TOKEN: "123456:TEST_TOKEN",
      GEMINI_API_KEY: "AQ.TEST_KEY",
      ALLOWED_USER_IDS: "111",
      ADMIN_USER_IDS: "111",
      DATA_DIR: dir,
    });
    const store = new ChatStore({
      dataDir: dir,
      defaultModel: cfg.defaultModel,
      defaultThinkingLevel: cfg.defaultThinkingLevel,
      defaultSearchEnabled: cfg.defaultSearchEnabled,
      defaultStickerEnabled: cfg.defaultStickerEnabled,
      maxHistoryTurns: cfg.maxHistoryTurns,
      maxHistoryChars: cfg.maxHistoryChars,
      maxMemories: cfg.maxMemories,
    });
    const fakeGemini: GeminiClientLike = {
      listModels: async () => [],
      streamReply: async () => ({ text: "ok", sources: [], inputTokens: 1, outputTokens: 1 }),
    };

    const dlCalls: Array<{ url: string; mode: string }> = [];
    let cleanupCount = 0;
    const mockDownloader: MediaDownloaderLike = {
      download: async (url, options) => {
        const mode = options?.mode ?? "video";
        dlCalls.push({ url, mode });
        return {
          mode,
          filePath: mode === "audio" ? fakeAudioPath : fakeVideoPath,
          filename: mode === "audio" ? "test.mp3" : "test.mp4",
          sizeBytes: 14,
          title: "测试视频标题",
          uploader: "TestCreator",
          webpageUrl: url,
          extractor: "Twitter",
          durationSec: 12,
          width: 1280,
          height: 720,
          cleanup: async () => {
            cleanupCount += 1;
          },
        };
      },
    };

    const bot = createBot({
      config: cfg,
      store,
      gemini: fakeGemini,
      mediaDownloader: mockDownloader,
    });
    const apiCalls: Array<{ method: string; payload: Record<string, unknown> }> = [];
    bot.api.config.use(async (_prev, method, payload) => {
      apiCalls.push({ method, payload: payload as Record<string, unknown> });
      if (method === "getMe") {
        return { ok: true, result: { id: 999, is_bot: true, first_name: "Bot", username: "test_bot" } } as never;
      }
      return { ok: true, result: { message_id: apiCalls.length + 1 } } as never;
    });
    await bot.init();

    // 1. /dl <url> 发送视频并清理临时文件
    await bot.handleUpdate({
      update_id: 1,
      message: {
        message_id: 10,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 111, type: "private", first_name: "Me" },
        from: { id: 111, is_bot: false, first_name: "Me" },
        text: "/dl https://x.com/demo/status/12345",
        entities: [{ offset: 0, length: 3, type: "bot_command" }],
      },
    });

    expect(dlCalls).toEqual([{ url: "https://x.com/demo/status/12345", mode: "video" }]);
    const sendVideoCall = apiCalls.find((c) => c.method === "sendVideo");
    expect(sendVideoCall).toBeTruthy();
    expect(sendVideoCall?.payload.supports_streaming).toBe(true);
    expect(String(sendVideoCall?.payload.caption)).toContain("测试视频标题");
    expect(cleanupCount).toBe(1);

    // 2. 回复含 text_link 的消息发送 /dl audio
    apiCalls.length = 0;
    await bot.handleUpdate({
      update_id: 2,
      message: {
        message_id: 12,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 111, type: "private", first_name: "Me" },
        from: { id: 111, is_bot: false, first_name: "Me" },
        text: "/dl audio",
        entities: [{ offset: 0, length: 3, type: "bot_command" }],
        reply_to_message: {
          message_id: 11,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 111, type: "private", first_name: "Me" },
          from: { id: 111, is_bot: false, first_name: "Me" },
          text: "点这里看原视频",
          entities: [
            {
              offset: 0,
              length: 7,
              type: "text_link",
              url: "https://www.bilibili.com/video/BV1xx411c7mD",
            },
          ],
        },
      },
    });

    expect(dlCalls).toHaveLength(2);
    expect(dlCalls[1]).toEqual({
      url: "https://www.bilibili.com/video/BV1xx411c7mD",
      mode: "audio",
    });
    expect(apiCalls.some((c) => c.method === "sendAudio")).toBe(true);
    expect(cleanupCount).toBe(2);

    // 3. 未授权用户无法调用 /dl
    apiCalls.length = 0;
    await bot.handleUpdate({
      update_id: 3,
      message: {
        message_id: 13,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 999999, type: "private", first_name: "Stranger" },
        from: { id: 999999, is_bot: false, first_name: "Stranger" },
        text: "/dl https://x.com/demo/status/99999",
        entities: [{ offset: 0, length: 3, type: "bot_command" }],
      },
    });
    expect(dlCalls).toHaveLength(2);
    expect(USER_BOT_COMMANDS.some((c) => c.command === "dl")).toBe(true);
    expect(ADMIN_BOT_COMMANDS.some((c) => c.command === "dl")).toBe(true);
  });

  it("supports /dl in Guest Mode via signed streaming /api/media-clip endpoint and in Business Mode", async () => {
    const dir = createTempDir();
    const fakeVideoPath = path.join(dir, "guest.mp4");
    const fakeThumbPath = path.join(dir, "guest.jpg");
    const fakeAudioPath = path.join(dir, "guest.mp3");
    fs.writeFileSync(fakeVideoPath, Buffer.from("0123456789abcdef"));
    fs.writeFileSync(fakeThumbPath, Buffer.from("JPEG-THUMB"));
    fs.writeFileSync(fakeAudioPath, Buffer.from("MP3-AUDIO-DATA"));

    const cfg = loadConfig({
      TELEGRAM_BOT_TOKEN: "123456:TEST_TOKEN",
      GEMINI_API_KEY: "AQ.TEST_KEY",
      ALLOWED_USER_IDS: "111",
      ADMIN_USER_IDS: "111",
      DATA_DIR: dir,
      WEBAPP_ENABLED: "true",
      WEBAPP_URL: "https://panel.xitv.win",
    });
    const store = new ChatStore({
      dataDir: dir,
      defaultModel: cfg.defaultModel,
      defaultThinkingLevel: cfg.defaultThinkingLevel,
      defaultSearchEnabled: cfg.defaultSearchEnabled,
      defaultStickerEnabled: cfg.defaultStickerEnabled,
      maxHistoryTurns: cfg.maxHistoryTurns,
      maxHistoryChars: cfg.maxHistoryChars,
      maxMemories: cfg.maxMemories,
    });
    const fakeGemini: GeminiClientLike = {
      listModels: async () => [],
      streamReply: async () => ({ text: "ok", sources: [], inputTokens: 1, outputTokens: 1 }),
    };

    let cleanedCount = 0;
    const seenOpts: Array<{ maxUploadBytes?: number; allowTranscode?: boolean }> = [];
    const mockDownloader: MediaDownloaderLike = {
      download: async (url, options) => {
        const mode = options?.mode ?? "video";
        seenOpts.push({
          maxUploadBytes: options?.maxUploadBytes,
          allowTranscode: options?.allowTranscode,
        });
        return {
          mode,
          filePath: mode === "audio" ? fakeAudioPath : fakeVideoPath,
          filename: mode === "audio" ? "guest.mp3" : "guest.mp4",
          sizeBytes: mode === "audio" ? 14 : 16,
          title: "访客测试视频",
          uploader: "GuestCreator",
          webpageUrl: url,
          extractor: "Twitter",
          durationSec: 15,
          width: 720,
          height: 1280,
          thumbnailPath: fakeThumbPath,
          cleanup: async () => {
            cleanedCount += 1;
          },
        };
      },
    };

    const mediaClips = new MediaClipStore();
    const bot = createBot({
      config: cfg,
      store,
      gemini: fakeGemini,
      mediaDownloader: mockDownloader,
      mediaClips,
    });
    const apiCalls: Array<{ method: string; payload: Record<string, unknown> }> = [];
    bot.api.config.use(async (_prev, method, payload) => {
      apiCalls.push({ method, payload: payload as Record<string, unknown> });
      if (method === "getMe") {
        return { ok: true, result: { id: 999, is_bot: true, first_name: "Bot", username: "test_bot" } } as never;
      }
      if (method === "getBusinessConnection") {
        return {
          ok: true,
          result: {
            id: "bc_dl_1",
            user: { id: 111, is_bot: false, first_name: "Owner" },
            user_chat_id: 111,
            date: Math.floor(Date.now() / 1000),
            can_reply: true,
            is_enabled: true,
          },
        } as never;
      }
      return { ok: true, result: { message_id: apiCalls.length + 1 } } as never;
    });
    await bot.init();

    // 1. 访客模式视频搬运：@test_bot /dl <url> -> answerGuestQuery({ type: "video", ... })
    await bot.handleUpdate({
      update_id: 1,
      guest_message: {
        message_id: 30,
        guest_query_id: "gq_dl_video_1",
        date: Math.floor(Date.now() / 1000),
        chat: { id: 555, type: "private", first_name: "Friend" },
        from: { id: 111, is_bot: false, first_name: "Owner" },
        text: "@test_bot /dl https://x.com/demo/status/777",
      },
    } as never);

    expect(seenOpts[0]).toEqual({
      maxUploadBytes: 19 * 1024 * 1024,
      allowTranscode: false,
    });
    const guestVideoCall = apiCalls.find((c) => c.method === "answerGuestQuery");
    expect(guestVideoCall).toBeTruthy();
    const videoRes = guestVideoCall?.payload.result as {
      type: string;
      video_url: string;
      thumbnail_url: string;
      mime_type: string;
      video_width: number;
      video_height: number;
    };
    expect(videoRes.type).toBe("video");
    expect(videoRes.mime_type).toBe("video/mp4");
    expect(videoRes.video_width).toBe(720);
    expect(videoRes.video_height).toBe(1280);
    expect(videoRes.video_url).toMatch(
      /^https:\/\/panel\.xitv\.win\/api\/media-clip\/[0-9a-f]+\?exp=\d+&sig=[0-9a-f]{32}$/
    );
    expect(videoRes.thumbnail_url).toMatch(
      /^https:\/\/panel\.xitv\.win\/api\/media-clip\/[0-9a-f]+\/thumb\?exp=\d+&sig=[0-9a-f]{32}$/
    );

    // 验证签名流式端点（含 Range 206、/thumb、错误签名 403）
    const parsedVideo = new URL(videoRes.video_url);
    const parsedThumb = new URL(videoRes.thumbnail_url);
    const clipId = parsedVideo.pathname.split("/").pop()!;
    expect(
      verifyMediaClipSignature(
        clipId,
        "media",
        parsedVideo.searchParams.get("exp"),
        parsedVideo.searchParams.get("sig"),
        cfg.telegramBotToken
      )
    ).toBe(true);

    const server = createWebappServer({
      config: cfg,
      store,
      personas: new PersonaStore({ dataDir: dir }),
      reminders: new ReminderStore({ dataDir: dir, timeZone: "Asia/Shanghai" }),
      vps: new VpsMonitor({ dataDir: dir }),
      dnfGold: new DnfGoldService(),
      dnfHistory: new DnfHistoryStore({ dataDir: dir, timeZone: "Asia/Shanghai" }),
      mediaClips,
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const badSig = await fetch(
        `http://127.0.0.1:${port}${parsedVideo.pathname}?exp=${parsedVideo.searchParams.get("exp")}&sig=${"0".repeat(32)}`
      );
      expect(badSig.status).toBe(403);

      const fullRes = await fetch(`http://127.0.0.1:${port}${parsedVideo.pathname}${parsedVideo.search}`);
      expect(fullRes.status).toBe(200);
      expect(fullRes.headers.get("content-type")).toBe("video/mp4");
      expect(await fullRes.text()).toBe("0123456789abcdef");

      const rangeRes = await fetch(`http://127.0.0.1:${port}${parsedVideo.pathname}${parsedVideo.search}`, {
        headers: { Range: "bytes=0-3" },
      });
      expect(rangeRes.status).toBe(206);
      expect(rangeRes.headers.get("content-range")).toBe("bytes 0-3/16");
      expect(await rangeRes.text()).toBe("0123");

      const thumbRes = await fetch(`http://127.0.0.1:${port}${parsedThumb.pathname}${parsedThumb.search}`);
      expect(thumbRes.status).toBe(200);
      expect(thumbRes.headers.get("content-type")).toBe("image/jpeg");
      expect(await thumbRes.text()).toBe("JPEG-THUMB");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // 2. 访客模式纯音频提取：@test_bot /dl audio <url>
    apiCalls.length = 0;
    await bot.handleUpdate({
      update_id: 2,
      guest_message: {
        message_id: 31,
        guest_query_id: "gq_dl_audio_1",
        date: Math.floor(Date.now() / 1000),
        chat: { id: 555, type: "private", first_name: "Friend" },
        from: { id: 111, is_bot: false, first_name: "Owner" },
        text: "@test_bot /dl audio https://x.com/demo/status/777",
      },
    } as never);
    const guestAudioCall = apiCalls.find((c) => c.method === "answerGuestQuery");
    expect((guestAudioCall?.payload.result as { type: string }).type).toBe("audio");

    // 3. 商业模式视频搬运：@哈基米 /dl <url> -> sendVideo(business_connection_id)
    apiCalls.length = 0;
    await bot.handleUpdate({
      update_id: 3,
      business_message: {
        message_id: 40,
        date: Math.floor(Date.now() / 1000),
        business_connection_id: "bc_dl_1",
        chat: { id: 555, type: "private", first_name: "Friend" },
        from: { id: 555, is_bot: false, first_name: "Friend" },
        text: "@哈基米 /dl https://x.com/demo/status/888",
      },
    });
    const bizVideo = apiCalls.find(
      (c) => c.method === "sendVideo" && c.payload.business_connection_id === "bc_dl_1"
    );
    expect(bizVideo).toBeTruthy();
    expect(cleanedCount).toBe(1);

    // 释放 MediaClipStore 时自动清理剩余 2 个访客临时条目
    mediaClips.dispose();
    expect(cleanedCount).toBe(3);
  });
});

describe("Business Mode context optimization (block eviction, tiered compaction, two-part summary)", () => {
  it("uses block eviction to stabilize prompt prefix across 30 turns and folds only older long bot replies", () => {
    const dir = createTempDir();
    const store = new ChatStore({
      dataDir: dir,
      defaultModel: "gemini-helium",
      defaultSearchEnabled: false,
      maxHistoryTurns: 12,
      maxHistoryChars: 36000,
      businessMaxRecentMessages: 80,
      businessSummarizeBatchSize: 30,
    });

    const longBotText = "这是机器人的一段超长历史回复内容。".repeat(30); // > 400 chars
    const longHumanText = "这是真人发的一段很长很重要的需求说明，不应该被截断。".repeat(12); // > 250 chars

    // 1. 写入 80 条消息：未超出窗口，不触发淘汰
    for (let i = 1; i <= 80; i++) {
      store.appendBusinessMessage(111, 555, {
        senderId: i % 2 === 0 ? undefined : 555,
        senderName: i % 2 === 0 ? "AI" : "小美",
        isBot: i % 2 === 0,
        text: i === 3 ? longHumanText : i % 2 === 0 ? `第${i}条:${longBotText}` : `第${i}条消息`,
        timestamp: 1_700_000_000_000 + i * 1000,
      });
    }
    let state = store.getBusinessState(111, 555);
    expect(state.recentMessages).toHaveLength(80);
    expect(state.pendingOverflow).toHaveLength(0);

    // 2. 第 81 条触发分块淘汰：一次性移出最老 30 条，窗口回落到 51 条
    store.appendBusinessMessage(111, 555, {
      senderId: 555,
      senderName: "小美",
      isBot: false,
      text: "第81条消息",
      timestamp: 1_700_000_081_000,
    });
    state = store.getBusinessState(111, 555);
    expect(state.recentMessages).toHaveLength(51);
    expect(state.pendingOverflow).toHaveLength(30);
    const stableHeadText = state.recentMessages[0].text;

    // 3. 随后再连续写入 29 条（到 80 条上限），头部第 0 条始终一字不变（保 Gemini 隐式缓存前缀）
    for (let i = 82; i <= 110; i++) {
      store.appendBusinessMessage(111, 555, {
        senderId: i % 2 === 0 ? undefined : 555,
        senderName: i % 2 === 0 ? "AI" : "小美",
        isBot: i % 2 === 0,
        text: i % 2 === 0 ? `第${i}条:${longBotText}` : `第${i}条消息`,
        timestamp: 1_700_000_000_000 + i * 1000,
      });
    }
    state = store.getBusinessState(111, 555);
    expect(state.recentMessages).toHaveLength(80);
    expect(state.recentMessages[0].text).toBe(stableHeadText);

    // 4. 分层折叠：更早的 AI 长回复被折叠，最近 12 条内的 AI 长回复保持完整，真人长消息永远保持完整
    state.recentMessages[1] = {
      senderId: 555,
      senderName: "小美",
      isBot: false,
      text: longHumanText,
      timestamp: 1_700_000_032_000,
    };
    const prompt = buildBusinessContextPrompt(state, "小美", "刚才说了啥", undefined, 555);
    expect(prompt).toContain("早期长回复已折叠");
    expect(prompt).toContain(longHumanText);
    expect(prompt).toContain(`第110条:${longBotText}`);
    expect(prompt).not.toContain(`第32条:${longBotText}`);

    // 5. 摘要压缩提示词采用完整原文（不折叠）+ 两段式防失忆结构（长期档案 + 近期话题）
    const summaryPrompt = buildBusinessSummaryPrompt("旧摘要", state.pendingOverflow);
    expect(summaryPrompt).toContain("【长期档案】");
    expect(summaryPrompt).toContain("【近期话题】");
    expect(summaryPrompt).toContain(`第2条:${longBotText}`);
    expect(summaryPrompt).not.toContain("早期长回复已折叠");
  });

  it("loads full .bilibili.com cookies from Netscape cookies.txt for Bilibili view and subtitle APIs", () => {
    const dir = createTempDir();
    const cookiesPath = path.join(dir, "cookies.txt");
    fs.writeFileSync(
      cookiesPath,
      [
        "# Netscape HTTP Cookie File",
        ".youtube.com\tTRUE\t/\tTRUE\t1890000000\tSID\tyt_ignore",
        ".bilibili.com\tTRUE\t/\tTRUE\t1890000000\tSESSDATA\tsess_from_file",
        ".bilibili.com\tTRUE\t/\tFALSE\t1890000000\tbuvid3\tbuvid_from_file",
      ].join("\n"),
      "utf8"
    );

    const header = loadBilibiliCookieHeader({ cookiesPath, sessdata: "fallback_sess" });
    expect(header).toContain("SESSDATA=sess_from_file");
    expect(header).toContain("buvid3=buvid_from_file");
    expect(header).not.toContain("yt_ignore");

    const fallbackHeader = loadBilibiliCookieHeader({ sessdata: "only_sess" });
    expect(fallbackHeader).toBe("SESSDATA=only_sess");
  });
});
