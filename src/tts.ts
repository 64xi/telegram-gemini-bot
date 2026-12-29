import crypto from "node:crypto";

export type TtsLanguage = "auto" | "zh" | "en" | "ja";
export type ResolvedTtsLanguage = "zh" | "en" | "ja";

export interface TtsSynthesizeOptions {
  lang?: TtsLanguage;
  speed?: number;
  maxChars?: number;
}

export interface TtsSynthesizeResult {
  buffer: Buffer;
  durationSec: number;
  language: ResolvedTtsLanguage;
  spokenText: string;
}

export interface TtsClientLike {
  isEnabled(): boolean;
  synthesizeOgg(text: string, options?: TtsSynthesizeOptions): Promise<TtsSynthesizeResult>;
}

const DEFAULT_TTS_TIMEOUT_MS = 35_000;
const DEFAULT_MAX_SPEECH_CHARS = 320;

export function detectSpeechLanguage(text: string): ResolvedTtsLanguage {
  if (/[\u3040-\u30ff]/.test(text)) {
    return "ja";
  }
  if (/[\u4e00-\u9fff]/.test(text)) {
    return "zh";
  }
  return "en";
}

/**
 * 清理 Markdown、代码块、URL、HTML 标签与多余空白，并按句末标点优雅截断，
 * 避免 TTS 朗读符号或过长回复导致语音条过慢/过长。
 */
