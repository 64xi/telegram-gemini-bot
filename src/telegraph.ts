import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fetchWechatArticle, isPrivateOrUnsafeHost, type WechatArticleResult } from "./urls.js";

export interface WebClipInput {
  url: string;
  title: string;
  author?: string;
  html?: string;
  text?: string;
}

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

function matchesHostSuffix(host: string, suffix: string): boolean {
  return host === suffix || host.endsWith(`.${suffix}`);
}

const ANTI_HOTLINK_IMAGE_HOSTS = [
  "qpic.cn",
  "qlogo.cn",
  "zhimg.com",
  "sinaimg.cn",
  "hdslb.com",
  "178.com",
];

export function buildImageProxyUrl(rawImageUrl: string): string {
  try {
    const parsed = new URL(rawImageUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return rawImageUrl;
    }
    const host = parsed.hostname.toLowerCase();
    // 禁止将内网/回环地址拼入外部图片代理
    if (isPrivateOrUnsafeHost(host)) {
      return rawImageUrl;
    }
    // 微信及常见防盗链图床走 wsrv.nl 免防盗链代理，确保 Instant View 正常出图
    if (
      host.includes("weixin.qq.com") ||
      ANTI_HOTLINK_IMAGE_HOSTS.some((suffix) => matchesHostSuffix(host, suffix))
    ) {
      return `https://wsrv.nl/?url=${encodeURIComponent(rawImageUrl)}&output=jpg&q=85`;
    }
    return rawImageUrl;
  } catch {
    return rawImageUrl;
  }
}

export function buildWechatImageProxyUrl(rawImageUrl: string): string {
  return buildImageProxyUrl(rawImageUrl);
}

const BLOCK_TAGS = new Set([
  "p",
  "section",
  "div",
  "article",
  "main",
  "header",
  "footer",
  "aside",
  "figure",
  "figcaption",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "blockquote",
  "pre",
  "ul",
  "ol",
  "li",
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "td",
  "th",
  "hr",
]);

const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

interface HtmlTextNode {
  type: "text";
  text: string;
}

interface HtmlElementNode {
  type: "element";
  tag: string;
  attrs: string;
  children: HtmlNode[];
}

type HtmlNode = HtmlTextNode | HtmlElementNode;

function parseHtmlTree(html: string): HtmlElementNode {
  const root: HtmlElementNode = { type: "element", tag: "root", attrs: "", children: [] };
  const stack: HtmlElementNode[] = [root];
  const tagRegex = /<!--[\s\S]*?-->|<\/([a-zA-Z][a-zA-Z0-9:-]*)\s*>|<([a-zA-Z][a-zA-Z0-9:-]*)((?:\s+(?:"[^"]*"|'[^']*'|[^'">])*)?)\s*(\/?)>/g;

  let cursor = 0;
  for (const match of html.matchAll(tagRegex)) {
    const idx = match.index ?? 0;
    if (idx > cursor) {
      const rawText = html.slice(cursor, idx);
      if (rawText) {
        stack[stack.length - 1].children.push({ type: "text", text: rawText });
      }
    }
    cursor = idx + match[0].length;

    // Comment
    if (match[0].startsWith("<!--")) continue;

    const closeTag = match[1]?.toLowerCase();
    if (closeTag) {
      for (let i = stack.length - 1; i >= 1; i -= 1) {
        if (stack[i].tag === closeTag) {
          stack.length = i;
          break;
        }
      }
      continue;
    }

    const openTag = match[2]?.toLowerCase();
    if (!openTag) continue;
    const attrs = match[3] ?? "";
    const selfClosing = match[4] === "/" || VOID_TAGS.has(openTag);

    const node: HtmlElementNode = {
      type: "element",
      tag: openTag,
      attrs,
      children: [],
    };
    stack[stack.length - 1].children.push(node);
    if (!selfClosing) {
      stack.push(node);
    }
  }

  if (cursor < html.length) {
    const tail = html.slice(cursor);
    if (tail) {
      stack[stack.length - 1].children.push({ type: "text", text: tail });
    }
  }

  return root;
}

