import type { GroundingSource, MediaAttachment } from "./types.js";

const URL_REGEX = /https?:\/\/[^\s<>()[\]{}"'，。！？；：、]+/gi;
const MAX_URLS_PER_REQUEST = 5;
const FALLBACK_FETCH_TIMEOUT_MS = 8000;
const FALLBACK_MAX_CHARS_PER_URL = 10000;
const TWITTER_API_TIMEOUT_MS = 8000;
const TWITTER_IMAGE_TIMEOUT_MS = 6000;
const TWITTER_MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const TWITTER_MAX_IMAGES_PER_REQUEST = 3;
const TWITTER_USER_AGENT = "TelegramGeminiBot/1.0 (+https://github.com/64xi/telegram-gemini-bot)";

export interface ExtractedUrls {
  allUrls: string[];
  webUrls: string[];
  youtubeUrls: string[];
}

export interface TwitterUrlRef {
  originalUrl: string;
  screenName: string;
  tweetId: string;
  canonicalUrl: string;
}

export interface FetchedTweetQuote {
  authorName: string | null;
  screenName: string | null;
  text: string | null;
  articleTitle: string | null;
  articleBody: string | null;
  imageUrls: string[];
}

export interface FetchedTweet {
  ref: TwitterUrlRef;
  sourceApi: "fxtwitter" | "vxtwitter";
  authorName: string | null;
  screenName: string | null;
  createdAt: string | null;
  text: string | null;
  articleTitle: string | null;
  articleBody: string | null;
  communityNote: string | null;
  pollSummary: string | null;
  quote: FetchedTweetQuote | null;
  imageUrls: string[];
  imageAlts: string[];
  videoCount: number;
  videoDurationsSec: number[];
  likes: number | null;
  retweets: number | null;
  replies: number | null;
  views: number | null;
}

export interface PrefetchedTwitterResult {
  contextText: string | null;
  attachments: MediaAttachment[];
  sources: GroundingSource[];
  handledOriginalUrls: Set<string>;
}

const TWITTER_HOSTS = new Set([
  "x.com",
  "twitter.com",
  "fxtwitter.com",
  "api.fxtwitter.com",
  "vxtwitter.com",
  "api.vxtwitter.com",
  "fixupx.com",
  "fixvx.com",
]);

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

export function parseTwitterStatusUrl(rawUrl: string): TwitterUrlRef | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    const host = parsed.hostname.toLowerCase().replace(/^(?:www\.|mobile\.|m\.)/, "");
    if (!TWITTER_HOSTS.has(host)) return null;

    // 匹配 /<screen_name>/status(es)/<tweet_id>... 或 /i/web/status/<tweet_id>
    const match = parsed.pathname.match(
      /^\/(?:i\/web|([a-zA-Z0-9_]{1,30}))\/status(?:es)?\/(\d{5,25})(?:\/|$)/i
    );
    if (!match) return null;

    const screenName = (match[1] || "i").trim();
    const tweetId = match[2];
    const canonicalUrl = `https://x.com/${screenName}/status/${tweetId}`;
    return {
      originalUrl: rawUrl,
      screenName,
      tweetId,
      canonicalUrl,
    };
  } catch {
    return null;
  }
}

