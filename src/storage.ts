import fs from "node:fs";
import path from "node:path";
import { parseThinkingLevel } from "./config.js";
import type {
  BusinessChatState,
  BusinessLogEntry,
  ChatState,
  GlobalSettings,
  HistoryMessage,
  MemoryItem,
  ModelUsageStats,
  StyleBinding,
  ThinkingLevelSetting,
} from "./types.js";

const MAX_MEMORY_ITEM_CHARS = 240;
const MAX_BUSINESS_ENTRY_CHARS = 1000;
const MAX_BUSINESS_PENDING_OVERFLOW = 200;
const MAX_BUSINESS_SUMMARY_CHARS = 2600;

export type SystemPromptSource = "chat" | "user" | "global" | "default";

export interface ResolvedSystemPrompt {
  prompt: string;
  source: SystemPromptSource;
  personaName?: string;
}

export type PersonaPromptResolver = (personaId: string) => { name: string; prompt: string } | null;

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
  businessMaxRecentMessages?: number;
  businessSummarizeBatchSize?: number;
}

function sanitizeStyleBinding(raw: unknown): StyleBinding | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Partial<StyleBinding>;
  const targetUserId =
    typeof obj.targetUserId === "number" && Number.isSafeInteger(obj.targetUserId) && obj.targetUserId > 0
      ? obj.targetUserId
      : null;
  const intensity = obj.intensity === "full" ? "full" : "light";
  const enabled = Boolean(obj.enabled) && targetUserId !== null;
  if (!enabled && targetUserId === null) return undefined;
  return { enabled, intensity, targetUserId };
}

export class ChatStore {
  private readonly chatsDir: string;
  private readonly businessDir: string;
  private readonly globalFilePath: string;
  private readonly options: ChatStoreOptions;

