import fs from "node:fs";
import path from "node:path";
import type { StyleIntensity, StyleProfile, StyleSample } from "./types.js";

const MAX_STORED_SAMPLES = 150;
const MAX_SAMPLE_CHARS = 220;
const MIN_SAMPLE_CHARS = 2;
const MAX_EXEMPLARS = 12;
const MAX_SUMMARY_CHARS = 1200;
const URL_STRIP_REGEX = /https?:\/\/[^\s<>()[\]{}"'，。！？；：、]+/gi;

export interface StyleStoreOptions {
  dataDir: string;
  learnBatchSize?: number;
}

export interface DistilledStyleResult {
  summary: string;
  exemplars: string[];
}

/**
 * 过滤掉指令、纯链接、超长复制粘贴文段，只保留自然聊天语料。
 */
export function sanitizeStyleSample(rawText: string): string | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("/")) return null;

  const withoutUrls = trimmed.replace(URL_STRIP_REGEX, " ").replace(/\s+/g, " ").trim();
  if (withoutUrls.length < MIN_SAMPLE_CHARS || withoutUrls.length > MAX_SAMPLE_CHARS) {
    return null;
  }

  // 排除纯数字或纯符号
  if (/^[\d\s.,!?;:，。！？；：、\-_=+~`@#$%^&*()[\]{}<>/\\|'"]+$/.test(withoutUrls)) {
    return null;
  }

  return withoutUrls;
}

export function buildStyleDistillPrompt(profile: StyleProfile): string {
  const recentSamples = profile.samples.slice(-80);
  const sampleLines = recentSamples.map((s, idx) => `${idx + 1}. ${s.text}`).join("\n");

  return [
    `请根据以下真实聊天发言样本，分析目标说话人（${profile.targetLabel}）的语言习惯，并输出一个严格合法的 JSON 对象（不要输出 JSON 以外的多余说明）：`,
    '{"summary": "...", "exemplars": ["...", "..."]}',
    "",
    "字段要求：",
    "1. summary（200~350 字中文）：总结其口头禅/高频词、句长与分段节奏、标点习惯（如是否不用句号/爱用空格/波浪号）、Emoji 或颜文字偏好、吐槽/幽默方式与情绪表达特点；如有旧画像，请融合更新。",
    `2. exemplars（最多 ${MAX_EXEMPLARS} 条字符串数组）：从下方样本中挑选最有辨识度的真实原话（必须原样摘录，禁止编造，优先选短句和带典型口吻的句子）。`,
    "",
    profile.summary ? `[已有风格画像]\n${profile.summary}\n` : "",
    `[真实发言样本（共 ${recentSamples.length} 条）]\n${sampleLines}`,
  ]
    .filter(Boolean)
    .join("\n");
}

export function parseDistilledStyleResponse(
  rawResponse: string,
  fallbackSamples: StyleSample[]
): DistilledStyleResult {
  const cleaned = rawResponse
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]) as {
        summary?: unknown;
        exemplars?: unknown;
      };
      const summary =
        typeof parsed.summary === "string" && parsed.summary.trim()
          ? parsed.summary.trim().slice(0, MAX_SUMMARY_CHARS)
          : "";
      const exemplars = Array.isArray(parsed.exemplars)
        ? parsed.exemplars
            .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
            .map((item) => item.trim().slice(0, MAX_SAMPLE_CHARS))
            .slice(0, MAX_EXEMPLARS)
        : [];

      if (summary) {
        return {
          summary,
          exemplars:
            exemplars.length > 0
              ? exemplars
              : fallbackSamples.slice(-MAX_EXEMPLARS).map((s) => s.text),
        };
      }
    } catch {
      // 回落到纯文本兜底
    }
  }

  return {
    summary: cleaned.slice(0, MAX_SUMMARY_CHARS) || "自然口语化风格。",
    exemplars: fallbackSamples.slice(-MAX_EXEMPLARS).map((s) => s.text),
  };
}

export function buildStylePromptAddendum(
  profile: StyleProfile,
  intensity: StyleIntensity
): string {
  const hasLearned = Boolean(profile.summary.trim());
  const exemplars =
    profile.exemplars.length > 0
      ? profile.exemplars.slice(0, MAX_EXEMPLARS)
      : profile.samples.slice(-8).map((s) => s.text);

  if (!hasLearned && exemplars.length === 0) {
    return "";
  }

  const modeInstruction =
    intensity === "full"
      ? "请深度模仿以下说话风格画像和真实原话范例的口吻、句长节奏、标点习惯、口头禅和 Emoji 频率来回复，像这个人在聊天框里自然接话一样，不要提及或暴露你在模仿风格。"
      : "请在保持回答准确、有帮助的前提下，轻度融入以下说话风格画像和原话范例的语气、口头禅与标点节奏，做到自然亲切而不浮夸，也不要暴露你在参考风格画像。";

  const lines = ["[说话风格模仿指令]", modeInstruction];
  if (hasLearned) {
    lines.push("", "[目标说话风格画像]", profile.summary.trim());
  }
  if (exemplars.length > 0) {
    lines.push("", "[目标真实原话范例（仅学习口吻与句式，不要照抄无关内容）]");
    for (const ex of exemplars) {
      lines.push(`- ${ex}`);
    }
  }
  return lines.join("\n");
}

export class StyleStore {
  private readonly stylesDir: string;
  private readonly learnBatchSize: number;
  private readonly watchedUserIds = new Set<number>();

  constructor(options: StyleStoreOptions) {
    this.stylesDir = path.join(options.dataDir, "styles");
    this.learnBatchSize = Math.max(5, options.learnBatchSize ?? 30);
    fs.mkdirSync(this.stylesDir, { recursive: true });
    this.reloadWatchedIndex();
  }

  private getProfilePath(userId: number): string {
    const safeId = String(userId).replace(/[^0-9-]/g, "");
    return path.join(this.stylesDir, `${safeId}.json`);
  }

  private createDefaultProfile(userId: number, label?: string): StyleProfile {
    return {
      targetUserId: userId,
      targetLabel: label?.trim() || `用户 ${userId}`,
      watching: false,
      summary: "",
      exemplars: [],
      samples: [],
      newSamplesSinceLearn: 0,
      learnedAt: 0,
      updatedAt: Date.now(),
    };
  }

  private reloadWatchedIndex(): void {
    this.watchedUserIds.clear();
    if (!fs.existsSync(this.stylesDir)) return;
    for (const fileName of fs.readdirSync(this.stylesDir)) {
      if (!fileName.endsWith(".json")) continue;
      const base = fileName.slice(0, -5);
      if (!/^\d+$/.test(base)) continue;
      const userId = Number.parseInt(base, 10);
      if (!Number.isSafeInteger(userId) || userId <= 0) continue;
      const profile = this.get(userId);
      if (profile.watching) {
        this.watchedUserIds.add(userId);
      }
    }
  }

  isWatching(userId: number | undefined): boolean {
    if (!userId) return false;
    return this.watchedUserIds.has(userId);
  }

  get(userId: number): StyleProfile {
    const filePath = this.getProfilePath(userId);
    if (!fs.existsSync(filePath)) {
      return this.createDefaultProfile(userId);
    }
    try {
      const raw = fs.readFileSync(filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<StyleProfile>;
      const samples: StyleSample[] = Array.isArray(parsed.samples)
        ? parsed.samples
            .filter(
              (s): s is StyleSample =>
                Boolean(s) && typeof s.text === "string" && s.text.trim().length > 0
            )
            .map((s) => ({
              text: s.text.trim().slice(0, MAX_SAMPLE_CHARS),
              timestamp: typeof s.timestamp === "number" ? s.timestamp : Date.now(),
            }))
        : [];
      const exemplars = Array.isArray(parsed.exemplars)
        ? parsed.exemplars
            .filter((e): e is string => typeof e === "string" && e.trim().length > 0)
            .map((e) => e.trim().slice(0, MAX_SAMPLE_CHARS))
            .slice(0, MAX_EXEMPLARS)
        : [];

      return {
        targetUserId: userId,
        targetLabel:
          typeof parsed.targetLabel === "string" && parsed.targetLabel.trim()
            ? parsed.targetLabel.trim()
            : `用户 ${userId}`,
        watching: Boolean(parsed.watching),
        summary:
          typeof parsed.summary === "string"
            ? parsed.summary.trim().slice(0, MAX_SUMMARY_CHARS)
            : "",
        exemplars,
        samples: samples.slice(-MAX_STORED_SAMPLES),
        newSamplesSinceLearn: Number(parsed.newSamplesSinceLearn) || 0,
        learnedAt: typeof parsed.learnedAt === "number" ? parsed.learnedAt : 0,
        updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : Date.now(),
      };
    } catch {
      return this.createDefaultProfile(userId);
    }
  }

  save(profile: StyleProfile): void {
    profile.updatedAt = Date.now();
    profile.summary = profile.summary.trim().slice(0, MAX_SUMMARY_CHARS);
    profile.exemplars = profile.exemplars.slice(0, MAX_EXEMPLARS);
    if (profile.samples.length > MAX_STORED_SAMPLES) {
      profile.samples = profile.samples.slice(-MAX_STORED_SAMPLES);
    }

    if (profile.watching) {
      this.watchedUserIds.add(profile.targetUserId);
    } else {
      this.watchedUserIds.delete(profile.targetUserId);
    }

    const filePath = this.getProfilePath(profile.targetUserId);
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(profile, null, 2), "utf8");
    fs.renameSync(tmpPath, filePath);
  }

  setWatching(userId: number, watching: boolean, label?: string): StyleProfile {
    const profile = this.get(userId);
    profile.watching = watching;
    if (label?.trim()) {
      profile.targetLabel = label.trim();
    }
    this.save(profile);
    return profile;
  }

  recordSample(userId: number, rawText: string, label?: string): boolean {
    const cleaned = sanitizeStyleSample(rawText);
    if (!cleaned) return false;

    const profile = this.get(userId);
    if (label?.trim()) {
      profile.targetLabel = label.trim();
    }

    // 避免连续或近期重复刷同一句
    const recentDup = profile.samples.slice(-20).some((s) => s.text === cleaned);
    if (recentDup) return false;

    profile.samples.push({ text: cleaned, timestamp: Date.now() });
    profile.newSamplesSinceLearn += 1;
    this.save(profile);
    return true;
  }

  addManualSamples(userId: number, multiLineText: string, label?: string): {
    addedCount: number;
    totalSamples: number;
  } {
    const lines = multiLineText
      .split(/\r?\n/)
      .map((line) => line.replace(/^[-*•\d.)、\s]+/, "").trim())
      .filter(Boolean);

    let addedCount = 0;
    for (const line of lines) {
      if (this.recordSample(userId, line, label)) {
        addedCount += 1;
      }
    }
    const updated = this.get(userId);
    return { addedCount, totalSamples: updated.samples.length };
  }

  needsAutoDistill(userId: number): boolean {
    const profile = this.get(userId);
    if (profile.samples.length < 5) return false;
    // 首次启用且已攒够 8 条尚未提炼，或新增语料达到批次阈值
    if (!profile.summary && profile.samples.length >= 8) return true;
    return profile.newSamplesSinceLearn >= this.learnBatchSize;
  }

  applyDistilledResult(userId: number, result: DistilledStyleResult): StyleProfile {
    const profile = this.get(userId);
    profile.summary = result.summary.trim().slice(0, MAX_SUMMARY_CHARS);
    profile.exemplars = result.exemplars.slice(0, MAX_EXEMPLARS);
    profile.newSamplesSinceLearn = 0;
    profile.learnedAt = Date.now();
    this.save(profile);
    return profile;
  }

  reset(userId: number): void {
    this.watchedUserIds.delete(userId);
    const filePath = this.getProfilePath(userId);
    if (fs.existsSync(filePath)) {
      fs.rmSync(filePath, { force: true });
    }
  }
}