function getAttrValue(attrs: string, name: string): string | null {
  const re = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + "`" + `]+))`, "i");
  const m = attrs.match(re);
  if (!m) return null;
  const raw = m[1] ?? m[2] ?? m[3] ?? "";
  return decodeHtmlEntities(raw).trim() || null;
}

interface HtmlConversionOptions {
  baseUrl?: string;
  discuzImagePriority?: boolean;
  filterNoiseImages?: boolean;
}

function resolveAbsoluteHttpUrl(raw: string | null, baseUrl?: string): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("#")) return null;
  if (/^(?:data|javascript|vbscript|blob|mailto|tel|about):/i.test(trimmed)) {
    return null;
  }
  try {
    const parsed = baseUrl ? new URL(trimmed, baseUrl) : new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function isForumNoiseImage(resolvedUrl: string, attrs: string): boolean {
  const lowerUrl = resolvedUrl.toLowerCase();
  if (
    /(?:^|\/)(?:none|spacer|blank|loading|grey|pixel|transparent)\.gif(?:[?#]|$)/i.test(lowerUrl) ||
    /(?:^|\/)(?:smilies|smiley|emoticons)\//i.test(lowerUrl) ||
    lowerUrl.includes("static/image/smiley/") ||
    lowerUrl.includes("static/image/common/") ||
    lowerUrl.includes("static/image/filetype/") ||
    /(?:^|\/|_)avatar(?:[./_\-?]|$)/i.test(lowerUrl)
  ) {
    return true;
  }
  if (/\bsmilieid\s*=/i.test(attrs)) {
    return true;
  }
  const className = getAttrValue(attrs, "class") ?? "";
  if (/\b(?:smilie|smiley|avatar|emoji)\b/i.test(className)) {
    return true;
  }
  return false;
}

function extractImageUrlFromAttrs(
  attrs: string,
  options?: HtmlConversionOptions
): string | null {
  const attrPriority = options?.discuzImagePriority
    ? ["zoomfile", "file", "data-src", "data-original", "src"]
    : ["data-src", "src"];

  for (const attrName of attrPriority) {
    const raw = getAttrValue(attrs, attrName);
    const resolved = resolveAbsoluteHttpUrl(raw, options?.baseUrl);
    if (!resolved) continue;
    if (options?.filterNoiseImages && isForumNoiseImage(resolved, attrs)) {
      continue;
    }
    return resolved;
  }
  return null;
}

function hasNestedBlock(node: HtmlElementNode): boolean {
  for (const child of node.children) {
    if (child.type !== "element") continue;
    if (BLOCK_TAGS.has(child.tag)) return true;
    if (hasNestedBlock(child)) return true;
  }
  return false;
}

function nodePlainText(nodes: HtmlNode[]): string {
  const parts: string[] = [];
  const walk = (list: HtmlNode[]) => {
    for (const child of list) {
      if (child.type === "text") {
        parts.push(decodeHtmlEntities(child.text));
      } else if (child.tag === "br") {
        parts.push("\n");
      } else if (child.tag !== "script" && child.tag !== "style" && child.tag !== "noscript") {
        walk(child.children);
      }
    }
  };
  walk(nodes);
  return parts
    .join("")
    .replace(/[ \t\u00a0]+/g, " ")
    .replace(/[ \t]*\n[ \t]*/g, "\n")
    .trim();
}

function nodeHasAccentColor(nodes: HtmlNode[], inheritedAttrs = ""): boolean {
  if (hasAccentColorStyle(inheritedAttrs)) return true;
  for (const child of nodes) {
    if (child.type === "element") {
      if (hasAccentColorStyle(child.attrs)) return true;
      if (nodeHasAccentColor(child.children)) return true;
    }
  }
  return false;
}

function nodeHasBold(nodes: HtmlNode[], inheritedAttrs = ""): boolean {
  if (/font-weight\s*:\s*(?:bold|bolder|[6-9]00)\b/i.test(inheritedAttrs)) return true;
  for (const child of nodes) {
    if (child.type === "element") {
      if (
        child.tag === "strong" ||
        child.tag === "b" ||
        /font-weight\s*:\s*(?:bold|bolder|[6-9]00)\b/i.test(child.attrs)
      ) {
        return true;
      }
      if (nodeHasBold(child.children)) return true;
    }
  }
  return false;
}

function nodeHasCenter(attrs: string, nodes: HtmlNode[]): boolean {
  if (/text-align\s*:\s*center\b/i.test(attrs)) return true;
  for (const child of nodes) {
    if (child.type === "element") {
      if (/text-align\s*:\s*center\b/i.test(child.attrs)) return true;
      if (nodeHasCenter("", child.children)) return true;
    }
  }
  return false;
}

interface InlineStyleFlags {
  bold: boolean;
  italic: boolean;
  underline: boolean;
}

function collectInlineNodesAndImages(
  nodes: HtmlNode[],
  flags: InlineStyleFlags,
  outInline: TelegraphNode[],
  outImgs: string[],
  options?: HtmlConversionOptions
): void {
  const pushText = (raw: string, f: InlineStyleFlags) => {
    const decoded = decodeHtmlEntities(raw).replace(/[ \t\u00a0]+/g, " ");
    if (!decoded) return;
    if (!decoded.trim() && outInline.length === 0) return;

    let node: TelegraphNode = decoded;
    if (f.underline) node = { tag: "u", children: [node] };
    if (f.italic) node = { tag: "em", children: [node] };
    if (f.bold) node = { tag: "strong", children: [node] };

    const prev = outInline[outInline.length - 1];
    if (typeof prev === "string" && typeof node === "string") {
      outInline[outInline.length - 1] = `${prev}${node}`.replace(/[ \t]+/g, " ");
    } else if (
      typeof prev === "object" &&
      typeof node === "object" &&
      prev.tag === node.tag &&
      !prev.attrs &&
      !node.attrs &&
      Array.isArray(prev.children) &&
      Array.isArray(node.children) &&
      prev.children.length === 1 &&
      node.children.length === 1 &&
      typeof prev.children[0] === "string" &&
      typeof node.children[0] === "string"
    ) {
      prev.children[0] = `${prev.children[0]}${node.children[0]}`.replace(/[ \t]+/g, " ");
    } else {
      outInline.push(node);
    }
  };

  for (const child of nodes) {
    if (child.type === "text") {
      pushText(child.text, flags);
      continue;
    }
    if (child.tag === "script" || child.tag === "style" || child.tag === "noscript") {
      continue;
    }
    if (child.tag === "img") {
      const imgUrl = extractImageUrlFromAttrs(child.attrs, options);
      if (imgUrl) outImgs.push(imgUrl);
      continue;
    }
    if (child.tag === "br") {
      if (outInline.length > 0) {
        outInline.push({ tag: "br" });
      }
      continue;
    }

    const nextFlags: InlineStyleFlags = {
      bold:
        flags.bold ||
        child.tag === "strong" ||
        child.tag === "b" ||
        /font-weight\s*:\s*(?:bold|bolder|[6-9]00)\b/i.test(child.attrs),
      italic:
        flags.italic ||
        child.tag === "em" ||
        child.tag === "i" ||
        /font-style\s*:\s*italic\b/i.test(child.attrs),
      underline:
        flags.underline ||
        child.tag === "u" ||
        /text-decoration(?:-line)?\s*:\s*[^;]*underline\b/i.test(child.attrs),
    };

    if (child.tag === "a") {
      const rawHref = getAttrValue(child.attrs, "href");
      const href = resolveAbsoluteHttpUrl(rawHref, options?.baseUrl);
      const linkText = nodePlainText(child.children);
      const linkImgs: string[] = [];
      collectInlineNodesAndImages(child.children, nextFlags, [], linkImgs, options);
      for (const imgUrl of linkImgs) {
        outImgs.push(imgUrl);
      }
      if (href && linkText) {
        outInline.push({ tag: "a", attrs: { href }, children: [linkText] });
        continue;
      }
      if (!linkText) {
        continue;
      }
    }

    collectInlineNodesAndImages(child.children, nextFlags, outInline, outImgs, options);
  }
}

function trimEdgeInlineNodes(nodes: TelegraphNode[]): TelegraphNode[] {
  const result = nodes.slice();
  const trimLeadingInNode = (node: TelegraphNode): TelegraphNode | null => {
    if (typeof node === "string") {
      const trimmed = node.replace(/^\s+/, "");
      return trimmed || null;
    }
    if (node.tag === "br") return null;
    if (Array.isArray(node.children) && node.children.length > 0) {
      const nextChildren = node.children.slice();
      while (nextChildren.length > 0) {
        const cleaned = trimLeadingInNode(nextChildren[0]);
        if (cleaned === null) {
          nextChildren.shift();
          continue;
        }
        nextChildren[0] = cleaned;
        break;
      }
      return nextChildren.length > 0 ? { ...node, children: nextChildren } : null;
    }
    return node;
  };

  const trimTrailingInNode = (node: TelegraphNode): TelegraphNode | null => {
    if (typeof node === "string") {
      const trimmed = node.replace(/\s+$/, "");
      return trimmed || null;
    }
    if (node.tag === "br") return null;
    if (Array.isArray(node.children) && node.children.length > 0) {
      const nextChildren = node.children.slice();
      while (nextChildren.length > 0) {
        const lastIdx = nextChildren.length - 1;
        const cleaned = trimTrailingInNode(nextChildren[lastIdx]);
        if (cleaned === null) {
          nextChildren.pop();
          continue;
        }
        nextChildren[lastIdx] = cleaned;
        break;
      }
      return nextChildren.length > 0 ? { ...node, children: nextChildren } : null;
    }
    return node;
  };

  while (result.length > 0) {
    const cleaned = trimLeadingInNode(result[0]);
    if (cleaned === null) {
      result.shift();
      continue;
    }
    result[0] = cleaned;
    break;
  }
  while (result.length > 0) {
    const lastIdx = result.length - 1;
    const cleaned = trimTrailingInNode(result[lastIdx]);
    if (cleaned === null) {
      result.pop();
      continue;
    }
    result[lastIdx] = cleaned;
    break;
  }
  return result;
}

function appendHtmlToTelegraphNodes(
  rawHtml: string,
  nodes: TelegraphNode[],
  options?: HtmlConversionOptions
): void {
  const cleaned = rawHtml
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, "");

  const tree = parseHtmlTree(cleaned);
  let imageCount = 0;
  const seenImgs = new Set<string>();
  let lastText = "";
  let lastWasCenteredCallout = false;

  const pushImage = (imgUrl: string) => {
    if (seenImgs.has(imgUrl) || imageCount >= MAX_IMAGES_PER_PAGE) return;
    seenImgs.add(imgUrl);
    imageCount += 1;
    lastWasCenteredCallout = false;
    nodes.push({
      tag: "figure",
      children: [{ tag: "img", attrs: { src: buildImageProxyUrl(imgUrl) } }],
    });
  };

  const emitLeafBlock = (
    tag: string,
    attrs: string,
    children: HtmlNode[],
    inheritedCenter: boolean
  ) => {
    const inlineNodes: TelegraphNode[] = [];
    const imgs: string[] = [];
    const initialFlags: InlineStyleFlags = {
      bold: /font-weight\s*:\s*(?:bold|bolder|[6-9]00)\b/i.test(attrs),
      italic: /font-style\s*:\s*italic\b/i.test(attrs),
      underline: /text-decoration(?:-line)?\s*:\s*[^;]*underline\b/i.test(attrs),
    };
    collectInlineNodesAndImages(children, initialFlags, inlineNodes, imgs, options);
    const trimmedInline = trimEdgeInlineNodes(inlineNodes);
    const text = nodePlainText(children);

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
        nodes.push({
          tag: "blockquote",
          children: trimmedInline.length > 0 ? trimmedInline : [text],
        });
      } else if (tag === "pre") {
        lastWasCenteredCallout = false;
        nodes.push({ tag: "pre", children: [text] });
      } else if (tag === "li") {
        lastWasCenteredCallout = false;
        nodes.push({
          tag: "p",
          children: ["• ", ...(trimmedInline.length > 0 ? trimmedInline : [text])],
        });
      } else {
        const isCentered = inheritedCenter || nodeHasCenter(attrs, children);
        const isAccent = nodeHasAccentColor(children, attrs);
        const isBold = nodeHasBold(children, attrs);
        const endsLikeSentence = /[。！？!?；;]$/.test(text);

        // 1. 居中的彩色/加粗短提示语（如文章导语/分节标签）-> 合并为清爽的 blockquote 提示框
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
        // 2. 彩色高亮或加粗的短小标题（如「一、登仙录体验优化」「三、秘宝相关」）-> 升级为大号粗体 h4
        else if (!endsLikeSentence && text.length <= 36 && (isAccent || isBold)) {
          lastWasCenteredCallout = false;
          nodes.push({ tag: "h4", children: [text] });
        }
        // 3. 普通正文段落 -> 保留局部加粗/斜体/下划线
        else {
          lastWasCenteredCallout = false;
          nodes.push({
            tag: "p",
            children: trimmedInline.length > 0 ? trimmedInline : [text],
          });
        }
      }
    }

    for (const imgUrl of imgs) {
      pushImage(imgUrl);
    }
  };

  const walkChildren = (children: HtmlNode[], inheritedCenter: boolean) => {
    let inlineBuffer: HtmlNode[] = [];
    const flushInlineBuffer = () => {
      if (inlineBuffer.length === 0) return;
      emitLeafBlock("p", "", inlineBuffer, inheritedCenter);
      inlineBuffer = [];
    };

    for (const child of children) {
      if (child.type === "text") {
        if (child.text.trim() || inlineBuffer.length > 0) {
          inlineBuffer.push(child);
        }
        continue;
      }

      if (child.tag === "script" || child.tag === "style" || child.tag === "noscript") {
        continue;
      }

      if (child.tag === "img") {
        flushInlineBuffer();
        const imgUrl = extractImageUrlFromAttrs(child.attrs, options);
        if (imgUrl) pushImage(imgUrl);
        continue;
      }

      if (child.tag === "hr") {
        flushInlineBuffer();
        lastWasCenteredCallout = false;
        nodes.push({ tag: "hr" });
        continue;
      }

      if (!BLOCK_TAGS.has(child.tag)) {
        inlineBuffer.push(child);
        continue;
      }

      flushInlineBuffer();

      const nextCenter = inheritedCenter || /text-align\s*:\s*center\b/i.test(child.attrs);

      if (child.tag === "pre" || /^h[1-6]$/.test(child.tag)) {
        emitLeafBlock(child.tag, child.attrs, child.children, nextCenter);
        continue;
      }

      if (child.tag === "blockquote" && !hasNestedBlock(child)) {
        emitLeafBlock("blockquote", child.attrs, child.children, nextCenter);
        continue;
      }

      if (child.tag === "li" && !hasNestedBlock(child)) {
        emitLeafBlock("li", child.attrs, child.children, nextCenter);
        continue;
      }

      if (hasNestedBlock(child)) {
        walkChildren(child.children, nextCenter);
      } else {
        emitLeafBlock(child.tag, child.attrs, child.children, nextCenter);
      }
    }

    flushInlineBuffer();
  };

  walkChildren(tree.children, false);
}

