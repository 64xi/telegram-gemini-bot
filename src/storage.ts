import fs from "node:fs";
import path from "node:path";
import type { ChatState, HistoryMessage } from "./types.js";

export interface ChatStoreOptions {
  dataDir: string;
  defaultModel: string;
  defaultSearchEnabled: boolean;
  maxHistoryTurns: number;
  maxHistoryChars: number;
}

export class ChatStore {
  private readonly chatsDir: string;
  private readonly options: ChatStoreOptions;

  constructor(options: ChatStoreOptions) {
    this.options = options;
    this.chatsDir = path.join(options.dataDir, "chats");
    fs.mkdirSync(this.chatsDir, { recursive: true });
  }

  private getChatFilePath(chatId: number): string {
    const safeId = String(chatId).replace(/[^0-9-]/g, "");
    return path.join(this.chatsDir, `${safeId}.json`);
  }

  private createDefaultState(chatId: number): ChatState {
    return {
      chatId,
      model: this.options.defaultModel,
      searchEnabled: this.options.defaultSearchEnabled,
      systemPrompt: null,
      history: [],
      usage: {
        totalInputTokens: 0,
        totalOutputTokens: 0,
        requestCount: 0,
      },
      updatedAt: Date.now(),
    };
  }

  get(chatId: number): ChatState {
    const filePath = this.getChatFilePath(chatId);
    if (!fs.existsSync(filePath)) {
      return this.createDefaultState(chatId);
    }
    try {
      const raw = fs.readFileSync(filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<ChatState>;
      const fallback = this.createDefaultState(chatId);
      return {
        chatId,
        model: typeof parsed.model === "string" && parsed.model.trim() ? parsed.model : fallback.model,
        searchEnabled:
          typeof parsed.searchEnabled === "boolean" ? parsed.searchEnabled : fallback.searchEnabled,
        systemPrompt: typeof parsed.systemPrompt === "string" ? parsed.systemPrompt : null,
        history: Array.isArray(parsed.history) ? parsed.history : [],
        usage: {
          totalInputTokens: Number(parsed.usage?.totalInputTokens) || 0,
          totalOutputTokens: Number(parsed.usage?.totalOutputTokens) || 0,
          requestCount: Number(parsed.usage?.requestCount) || 0,
        },
        updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : Date.now(),
      };
    } catch {
      return this.createDefaultState(chatId);
    }
  }

  save(state: ChatState): void {
    state.updatedAt = Date.now();
    state.history = trimHistory(
      state.history,
      this.options.maxHistoryTurns,
      this.options.maxHistoryChars
    );
    const filePath = this.getChatFilePath(state.chatId);
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), "utf8");
    fs.renameSync(tmpPath, filePath);
  }

  appendTurn(
    chatId: number,
    userText: string,
    modelText: string,
    inputTokens: number,
    outputTokens: number
  ): ChatState {
    const state = this.get(chatId);
    const now = Date.now();
    state.history.push(
      { role: "user", text: userText, timestamp: now },
      { role: "model", text: modelText, timestamp: now }
    );
    state.usage.totalInputTokens += Math.max(0, inputTokens);
    state.usage.totalOutputTokens += Math.max(0, outputTokens);
    state.usage.requestCount += 1;
    this.save(state);
    return state;
  }

  recordUsage(chatId: number, inputTokens: number, outputTokens: number): ChatState {
    const state = this.get(chatId);
    state.usage.totalInputTokens += Math.max(0, inputTokens);
    state.usage.totalOutputTokens += Math.max(0, outputTokens);
    state.usage.requestCount += 1;
    this.save(state);
    return state;
  }

  resetHistory(chatId: number): ChatState {
    const state = this.get(chatId);
    state.history = [];
    this.save(state);
    return state;
  }

  setModel(chatId: number, model: string): ChatState {
    const state = this.get(chatId);
    state.model = model;
    this.save(state);
    return state;
  }

  setSearchEnabled(chatId: number, enabled: boolean): ChatState {
    const state = this.get(chatId);
    state.searchEnabled = enabled;
    this.save(state);
    return state;
  }

  setSystemPrompt(chatId: number, prompt: string | null): ChatState {
    const state = this.get(chatId);
    state.systemPrompt = prompt;
    this.save(state);
    return state;
  }
}

export function trimHistory(
  history: HistoryMessage[],
  maxTurns: number,
  maxChars: number
): HistoryMessage[] {
  const maxMessages = Math.max(2, maxTurns * 2);
  let trimmed = history.slice(-maxMessages);

  // 确保始终以 user 消息开头，避免 Gemini 角色交替校验报错
  while (trimmed.length > 0 && trimmed[0].role !== "user") {
    trimmed = trimmed.slice(1);
  }

  let totalChars = trimmed.reduce((sum, item) => sum + item.text.length, 0);
  while (trimmed.length > 2 && totalChars > maxChars) {
    // 每次丢弃最早的一轮（user + model）
    const removed = trimmed.splice(0, 2);
    totalChars -= removed.reduce((sum, item) => sum + item.text.length, 0);
  }

  return trimmed;
}
