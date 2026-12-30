import fs from "node:fs";
import type { GroundingSource, MediaAttachment } from "./types.js";

const URL_REGEX = /https?:\/\/[^\s<>()[\]{}"'，。！？；：、]+/gi;
const MAX_URLS_PER_REQUEST = 5;
const FALLBACK_FETCH_TIMEOUT_MS = 8000;
const FALLBACK_MAX_CHARS_PER_URL = 10000;
const TWITTER_API_TIMEOUT_MS = 8000;
const TWITTER_IMAGE_TIMEOUT_MS = 6000;
const TWITTER_MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const TWITTER_MAX_IMAGES_PER_REQUEST = 3;
const WECHAT_MAX_IMAGES_FOR_SHORT_POST = 2;
const TWITTER_USER_AGENT = "TelegramGeminiBot/1.0 (+https://github.com/64xi/telegram-gemini-bot)";
const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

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

export interface WechatArticleResult {
  url: string;
  blockedByVerify: boolean;
  title: string | null;
  accountName: string | null;
  publishTime: string | null;
  content: string | null;
  rawContentHtml: string | null;
  imageUrls: string[];
}

export interface BilibiliUrlRef {
  originalUrl: string;
  bvid?: string;
  aid?: string;
  isShortUrl?: boolean;
}

export interface BilibiliCommentItem {
  author: string;
  likes: number;
  text: string;
}

export interface BilibiliVideoResult {
  canonicalUrl: string;
  bvid: string | null;
  aid: string | null;
  title: string;
  ownerName: string | null;
  category: string | null;
  durationSec: number | null;
  pubDateText: string | null;
  desc: string | null;
  pages: string[];
  stats: {
    view: number | null;
    like: number | null;
    coin: number | null;
    favorite: number | null;
    reply: number | null;
    danmaku: number | null;
  };
  hotComments: BilibiliCommentItem[];
  subtitleText: string | null;
}

export type PrefetchedWebResult = PrefetchedTwitterResult;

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

export function isWechatArticleUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    if (host !== "mp.weixin.qq.com") return false;
    return parsed.pathname === "/s" || parsed.pathname.startsWith("/s/");
  } catch {
    return false;
  }
}

export function parseBilibiliVideoUrl(rawUrl: string): BilibiliUrlRef | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    const host = parsed.hostname.toLowerCase().replace(/^(?:www\.|m\.)/, "");

    if (host === "b23.tv" && parsed.pathname.length > 1) {
      return { originalUrl: rawUrl, isShortUrl: true };
    }
    if (host !== "bilibili.com") return null;

    const bvMatch = parsed.pathname.match(/\/video\/(BV[0-9A-Za-z]{10})/i);
    if (bvMatch) {
      return { originalUrl: rawUrl, bvid: `BV${bvMatch[1].slice(2)}` };
    }
    const avMatch = parsed.pathname.match(/\/video\/av(\d+)/i);
    if (avMatch) {
      return { originalUrl: rawUrl, aid: avMatch[1] };
    }
    return null;
  } catch {
    return null;
  }
}

export function isBilibiliVideoUrl(rawUrl: string): boolean {
  return parseBilibiliVideoUrl(rawUrl) !== null;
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
  fetchFn: typeof fetch,
  extraHeaders?: Record<string, string>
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
          ...extraHeaders,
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

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&#x27;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, code) => {
      const n = Number.parseInt(code, 10);
      return Number.isFinite(n) && n > 0 && n < 0x10ffff ? String.fromCodePoint(n) : "";
    });
}

