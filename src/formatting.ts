import type { GroundingSource } from "./types.js";

const TELEGRAM_MAX_MESSAGE_LENGTH = 4096;

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * 将常见的 Markdown 语法安全转换为 Telegram 支持的 HTML 子集。
 * 转换过程中始终保护代码块与行内代码，并在发送失败时允许回退为纯文本。
 */
export function markdownToTelegramHtml(markdown: string): string {
  const placeholders: string[] = [];
  const stash = (html: string): string => {
    const token = `\u0000TGPH${placeholders.length}\u0000`;
    placeholders.push(html);
    return token;
  };

  // 1. 提取围栏代码块 ```lang\n...\n```
  let text = markdown.replace(/```([a-zA-Z0-9_+-]*)\n?([\s\S]*?)```/g, (_match, lang: string, code: string) => {
    const cleanCode = escapeHtml(code.replace(/\n$/, ""));
    if (lang) {
      return stash(`<pre><code class="language-${escapeHtml(lang)}">${cleanCode}</code></pre>`);
    }
    return stash(`<pre><code>${cleanCode}</code></pre>`);
  });

  // 2. 提取行内代码 `code`
  text = text.replace(/`([^`\n]+)`/g, (_match, code: string) => {
    return stash(`<code>${escapeHtml(code)}</code>`);
  });

  // 3. 转义剩余纯文本中的 HTML 特殊字符
  text = escapeHtml(text);

  // 4. Markdown 链接 [text](https://...)
  text = text.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_match, label: string, url: string) => {
    return `<a href="${url}">${label}</a>`;
  });

  // 5. 标题 (# Title -> 粗体)
  text = text.replace(/^#{1,6}\s+(.+)$/gm, "<b>$1</b>");

  // 6. 粗体 **text** 与 __text__
  text = text.replace(/\*\*([^\n*]+(?:\*(?!\*)[^\n*]*)*)\*\*/g, "<b>$1</b>");
  text = text.replace(/__([^\n_]+)__/g, "<b>$1</b>");

  // 7. 删除线 ~~text~~
  text = text.replace(/~~([^\n~]+)~~/g, "<s>$1</s>");

  // 8. 斜体 *text*（避免误伤无序列表行首 "* "）
  text = text.replace(/(^|[^\w*])\*([^\s*\n](?:[^\n*]*[^\s*\n])?)\*(?!\*)/gm, "$1<i>$2</i>");

  // 9. 引用块 > text
  text = text.replace(/^&gt;\s?(.+)$/gm, "<blockquote>$1</blockquote>");

  // 10. 还原代码块占位符
  text = text.replace(/\u0000TGPH(\d+)\u0000/g, (_match, idx: string) => placeholders[Number(idx)] ?? "");

  return text;
}

export function formatSourcesMarkdown(sources: GroundingSource[]): string {
  if (sources.length === 0) return "";
  const lines = sources.slice(0, 6).map((source, index) => {
    const safeTitle = source.title.replace(/[\[\]()]/g, "").trim() || source.uri;
    return `${index + 1}. [${safeTitle}](${source.uri})`;
  });
  return `\n\n---\n🔎 参考来源：\n${lines.join("\n")}`;
}

export function splitTextChunks(text: string, maxLength: number = TELEGRAM_MAX_MESSAGE_LENGTH - 200): string[] {
  if (text.length <= maxLength) {
    return [text];
  }

  const chunks: string[] = [];
  let remaining = text;

  while (remaining.length > maxLength) {
    let splitAt = remaining.lastIndexOf("\n\n", maxLength);
    if (splitAt < maxLength * 0.4) {
      splitAt = remaining.lastIndexOf("\n", maxLength);
    }
    if (splitAt < maxLength * 0.4) {
      splitAt = remaining.lastIndexOf(" ", maxLength);
    }
    if (splitAt <= 0) {
      splitAt = maxLength;
    }

    chunks.push(remaining.slice(0, splitAt).trimEnd());
    remaining = remaining.slice(splitAt).trimStart();
  }

  if (remaining.length > 0) {
    chunks.push(remaining);
  }

  return chunks;
}