function finalizeTelegraphNodes(nodes: TelegraphNode[], sourceUrl: string): TelegraphNode[] {
  // 控制整体 JSON 体积在 Telegraph 64KB 限制以内
  const footerNodes: TelegraphNode[] = [
    { tag: "hr" },
    {
      tag: "p",
      children: [
        "原文链接：",
        { tag: "a", attrs: { href: sourceUrl }, children: [sourceUrl] },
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

/**
 * 将微信公众号 #js_content HTML 转换为合法的 Telegraph 富文本节点数组（支持 <section>/<div> 深度嵌套编辑器、标题、段落、局部加粗/下划线、引用、代码块与去防盗链图片）。
 */
export function wechatArticleToTelegraphNodes(article: WechatArticleResult): TelegraphNode[] {
  const nodes: TelegraphNode[] = [];

  if (article.publishTime) {
    nodes.push({
      tag: "aside",
      children: [`原文发布时间：${article.publishTime}`],
    });
  }

  if (article.rawContentHtml) {
    appendHtmlToTelegraphNodes(article.rawContentHtml, nodes, {
      baseUrl: article.url,
      discuzImagePriority: false,
      filterNoiseImages: false,
    });
  }

  // 若 HTML 结构全由 <section>/<div> 嵌套而非 <p>，用提取好的纯文本段落兜底
  const hasBodyNode = nodes.some((n) => typeof n === "object" && n.tag !== "aside");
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
        children: [{ tag: "img", attrs: { src: buildImageProxyUrl(imgUrl) } }],
      });
    }
  }

  return finalizeTelegraphNodes(nodes, article.url);
}

