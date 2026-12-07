const URL_REGEX = /https?:\/\/[^\s<>()[\]{}"'，。！？；：、]+/gi;
const MAX_URLS_PER_REQUEST = 5;
const FALLBACK_FETCH_TIMEOUT_MS = 8000;
const FALLBACK_MAX_CHARS_PER_URL = 10000;

export interface ExtractedUrls {
  allUrls: string[];
  webUrls: string[];
  youtubeUrls: string[];
}

function cleanUrlTrailingPunctuation(raw: string): string {
  return raw.replace(/[.,;:!?)\]}>'"`~]+$/g, "");
}

export function isYouTubeUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
    if (host === "youtu.be") {
      return parsed.pathname.length > 1;
    }
    if (host === "youtube.com" || host === "m.youtube.com" || host === "music.youtube.com") {
      return (
        (parsed.pathname === "/watch" && parsed.searchParams.has("v")) ||
        parsed.pathname.startsWith("/shorts/") ||
        parsed.pathname.startsWith("/live/")
      );
    }
    return false;
  } catch {
    return false;
  }
}

export function isPrivateOrUnsafeHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (
    !host ||
    host === "localhost" ||
    host === "0.0.0.0" ||
    host === "::1" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".localhost")
  ) {
    return true;
  }

  // IPv4 私有/回环/链路本地网段
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }

  // IPv6 私有/本地地址
  if (host.includes(":") && (host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80"))) {
    return true;
  }

  return false;
}

export function extractUrls(...texts: Array<string | undefined>): ExtractedUrls {
  const seen = new Set<string>();
  const allUrls: string[] = [];

  for (const text of texts) {
    if (!text) continue;
    const matches = text.match(URL_REGEX) ?? [];
    for (const raw of matches) {
      const cleaned = cleanUrlTrailingPunctuation(raw);
      try {
        const parsed = new URL(cleaned);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
        if (isPrivateOrUnsafeHost(parsed.hostname)) continue;
        const normalized = parsed.toString();
        if (seen.has(normalized)) continue;
        seen.add(normalized);
        allUrls.push(normalized);
        if (allUrls.length >= MAX_URLS_PER_REQUEST) break;
      } catch {
        continue;
      }
    }
    if (allUrls.length >= MAX_URLS_PER_REQUEST) break;
  }

  const youtubeUrls = allUrls.filter((u) => isYouTubeUrl(u));
  const webUrls = allUrls.filter((u) => !isYouTubeUrl(u));

  return { allUrls, webUrls, youtubeUrls };
}

/**
 * 判断用户输入是否几乎只包含链接（没有额外提问），如果是则自动触发结构化总结提示词。
 */
export function isBareUrlText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const withoutUrls = trimmed.replace(URL_REGEX, "").replace(/[\s,，。！？!?:：;；、()\[\]<>《》【】]+/g, "");
  return withoutUrls.length === 0;
}

export function buildLinkSummaryPrompt(urls: ExtractedUrls, extraInstruction?: string): string {
  const urlList = urls.allUrls.map((u, idx) => `${idx + 1}. ${u}`).join("\n");
  const mediaHint =
    urls.youtubeUrls.length > 0 && urls.webUrls.length === 0
      ? "视频内容"
      : urls.youtubeUrls.length > 0
        ? "网页与视频内容"
        : "网页内容";

  if (extraInstruction?.trim()) {
    return `请仔细阅读以下链接中的${mediaHint}，并按要求回答：\n${extraInstruction.trim()}\n\n链接：\n${urlList}`;
  }

  return [
    `请阅读并提炼以下链接的${mediaHint}，用清晰的中文结构化总结：`,
    "1. **一句话核心结论**",
    "2. **核心要点**（3~6 条精炼列表）",
    "3. **值得关注的细节 / 数据 / 观点**（如有）",
    "",
    "链接：",
    urlList,
  ].join("\n");
}

function htmlToReadableText(html: string): string {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<\/(p|div|h[1-6]|li|br|tr|section|article)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export async function fetchFallbackWebContext(webUrls: string[]): Promise<string | null> {
  if (webUrls.length === 0) return null;
  const sections: string[] = [];

  for (const url of webUrls.slice(0, 3)) {
    try {
      const parsed = new URL(url);
      if (isPrivateOrUnsafeHost(parsed.hostname)) continue;

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), FALLBACK_FETCH_TIMEOUT_MS);
      try {
        const res = await fetch(url, {
          signal: controller.signal,
          redirect: "follow",
          headers: {
            "User-Agent": "Mozilla/5.0 (compatible; TelegramGeminiBot/1.0)",
            Accept: "text/html,text/plain,application/json;q=0.9,*/*;q=0.5",
          },
        });
        if (!res.ok) continue;

        const finalUrl = res.url || url;
        if (isPrivateOrUnsafeHost(new URL(finalUrl).hostname)) continue;

        const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
        if (!/(text\/|application\/json|application\/xml|application\/xhtml)/i.test(contentType)) {
          continue;
        }

        const rawText = await res.text();
        const readable = contentType.includes("html") ? htmlToReadableText(rawText) : rawText.trim();
        if (!readable) continue;

        sections.push(
          `[网页内容：${url}]\n${readable.slice(0, FALLBACK_MAX_CHARS_PER_URL)}`
        );
      } finally {
        clearTimeout(timer);
      }
    } catch {
      continue;
    }
  }

  return sections.length > 0 ? sections.join("\n\n---\n\n") : null;
}