export function isTwitterStatusUrl(url: string): boolean {
  return parseTwitterStatusUrl(url) !== null;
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

function asNonEmptyString(val: unknown): string | null {
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  return trimmed ? trimmed : null;
}

function asFiniteNumber(val: unknown): number | null {
  return typeof val === "number" && Number.isFinite(val) ? val : null;
}

function extractFxArticle(rawArticle: unknown): { title: string | null; body: string | null } {
  if (!rawArticle || typeof rawArticle !== "object") {
    return { title: null, body: null };
  }
  const article = rawArticle as Record<string, unknown>;
  const title = asNonEmptyString(article.title);
  const contentObj = article.content as Record<string, unknown> | undefined;
  const blocks = Array.isArray(contentObj?.blocks) ? contentObj.blocks : [];
  const blockTexts = blocks
    .map((b) => (b && typeof b === "object" ? asNonEmptyString((b as Record<string, unknown>).text) : null))
    .filter((t): t is string => Boolean(t));

  const body =
    blockTexts.length > 0
      ? blockTexts.join("\n").slice(0, FALLBACK_MAX_CHARS_PER_URL)
      : asNonEmptyString(article.preview_text);
  return { title, body };
}

function extractFxPhotos(rawMedia: unknown): { urls: string[]; alts: string[]; videoCount: number; videoDurations: number[]; videoThumbs: string[] } {
  const urls: string[] = [];
  const alts: string[] = [];
  const videoDurations: number[] = [];
  const videoThumbs: string[] = [];
  let videoCount = 0;

  if (!rawMedia || typeof rawMedia !== "object") {
    return { urls, alts, videoCount, videoDurations, videoThumbs };
  }
  const media = rawMedia as Record<string, unknown>;
  const photos = Array.isArray(media.photos) ? media.photos : [];
  for (const photo of photos) {
    if (!photo || typeof photo !== "object") continue;
    const p = photo as Record<string, unknown>;
    const url = asNonEmptyString(p.url);
    if (url) {
      urls.push(url);
      const alt = asNonEmptyString(p.altText);
      if (alt) alts.push(alt);
    }
  }

  const videos = Array.isArray(media.videos) ? media.videos : [];
  for (const video of videos) {
    if (!video || typeof video !== "object") continue;
    const v = video as Record<string, unknown>;
    videoCount += 1;
    const dur = asFiniteNumber(v.duration);
    if (dur !== null && dur > 0) videoDurations.push(Math.round(dur));
    const thumb = asNonEmptyString(v.thumbnail_url);
    if (thumb) videoThumbs.push(thumb);
  }

  return { urls, alts, videoCount, videoDurations, videoThumbs };
}

export function parseFxTwitterPayload(payload: unknown, ref: TwitterUrlRef): FetchedTweet | null {
  if (!payload || typeof payload !== "object") return null;
  const root = payload as Record<string, unknown>;
  const tweet = (root.tweet ?? null) as Record<string, unknown> | null;
  if (!tweet || typeof tweet !== "object") return null;

  const author = (tweet.author ?? {}) as Record<string, unknown>;
  const rawTextObj = (tweet.raw_text ?? {}) as Record<string, unknown>;
  const text = asNonEmptyString(tweet.text) ?? asNonEmptyString(rawTextObj.text);
  const article = extractFxArticle(tweet.article);
  const mediaInfo = extractFxPhotos(tweet.media);

  let quote: FetchedTweetQuote | null = null;
  if (tweet.quote && typeof tweet.quote === "object") {
    const q = tweet.quote as Record<string, unknown>;
    const qAuthor = (q.author ?? {}) as Record<string, unknown>;
    const qRawText = (q.raw_text ?? {}) as Record<string, unknown>;
    const qArticle = extractFxArticle(q.article);
    const qMedia = extractFxPhotos(q.media);
    quote = {
      authorName: asNonEmptyString(qAuthor.name),
      screenName: asNonEmptyString(qAuthor.screen_name),
      text: asNonEmptyString(q.text) ?? asNonEmptyString(qRawText.text),
      articleTitle: qArticle.title,
      articleBody: qArticle.body,
      imageUrls: qMedia.urls,
    };
  }

  let pollSummary: string | null = null;
  if (tweet.poll && typeof tweet.poll === "object") {
    const poll = tweet.poll as Record<string, unknown>;
    const choices = Array.isArray(poll.choices) ? poll.choices : [];
    const lines = choices
      .map((c) => {
        if (!c || typeof c !== "object") return null;
        const item = c as Record<string, unknown>;
        const label = asNonEmptyString(item.label);
        if (!label) return null;
        const pct = asFiniteNumber(item.percentage);
        return pct !== null ? `${label} (${pct}%)` : label;
      })
      .filter((s): s is string => Boolean(s));
    if (lines.length > 0) {
      pollSummary = lines.join(" / ");
    }
  }

  const communityNoteObj = tweet.community_note as Record<string, unknown> | undefined;
  const communityNote = asNonEmptyString(communityNoteObj?.text);

  const imageUrls =
    mediaInfo.urls.length > 0
      ? mediaInfo.urls
      : quote && quote.imageUrls.length > 0
        ? quote.imageUrls
        : mediaInfo.videoThumbs;

  if (!text && !article.title && !article.body && !quote && imageUrls.length === 0 && mediaInfo.videoCount === 0) {
    return null;
  }

  const screenName = asNonEmptyString(author.screen_name) ?? (ref.screenName !== "i" ? ref.screenName : null);
  const canonicalUrl = screenName
    ? `https://x.com/${screenName}/status/${ref.tweetId}`
    : ref.canonicalUrl;

  return {
    ref: { ...ref, canonicalUrl },
    sourceApi: "fxtwitter",
    authorName: asNonEmptyString(author.name),
    screenName,
    createdAt: asNonEmptyString(tweet.created_at),
    text,
    articleTitle: article.title,
    articleBody: article.body,
    communityNote,
    pollSummary,
    quote,
    imageUrls,
    imageAlts: mediaInfo.alts,
    videoCount: mediaInfo.videoCount,
    videoDurationsSec: mediaInfo.videoDurations,
    likes: asFiniteNumber(tweet.likes),
    retweets: asFiniteNumber(tweet.retweets),
    replies: asFiniteNumber(tweet.replies),
    views: asFiniteNumber(tweet.views),
  };
}

export function parseVxTwitterPayload(payload: unknown, ref: TwitterUrlRef): FetchedTweet | null {
  if (!payload || typeof payload !== "object") return null;
  const root = payload as Record<string, unknown>;
  const text = asNonEmptyString(root.text);
  const authorName = asNonEmptyString(root.user_name);
  const screenName = asNonEmptyString(root.user_screen_name) ?? (ref.screenName !== "i" ? ref.screenName : null);

  const imageUrls: string[] = [];
  const imageAlts: string[] = [];
  const videoDurationsSec: number[] = [];
  const videoThumbs: string[] = [];
  let videoCount = 0;

  const mediaExtended = Array.isArray(root.media_extended) ? root.media_extended : [];
  for (const item of mediaExtended) {
    if (!item || typeof item !== "object") continue;
    const m = item as Record<string, unknown>;
    const type = asNonEmptyString(m.type)?.toLowerCase();
    const url = asNonEmptyString(m.url);
    if (type === "image" && url) {
      imageUrls.push(url);
      const alt = asNonEmptyString(m.altText);
      if (alt) imageAlts.push(alt);
    } else if (type === "video" || type === "gif") {
      videoCount += 1;
      const durMs = asFiniteNumber(m.duration_millis);
      if (durMs !== null && durMs > 0) videoDurationsSec.push(Math.round(durMs / 1000));
      const thumb = asNonEmptyString(m.thumbnail_url);
      if (thumb) videoThumbs.push(thumb);
    }
  }

  let quote: FetchedTweetQuote | null = null;
  if (root.qrt && typeof root.qrt === "object") {
    const q = root.qrt as Record<string, unknown>;
    quote = {
      authorName: asNonEmptyString(q.user_name),
      screenName: asNonEmptyString(q.user_screen_name),
      text: asNonEmptyString(q.text),
      articleTitle: null,
      articleBody: null,
      imageUrls: [],
    };
  }

  const finalImageUrls = imageUrls.length > 0 ? imageUrls : videoThumbs;
  if (!text && !quote && finalImageUrls.length === 0 && videoCount === 0) {
    return null;
  }

  const canonicalUrl = screenName
    ? `https://x.com/${screenName}/status/${ref.tweetId}`
    : ref.canonicalUrl;

  return {
    ref: { ...ref, canonicalUrl },
    sourceApi: "vxtwitter",
    authorName,
    screenName,
    createdAt: asNonEmptyString(root.date),
    text,
    articleTitle: null,
    articleBody: null,
    communityNote: null,
    pollSummary: null,
    quote,
    imageUrls: finalImageUrls,
    imageAlts,
    videoCount,
    videoDurationsSec,
    likes: asFiniteNumber(root.likes),
    retweets: asFiniteNumber(root.retweets),
    replies: asFiniteNumber(root.replies),
    views: null,
  };
}

export function formatFetchedTweetContext(tweet: FetchedTweet): string {
  const authorDisplay =
    tweet.authorName && tweet.screenName
      ? `${tweet.authorName} (@${tweet.screenName})`
      : tweet.screenName
        ? `@${tweet.screenName}`
        : tweet.authorName || "未知作者";

  const lines: string[] = [
    `[X/Twitter 推文内容：${tweet.ref.canonicalUrl}]`,
    `作者：${authorDisplay}${tweet.createdAt ? ` | 发布时间：${tweet.createdAt}` : ""}`,
  ];

  const statsParts: string[] = [];
  if (tweet.views !== null) statsParts.push(`浏览 ${tweet.views}`);
  if (tweet.likes !== null) statsParts.push(`点赞 ${tweet.likes}`);
  if (tweet.retweets !== null) statsParts.push(`转发 ${tweet.retweets}`);
  if (tweet.replies !== null) statsParts.push(`评论 ${tweet.replies}`);
  if (statsParts.length > 0) {
    lines.push(`互动数据：${statsParts.join(" · ")}`);
  }

  if (tweet.text) {
    lines.push("", "推文正文：", tweet.text);
  }

  if (tweet.articleTitle || tweet.articleBody) {
    lines.push("", "X 长文章（Article）：");
    if (tweet.articleTitle) lines.push(`标题：${tweet.articleTitle}`);
    if (tweet.articleBody) lines.push(tweet.articleBody);
  }

  if (tweet.pollSummary) {
    lines.push("", `投票选项：${tweet.pollSummary}`);
  }

  if (tweet.communityNote) {
    lines.push("", `社区附注（Community Note）：${tweet.communityNote}`);
  }

  if (tweet.imageAlts.length > 0) {
    lines.push("", `配图说明（Alt）：${tweet.imageAlts.join(" | ")}`);
  }

  if (tweet.videoCount > 0) {
    const durNote =
      tweet.videoDurationsSec.length > 0
        ? `（时长约 ${tweet.videoDurationsSec.map((s) => `${s}s`).join(", ")}）`
        : "";
    lines.push(`附带媒体：${tweet.videoCount} 个视频${durNote}`);
  } else if (tweet.imageUrls.length > 0) {
    lines.push(`附带媒体：${tweet.imageUrls.length} 张图片`);
  }

  if (tweet.quote) {
    const qAuthor =
      tweet.quote.authorName && tweet.quote.screenName
        ? `${tweet.quote.authorName} (@${tweet.quote.screenName})`
        : tweet.quote.screenName
          ? `@${tweet.quote.screenName}`
          : tweet.quote.authorName || "未知作者";
    lines.push("", `[引用的推文（来自 ${qAuthor}）]`);
    if (tweet.quote.text) lines.push(tweet.quote.text);
    if (tweet.quote.articleTitle) lines.push(`长文标题：${tweet.quote.articleTitle}`);
    if (tweet.quote.articleBody) lines.push(tweet.quote.articleBody);
  }

  return lines.join("\n").slice(0, FALLBACK_MAX_CHARS_PER_URL);
}

async function fetchJsonWithTimeout(
  url: string,
  timeoutMs: number,
  fetchFn: typeof fetch
): Promise<unknown | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, {
      signal: controller.signal,
      redirect: "follow",
      headers: {
        "User-Agent": TWITTER_USER_AGENT,
        Accept: "application/json",
      },
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function downloadSafeImage(
  imageUrl: string,
  fetchFn: typeof fetch
): Promise<MediaAttachment | null> {
  try {
    const parsed = new URL(imageUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (isPrivateOrUnsafeHost(parsed.hostname)) return null;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TWITTER_IMAGE_TIMEOUT_MS);
    try {
      const res = await fetchFn(imageUrl, {
        signal: controller.signal,
        redirect: "follow",
        headers: {
          "User-Agent": TWITTER_USER_AGENT,
          Accept: "image/*",
        },
      });
      if (!res.ok) return null;
      const finalUrl = res.url || imageUrl;
      if (isPrivateOrUnsafeHost(new URL(finalUrl).hostname)) return null;

      const contentType = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
      if (!contentType.startsWith("image/")) return null;

      const contentLen = Number.parseInt(res.headers.get("content-length") ?? "", 10);
      if (Number.isFinite(contentLen) && contentLen > TWITTER_MAX_IMAGE_BYTES) return null;

      const arrayBuf = await res.arrayBuffer();
      if (arrayBuf.byteLength === 0 || arrayBuf.byteLength > TWITTER_MAX_IMAGE_BYTES) return null;

      return {
        data: Buffer.from(arrayBuf),
        mimeType: contentType,
        label: "[推文配图]",
      };
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return null;
  }
}

export async function fetchTwitterStatus(
  ref: TwitterUrlRef,
  options?: { fetchFn?: typeof fetch }
): Promise<FetchedTweet | null> {
  const fetchFn = options?.fetchFn ?? fetch;

  const fxUrl = `https://api.fxtwitter.com/${encodeURIComponent(ref.screenName)}/status/${ref.tweetId}`;
  const fxJson = await fetchJsonWithTimeout(fxUrl, TWITTER_API_TIMEOUT_MS, fetchFn);
  const fromFx = parseFxTwitterPayload(fxJson, ref);
  if (fromFx) return fromFx;

  const vxUrl = `https://api.vxtwitter.com/${encodeURIComponent(ref.screenName)}/status/${ref.tweetId}`;
  const vxJson = await fetchJsonWithTimeout(vxUrl, TWITTER_API_TIMEOUT_MS, fetchFn);
  return parseVxTwitterPayload(vxJson, ref);
}

export async function prefetchTwitterUrls(
  urls: string[],
  options?: { fetchFn?: typeof fetch; downloadImages?: boolean }
): Promise<PrefetchedTwitterResult> {
  const fetchFn = options?.fetchFn ?? fetch;
  const downloadImages = options?.downloadImages ?? true;

  const refsByTweetId = new Map<string, { ref: TwitterUrlRef; originalUrls: string[] }>();
  for (const url of urls) {
    const ref = parseTwitterStatusUrl(url);
    if (!ref) continue;
    const existing = refsByTweetId.get(ref.tweetId);
    if (existing) {
      existing.originalUrls.push(url);
    } else if (refsByTweetId.size < 3) {
      refsByTweetId.set(ref.tweetId, { ref, originalUrls: [url] });
    }
  }

  if (refsByTweetId.size === 0) {
    return {
      contextText: null,
      attachments: [],
      sources: [],
      handledOriginalUrls: new Set(),
    };
  }

  const sections: string[] = [];
  const attachments: MediaAttachment[] = [];
  const sources: GroundingSource[] = [];
  const handledOriginalUrls = new Set<string>();

  for (const { ref, originalUrls } of refsByTweetId.values()) {
    const tweet = await fetchTwitterStatus(ref, { fetchFn });
    if (!tweet) continue;

    for (const orig of originalUrls) {
      handledOriginalUrls.add(orig);
    }

    sections.push(formatFetchedTweetContext(tweet));
    const titleAuthor = tweet.screenName ? `@${tweet.screenName}` : tweet.authorName || "X";
    sources.push({
      uri: tweet.ref.canonicalUrl,
      title: tweet.articleTitle ? `${titleAuthor}: ${tweet.articleTitle}` : `X (${titleAuthor})`,
    });

    if (downloadImages && attachments.length < TWITTER_MAX_IMAGES_PER_REQUEST) {
      const remainingSlots = TWITTER_MAX_IMAGES_PER_REQUEST - attachments.length;
      for (const imgUrl of tweet.imageUrls.slice(0, remainingSlots)) {
        const img = await downloadSafeImage(imgUrl, fetchFn);
        if (img) {
          attachments.push(img);
        }
      }
    }
  }

  return {
    contextText: sections.length > 0 ? sections.join("\n\n---\n\n") : null,
    attachments,
    sources,
    handledOriginalUrls,
  };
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
      const twitterRef = parseTwitterStatusUrl(url);
      if (twitterRef) {
        const tweet = await fetchTwitterStatus(twitterRef);
        if (tweet) {
          sections.push(formatFetchedTweetContext(tweet));
          continue;
        }
      }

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
