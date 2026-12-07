import fs from "node:fs";
import path from "node:path";
import { parseThinkingLevel } from "./config.js";
import type {
  ChatState,
  GlobalSettings,
  HistoryMessage,
  MemoryItem,
  ModelUsageStats,
  ThinkingLevelSetting,
} from "./types.js";

const MAX_MEMORY_ITEM_CHARS = 240;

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
  defaultThinkingLevel?: ThinkingLevelSetting;
  defaultSearchEnabled: boolean;
  defaultStickerEnabled?: boolean;
  maxHistoryTurns: number;
  maxHistoryChars: number;
  maxMemories?: number;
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
      thinkingLevel: this.options.defaultThinkingLevel ?? "default",
      searchEnabled: this.options.defaultSearchEnabled,
      stickerEnabled: this.options.defaultStickerEnabled ?? true,
      systemPrompt: null,
      memories: [],
      history: [],
      usage: {
        totalInputTokens: 0,
        totalOutputTokens: 0,
        requestCount: 0,
        byModel: {},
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
      const rawByModel = parsed.usage?.byModel;
      const byModel: Record<string, ModelUsageStats> = {};
      if (rawByModel && typeof rawByModel === "object") {
        for (const [modelName, stats] of Object.entries(rawByModel)) {
          if (!modelName.trim() || !stats || typeof stats !== "object") continue;
          byModel[modelName] = {
            inputTokens: Number(stats.inputTokens) || 0,
            outputTokens: Number(stats.outputTokens) || 0,
            requestCount: Number(stats.requestCount) || 0,
          };
        }
      }

      const memories: MemoryItem[] = Array.isArray(parsed.memories)
        ? parsed.memories
            .filter(
              (item): item is MemoryItem =>
                Boolean(item) &&
                typeof item.id === "number" &&
                typeof item.text === "string" &&
                item.text.trim().length > 0
            )
            .map((item) => ({
              id: item.id,
              text: item.text.trim(),
              createdAt: typeof item.createdAt === "number" ? item.createdAt : Date.now(),
            }))
        : [];

      return {
        chatId,
        model: typeof parsed.model === "string" && parsed.model.trim() ? parsed.model : fallback.model,
        thinkingLevel: parseThinkingLevel(
          typeof parsed.thinkingLevel === "string" ? parsed.thinkingLevel : undefined,
          fallback.thinkingLevel
        ),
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
        memories,
        history: Array.isArray(parsed.history) ? parsed.history : [],
        usage: {
          totalInputTokens: Number(parsed.usage?.totalInputTokens) || 0,
          totalOutputTokens: Number(parsed.usage?.totalOutputTokens) || 0,
          requestCount: Number(parsed.usage?.requestCount) || 0,
          byModel,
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

  private addUsage(state: ChatState, inputTokens: number, outputTokens: number, model?: string): void {
    const safeInput = Math.max(0, inputTokens);
    const safeOutput = Math.max(0, outputTokens);
    state.usage.totalInputTokens += safeInput;
    state.usage.totalOutputTokens += safeOutput;
    state.usage.requestCount += 1;

    const bucketModel = (model?.trim() || state.model || this.options.defaultModel).trim();
    if (!state.usage.byModel) {
      state.usage.byModel = {};
    }
    const existing = state.usage.byModel[bucketModel] ?? {
      inputTokens: 0,
      outputTokens: 0,
      requestCount: 0,
    };
    existing.inputTokens += safeInput;
    existing.outputTokens += safeOutput;
    existing.requestCount += 1;
    state.usage.byModel[bucketModel] = existing;
  }

  appendTurn(
    chatId: number,
    userText: string,
    modelText: string,
    inputTokens: number,
    outputTokens: number,
    model?: string
  ): ChatState {
    const state = this.get(chatId);
    const now = Date.now();
    state.history.push(
      { role: "user", text: userText, timestamp: now },
      { role: "model", text: modelText, timestamp: now }
    );
    this.addUsage(state, inputTokens, outputTokens, model);
    this.save(state);
    return state;
  }

  recordUsage(
    chatId: number,
    inputTokens: number,
    outputTokens: number,
    model?: string
  ): ChatState {
    const state = this.get(chatId);
    this.addUsage(state, inputTokens, outputTokens, model);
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

  setThinkingLevel(chatId: number, level: ThinkingLevelSetting): ChatState {
    const state = this.get(chatId);
    state.thinkingLevel = level;
    this.save(state);
    return state;
  }

  addMemory(chatId: number, text: string): { item: MemoryItem; total: number; max: number; duplicate: boolean } {
    const state = this.get(chatId);
    const maxMemories = this.options.maxMemories ?? 20;
    const normalized = text.replace(/\s+/g, " ").trim().slice(0, MAX_MEMORY_ITEM_CHARS);

    const existing = state.memories.find((m) => m.text === normalized);
    if (existing) {
      return { item: existing, total: state.memories.length, max: maxMemories, duplicate: true };
    }

    if (state.memories.length >= maxMemories) {
      throw new Error(`长期记忆已达上限（最多 ${maxMemories} 条），请先用 /memory del <编号> 删除旧记忆。`);
    }

    const nextId = state.memories.reduce((maxId, m) => Math.max(maxId, m.id), 0) + 1;
    const item: MemoryItem = {
      id: nextId,
      text: normalized,
      createdAt: Date.now(),
    };
    state.memories.push(item);
    this.save(state);
    return { item, total: state.memories.length, max: maxMemories, duplicate: false };
  }

  removeMemory(chatId: number, indexOrId: number): MemoryItem | null {
    const state = this.get(chatId);
    if (state.memories.length === 0) return null;

    // 优先按用户看到的列表序号（1..N）匹配，其次按内部 id 匹配
    let targetIdx = -1;
    if (indexOrId >= 1 && indexOrId <= state.memories.length) {
      targetIdx = indexOrId - 1;
    } else {
      targetIdx = state.memories.findIndex((m) => m.id === indexOrId);
    }

    if (targetIdx === -1) return null;
    const [removed] = state.memories.splice(targetIdx, 1);
    this.save(state);
    return removed;
  }

  clearMemories(chatId: number): number {
    const state = this.get(chatId);
    const count = state.memories.length;
    if (count > 0) {
      state.memories = [];
      this.save(state);
    }
    return count;
  }

  listAllChatStates(): ChatState[] {
    if (!fs.existsSync(this.chatsDir)) {
      return [];
    }
    const states: ChatState[] = [];
    for (const fileName of fs.readdirSync(this.chatsDir)) {
      if (!fileName.endsWith(".json")) continue;
      const baseName = fileName.slice(0, -5);
      if (!/^-?\d+$/.test(baseName)) continue;
      const chatId = Number.parseInt(baseName, 10);
      if (!Number.isSafeInteger(chatId) || chatId === 0) continue;
      states.push(this.get(chatId));
    }
    return states;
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
