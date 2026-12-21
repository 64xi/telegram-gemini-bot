import fs from "node:fs";
import path from "node:path";
import { fetchWechatArticle, type WechatArticleResult } from "./urls.js";

export type TelegraphNode =
  | string
  | {
      tag: string;
      attrs?: Record<string, string>;
      children?: TelegraphNode[];
    };

export interface TelegraphPageResult {
  url: string;
  path: string;
  title: string;
  accountName: string | null;
  cached: boolean;
}

interface TelegraphAccountFile {
  accessToken: string;
  shortName: string;
  createdAt: number;
}

const TELEGRAPH_API_BASE = "https://api.telegra.ph";
const TELEGRAPH_TIMEOUT_MS = 10_000;
const TELEGRAPH_MAX_CONTENT_JSON_BYTES = 52_000;
const TELEGRAPH_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_IMAGES_PER_PAGE = 30;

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

function stripTagsToText(html: string): string {
  return decodeHtmlEntities(
    html
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, "")
  )
    .replace(/[ \t]+/g, " ")
    .replace(/[ \t]*\n[ \t]*/g, "\n")
    .trim();
}

function isAccentRgb(r: number, g: number, b: number): boolean {
  const spread = Math.max(r, g, b) - Math.min(r, g, b);
  return spread >= 35;
}

