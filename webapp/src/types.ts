export type WebappRole = "admin" | "user";

export interface TelegramUser {
  id: number;
  firstName?: string;
  lastName?: string;
  username?: string;
  displayName?: string;
  avatarUrl?: string | null;
}

export interface SelfSettings {
  chatId: number;
  model: string;
  thinkingLevel: string;
  searchEnabled: boolean;
  stickerEnabled: boolean;
  voiceEnabled?: boolean;
}

export interface MePayload {
  ok: true;
  role: WebappRole;
  user: TelegramUser;
  availableModels: string[];
  selfSettings: SelfSettings;
}

export interface PersonaItem {
  id: string;
  name: string;
  prompt: string;
}

export interface AttitudeRule {
  userId: number;
  label?: string;
  rule: string;
  resolvedName?: string | null;
  resolvedUsername?: string | null;
  avatarUrl?: string | null;
}

export interface ChatItem {
  chatId: number;
  chatLabel?: string;
  chatUsername?: string | null;
  avatarUrl?: string | null;
  model: string;
  thinkingLevel: string;
  searchEnabled: boolean;
  stickerEnabled: boolean;
  voiceEnabled?: boolean;
  activePersonaId: string | null;
  hasCustomPrompt: boolean;
  messageCount: number;
  updatedAt: number;
}

export interface BusinessChatItem {
  key: string;
  ownerUserId: number;
  peerChatId: number;
  peerLabel: string;
  peerUsername?: string | null;
  avatarUrl?: string | null;
  activePersonaId: string | null;
  recentCount: number;
  updatedAt: number;
}

export interface PersonasPayload {
  ok: true;
  adminUser?: TelegramUser;
  availableModels: string[];
  items: PersonaItem[];
  rules: AttitudeRule[];
  globalActivePersonaId: string | null;
  chats: ChatItem[];
  businessChats: BusinessChatItem[];
}

export interface DnfPoint {
  date: string;
  yuanPer100m: number;
  scaleWanPerYuan: number;
}

export interface DnfRegionData {
  id: string;
  name: string;
  points: DnfPoint[];
  latest: DnfPoint | null;
  minYuanPer100m: number | null;
  avgYuanPer100m: number | null;
  maxYuanPer100m: number | null;
}

export interface DnfHistoryPayload {
  ok: true;
  updatedAt: number | null;
  dates: string[];
  regions: DnfRegionData[];
}

export interface VpsSnapshot {
  cpuCores: number;
  loadAvg: number[];
  cpuUsagePercent: number;
  memory: { usedBytes: number; totalBytes: number; usedPercent: number };
  disk?: { usedBytes: number; totalBytes: number; usedPercent: number } | null;
  processRssBytes: number;
  processUptimeSec: number;
  systemUptimeSec: number;
  dataDir: { totalBytes: number; fileCount: number };
  platform: string;
  arch: string;
  nodeVersion: string;
}

export interface VpsHistoryPoint {
  timestamp: number;
  cpuPercent: number;
  memPercent: number;
}

export interface VpsMetricsPayload {
  ok: true;
  snapshot: VpsSnapshot;
  history: VpsHistoryPoint[];
}

export interface NonameDailyPoint {
  date: string;
  pv: number;
  uv: number;
}

export interface NonameVisit {
  time: string;
  uid?: string;
  name?: string;
  username?: string;
  platform?: string;
  ver?: string;
  tier?: string;
}

export interface NonameTrendsPayload {
  ok: true;
  fileExists: boolean;
  totalVisits: number;
  uniqueUsers: number;
  todayVisits: number;
  daily: NonameDailyPoint[];
  recentVisits: NonameVisit[];
}

export interface BillingModelRow {
  model: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  requestCount: number;
  estimatedUsd: number;
}

export interface BillingChatRow {
  chatId: number;
  chatLabel?: string;
  chatUsername?: string | null;
  avatarUrl?: string | null;
  model: string;
  totalTokens: number;
  requestCount: number;
  estimatedUsd: number;
}

export interface BillingSummaryPayload {
  ok: true;
  totals: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    requestCount: number;
    estimatedUsd: number;
  };
  models: BillingModelRow[];
  chats: BillingChatRow[];
}

export interface ReminderEntry {
  id: number;
  chatId: number;
  chatLabel?: string;
  chatUsername?: string | null;
  kind: string;
  repeat: string;
  daysOfWeek?: number[];
  daysOfMonth?: number[];
  text: string;
  repeatBadge: string;
  nextRunText: string;
}

export interface RemindersPayload {
  ok: true;
  timeZone: string;
  items: ReminderEntry[];
}

export interface TelegramWebApp {
  initData?: string;
  colorScheme?: "light" | "dark";
  ready?: () => void;
  expand?: () => void;
  setBackgroundColor?: (color: string) => void;
  setHeaderColor?: (color: string) => void;
  onEvent?: (event: string, cb: () => void) => void;
  offEvent?: (event: string, cb: () => void) => void;
  HapticFeedback?: {
    impactOccurred?: (style: "light" | "medium" | "heavy") => void;
    notificationOccurred?: (type: "success" | "error" | "warning") => void;
  };
}

declare global {
  interface Window {
    Telegram?: {
      WebApp?: TelegramWebApp;
    };
  }
}
