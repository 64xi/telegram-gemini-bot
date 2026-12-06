export interface HistoryMessage {
  role: "user" | "model";
  text: string;
  timestamp: number;
}

export interface UsageStats {
  totalInputTokens: number;
  totalOutputTokens: number;
  requestCount: number;
}

export interface GlobalSettings {
  systemPrompt: string | null;
  updatedAt: number;
}

export interface ChatState {
  chatId: number;
  model: string;
  searchEnabled: boolean;
  stickerEnabled: boolean;
  systemPrompt: string | null;
  history: HistoryMessage[];
  usage: UsageStats;
  updatedAt: number;
}

export interface MediaAttachment {
  data: Buffer;
  mimeType: string;
  label: string;
}

export interface GroundingSource {
  title: string;
  uri: string;
}

export interface GeminiReplyResult {
  text: string;
  sources: GroundingSource[];
  inputTokens: number;
  outputTokens: number;
}

export interface AppConfig {
  telegramBotToken: string;
  geminiApiKey: string;
  useVertexAi: boolean;
  allowedUserIds: Set<number>;
  adminUserIds: Set<number>;
  defaultModel: string;
  maxHistoryTurns: number;
  maxHistoryChars: number;
  maxFileBytes: number;
  defaultSearchEnabled: boolean;
  defaultStickerEnabled: boolean;
  stickerSetNames: string[];
  customEmojiSetNames: string[];
  defaultSystemPrompt: string;
  dataDir: string;
}