function hasAccentColorStyle(html: string): boolean {
  for (const m of html.matchAll(/(?:^|[;\s"'])color\s*:\s*([^;"'<>]+)/gi)) {
    const val = m[1].trim().toLowerCase();
    const rgbMatch = val.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
    if (rgbMatch) {
      if (isAccentRgb(Number(rgbMatch[1]), Number(rgbMatch[2]), Number(rgbMatch[3]))) {
        return true;
      }
      continue;
    }
    const hex6 = val.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})\b/);
    if (hex6) {
      if (
        isAccentRgb(
          Number.parseInt(hex6[1], 16),
          Number.parseInt(hex6[2], 16),
          Number.parseInt(hex6[3], 16)
        )
      ) {
        return true;
      }
      continue;
    }
    const hex3 = val.match(/^#([0-9a-f])([0-9a-f])([0-9a-f])\b/);
    if (hex3) {
      if (
        isAccentRgb(
          Number.parseInt(hex3[1] + hex3[1], 16),
          Number.parseInt(hex3[2] + hex3[2], 16),
          Number.parseInt(hex3[3] + hex3[3], 16)
        )
      ) {
        return true;
      }
      continue;
    }
    if (/^(?:blue|navy|royalblue|dodgerblue|steelblue|red|crimson|orange|darkorange|green|teal|purple)\b/.test(val)) {
      return true;
    }
  }
  return false;
}

function hasBoldStyle(html: string): boolean {
  return (
    /<(?:strong|b)\b/i.test(html) ||
    /font-weight\s*:\s*(?:bold|bolder|[6-9]00)\b/i.test(html)
  );
}

function hasCenterAlign(attrs: string, innerHtml: string): boolean {
  return /text-align\s*:\s*center\b/i.test(attrs) || /text-align\s*:\s*center\b/i.test(innerHtml);
}

/**
 * 保留普通段落中的局部加粗（<strong>/<b> 或 font-weight: bold），让要点更有层次。
 */
function parseParagraphInlineNodes(innerHtml: string): TelegraphNode[] {
  // 去掉内嵌图片标签（图片已单独生成 figure）
  const withoutImgs = innerHtml.replace(/<img\b[^>]*>/gi, "");
  const boldRegex =
    /<(?:strong|b)\b[^>]*>([\s\S]*?)<\/(?:strong|b)>|<span\b[^>]*style=["'][^"']*font-weight\s*:\s*(?:bold|bolder|[6-9]00)[^"']*["'][^>]*>([\s\S]*?)<\/span>/gi;

  const children: TelegraphNode[] = [];
  let cursor = 0;

  for (const match of withoutImgs.matchAll(boldRegex)) {
    const idx = match.index ?? 0;
    if (idx > cursor) {
      const before = stripTagsToText(withoutImgs.slice(cursor, idx));
      if (before) children.push(before);
    }
    const boldInner = match[1] ?? match[2] ?? "";
    const boldText = stripTagsToText(boldInner);
    if (boldText) {
      children.push({ tag: "strong", children: [boldText] });
    }
    cursor = idx + match[0].length;
  }

  if (cursor < withoutImgs.length) {
    const tail = stripTagsToText(withoutImgs.slice(cursor));
    if (tail) children.push(tail);
  }

  if (children.length === 0) {
    const fallback = stripTagsToText(withoutImgs);
    return fallback ? [fallback] : [];
  }
  return children;
}

export function buildWechatImageProxyUrl(rawImageUrl: string): string {
  try {
    const parsed = new URL(rawImageUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return rawImageUrl;
    }
    const host = parsed.hostname.toLowerCase();
    // 微信图床带 Referer 防盗链，走 wsrv.nl 免防盗链代理确保 Instant View 正常出图
    if (
      host.endsWith(".qpic.cn") ||
      host.endsWith(".qlogo.cn") ||
      host.includes("weixin.qq.com")
    ) {
      return `https://wsrv.nl/?url=${encodeURIComponent(rawImageUrl)}&output=jpg&q=85`;
    }
    return rawImageUrl;
  } catch {
    return rawImageUrl;
  }
}

/**
 * 将微信公众号 #js_content HTML 转换为合法的 Telegraph 富文本节点数组（支持标题、段落、引用、代码块与去防盗链图片）。
 */
export function wechatArticleToTelegraphNodes(article: WechatArticleResult): TelegraphNode[] {
  const nodes: TelegraphNode[] = [];

  if (article.publishTime) {
    nodes.push({
      tag: "aside",
      children: [`原文发布时间：${article.publishTime}`],
    });
  }

  const rawHtml = article.rawContentHtml;
  if (rawHtml) {
    // 清理 script/style/noscript，按块级元素与图片顺序扫描
    const cleaned = rawHtml
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
      .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, "");

    const tokenRegex =
      /<(h[1-6]|blockquote|pre|p|li)\b([^>]*)>([\s\S]*?)<\/\1>|<img\b[^>]*\b(?:data-src|src)=["'](https?:\/\/[^"']+)["'][^>]*>/gi;

    let imageCount = 0;
    const seenImgs = new Set<string>();
    let lastText = "";
    let lastWasCenteredCallout = false;

    for (const match of cleaned.matchAll(tokenRegex)) {
      const tag = match[1]?.toLowerCase();
      const attrs = match[2] ?? "";
      const innerHtml = match[3];
      const standaloneImg = match[4];

      if (standaloneImg) {
        lastWasCenteredCallout = false;
        const imgUrl = decodeHtmlEntities(standaloneImg);
        if (!seenImgs.has(imgUrl) && imageCount < MAX_IMAGES_PER_PAGE) {
          seenImgs.add(imgUrl);
          imageCount += 1;
          nodes.push({
            tag: "figure",
            children: [{ tag: "img", attrs: { src: buildWechatImageProxyUrl(imgUrl) } }],
          });
        }
        continue;
      }

      if (!tag || innerHtml === undefined) continue;

      // 先提取该块内嵌图片
      const nestedImgs = [
        ...innerHtml.matchAll(/<img\b[^>]*\b(?:data-src|src)=["'](https?:\/\/[^"']+)["'][^>]*>/gi),
      ];
      const text = stripTagsToText(innerHtml);

      if (text && text !== lastText) {
        lastText = text;
        if (tag === "h1" || tag === "h2" || tag === "h3") {
          lastWasCenteredCallout = false;
          nodes.push({ tag: "h3", children: [text] });
        } else if (tag === "h4" || tag === "h5" || tag === "h6") {
          lastWasCenteredCallout = false;
          nodes.push({ tag: "h4", children: [text] });
        } else if (tag === "blockquote") {
          lastWasCenteredCallout = false;
          nodes.push({ tag: "blockquote", children: [text] });
        } else if (tag === "pre") {
          lastWasCenteredCallout = false;
          nodes.push({ tag: "pre", children: [text] });
        } else if (tag === "li") {
          lastWasCenteredCallout = false;
          nodes.push({ tag: "p", children: ["• ", ...parseParagraphInlineNodes(innerHtml)] });
        } else {
          const isCentered = hasCenterAlign(attrs, innerHtml);
          const isAccent = hasAccentColorStyle(attrs) || hasAccentColorStyle(innerHtml);
          const isBold = hasBoldStyle(attrs) || hasBoldStyle(innerHtml);
          const endsLikeSentence = /[。！？!?；;：:]$/.test(text);

          // 1. 居中的彩色/加粗短提示语（如文章开头的免责声明/导语）-> 合并为清爽的 blockquote 提示框
          if (isCentered && text.length <= 45 && (isAccent || isBold)) {
            const prevNode = nodes[nodes.length - 1];
            if (
              lastWasCenteredCallout &&
              prevNode &&
              typeof prevNode === "object" &&
              prevNode.tag === "blockquote" &&
              Array.isArray(prevNode.children)
            ) {
              prevNode.children.push({ tag: "br" }, { tag: "strong", children: [text] });
            } else {
              nodes.push({
                tag: "blockquote",
                children: [{ tag: "strong", children: [text] }],
              });
            }
            lastWasCenteredCallout = true;
          }
          // 2. 彩色高亮或整段加粗的短小标题（如「120版本上线时间」）-> 升级为大号粗体 h4 小标题
          else if (!endsLikeSentence && text.length <= 32 && (isAccent || isBold)) {
            lastWasCenteredCallout = false;
            nodes.push({ tag: "h4", children: [text] });
          }
          // 3. 普通正文段落 -> 保留局部加粗
          else {
            lastWasCenteredCallout = false;
            const inlineChildren = parseParagraphInlineNodes(innerHtml);
            if (inlineChildren.length > 0) {
              nodes.push({ tag: "p", children: inlineChildren });
            }
          }
        }
      }

      for (const imgMatch of nestedImgs) {
        lastWasCenteredCallout = false;
        const imgUrl = decodeHtmlEntities(imgMatch[1]);
        if (!seenImgs.has(imgUrl) && imageCount < MAX_IMAGES_PER_PAGE) {
          seenImgs.add(imgUrl);
          imageCount += 1;
          nodes.push({
            tag: "figure",
            children: [{ tag: "img", attrs: { src: buildWechatImageProxyUrl(imgUrl) } }],
          });
        }
      }
    }
  }

  // 若 HTML 结构全由 <section>/<div> 嵌套而非 <p>，用提取好的纯文本段落兜底
  const hasBodyNode = nodes.some(
    (n) => typeof n === "object" && n.tag !== "aside"
  );
  if (!hasBodyNode && article.content) {
    for (const para of article.content.split(/\n+/)) {
      const clean = para.trim();
      if (clean) {
        nodes.push({ tag: "p", children: [clean] });
      }
    }
    for (const imgUrl of article.imageUrls.slice(0, MAX_IMAGES_PER_PAGE)) {
      nodes.push({
        tag: "figure",
        children: [{ tag: "img", attrs: { src: buildWechatImageProxyUrl(imgUrl) } }],
      });
    }
  }

  // 控制整体 JSON 体积在 Telegraph 64KB 限制以内
  const footerNodes: TelegraphNode[] = [
    { tag: "hr" },
    {
      tag: "p",
      children: [
        "原文链接：",
        { tag: "a", attrs: { href: article.url }, children: [article.url] },
      ],
    },
  ];

  const bounded: TelegraphNode[] = [];
  let estimatedBytes = Buffer.byteLength(JSON.stringify(footerNodes), "utf8") + 128;
  let truncated = false;

  for (const node of nodes) {
    const size = Buffer.byteLength(JSON.stringify(node), "utf8") + 2;
    if (estimatedBytes + size > TELEGRAPH_MAX_CONTENT_JSON_BYTES) {
      truncated = true;
      break;
    }
    bounded.push(node);
    estimatedBytes += size;
  }

  if (truncated) {
    bounded.push({
      tag: "p",
      children: [{ tag: "i", children: ["……（文章较长，完整内容请点击下方原文链接查看）"] }],
    });
  }

  bounded.push(...footerNodes);
  return bounded;
}

export interface TelegraphServiceOptions {
  dataDir: string;
  fetchFn?: typeof fetch;
}

export class TelegraphService {
  private readonly accountFilePath: string;
  private readonly fetchFn: typeof fetch;
  private cachedAccessToken: string | null = null;
  private readonly pageCache = new Map<string, { page: TelegraphPageResult; createdAt: number }>();

  constructor(options: TelegraphServiceOptions) {
    fs.mkdirSync(options.dataDir, { recursive: true });
    this.accountFilePath = path.join(options.dataDir, "telegraph.json");
    this.fetchFn = options.fetchFn ?? fetch;
  }

  private async postTelegraphApi(endpoint: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TELEGRAPH_TIMEOUT_MS);
    try {
      const res = await this.fetchFn(`${TELEGRAPH_API_BASE}/${endpoint}`, {
        method: "POST",
        signal: controller.signal,
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        throw new Error(`Telegraph API 返回 HTTP ${res.status}`);
      }
      const json = (await res.json()) as {
        ok?: boolean;
        error?: string;
        result?: Record<string, unknown>;
      };
      if (!json.ok || !json.result) {
        throw new Error(`Telegraph API 错误：${json.error ?? "未知错误"}`);
      }
      return json.result;
    } finally {
      clearTimeout(timer);
    }
  }

  private async getOrCreateAccessToken(): Promise<string> {
    if (this.cachedAccessToken) {
      return this.cachedAccessToken;
    }

    if (fs.existsSync(this.accountFilePath)) {
      try {
        const raw = fs.readFileSync(this.accountFilePath, "utf8");
        const parsed = JSON.parse(raw) as Partial<TelegraphAccountFile>;
        if (typeof parsed.accessToken === "string" && parsed.accessToken.trim()) {
          this.cachedAccessToken = parsed.accessToken.trim();
          return this.cachedAccessToken;
        }
      } catch {
        // 重新创建
      }
    }

    const result = await this.postTelegraphApi("createAccount", {
      short_name: "TGReaderIV",
      author_name: "Instant View Reader",
    });
    const accessToken = typeof result.access_token === "string" ? result.access_token.trim() : "";
    if (!accessToken) {
      throw new Error("无法获取 Telegraph access_token。");
    }

    const record: TelegraphAccountFile = {
      accessToken,
      shortName: "TGReaderIV",
      createdAt: Date.now(),
    };
    const tmpPath = `${this.accountFilePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(record, null, 2), "utf8");
    fs.renameSync(tmpPath, this.accountFilePath);
    this.cachedAccessToken = accessToken;
    return accessToken;
  }

  async createWechatInstantView(wechatUrl: string): Promise<TelegraphPageResult> {
    const now = Date.now();
    const cached = this.pageCache.get(wechatUrl);
    if (cached && now - cached.createdAt < TELEGRAPH_CACHE_TTL_MS) {
      return { ...cached.page, cached: true };
    }

    const article = await fetchWechatArticle(wechatUrl, { fetchFn: this.fetchFn });
    if (!article) {
      throw new Error("未能拉取该微信公众号页面，请确认链接有效或稍后重试。");
    }
    if (article.blockedByVerify) {
      throw new Error("该公众号链接触发了微信环境验证页面，暂无法生成 Instant View，请直接复制正文或截图查看。");
    }

    const contentNodes = wechatArticleToTelegraphNodes(article);
    const title = (article.title || "微信公众号文章").slice(0, 200);
    const authorName = (article.accountName || "微信公众号").slice(0, 100);
    const accessToken = await this.getOrCreateAccessToken();

    const result = await this.postTelegraphApi("createPage", {
      access_token: accessToken,
      title,
      author_name: authorName,
      author_url: wechatUrl,
      content: contentNodes,
      return_content: false,
    });

    const pageUrl = typeof result.url === "string" ? result.url : "";
    const pagePath = typeof result.path === "string" ? result.path : "";
    if (!pageUrl) {
      throw new Error("Telegraph 未返回有效页面链接。");
    }

    const page: TelegraphPageResult = {
      url: pageUrl,
      path: pagePath,
      title,
      accountName: article.accountName,
      cached: false,
    };
    this.pageCache.set(wechatUrl, { page, createdAt: now });
    return page;
  }
}
