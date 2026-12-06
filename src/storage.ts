import fs from "node:fs";
import path from "node:path";
import type { ChatState, GlobalSettings, HistoryMessage } from "./types.js";

export type SystemPromptSource = "chat" | "user" | "global" | "default";

export interface ResolvedSystemPrompt {
  prompt: string;
  source: SystemPromptSource;
}

export interface CustomSystemPromptEntry {
  chatId: number;
  systemPrompt: string;
  updatedAt: number;
}

export interface ChatStoreOptions {
  dataDir: string;
  defaultModel: string;
  defaultSearchEnabled: boolean;
  defaultStickerEnabled?: boolean;
  maxHistoryTurns: number;
  maxHistoryChars: number;
}

export class ChatStore {
  private readonly chatsDir: string;
  private readonly globalFilePath: string;
  private readonly options: ChatStoreOptions;

  constructor(options: ChatStoreOptions) {
    this.options = options;
    this.chatsDir = path.join(options.dataDir, "chats");
    this.globalFilePath = path.join(options.dataDir, "global.json");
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
      stickerEnabled: this.options.defaultStickerEnabled ?? true,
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
        stickerEnabled:
          typeof parsed.stickerEnabled === "boolean"
            ? parsed.stickerEnabled
            : fallback.stickerEnabled,
        systemPrompt:
          typeof parsed.systemPrompt === "string" && parsed.systemPrompt.trim()
            ? parsed.systemPrompt
            : null,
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

  setStickerEnabled(chatId: number, enabled: boolean): ChatState {
    const state = this.get(chatId);
    state.stickerEnabled = enabled;
    this.save(state);
    return state;
  }

  setSystemPrompt(chatId: number, prompt: string | null): ChatState {
    const state = this.get(chatId);
    const normalized = prompt?.trim() ? prompt.trim() : null;
    state.systemPrompt = normalized;
    this.save(state);
    return state;
  }

  getGlobalSettings(): GlobalSettings {
    if (!fs.existsSync(this.globalFilePath)) {
      return { systemPrompt: null, updatedAt: 0 };
    }
    try {
      const raw = fs.readFileSync(this.globalFilePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<GlobalSettings>;
      return {
        systemPrompt:
          typeof parsed.systemPrompt === "string" && parsed.systemPrompt.trim()
            ? parsed.systemPrompt
            : null,
        updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
      };
    } catch {
      return { systemPrompt: null, updatedAt: 0 };
    }
  }

  getGlobalSystemPrompt(): string | null {
    return this.getGlobalSettings().systemPrompt;
  }

  setGlobalSystemPrompt(prompt: string | null): GlobalSettings {
    const normalized = prompt?.trim() ? prompt.trim() : null;
    const settings: GlobalSettings = {
      systemPrompt: normalized,
      updatedAt: Date.now(),
    };
    const tmpPath = `${this.globalFilePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(settings, null, 2), "utf8");
    fs.renameSync(tmpPath, this.globalFilePath);
    return settings;
  }

  listCustomSystemPrompts(): CustomSystemPromptEntry[] {
    if (!fs.existsSync(this.chatsDir)) {
      return [];
    }
    const entries: CustomSystemPromptEntry[] = [];
    for (const fileName of fs.readdirSync(this.chatsDir)) {
      if (!fileName.endsWith(".json")) continue;
      const baseName = fileName.slice(0, -5);
      if (!/^-?\d+$/.test(baseName)) continue;
      const chatId = Number.parseInt(baseName, 10);
      if (!Number.isSafeInteger(chatId) || chatId === 0) continue;

      const state = this.get(chatId);
      if (state.systemPrompt) {
        entries.push({
          chatId,
          systemPrompt: state.systemPrompt,
          updatedAt: state.updatedAt,
        });
      }
    }

    entries.sort((a, b) => {
      // 正数（个人 User ID）排在前面，负数（群聊 Chat ID）排在后面
      if (a.chatId > 0 && b.chatId < 0) return -1;
      if (a.chatId < 0 && b.chatId > 0) return 1;
      return a.chatId - b.chatId;
    });
    return entries;
  }

  clearAllCustomSystemPrompts(): number {
    const entries = this.listCustomSystemPrompts();
    for (const entry of entries) {
      this.setSystemPrompt(entry.chatId, null);
    }
    return entries.length;
  }

  resolveSystemPrompt(
    chatId: number,
    defaultSystemPrompt: string,
    userId?: number
  ): ResolvedSystemPrompt {
    const chatState = this.get(chatId);
    if (chatState.systemPrompt) {
      const source: SystemPromptSource =
        userId !== undefined && userId === chatId ? "user" : "chat";
      return { prompt: chatState.systemPrompt, source };
    }

    if (userId !== undefined && userId !== chatId) {
      const userState = this.get(userId);
      if (userState.systemPrompt) {
        return { prompt: userState.systemPrompt, source: "user" };
      }
    }

    const globalPrompt = this.getGlobalSystemPrompt();
    if (globalPrompt) {
      return { prompt: globalPrompt, source: "global" };
    }

    return { prompt: defaultSystemPrompt, source: "default" };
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