export function sanitizeTextForSpeech(
  rawText: string,
  maxChars: number = DEFAULT_MAX_SPEECH_CHARS
): string {
  let text = String(rawText ?? "");
  // 去掉围栏代码块，避免朗读代码
  text = text.replace(/```[\s\S]*?```/g, " ");
  // 行内代码保留文字去掉反引号
  text = text.replace(/`([^`]+)`/g, "$1");
  // Markdown 链接 [label](url) -> label
  text = text.replace(/\[([^\]]+)\]\((?:https?:\/\/|tg:\/\/)[^)]+\)/g, "$1");
  // 裸 URL
  text = text.replace(/https?:\/\/\S+/gi, " ");
  // HTML 标签
  text = text.replace(/<\/?[a-z][^>]*>/gi, " ");
  // 常见 Markdown 修饰符（标题、粗斜体、引用、列表符号）
  text = text.replace(/(^|\n)\s{0,3}(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+\.\s+)/g, "$1");
  text = text.replace(/[*_~|]/g, "");
  // 过滤 Emoji 象形符号（保留中日英文字、数字与常见标点）
  text = text.replace(/\p{Extended_Pictographic}/gu, "");
  // 合并换行与多余空白
  text = text.replace(/\r?\n+/g, "。");
  text = text.replace(/\s+/g, " ").trim();
  // 合并重复句号
  text = text.replace(/[。]{2,}/g, "。").replace(/^[。，,、；;：:\s]+/, "").trim();

  if (text.length <= maxChars) {
    return text;
  }

  const sliced = text.slice(0, maxChars);
  const boundary = Math.max(
    sliced.lastIndexOf("。"),
    sliced.lastIndexOf("！"),
    sliced.lastIndexOf("？"),
    sliced.lastIndexOf("!"),
    sliced.lastIndexOf("?"),
    sliced.lastIndexOf("."),
    sliced.lastIndexOf("；"),
    sliced.lastIndexOf("，"),
    sliced.lastIndexOf(",")
  );
  if (boundary >= Math.floor(maxChars * 0.45)) {
    return sliced.slice(0, boundary + 1).trim();
  }
  return sliced.trim();
}

/**
 * 解析 /say 命令参数：支持可选语言前缀（zh / en / ja）与语速（如 1.1x）
 * 例：
 * - "主人欢迎回来" -> { lang: "auto", speed: 1.0, text: "主人欢迎回来" }
 * - "ja おかえりなさい" -> { lang: "ja", speed: 1.0, text: "おかえりなさい" }
 * - "en 1.1x Welcome back!" -> { lang: "en", speed: 1.1, text: "Welcome back!" }
 */
export function parseSayCommandArgs(rawArgs: string): {
  lang: TtsLanguage;
  speed: number;
  text: string;
} {
  let rest = rawArgs.trim();
  let lang: TtsLanguage = "auto";
  let speed = 1.0;

  const langMatch = rest.match(/^(zh|cn|en|ja|jp)(?:\s+([\s\S]+))?$/i);
  if (langMatch && langMatch[2]?.trim()) {
    const code = langMatch[1].toLowerCase();
    if (code === "zh" || code === "cn") lang = "zh";
    else if (code === "en") lang = "en";
    else if (code === "ja" || code === "jp") lang = "ja";
    rest = langMatch[2].trim();
  }

  const speedMatch = rest.match(/^(\d(?:\.\d+)?)x(?:\s+([\s\S]+))?$/i);
  if (speedMatch && speedMatch[2]?.trim()) {
    const parsedSpeed = Number.parseFloat(speedMatch[1]);
    if (Number.isFinite(parsedSpeed) && parsedSpeed >= 0.6 && parsedSpeed <= 1.6) {
      speed = parsedSpeed;
      rest = speedMatch[2].trim();
    }
  }

  return { lang, speed, text: rest };
}

export class TtsService implements TtsClientLike {
  private readonly baseUrl: string | null;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(options: { baseUrl: string | null; timeoutMs?: number; fetchFn?: typeof fetch }) {
    const trimmed = options.baseUrl?.trim() ?? "";
    this.baseUrl = trimmed ? trimmed.replace(/\/+$/, "") : null;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TTS_TIMEOUT_MS;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  isEnabled(): boolean {
    return this.baseUrl !== null;
  }

  async synthesizeOgg(
    rawText: string,
    options?: TtsSynthesizeOptions
  ): Promise<TtsSynthesizeResult> {
    if (!this.baseUrl) {
      throw new Error("未配置 TTS_API_URL，语音合成服务未启用。");
    }

    const spokenText = sanitizeTextForSpeech(rawText, options?.maxChars ?? DEFAULT_MAX_SPEECH_CHARS);
    if (!spokenText) {
      throw new Error("没有可供朗读的有效文字内容。");
    }

    const requestedLang: TtsLanguage = options?.lang ?? "auto";
    const fallbackLang =
      requestedLang === "auto" ? detectSpeechLanguage(spokenText) : requestedLang;
    const speed =
      typeof options?.speed === "number" && Number.isFinite(options.speed)
        ? Math.max(0.6, Math.min(1.6, options.speed))
        : 1.0;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchFn(`${this.baseUrl}/synthesize`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: spokenText,
          lang: requestedLang,
          speed,
          format: "ogg",
        }),
        signal: controller.signal,
      });

      if (!res.ok) {
        let errDetail = `HTTP ${res.status}`;
        try {
          const errJson = (await res.json()) as { error?: string };
          if (errJson?.error) errDetail = errJson.error;
        } catch {
          // ignore non-JSON body
        }
        throw new Error(`TTS 合成失败：${errDetail}`);
      }

      const arrayBuf = await res.arrayBuffer();
      const buffer = Buffer.from(arrayBuf);
      if (buffer.length === 0) {
        throw new Error("TTS 服务返回了空音频。");
      }

      const durHeader = Number.parseInt(res.headers.get("x-audio-duration") ?? "", 10);
      const durationSec = Number.isFinite(durHeader) && durHeader > 0 ? durHeader : 1;
      const langHeader = (res.headers.get("x-audio-language") ?? "").toLowerCase();
      const language: ResolvedTtsLanguage =
        langHeader === "zh" || langHeader === "en" || langHeader === "ja"
          ? langHeader
          : fallbackLang;

      return { buffer, durationSec, language, spokenText };
    } finally {
      clearTimeout(timer);
    }
  }
}

const DEFAULT_VOICE_CLIP_TTL_MS = 5 * 60 * 1000;
const MAX_VOICE_CLIPS = 30;

function computeVoiceClipSig(id: string, expSec: number, botToken: string): string {
  const key = crypto.createHmac("sha256", "VoiceClipUrl").update(botToken).digest();
  return crypto
    .createHmac("sha256", key)
    .update(`${id}:${expSec}`)
    .digest("hex")
    .slice(0, 32);
}

export function verifyVoiceClipSignature(
  id: string,
  expRaw: string | null,
  sigRaw: string | null,
  botToken: string,
  nowSec: number = Math.floor(Date.now() / 1000)
): boolean {
  if (!/^[0-9a-f]{16,32}$/i.test(id)) return false;
  if (!expRaw || !sigRaw || !/^[0-9a-f]{32}$/i.test(sigRaw)) return false;
  const expSec = Number.parseInt(expRaw, 10);
  if (!Number.isSafeInteger(expSec) || expSec < nowSec) return false;
  const expected = Buffer.from(computeVoiceClipSig(id, expSec, botToken), "hex");
  const provided = Buffer.from(sigRaw.toLowerCase(), "hex");
  return expected.length === provided.length && crypto.timingSafeEqual(expected, provided);
}

/**
 * 内存级临时语音条缓存（带 HMAC 签名与短 TTL），用于 Telegram Guest Mode
 * `answerGuestQuery({ type: "voice", voice_url })` 让 Telegram 服务器拉取 OGG 音频。
 */
export class VoiceClipStore {
  private readonly items = new Map<string, { buffer: Buffer; expiresAt: number }>();
  private readonly ttlMs: number;
  private readonly maxItems: number;

  constructor(options?: { ttlMs?: number; maxItems?: number }) {
    this.ttlMs = options?.ttlMs ?? DEFAULT_VOICE_CLIP_TTL_MS;
    this.maxItems = options?.maxItems ?? MAX_VOICE_CLIPS;
  }

  private prune(nowMs: number = Date.now()): void {
    for (const [id, entry] of this.items.entries()) {
      if (entry.expiresAt <= nowMs) {
        this.items.delete(id);
      }
    }
    while (this.items.size > this.maxItems) {
      const oldestKey = this.items.keys().next().value;
      if (!oldestKey) break;
      this.items.delete(oldestKey);
    }
  }

  put(buffer: Buffer, nowMs: number = Date.now()): { id: string; expiresAt: number } {
    this.prune(nowMs);
    const id = crypto.randomBytes(12).toString("hex");
    const expiresAt = nowMs + this.ttlMs;
    this.items.set(id, { buffer, expiresAt });
    this.prune(nowMs);
    return { id, expiresAt };
  }

  get(id: string, nowMs: number = Date.now()): Buffer | null {
    const entry = this.items.get(id);
    if (!entry) return null;
    if (entry.expiresAt <= nowMs) {
      this.items.delete(id);
      return null;
    }
    return entry.buffer;
  }

  buildSignedPublicUrl(
    publicBaseUrl: string,
    id: string,
    expiresAtMs: number,
    botToken: string
  ): string {
    const cleanBase = publicBaseUrl.trim().replace(/\/+$/, "");
    const expSec = Math.ceil(expiresAtMs / 1000);
    const sig = computeVoiceClipSig(id, expSec, botToken);
    return `${cleanBase}/api/voice-clip/${id}?exp=${expSec}&sig=${sig}`;
  }
}