  constructor(options: ChatStoreOptions) {
    this.options = options;
    this.chatsDir = path.join(options.dataDir, "chats");
    this.businessDir = path.join(options.dataDir, "business");
    this.globalFilePath = path.join(options.dataDir, "global.json");
    fs.mkdirSync(this.chatsDir, { recursive: true });
    fs.mkdirSync(this.businessDir, { recursive: true });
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
      voiceEnabled: false,
      systemPrompt: null,
      activePersonaId: null,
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
        voiceEnabled:
          typeof parsed.voiceEnabled === "boolean" ? parsed.voiceEnabled : false,
        systemPrompt:
          typeof parsed.systemPrompt === "string" && parsed.systemPrompt.trim()
            ? parsed.systemPrompt
            : null,
        activePersonaId:
          typeof parsed.activePersonaId === "string" && parsed.activePersonaId.trim()
            ? parsed.activePersonaId.trim()
            : null,
        style: sanitizeStyleBinding(parsed.style),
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

  setVoiceEnabled(chatId: number, enabled: boolean): ChatState {
    const state = this.get(chatId);
    state.voiceEnabled = enabled;
    this.save(state);
    return state;
  }

  setSystemPrompt(chatId: number, prompt: string | null): ChatState {
    const state = this.get(chatId);
    const normalized = prompt?.trim() ? prompt.trim() : null;
    state.systemPrompt = normalized;
    // 手动覆盖 /system 提示词时解除旧的人格绑定，避免互相冲突
    if (normalized) {
      state.activePersonaId = null;
    }
    this.save(state);
    return state;
  }

  setActivePersona(chatId: number, personaId: string | null): ChatState {
    const state = this.get(chatId);
    const normalized = personaId?.trim() ? personaId.trim() : null;
    state.activePersonaId = normalized;
    if (normalized) {
      state.systemPrompt = null;
    }
    this.save(state);
    return state;
  }

  setStyleBinding(chatId: number, binding: StyleBinding | undefined): ChatState {
    const state = this.get(chatId);
    state.style = sanitizeStyleBinding(binding);
    this.save(state);
    return state;
  }

  getGlobalSettings(): GlobalSettings {
    if (!fs.existsSync(this.globalFilePath)) {
      return { systemPrompt: null, activePersonaId: null, updatedAt: 0 };
    }
    try {
      const raw = fs.readFileSync(this.globalFilePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<GlobalSettings>;
      return {
        systemPrompt:
          typeof parsed.systemPrompt === "string" && parsed.systemPrompt.trim()
            ? parsed.systemPrompt
            : null,
        activePersonaId:
          typeof parsed.activePersonaId === "string" && parsed.activePersonaId.trim()
            ? parsed.activePersonaId.trim()
            : null,
        updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
      };
    } catch {
      return { systemPrompt: null, activePersonaId: null, updatedAt: 0 };
    }
  }

  getGlobalSystemPrompt(): string | null {
    return this.getGlobalSettings().systemPrompt;
  }

  getGlobalPersonaId(): string | null {
    return this.getGlobalSettings().activePersonaId ?? null;
  }

  private saveGlobalSettings(settings: GlobalSettings): GlobalSettings {
    const tmpPath = `${this.globalFilePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(settings, null, 2), "utf8");
    fs.renameSync(tmpPath, this.globalFilePath);
    return settings;
  }

  setGlobalSystemPrompt(prompt: string | null): GlobalSettings {
    const current = this.getGlobalSettings();
    const normalized = prompt?.trim() ? prompt.trim() : null;
    return this.saveGlobalSettings({
      systemPrompt: normalized,
      activePersonaId: normalized ? null : (current.activePersonaId ?? null),
      updatedAt: Date.now(),
    });
  }

  setGlobalPersona(personaId: string | null): GlobalSettings {
    const current = this.getGlobalSettings();
    const normalized = personaId?.trim() ? personaId.trim() : null;
    return this.saveGlobalSettings({
      systemPrompt: normalized ? null : current.systemPrompt,
      activePersonaId: normalized,
      updatedAt: Date.now(),
    });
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
    userId?: number,
    resolvePersona?: PersonaPromptResolver
  ): ResolvedSystemPrompt {
    const tryState = (
      state: ChatState,
      source: SystemPromptSource
    ): ResolvedSystemPrompt | null => {
      if (state.activePersonaId && resolvePersona) {
        const persona = resolvePersona(state.activePersonaId);
        if (persona) {
          return { prompt: persona.prompt, source, personaName: persona.name };
        }
      }
      if (state.systemPrompt) {
        return { prompt: state.systemPrompt, source };
      }
      return null;
    };

    const chatState = this.get(chatId);
    const chatSource: SystemPromptSource =
      userId !== undefined && userId === chatId ? "user" : "chat";
    const fromChat = tryState(chatState, chatSource);
    if (fromChat) {
      return fromChat;
    }

    if (userId !== undefined && userId !== chatId) {
      const userState = this.get(userId);
      const fromUser = tryState(userState, "user");
      if (fromUser) {
        return fromUser;
      }
    }

    const globalSettings = this.getGlobalSettings();
    if (globalSettings.activePersonaId && resolvePersona) {
      const persona = resolvePersona(globalSettings.activePersonaId);
      if (persona) {
        return { prompt: persona.prompt, source: "global", personaName: persona.name };
      }
    }
    if (globalSettings.systemPrompt) {
      return { prompt: globalSettings.systemPrompt, source: "global" };
    }

    return { prompt: defaultSystemPrompt, source: "default" };
  }

  private getBusinessKey(ownerUserId: number, peerChatId: number): string {
    const safeOwner = String(ownerUserId).replace(/[^0-9-]/g, "");
    const safePeer = String(peerChatId).replace(/[^0-9-]/g, "");
    return `${safeOwner}_${safePeer}`;
  }

  private getBusinessFilePath(ownerUserId: number, peerChatId: number): string {
    return path.join(this.businessDir, `${this.getBusinessKey(ownerUserId, peerChatId)}.json`);
  }

  private createDefaultBusinessState(ownerUserId: number, peerChatId: number): BusinessChatState {
    return {
      key: this.getBusinessKey(ownerUserId, peerChatId),
      ownerUserId,
      peerChatId,
      summary: "",
      recentMessages: [],
      pendingOverflow: [],
      updatedAt: Date.now(),
    };
  }

  private sanitizeBusinessEntries(raw: unknown): BusinessLogEntry[] {
    if (!Array.isArray(raw)) return [];
    const result: BusinessLogEntry[] = [];
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Partial<BusinessLogEntry>;
      if (typeof obj.text !== "string" || !obj.text.trim()) continue;
      const senderId =
        typeof obj.senderId === "number" && Number.isSafeInteger(obj.senderId) && obj.senderId > 0
          ? obj.senderId
          : undefined;
      result.push({
        ...(senderId ? { senderId } : {}),
        senderName:
          typeof obj.senderName === "string" && obj.senderName.trim() ? obj.senderName.trim() : "用户",
        isBot: Boolean(obj.isBot),
        text: obj.text.trim().slice(0, MAX_BUSINESS_ENTRY_CHARS),
        timestamp: typeof obj.timestamp === "number" ? obj.timestamp : Date.now(),
      });
    }
    return result;
  }

  hasBusinessState(ownerUserId: number, peerChatId: number): boolean {
    return fs.existsSync(this.getBusinessFilePath(ownerUserId, peerChatId));
  }

  getBusinessState(ownerUserId: number, peerChatId: number): BusinessChatState {
    const filePath = this.getBusinessFilePath(ownerUserId, peerChatId);
    if (!fs.existsSync(filePath)) {
      return this.createDefaultBusinessState(ownerUserId, peerChatId);
    }
    try {
      const raw = fs.readFileSync(filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<BusinessChatState>;
      return {
        key: this.getBusinessKey(ownerUserId, peerChatId),
        ownerUserId,
        peerChatId,
        peerLabel:
          typeof parsed.peerLabel === "string" && parsed.peerLabel.trim()
            ? parsed.peerLabel.trim().slice(0, 60)
            : undefined,
        peerUsername:
          typeof parsed.peerUsername === "string" && parsed.peerUsername.trim()
            ? parsed.peerUsername.trim().slice(0, 64)
            : undefined,
        summary:
          typeof parsed.summary === "string"
            ? parsed.summary.trim().slice(0, MAX_BUSINESS_SUMMARY_CHARS)
            : "",
        recentMessages: this.sanitizeBusinessEntries(parsed.recentMessages),
        pendingOverflow: this.sanitizeBusinessEntries(parsed.pendingOverflow),
        activePersonaId:
          typeof parsed.activePersonaId === "string" && parsed.activePersonaId.trim()
            ? parsed.activePersonaId.trim()
            : null,
        style: sanitizeStyleBinding(parsed.style),
        updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : Date.now(),
      };
    } catch {
      return this.createDefaultBusinessState(ownerUserId, peerChatId);
    }
  }

  saveBusinessState(state: BusinessChatState): void {
    state.updatedAt = Date.now();
    state.summary = state.summary.trim().slice(0, MAX_BUSINESS_SUMMARY_CHARS);
    if (state.pendingOverflow.length > MAX_BUSINESS_PENDING_OVERFLOW) {
      state.pendingOverflow = state.pendingOverflow.slice(-MAX_BUSINESS_PENDING_OVERFLOW);
    }
    const filePath = this.getBusinessFilePath(state.ownerUserId, state.peerChatId);
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), "utf8");
    fs.renameSync(tmpPath, filePath);
  }

  appendBusinessMessage(
    ownerUserId: number,
    peerChatId: number,
    entry: BusinessLogEntry,
    peerLabel?: string,
    peerUsername?: string
  ): BusinessChatState {
    const state = this.getBusinessState(ownerUserId, peerChatId);
    if (peerLabel?.trim()) {
      state.peerLabel = peerLabel.trim().slice(0, 60);
    }
    if (peerUsername?.trim()) {
      const normalized = peerUsername.trim().replace(/^@+/, "");
      if (normalized) {
        state.peerUsername = `@${normalized.slice(0, 60)}`;
      }
    }
    const cleanedText = entry.text.trim().slice(0, MAX_BUSINESS_ENTRY_CHARS);
    if (!cleanedText) return state;

    state.recentMessages.push({
      ...(entry.senderId && Number.isSafeInteger(entry.senderId) && entry.senderId > 0
        ? { senderId: entry.senderId }
        : {}),
      senderName: entry.senderName.trim() || (entry.isBot ? "AI" : "用户"),
      isBot: entry.isBot,
      text: cleanedText,
      timestamp: entry.timestamp || Date.now(),
    });

    const maxRecent = Math.max(4, this.options.businessMaxRecentMessages ?? 80);
    if (state.recentMessages.length > maxRecent) {
      // 分块淘汰（Block Eviction）：满窗口时一次淘汰一整批旧消息，让随后整批对话的上下文前缀保持稳定，
      // 便于命中 Gemini 隐式 Prompt Caching（前缀命中部分输入费率大幅降低）
      const configuredBatch = Math.max(1, this.options.businessSummarizeBatchSize ?? 30);
      const maxBlock = Math.max(1, Math.floor(maxRecent / 2));
      const targetEvict = Math.min(configuredBatch, maxBlock);
      const overflowCount = Math.max(state.recentMessages.length - maxRecent, targetEvict);
      const overflowed = state.recentMessages.splice(0, overflowCount);
      state.pendingOverflow.push(...overflowed);
    }

    this.saveBusinessState(state);
    return state;
  }

  applyBusinessSummary(
    ownerUserId: number,
    peerChatId: number,
    newSummary: string,
    consumedOverflowCount: number
  ): BusinessChatState {
    const state = this.getBusinessState(ownerUserId, peerChatId);
    state.summary = newSummary.trim().slice(0, MAX_BUSINESS_SUMMARY_CHARS);
    if (consumedOverflowCount > 0) {
      state.pendingOverflow.splice(0, consumedOverflowCount);
    }
    this.saveBusinessState(state);
    return state;
  }

  resetBusinessState(ownerUserId: number, peerChatId: number): BusinessChatState {
    const fresh = this.createDefaultBusinessState(ownerUserId, peerChatId);
    this.saveBusinessState(fresh);
    return fresh;
  }

  setBusinessStyleBinding(
    ownerUserId: number,
    peerChatId: number,
    binding: StyleBinding | undefined
  ): BusinessChatState {
    const state = this.getBusinessState(ownerUserId, peerChatId);
    state.style = sanitizeStyleBinding(binding);
    this.saveBusinessState(state);
    return state;
  }

  setBusinessPersona(
    ownerUserId: number,
    peerChatId: number,
    personaId: string | null,
    peerLabel?: string
  ): BusinessChatState {
    const state = this.getBusinessState(ownerUserId, peerChatId);
    state.activePersonaId = personaId?.trim() ? personaId.trim() : null;
    if (peerLabel?.trim()) {
      state.peerLabel = peerLabel.trim().slice(0, 60);
    }
    this.saveBusinessState(state);
    return state;
  }

  touchBusinessPeerLabel(
    ownerUserId: number,
    peerChatId: number,
    peerLabel?: string,
    peerUsername?: string
  ): void {
    const cleanLabel = peerLabel?.trim().slice(0, 60) || "";
    const rawUser = peerUsername?.trim().replace(/^@+/, "") || "";
    const cleanUsername = rawUser ? `@${rawUser.slice(0, 60)}` : "";
    if (!cleanLabel && !cleanUsername) return;
    const state = this.getBusinessState(ownerUserId, peerChatId);
    let changed = false;
    if (cleanLabel && state.peerLabel !== cleanLabel) {
      state.peerLabel = cleanLabel;
      changed = true;
    }
    if (cleanUsername && state.peerUsername !== cleanUsername) {
      state.peerUsername = cleanUsername;
      changed = true;
    }
    if (!changed) return;
    this.saveBusinessState(state);
  }

  listBusinessChats(ownerUserId: number): BusinessChatState[] {
    if (!fs.existsSync(this.businessDir)) {
      return [];
    }
    const prefix = `${String(ownerUserId).replace(/[^0-9-]/g, "")}_`;
    const states: BusinessChatState[] = [];
    for (const fileName of fs.readdirSync(this.businessDir)) {
      if (!fileName.startsWith(prefix) || !fileName.endsWith(".json")) continue;
      const peerStr = fileName.slice(prefix.length, -5);
      if (!/^-?\d+$/.test(peerStr)) continue;
      const peerChatId = Number.parseInt(peerStr, 10);
      if (!Number.isSafeInteger(peerChatId) || peerChatId === 0) continue;
      states.push(this.getBusinessState(ownerUserId, peerChatId));
    }
    states.sort((a, b) => b.updatedAt - a.updatedAt);
    return states;
  }

  listAllBusinessStates(): BusinessChatState[] {
    if (!fs.existsSync(this.businessDir)) {
      return [];
    }
    const states: BusinessChatState[] = [];
    for (const fileName of fs.readdirSync(this.businessDir)) {
      if (!fileName.endsWith(".json")) continue;
      const m = fileName.slice(0, -5).match(/^(-?\d+)_(-?\d+)$/);
      if (!m) continue;
      const ownerUserId = Number.parseInt(m[1], 10);
      const peerChatId = Number.parseInt(m[2], 10);
      if (!Number.isSafeInteger(ownerUserId) || !Number.isSafeInteger(peerChatId)) continue;
      states.push(this.getBusinessState(ownerUserId, peerChatId));
    }
    states.sort((a, b) => b.updatedAt - a.updatedAt);
    return states;
  }

  setBusinessPersonaByKey(businessKey: string, personaId: string | null): BusinessChatState | null {
    const m = businessKey.trim().match(/^(-?\d+)_(-?\d+)$/);
    if (!m) return null;
    const ownerUserId = Number.parseInt(m[1], 10);
    const peerChatId = Number.parseInt(m[2], 10);
    if (!Number.isSafeInteger(ownerUserId) || !Number.isSafeInteger(peerChatId)) return null;
    return this.setBusinessPersona(ownerUserId, peerChatId, personaId);
  }

  findBusinessChatsByRef(ownerUserId: number, ref: string): BusinessChatState[] {
    const clean = ref.trim();
    if (!clean) return [];
    const list = this.listBusinessChats(ownerUserId);

    if (/^\d+$/.test(clean)) {
      const peerId = Number.parseInt(clean, 10);
      const byId = list.find((s) => s.peerChatId === peerId);
      return byId ? [byId] : [];
    }

    const lower = clean.toLowerCase();
    const exact = list.filter((s) => (s.peerLabel ?? "").toLowerCase() === lower);
    if (exact.length > 0) return exact;

    return list.filter((s) => (s.peerLabel ?? "").toLowerCase().includes(lower));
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
