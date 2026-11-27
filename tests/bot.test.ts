import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBot } from "../src/bot.js";
import { loadConfig, parseAllowedUserIds } from "../src/config.js";
import {
  formatSourcesMarkdown,
  markdownToTelegramHtml,
  splitTextChunks,
} from "../src/formatting.js";
import { formatGeminiError, type GeminiClientLike, type StreamReplyInput } from "../src/gemini.js";
import { ChatStore, trimHistory } from "../src/storage.js";
import type { AppConfig, GeminiReplyResult } from "../src/types.js";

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
    expect(reloaded.usage).toEqual({
      totalInputTokens: 55,
      totalOutputTokens: 85,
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
});

describe("Telegram bot integration", () => {
  function setupTestBot(allowedUserIds: number[], geminiOverride?: Partial<GeminiClientLike>) {
    const dataDir = createTempDir();
    const config: AppConfig = {
      telegramBotToken: "123456:TEST_TOKEN",
      geminiApiKey: "test-key",
      useVertexAi: false,
      allowedUserIds: new Set(allowedUserIds),
      defaultModel: "gemini-flash-latest",
      maxHistoryTurns: 10,
      maxHistoryChars: 20000,
      maxFileBytes: 10 * 1024 * 1024,
      defaultSearchEnabled: false,
      defaultSystemPrompt: "默认提示词",
      dataDir,
    };

    const store = new ChatStore({
      dataDir,
      defaultModel: config.defaultModel,
      defaultSearchEnabled: config.defaultSearchEnabled,
      maxHistoryTurns: config.maxHistoryTurns,
      maxHistoryChars: config.maxHistoryChars,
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
      ...geminiOverride,
    };

    const bot = createBot({ config, store, gemini });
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
      apiCalls.push({ method, payload: payload as Record<string, unknown> });
      if (method === "sendMessage") {
        return {
          ok: true,
          result: {
            message_id: nextMessageId++,
            date: Math.floor(Date.now() / 1000),
            chat: { id: (payload as { chat_id: number }).chat_id, type: "private" },
            text: (payload as { text: string }).text,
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
      return { ok: true, result: true } as never;
    });

    return { bot, store, gemini, streamCalls, apiCalls };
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
});