function htmlToReadableText(html: string): string {
  return decodeHtmlEntities(
    html
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
      .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ")
      .replace(/<\/(p|div|h[1-6]|li|br|tr|section|article|blockquote)>/gi, "\n")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
  )
    .replace(/[ \t]+/g, " ")
    .replace(/[ \t]*\n[ \t]*/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function extractBalancedDivById(html: string, id: string): string | null {
  const openRegex = new RegExp(`<div\\b[^>]*\\bid=["']${id}["'][^>]*>`, "i");
  const openMatch = openRegex.exec(html);
  if (!openMatch) return null;

  const contentStart = openMatch.index + openMatch[0].length;
  const tagRegex = /<\/?div\b[^>]*>/gi;
  tagRegex.lastIndex = contentStart;

  let depth = 1;
  let match: RegExpExecArray | null;
  while ((match = tagRegex.exec(html)) !== null) {
    if (/^<\/div/i.test(match[0])) {
      depth -= 1;
      if (depth === 0) {
        return html.slice(contentStart, match.index);
      }
    } else if (!/\/>$/.test(match[0])) {
      depth += 1;
    }
  }

  // 兜底：若闭合标签异常，截取后续一段避免报错
  return html.slice(contentStart, contentStart + 60000);
}

function formatUnixSecToShanghai(unixSec: number): string {
  try {
    const formatter = new Intl.DateTimeFormat("sv-SE", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    return formatter.format(new Date(unixSec * 1000)).replace("T", " ");
  } catch {
    return String(unixSec);
  }
}

export function parseWechatArticleHtml(html: string, url: string): WechatArticleResult {
  const jsContentHtml = extractBalancedDivById(html, "js_content");

  const titleFromH1 = html.match(/<h1[^>]*id=["']activity-name["'][^>]*>([\s\S]*?)<\/h1>/i)?.[1];
  const titleFromOg =
    html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)?.[1] ??
    html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i)?.[1];
  const titleFromVar = html.match(/var\s+msg_title\s*=\s*['"]([^'"]+)['"]/i)?.[1];
  const title = asNonEmptyString(
    htmlToReadableText(titleFromH1 ?? "") ||
      decodeHtmlEntities(titleFromOg ?? "") ||
      decodeHtmlEntities(titleFromVar ?? "")
  );

  const authorFromTag = html.match(/<a[^>]*id=["']js_name["'][^>]*>([\s\S]*?)<\/a>/i)?.[1];
  const authorFromVar = html.match(/var\s+nickname\s*=\s*(?:htmlDecode\()?["']([^"']+)["']/i)?.[1];
  const authorFromMeta =
    html.match(/<meta[^>]+name=["']author["'][^>]+content=["']([^"']+)["']/i)?.[1] ??
    html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']author["']/i)?.[1];
  const accountName = asNonEmptyString(
    htmlToReadableText(authorFromTag ?? "") ||
      decodeHtmlEntities(authorFromVar ?? "") ||
      decodeHtmlEntities(authorFromMeta ?? "")
  );

  const createTimeVar = html.match(/var\s+createTime\s*=\s*['"]([^'"]+)['"]/i)?.[1];
  const ctSecMatch = html.match(/(?:var\s+ct\s*=|"ct"\s*:)\s*["']?(\d{10})["']?/i)?.[1];
  const publishTime =
    asNonEmptyString(createTimeVar) ??
    (ctSecMatch ? formatUnixSecToShanghai(Number.parseInt(ctSecMatch, 10)) : null);

  const imageUrls: string[] = [];
  if (jsContentHtml) {
    const imgRegex = /<img\b[^>]*\b(?:data-src|src)=["'](https?:\/\/[^"']+)["'][^>]*>/gi;
    const seenImgs = new Set<string>();
    for (const m of jsContentHtml.matchAll(imgRegex)) {
      const imgUrl = decodeHtmlEntities(m[1]);
      if (seenImgs.has(imgUrl)) continue;
      seenImgs.add(imgUrl);
      imageUrls.push(imgUrl);
      if (imageUrls.length >= 6) break;
    }
  }

  const content = jsContentHtml
    ? asNonEmptyString(htmlToReadableText(jsContentHtml).slice(0, FALLBACK_MAX_CHARS_PER_URL))
    : null;

  const looksLikeVerify =
    !content &&
    /(环境异常|完成验证|去验证|secitptpage|访问过于频繁|请在微信客户端打开链接)/i.test(html);

  return {
    url,
    blockedByVerify: looksLikeVerify,
    title,
    accountName,
    publishTime,
    content,
    rawContentHtml: jsContentHtml,
    imageUrls,
  };
}

export function formatWechatArticleContext(article: WechatArticleResult): string {
  if (article.blockedByVerify) {
    return [
      `[微信公众号文章抓取受限：${article.url}]`,
      "服务端请求该公众号文章时触发了微信的环境验证页面，无法直接读取正文。",
      "请直接、礼貌地告知用户：该公众号链接触发了微信验证，麻烦复制文章正文或截图发给你来进行总结，不要编造文章内容。",
    ].join("\n");
  }

  const lines = [`[微信公众号文章：${article.url}]`];
  if (article.title) lines.push(`标题：${article.title}`);
  const metaParts = [
    article.accountName ? `公众号：${article.accountName}` : "",
    article.publishTime ? `发布时间：${article.publishTime}` : "",
  ].filter(Boolean);
  if (metaParts.length > 0) lines.push(metaParts.join(" | "));
  if (article.content) {
    lines.push("", "文章正文：", article.content);
  }
  return lines.join("\n").slice(0, FALLBACK_MAX_CHARS_PER_URL);
}

export async function fetchWechatArticle(
  url: string,
  options?: { fetchFn?: typeof fetch }
): Promise<WechatArticleResult | null> {
  const fetchFn = options?.fetchFn ?? fetch;
  try {
    const parsed = new URL(url);
    if (isPrivateOrUnsafeHost(parsed.hostname)) return null;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FALLBACK_FETCH_TIMEOUT_MS);
    try {
      const res = await fetchFn(url, {
        signal: controller.signal,
        redirect: "follow",
        headers: {
          "User-Agent": BROWSER_USER_AGENT,
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "zh-CN,zh;q=0.9",
        },
      });
      if (!res.ok) return null;
      const finalUrl = res.url || url;
      if (isPrivateOrUnsafeHost(new URL(finalUrl).hostname)) return null;
      const html = await res.text();
      const article = parseWechatArticleHtml(html, url);
      if (!article.blockedByVerify && !article.content && !article.title && article.imageUrls.length === 0) {
        return null;
      }
      return article;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return null;
  }
}

function formatDurationMmSs(seconds: number | null): string | null {
  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) return null;
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

export function parseBilibiliViewPayload(payload: unknown): {
  video: BilibiliVideoResult;
  cid: number | null;
} | null {
  if (!payload || typeof payload !== "object") return null;
  const root = payload as Record<string, unknown>;
  if (root.code !== 0 || !root.data || typeof root.data !== "object") return null;

  const data = root.data as Record<string, unknown>;
  const title = asNonEmptyString(data.title);
  if (!title) return null;

  const bvid = asNonEmptyString(data.bvid);
  const aidNum = asFiniteNumber(data.aid);
  const aid = aidNum !== null ? String(Math.floor(aidNum)) : asNonEmptyString(data.aid);
  const cid = asFiniteNumber(data.cid);
  const owner = (data.owner ?? {}) as Record<string, unknown>;
  const stat = (data.stat ?? {}) as Record<string, unknown>;
  const pubdate = asFiniteNumber(data.pubdate);

  const rawPages = Array.isArray(data.pages) ? data.pages : [];
  const pages =
    rawPages.length > 1
      ? rawPages
          .slice(0, 20)
          .map((p, idx) => {
            if (!p || typeof p !== "object") return null;
            const part = asNonEmptyString((p as Record<string, unknown>).part);
            return part ? `P${idx + 1}: ${part}` : null;
          })
          .filter((s): s is string => Boolean(s))
      : [];

  const canonicalUrl = bvid
    ? `https://www.bilibili.com/video/${bvid}`
    : aid
      ? `https://www.bilibili.com/video/av${aid}`
      : "https://www.bilibili.com";

  return {
    cid,
    video: {
      canonicalUrl,
      bvid,
      aid,
      title,
      ownerName: asNonEmptyString(owner.name),
      category: asNonEmptyString(data.tname),
      durationSec: asFiniteNumber(data.duration),
      pubDateText: pubdate !== null ? formatUnixSecToShanghai(pubdate) : null,
      desc: asNonEmptyString(data.desc),
      pages,
      stats: {
        view: asFiniteNumber(stat.view),
        like: asFiniteNumber(stat.like),
        coin: asFiniteNumber(stat.coin),
        favorite: asFiniteNumber(stat.favorite),
        reply: asFiniteNumber(stat.reply),
        danmaku: asFiniteNumber(stat.danmaku),
      },
      hotComments: [],
      subtitleText: null,
    },
  };
}

export function parseBilibiliRepliesPayload(payload: unknown): BilibiliCommentItem[] {
  if (!payload || typeof payload !== "object") return [];
  const root = payload as Record<string, unknown>;
  if (root.code !== 0 || !root.data || typeof root.data !== "object") return [];
  const data = root.data as Record<string, unknown>;
  const hots = Array.isArray(data.hots) ? data.hots : [];
  const replies = Array.isArray(data.replies) ? data.replies : [];
  const list = hots.length > 0 ? hots : replies;

  const result: BilibiliCommentItem[] = [];
  for (const item of list.slice(0, 5)) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const member = (obj.member ?? {}) as Record<string, unknown>;
    const content = (obj.content ?? {}) as Record<string, unknown>;
    const text = asNonEmptyString(content.message);
    if (!text) continue;
    result.push({
      author: asNonEmptyString(member.uname) ?? "网友",
      likes: asFiniteNumber(obj.like) ?? 0,
      text: text.replace(/\s+/g, " ").slice(0, 280),
    });
  }
  return result;
}

export function formatBilibiliVideoContext(video: BilibiliVideoResult): string {
  const lines = [
    `[B站视频信息：${video.canonicalUrl}]`,
    `标题：${video.title}`,
  ];

  const metaParts = [
    video.ownerName ? `UP主：${video.ownerName}` : "",
    video.category ? `分区：${video.category}` : "",
    formatDurationMmSs(video.durationSec) ? `时长：${formatDurationMmSs(video.durationSec)}` : "",
    video.pubDateText ? `发布：${video.pubDateText}` : "",
  ].filter(Boolean);
  if (metaParts.length > 0) lines.push(metaParts.join(" | "));

  const statParts: string[] = [];
  if (video.stats.view !== null) statParts.push(`播放 ${video.stats.view}`);
  if (video.stats.like !== null) statParts.push(`点赞 ${video.stats.like}`);
  if (video.stats.coin !== null) statParts.push(`投币 ${video.stats.coin}`);
  if (video.stats.favorite !== null) statParts.push(`收藏 ${video.stats.favorite}`);
  if (video.stats.danmaku !== null) statParts.push(`弹幕 ${video.stats.danmaku}`);
  if (statParts.length > 0) lines.push(`数据：${statParts.join(" · ")}`);

  if (video.desc) {
    lines.push("", "视频简介：", video.desc.slice(0, 2000));
  }

  if (video.pages.length > 0) {
    lines.push("", "分 P 章节目录：", video.pages.join("\n"));
  }

  if (video.subtitleText) {
    lines.push("", "视频字幕逐字稿：", video.subtitleText.slice(0, 8000));
  } else {
    lines.push(
      "",
      "（注：当前未获取到视频字幕逐字稿，请基于上方标题、简介、分 P 目录与高赞热评提炼重点，如信息不足可如实说明。）"
    );
  }

  if (video.hotComments.length > 0) {
    lines.push(
      "",
      "高赞热门评论参考：",
      ...video.hotComments.map(
        (c, idx) => `${idx + 1}. ${c.author}（👍${c.likes}）：${c.text}`
      )
    );
  }

  return lines.join("\n").slice(0, FALLBACK_MAX_CHARS_PER_URL);
}

async function resolveBilibiliShortUrl(
  shortUrl: string,
  fetchFn: typeof fetch
): Promise<BilibiliUrlRef | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FALLBACK_FETCH_TIMEOUT_MS);
  try {
    const res = await fetchFn(shortUrl, {
      signal: controller.signal,
      redirect: "follow",
      headers: { "User-Agent": BROWSER_USER_AGENT },
    });
    const finalUrl = res.url || shortUrl;
    if (isPrivateOrUnsafeHost(new URL(finalUrl).hostname)) return null;
    const parsed = parseBilibiliVideoUrl(finalUrl);
    return parsed && !parsed.isShortUrl ? { ...parsed, originalUrl: shortUrl } : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function loadBilibiliCookieHeader(options?: {
  sessdata?: string | null;
  cookiesPath?: string | null;
}): string | null {
  const cookies = new Map<string, string>();
  const cookiesPath = options?.cookiesPath?.trim();
  if (cookiesPath) {
    try {
      if (fs.existsSync(cookiesPath)) {
        const raw = fs.readFileSync(cookiesPath, "utf8");
        for (const line of raw.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith("#")) continue;
          const parts = trimmed.split("\t");
          if (parts.length < 7) continue;
          const domain = parts[0].trim().toLowerCase();
          if (
            domain !== "bilibili.com" &&
            domain !== ".bilibili.com" &&
            !domain.endsWith(".bilibili.com")
          ) {
            continue;
          }
          const name = parts[5].trim();
          const value = parts[6].trim();
          if (name && value) {
            cookies.set(name, value);
          }
        }
      }
    } catch {
      // ignore unreadable cookies file
    }
  }
  const sessdata = options?.sessdata?.trim();
  if (sessdata && !cookies.has("SESSDATA")) {
    cookies.set("SESSDATA", sessdata);
  }
  if (cookies.size === 0) return null;
  return Array.from(cookies.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

async function fetchBilibiliJson(
  url: string,
  fetchFn: typeof fetch,
  cookieHeader?: string | null
): Promise<unknown | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FALLBACK_FETCH_TIMEOUT_MS);
  try {
    const headers: Record<string, string> = {
      "User-Agent": BROWSER_USER_AGENT,
      Referer: "https://www.bilibili.com/",
      Accept: "application/json",
    };
    if (cookieHeader?.trim()) {
      headers.Cookie = cookieHeader.includes("=")
        ? cookieHeader.trim()
        : `SESSDATA=${cookieHeader.trim()}`;
    }
    const res = await fetchFn(url, {
      signal: controller.signal,
      redirect: "follow",
      headers,
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchBilibiliSubtitleText(
  bvid: string,
  cid: number,
  fetchFn: typeof fetch,
  cookieHeader?: string | null
): Promise<string | null> {
  const endpoints = [
    `https://api.bilibili.com/x/player/wbi/v2?bvid=${encodeURIComponent(bvid)}&cid=${cid}`,
    `https://api.bilibili.com/x/player/v2?bvid=${encodeURIComponent(bvid)}&cid=${cid}`,
  ];

  let subtitleUrl: string | null = null;
  for (const ep of endpoints) {
    const json = await fetchBilibiliJson(ep, fetchFn, cookieHeader);
    if (!json || typeof json !== "object") continue;
    const root = json as Record<string, unknown>;
    if (root.code !== 0 || !root.data || typeof root.data !== "object") continue;
    const subtitleObj = (root.data as Record<string, unknown>).subtitle as
      | Record<string, unknown>
      | undefined;
    const list = Array.isArray(subtitleObj?.subtitles) ? subtitleObj.subtitles : [];
    if (list.length === 0) continue;

    const preferred =
      list.find(
        (s) =>
          s &&
          typeof s === "object" &&
          /^(?:zh|ai-zh)/i.test(String((s as Record<string, unknown>).lan ?? ""))
      ) ?? list[0];

    const rawUrl =
      preferred && typeof preferred === "object"
        ? asNonEmptyString((preferred as Record<string, unknown>).subtitle_url)
        : null;
    if (rawUrl) {
      subtitleUrl = rawUrl.startsWith("//") ? `https:${rawUrl}` : rawUrl;
      break;
    }
  }

  if (!subtitleUrl) return null;
  try {
    if (isPrivateOrUnsafeHost(new URL(subtitleUrl).hostname)) return null;
  } catch {
    return null;
  }

  const subJson = await fetchBilibiliJson(subtitleUrl, fetchFn);
  if (!subJson || typeof subJson !== "object") return null;
  const body = Array.isArray((subJson as Record<string, unknown>).body)
    ? ((subJson as Record<string, unknown>).body as unknown[])
    : [];
  const lines = body
    .map((row) =>
      row && typeof row === "object"
        ? asNonEmptyString((row as Record<string, unknown>).content)
        : null
    )
    .filter((s): s is string => Boolean(s));
  return lines.length > 0 ? lines.join(" ").slice(0, 8000) : null;
}

export async function fetchBilibiliVideo(
  ref: BilibiliUrlRef,
  options?: { fetchFn?: typeof fetch; sessdata?: string | null; cookiesPath?: string | null }
): Promise<BilibiliVideoResult | null> {
  const fetchFn = options?.fetchFn ?? fetch;
  const resolved = ref.isShortUrl ? await resolveBilibiliShortUrl(ref.originalUrl, fetchFn) : ref;
  if (!resolved || (!resolved.bvid && !resolved.aid)) return null;

  const cookieHeader = loadBilibiliCookieHeader({
    sessdata: options?.sessdata,
    cookiesPath: options?.cookiesPath,
  });

  const query = resolved.bvid
    ? `bvid=${encodeURIComponent(resolved.bvid)}`
    : `aid=${encodeURIComponent(resolved.aid!)}`;
  const viewJson = await fetchBilibiliJson(
    `https://api.bilibili.com/x/web-interface/view?${query}`,
    fetchFn,
    cookieHeader
  );
  const parsed = parseBilibiliViewPayload(viewJson);
  if (!parsed) return null;

  const { video, cid } = parsed;

  // 并发拉取高赞热评与可选字幕（任一失败均不影响返回基础视频信息）
  const [replyJson, subtitleText] = await Promise.all([
    video.aid
      ? fetchBilibiliJson(
          `https://api.bilibili.com/x/v2/reply?type=1&oid=${encodeURIComponent(video.aid)}&sort=2&ps=5`,
          fetchFn,
          cookieHeader
        )
      : Promise.resolve(null),
    video.bvid && cid
      ? fetchBilibiliSubtitleText(video.bvid, cid, fetchFn, cookieHeader)
      : Promise.resolve(null),
  ]);

  video.hotComments = parseBilibiliRepliesPayload(replyJson);
  video.subtitleText = subtitleText;
  return video;
}

export async function prefetchSupportedWebUrls(
  urls: string[],
  options?: {
    fetchFn?: typeof fetch;
    downloadImages?: boolean;
    bilibiliSessdata?: string | null;
    bilibiliCookiesPath?: string | null;
  }
): Promise<PrefetchedWebResult> {
  const fetchFn = options?.fetchFn ?? fetch;
  const downloadImages = options?.downloadImages ?? true;

  // 1. 先处理 X / Twitter 链接
  const tw = await prefetchTwitterUrls(urls, { fetchFn, downloadImages });

  const sections: string[] = tw.contextText ? [tw.contextText] : [];
  const attachments: MediaAttachment[] = [...tw.attachments];
  const sources: GroundingSource[] = [...tw.sources];
  const handledOriginalUrls = new Set<string>(tw.handledOriginalUrls);

  const seenWechat = new Set<string>();
  const seenBili = new Set<string>();

  for (const url of urls) {
    if (handledOriginalUrls.has(url)) continue;

    // 2. 微信公众号文章
    if (isWechatArticleUrl(url) && !seenWechat.has(url) && seenWechat.size < 2) {
      seenWechat.add(url);
      const article = await fetchWechatArticle(url, { fetchFn });
      if (!article) continue;

      handledOriginalUrls.add(url);
      sections.push(formatWechatArticleContext(article));
      sources.push({
        uri: url,
        title: article.title
          ? `${article.accountName ? `${article.accountName}：` : ""}${article.title}`
          : "微信公众号文章",
      });

      // 省 Token 策略：常规长文只喂纯文本；仅当正文很短（如纯长图推文）时拉取前 1~2 张图
      const textLen = article.content?.length ?? 0;
      if (
        downloadImages &&
        !article.blockedByVerify &&
        textLen < 300 &&
        article.imageUrls.length > 0 &&
        attachments.length < TWITTER_MAX_IMAGES_PER_REQUEST
      ) {
        const slots = Math.min(
          WECHAT_MAX_IMAGES_FOR_SHORT_POST,
          TWITTER_MAX_IMAGES_PER_REQUEST - attachments.length
        );
        for (const imgUrl of article.imageUrls.slice(0, slots)) {
          const img = await downloadSafeImage(imgUrl, fetchFn, {
            Referer: "https://mp.weixin.qq.com/",
          });
          if (img) attachments.push(img);
        }
      }
      continue;
    }

    // 3. B站视频（长链 & b23.tv 短链）
    const biliRef = parseBilibiliVideoUrl(url);
    if (biliRef && seenBili.size < 2) {
      const video = await fetchBilibiliVideo(biliRef, {
        fetchFn,
        sessdata: options?.bilibiliSessdata,
        cookiesPath: options?.bilibiliCookiesPath,
      });
      if (!video) continue;

      handledOriginalUrls.add(url);
      const dedupKey = video.bvid ?? video.aid ?? url;
      if (seenBili.has(dedupKey)) continue;
      seenBili.add(dedupKey);

      sections.push(formatBilibiliVideoContext(video));
      sources.push({
        uri: video.canonicalUrl,
        title: `B站：${video.title}`,
      });
    }
  }

  return {
    contextText: sections.length > 0 ? sections.join("\n\n---\n\n") : null,
    attachments,
    sources,
    handledOriginalUrls,
  };
}

export async function fetchFallbackWebContext(webUrls: string[]): Promise<string | null> {
  if (webUrls.length === 0) return null;
  const prefetched = await prefetchSupportedWebUrls(webUrls, { downloadImages: false });
  const sections: string[] = prefetched.contextText ? [prefetched.contextText] : [];

  for (const url of webUrls.slice(0, 3)) {
    if (prefetched.handledOriginalUrls.has(url)) continue;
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
