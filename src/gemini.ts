import {
  GoogleGenAI,
  ThinkingLevel,
  type Content,
  type Part,
  type ThinkingConfig,
  type Tool,
} from "@google/genai";
import type {
  GeminiReplyResult,
  GroundingSource,
  HistoryMessage,
  MediaAttachment,
  ThinkingLevelSetting,
} from "./types.js";
import { extractUrls, fetchFallbackWebContext, prefetchSupportedWebUrls } from "./urls.js";

export const NON_ADMIN_MAX_MODEL = "gemini-helium";

export function isModelAllowedForNonAdmin(model: string): boolean {
  const normalized = model.trim().toLowerCase();
  if (!normalized) return false;
  // 明确排除 Pro / Neon / Argon / Carbon / Ultra 等高阶模型
  if (/(?:^|[-_.])(pro|neon|argon|carbon|ultra)(?:$|[-_.])/.test(normalized)) {
    return false;
  }
  // 仅允许 Helium（氦）、Hydrogen（氢）及各类 Flash / Flash-Lite 模型
  if (/^gemini-(?:4-)?helium(?:[-._].*)?$/.test(normalized)) return true;
  if (/^gemini-4-hydrogen(?:[-._].*)?$/.test(normalized)) return true;
  if (/^gemini-[a-z0-9._-]*flash(?:[-._a-z0-9]*)?$/.test(normalized)) return true;
  return false;
}

export function resolveModelForRole(model: string, isAdmin: boolean): string {
  if (isAdmin) return model;
  return isModelAllowedForNonAdmin(model) ? model : NON_ADMIN_MAX_MODEL;
}

export const FALLBACK_MODELS = [
  "gemini-helium",
  "gemini-4-hydrogen",
  "gemini-4-argon",
  "gemini-4-neon",
  "gemini-4-carbon",
  "gemini-flash-latest",
  "gemini-3.8-flash",
  "gemini-2.5-flash",
  "gemini-2.5-pro",
];

export const VERTEX_EXPRESS_MODELS = [
  "gemini-helium",
  "gemini-2.5-flash",
  "gemini-2.5-flash-lite",
  "gemini-2.5-pro",
  "gemini-3-flash-preview",
  "gemini-3.1-pro-preview",
];

export interface StreamReplyInput {
  model: string;
  history: HistoryMessage[];
  userText: string;
  attachment?: MediaAttachment;
  youtubeUrls?: string[];
  webUrls?: string[];
  urlContextEnabled?: boolean;
  systemPrompt: string;
  searchEnabled: boolean;
  thinkingLevel?: ThinkingLevelSetting;
  onTextDelta?: (accumulatedText: string) => void | Promise<void>;
}

export function buildThinkingConfig(
  model: string,
  level?: ThinkingLevelSetting
): ThinkingConfig | undefined {
  if (!level || level === "default") {
    return undefined;
  }

  const normalized = model.trim().toLowerCase();

  // Gemini 3 / 4 系列及 Gemini Helium 使用官方 thinkingLevel 参数
  if (/^gemini-(?:[34](?:\b|[.-])|helium\b)/.test(normalized)) {
    const isCarbon = normalized.startsWith("gemini-4-carbon");
    const supportsMinimal =
      /^gemini-(?:4-)?helium\b/.test(normalized) || /^gemini-3(?:\b|[.-])/.test(normalized);
    const mappedLevel: ThinkingLevel =
      level === "minimal"
        ? supportsMinimal
          ? ThinkingLevel.MINIMAL
          : ThinkingLevel.LOW
        : level === "low"
          ? ThinkingLevel.LOW
          : level === "medium"
            ? ThinkingLevel.MEDIUM
            : level === "high"
              ? ThinkingLevel.HIGH
              : isCarbon
                ? ThinkingLevel.HIGH
                : ThinkingLevel.XHIGH;

    return { thinkingLevel: mappedLevel };
  }

  // Gemini 2.5 系列使用 thinkingBudget（Token 预算）
  if (normalized.startsWith("gemini-2.5")) {
    const budgetMap: Record<Exclude<ThinkingLevelSetting, "default">, number> = {
      minimal: 512,
      low: 1024,
      medium: 4096,
      high: 12288,
      xhigh: 24576,
    };
    return { thinkingBudget: budgetMap[level] };
  }

  return undefined;
}

export interface GeminiClientLike {
  streamReply(input: StreamReplyInput): Promise<GeminiReplyResult>;
  listAvailableModels(): Promise<string[]>;
}

export class GeminiService implements GeminiClientLike {
  private readonly ai: GoogleGenAI;
  private readonly useVertexAi: boolean;
  private readonly bilibiliSessdata: string | null;
  private readonly bilibiliCookiesPath: string | null;

  constructor(
    apiKey: string,
    useVertexAi: boolean = false,
    options?: { bilibiliSessdata?: string | null; bilibiliCookiesPath?: string | null }
  ) {
    this.useVertexAi = useVertexAi;
    this.bilibiliSessdata = options?.bilibiliSessdata?.trim() || null;
    this.bilibiliCookiesPath = options?.bilibiliCookiesPath?.trim() || null;
    this.ai = useVertexAi
      ? new GoogleGenAI({ vertexai: true, apiKey })
      : new GoogleGenAI({ apiKey });
  }

