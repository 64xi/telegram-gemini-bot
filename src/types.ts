export type ThinkingLevelSetting = "default" | "minimal" | "low" | "medium" | "high" | "xhigh";

export interface MemoryItem {
  id: number;
  text: string;
  createdAt: number;
}

export interface ModelUsageStats {
  inputTokens: number;
  outputTokens: number;
  requestCount: number;
}

export interface HistoryMessage {
  role: "user" | "model";
  text: string;
  timestamp: number;
}

export interface UsageStats {
  totalInputTokens: number;
  totalOutputTokens: number;
  requestCount: number;
  byModel?: Record<string, ModelUsageStats>;
}

export interface GlobalSettings {
  systemPrompt: string | null;
  activePersonaId?: string | null;
  updatedAt: number;
}

export interface PersonaItem {
  id: string;
  name: string;
  prompt: string;
  createdBy: number;
  createdAt: number;
  updatedAt: number;
}

export interface UserAttitudeRule {
  userId: number;
  label?: string;
  rule: string;
  updatedAt: number;
}

export type ReminderKind = "plain" | "ai";
export type ReminderRepeat =
  | "once"
  | "daily"
  | "cn_workday"
  | "cn_offday"
  | "weekday"
  | "weekend"
  | "weekly"
  | "monthly";

export interface ReminderItem {
  id: number;
  chatId: number;
  userId: number;
  businessConnectionId?: string;
  kind: ReminderKind;
  repeat: ReminderRepeat;
  text: string;
  dailyTime?: string;
  /** 仅 repeat === "weekly" 时使用，0=周日..6=周六 */
  daysOfWeek?: number[];
  /** 仅 repeat === "monthly" 时使用，1..31 表示几号，-1 表示每月最后一天（月底） */
  daysOfMonth?: number[];
  nextRunAt: number;
  createdAt: number;
}

export type StyleIntensity = "light" | "full";

export interface StyleSample {
  text: string;
  timestamp: number;
}

export interface StyleProfile {
  targetUserId: number;
  targetLabel: string;
  watching: boolean;
  summary: string;
  exemplars: string[];
  samples: StyleSample[];
  newSamplesSinceLearn: number;
  learnedAt: number;
  updatedAt: number;
}

export interface StyleBinding {
  enabled: boolean;
  intensity: StyleIntensity;
  targetUserId: number | null;
}

export interface BusinessLogEntry {
  senderId?: number;
  senderName: string;
  isBot: boolean;
  text: string;
  timestamp: number;
}

export interface BusinessChatState {
  key: string;
  ownerUserId: number;
  peerChatId: number;
  peerLabel?: string;
  peerUsername?: string;
  summary: string;
  recentMessages: BusinessLogEntry[];
  pendingOverflow: BusinessLogEntry[];
  activePersonaId?: string | null;
  style?: StyleBinding;
  updatedAt: number;
}

export interface ChatState {
  chatId: number;
  model: string;
  thinkingLevel: ThinkingLevelSetting;
  searchEnabled: boolean;
  stickerEnabled: boolean;
  voiceEnabled?: boolean;
  systemPrompt: string | null;
  activePersonaId?: string | null;
  style?: StyleBinding;
  memories: MemoryItem[];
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
  defaultThinkingLevel: ThinkingLevelSetting;
  maxHistoryTurns: number;
  maxHistoryChars: number;
  maxMemories: number;
  maxFileBytes: number;
  defaultSearchEnabled: boolean;
  defaultStickerEnabled: boolean;
  stickerSetNames: string[];
  customEmojiSetNames: string[];
  defaultSystemPrompt: string;
  businessTriggers: string[];
  businessMaxRecentMessages: number;
  businessSummarizeBatchSize: number;
  businessSummaryModel: string | null;
  timeZone: string;
  maxRemindersPerUser: number;
  styleLearnBatchSize: number;
  dataDir: string;
  nonameTgLogPath: string;
  bilibiliSessdata?: string | null;
  webappEnabled?: boolean;
  webappPort?: number;
  webappUrl?: string | null;
  webappClipToken?: string | null;
  ttsApiUrl?: string | null;
  ytDlpCookiesPath?: string | null;
}