/**
 * 通用网页/论坛剪藏转 Telegraph 节点：
 * - 兼容 Discuz / COLG 懒加载图片属性优先级（zoomfile -> file -> data-src -> data-original -> src）
 * - 过滤论坛占位图/表情小图标/头像与无效协议链接
 * - 基于原文 URL 自动补全相对路径图片与超链接
 * - 支持仅传入纯文本 `text` 时的段落降级排版
 */
export function webClipToTelegraphNodes(input: WebClipInput): TelegraphNode[] {
  const nodes: TelegraphNode[] = [];

  if (input.html?.trim()) {
    appendHtmlToTelegraphNodes(input.html, nodes, {
      baseUrl: input.url,
      discuzImagePriority: true,
      filterNoiseImages: true,
    });
  }

  const hasBodyNode = nodes.some((n) => typeof n === "object" && n.tag !== "aside");
  if (!hasBodyNode && input.text?.trim()) {
    for (const para of input.text.split(/\r?\n+/)) {
      const clean = para.trim();
      if (clean) {
        nodes.push({ tag: "p", children: [clean] });
      }
    }
  }

  return finalizeTelegraphNodes(nodes, input.url);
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

  async createClipInstantView(input: WebClipInput): Promise<TelegraphPageResult> {
    const normalizedUrl = input.url.trim();
    const title = (input.title?.trim() || "网页剪藏").slice(0, 200);
    let fallbackAuthor = "Web Clipper";
    try {
      fallbackAuthor = new URL(normalizedUrl).hostname || fallbackAuthor;
    } catch {
      // keep fallback
    }
    const cleanAuthor = input.author?.trim() || null;
    const authorName = (cleanAuthor || fallbackAuthor).slice(0, 100);

    const contentHash = crypto
      .createHash("sha256")
      .update(
        `${title}\0${cleanAuthor ?? ""}\0${input.html ?? ""}\0${input.text ?? ""}`,
        "utf8"
      )
      .digest("hex")
      .slice(0, 24);
    const cacheKey = `clip:${normalizedUrl}:${contentHash}`;

    const now = Date.now();
    const cached = this.pageCache.get(cacheKey);
    if (cached && now - cached.createdAt < TELEGRAPH_CACHE_TTL_MS) {
      return { ...cached.page, cached: true };
    }

    const contentNodes = webClipToTelegraphNodes({
      ...input,
      url: normalizedUrl,
      title,
      author: cleanAuthor ?? undefined,
    });
    const accessToken = await this.getOrCreateAccessToken();

    const result = await this.postTelegraphApi("createPage", {
      access_token: accessToken,
      title,
      author_name: authorName,
      author_url: normalizedUrl,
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
      accountName: cleanAuthor,
      cached: false,
    };
    this.pageCache.set(cacheKey, { page, createdAt: now });
    return page;
  }
}