  async streamReply(input: StreamReplyInput): Promise<GeminiReplyResult> {
    const contents: Content[] = input.history.map((item) => ({
      role: item.role,
      parts: [{ text: item.text }],
    }));

    const candidateWebUrls =
      input.webUrls ?? (input.urlContextEnabled ? extractUrls(input.userText).webUrls : []);
    const webPrefetch =
      candidateWebUrls.length > 0
        ? await prefetchSupportedWebUrls(candidateWebUrls, {
            bilibiliSessdata: this.bilibiliSessdata,
            bilibiliCookiesPath: this.bilibiliCookiesPath,
          })
        : {
            contextText: null,
            attachments: [],
            sources: [],
            handledOriginalUrls: new Set<string>(),
          };

    const currentParts: Part[] = [];
    if (input.attachment) {
      currentParts.push({
        inlineData: {
          mimeType: input.attachment.mimeType,
          data: input.attachment.data.toString("base64"),
        },
      });
    }
    for (const prefetchedImage of webPrefetch.attachments) {
      currentParts.push({
        inlineData: {
          mimeType: prefetchedImage.mimeType,
          data: prefetchedImage.data.toString("base64"),
        },
      });
    }
    for (const ytUrl of input.youtubeUrls ?? []) {
      currentParts.push({
        fileData: {
          fileUri: ytUrl,
          mimeType: "video/mp4",
        },
      });
    }
    const effectiveUserText = webPrefetch.contextText
      ? `${input.userText}\n\n以下是服务端已直接抓取到的页面/推文/视频内容（请直接基于以下内容回答，不要再说链接无法访问；若明确提示触发验证则如实转告用户）：\n${webPrefetch.contextText}`
      : input.userText;
    currentParts.push({ text: effectiveUserText });
    contents.push({ role: "user", parts: currentParts });

    const maxAttempts = 3;
    let accumulated = "";
    let inputTokens = 0;
    let outputTokens = 0;
    const sourcesMap = new Map<string, GroundingSource>();
    for (const src of webPrefetch.sources) {
      sourcesMap.set(src.uri, src);
    }

    const remainingWebUrls = candidateWebUrls.filter(
      (u) => !webPrefetch.handledOriginalUrls.has(u)
    );
    const thinkingConfig = buildThinkingConfig(input.model, input.thinkingLevel);
    let useUrlContextTool =
      Boolean(input.urlContextEnabled) &&
      (webPrefetch.handledOriginalUrls.size === 0 || remainingWebUrls.length > 0);
    let usedFallbackWebFetch = false;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const tools: Tool[] = [];
      if (input.searchEnabled) {
        tools.push({ googleSearch: {} });
      }
      if (useUrlContextTool) {
        tools.push({ urlContext: {} });
      }

      try {
        const stream = await this.ai.models.generateContentStream({
          model: input.model,
          contents,
          config: {
            systemInstruction: input.systemPrompt,
            tools: tools.length > 0 ? tools : undefined,
            thinkingConfig,
          },
        });

        for await (const chunk of stream) {
          if (chunk.text) {
            accumulated += chunk.text;
            if (input.onTextDelta) {
              await input.onTextDelta(accumulated);
            }
          }

          if (chunk.usageMetadata) {
            if (typeof chunk.usageMetadata.promptTokenCount === "number") {
              inputTokens = chunk.usageMetadata.promptTokenCount;
            }
            const candidatesTokens =
              typeof chunk.usageMetadata.candidatesTokenCount === "number"
                ? chunk.usageMetadata.candidatesTokenCount
                : 0;
            const thoughtsTokens =
              typeof chunk.usageMetadata.thoughtsTokenCount === "number"
                ? chunk.usageMetadata.thoughtsTokenCount
                : 0;
            if (candidatesTokens > 0 || thoughtsTokens > 0) {
              outputTokens = candidatesTokens + thoughtsTokens;
            }
          }

          const candidates = chunk.candidates ?? [];
          for (const candidate of candidates) {
            const groundingChunks = candidate.groundingMetadata?.groundingChunks ?? [];
            for (const item of groundingChunks) {
              const uri = item.web?.uri;
              if (!uri || sourcesMap.has(uri)) continue;
              sourcesMap.set(uri, {
                uri,
                title: item.web?.title?.trim() || uri,
              });
            }

            const urlMetadataList = candidate.urlContextMetadata?.urlMetadata ?? [];
            for (const meta of urlMetadataList) {
              const uri = meta.retrievedUrl;
              if (!uri || sourcesMap.has(uri)) continue;
              sourcesMap.set(uri, {
                uri,
                title: uri,
              });
            }
          }
        }
        break;
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        const isUrlContextUnsupported =
          useUrlContextTool &&
          !usedFallbackWebFetch &&
          accumulated.length === 0 &&
          /url_context|urlContext|Tool use with|INVALID_ARGUMENT/i.test(msg);

        if (isUrlContextUnsupported) {
          useUrlContextTool = false;
          usedFallbackWebFetch = true;
          const fallbackTargets =
            remainingWebUrls.length > 0 ? remainingWebUrls : extractUrls(input.userText).webUrls;
          const fallbackContent = await fetchFallbackWebContext(fallbackTargets);
          if (fallbackContent) {
            const lastContent = contents[contents.length - 1];
            const lastTextPart = lastContent?.parts?.[lastContent.parts.length - 1];
            if (lastTextPart && "text" in lastTextPart && typeof lastTextPart.text === "string") {
              lastTextPart.text = `${lastTextPart.text}\n\n以下是抓取到的网页正文供参考：\n${fallbackContent}`;
            }
          }
          continue;
        }

        const isTransient503 = /503|UNAVAILABLE|Service Unavailable|high demand/i.test(msg);
        if (isTransient503 && accumulated.length === 0 && attempt < maxAttempts) {
          await new Promise((resolve) => setTimeout(resolve, attempt * 1500));
          continue;
        }
        throw error;
      }
    }

    const finalText = accumulated.trim() || "（模型未返回文本内容，可能触发了安全过滤或响应为空）";

    return {
      text: finalText,
      sources: Array.from(sourcesMap.values()),
      inputTokens,
      outputTokens,
    };
  }

  async listAvailableModels(): Promise<string[]> {
    if (this.useVertexAi) {
      return VERTEX_EXPRESS_MODELS;
    }

    try {
      const pager = await this.ai.models.list();
      const models: string[] = [];

      for await (const model of pager) {
        const rawName = model.name ?? "";
        const id = rawName.replace(/^models\//, "");
        if (!id.startsWith("gemini-")) continue;
        // 排除非对话/专用模型（embedding / imagen / veo / tts / robotics 等）
        if (/(embedding|imagen|veo|tts|audio|live|aqa|bisociat|robotics|computer-use)/i.test(id)) {
          continue;
        }
        const actions = model.supportedActions ?? [];
        if (actions.length > 0 && !actions.includes("generateContent")) {
          continue;
        }
        models.push(id);
      }

      if (models.length === 0) {
        return FALLBACK_MODELS;
      }

      // 将常用模型排在前面，其余按字母倒序（新版本号通常靠前）
      const priority = [
        "gemini-helium",
        "gemini-4-hydrogen",
        "gemini-4-argon",
        "gemini-4-neon",
        "gemini-4-carbon",
        "gemini-flash-latest",
        "gemini-pro-latest",
        "gemini-3.8-flash",
        "gemini-3.7-flash",
        "gemini-3.5-flash-lite",
        "gemini-3.1-pro-preview",
        "gemini-2.5-flash",
        "gemini-2.5-pro",
      ];

      const unique = Array.from(new Set(models));
      unique.sort((a, b) => {
        const pa = priority.indexOf(a);
        const pb = priority.indexOf(b);
        if (pa !== -1 && pb !== -1) return pa - pb;
        if (pa !== -1) return -1;
        if (pb !== -1) return 1;
        return b.localeCompare(a);
      });

      return unique.slice(0, 12);
    } catch {
      return FALLBACK_MODELS;
    }
  }
}

export function formatGeminiError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);

  if (/402|prepayment credits are depleted/i.test(message)) {
    return "💳 AI Studio 预付费余额为 $0（402），请先在 AI Studio 结算页激活余额，或切换免费层/Vertex AI 密钥。";
  }
  if (/503|UNAVAILABLE|Service Unavailable|high demand/i.test(message)) {
    return "🚦 Google 官方当前模型负载过高（503，已自动重试），请稍等几秒再发，或用 /model 暂时切到其他模型。";
  }
  if (/API_KEY_INVALID|API key not valid|API_KEY_SERVICE_BLOCKED|401|403/i.test(message)) {
    return `❌ Gemini API Key 无效或无权限，请检查 .env 中的 GEMINI_API_KEY。\n详情：${message.slice(0, 220)}`;
  }
  if (/429|RESOURCE_EXHAUSTED|quota/i.test(message)) {
    return "⏳ 触发 Gemini API 频率或配额限制（429），请稍等几秒重试，或用 /model 切换到 Helium / Flash / Hydrogen 模型。";
  }
  if (/404|NOT_FOUND|not found/i.test(message)) {
    return `❌ 当前模型不可用或名称有误，请发送 /model 切换为可用模型。\n详情：${message.slice(0, 260)}`;
  }
  if (/User location is not supported|FAILED_PRECONDITION/i.test(message)) {
    return "🌍 当前 VPS 所在地区不支持直接访问 Gemini API（请更换欧美/日新地区 VPS 或配置代理）。";
  }
  if (/Unsupported MIME type|INVALID_ARGUMENT/i.test(message)) {
    return `⚠️ Gemini 不支持该文件格式或请求参数异常：\n${message.slice(0, 300)}`;
  }

  return `❌ 调用 Gemini API 失败：\n${message.slice(0, 400)}`;
}
