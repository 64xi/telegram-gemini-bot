export interface StickerItemLike {
  file_id: string;
  emoji?: string;
  custom_emoji_id?: string;
}

export interface StickerSetLike {
  name: string;
  sticker_type?: string;
  stickers: StickerItemLike[];
}

export interface StickerSetApiLike {
  getStickerSet(name: string): Promise<StickerSetLike>;
}

export interface CustomEmojiEntry {
  customEmojiId: string;
  fallbackEmoji: string;
}

export interface StickerCatalogStats {
  stickerCount: number;
  stickerEmojiCount: number;
  customEmojiCount: number;
  loadedStickerSets: string[];
  loadedCustomEmojiSets: string[];
}

export interface ReplyDirectives {
  cleanText: string;
  stickerEmoji?: string;
  reactEmoji?: string;
}

/**
 * Telegram Bot API 标准免费消息表态（Reaction）表情集合。
 */
export const SUPPORTED_REACTION_EMOJIS = new Set<string>([
  "👍",
  "👎",
  "❤️",
  "🔥",
  "🥰",
  "👏",
  "😁",
  "🤔",
  "🤯",
  "😱",
  "🤬",
  "😢",
  "🎉",
  "🤩",
  "🤮",
  "💩",
  "🙏",
  "👌",
  "🕊",
  "🤡",
  "🥱",
  "🥴",
  "😍",
  "🐳",
  "❤️‍🔥",
  "🌚",
  "🌭",
  "💯",
  "🤣",
  "⚡",
  "🍌",
  "🏆",
  "💔",
  "🤨",
  "😐",
  "🍓",
  "🍾",
  "💋",
  "🖕",
  "😈",
  "😴",
  "😭",
  "🤓",
  "👻",
  "👨‍💻",
  "👀",
  "🎃",
  "🙈",
  "😇",
  "😨",
  "🤝",
  "✍️",
  "🤗",
  "🫡",
  "🎅",
  "🎄",
  "☃️",
  "💅",
  "🤪",
  "🗿",
  "🆒",
  "💘",
  "🙉",
  "🦄",
  "😘",
  "💊",
  "🙊",
  "😎",
  "👾",
  "🤷‍♂️",
  "🤷",
  "🤷‍♀️",
  "😡",
]);

const EMOJI_SEQUENCE_SOURCE =
  "(?:\\p{Extended_Pictographic}(?:\\uFE0F|\\p{Emoji_Modifier})?(?:\\u200D\\p{Extended_Pictographic}(?:\\uFE0F|\\p{Emoji_Modifier})?)*)";
const FIRST_EMOJI_REGEX = new RegExp(EMOJI_SEQUENCE_SOURCE, "u");
const PURE_SHORT_EMOJI_REGEX = new RegExp(`^(?:${EMOJI_SEQUENCE_SOURCE}\\s*){1,2}$`, "u");

const SUPPORTED_REACTION_BY_NORMALIZED = new Map<string, string>(
  Array.from(SUPPORTED_REACTION_EMOJIS).map((emoji) => [normalizeEmoji(emoji), emoji])
);

export function normalizeEmoji(emoji: string): string {
  return emoji.trim().replace(/\uFE0F/g, "");
}

export function extractFirstEmoji(text: string): string | undefined {
  const match = text.match(FIRST_EMOJI_REGEX);
  return match?.[0];
}

export function toSupportedReactionEmoji(emoji: string): string | undefined {
  const trimmed = emoji.trim();
  if (!trimmed) return undefined;
  if (SUPPORTED_REACTION_EMOJIS.has(trimmed)) {
    return trimmed;
  }
  const normalized = normalizeEmoji(trimmed);
  return SUPPORTED_REACTION_BY_NORMALIZED.get(normalized);
}

/**
 * 中英文常见情绪/语义关键词到候选 Emoji 列表的映射，用于访客模式直出贴纸匹配。
 */
export const KEYWORD_EMOJI_MAP: Array<{ keywords: string[]; emojis: string[] }> = [
  { keywords: ["笑死", "哈哈", "搞笑", "沙雕", "乐", "逗", "laugh", "lol", "haha", "funny"], emojis: ["😂", "🤣", "😆", "😹"] },
  { keywords: ["狂笑", "笑哭", "爆笑", "rofl", "lmao"], emojis: ["🤣", "😂", "😹"] },
  { keywords: ["开心", "高兴", "快乐", "嘻嘻", "微笑", "happy", "smile"], emojis: ["😄", "😁", "😊", "🥳"] },
  { keywords: ["赞", "点赞", "牛", "厉害", "棒", "不错", "同意", "666", "good", "nice", "great"], emojis: ["👍", "👌", "👏", "💯"] },
  { keywords: ["踩", "不行", "差评", "反对", "bad", "nope"], emojis: ["👎", "🙅"] },
  { keywords: ["爱", "喜欢", "比心", "爱你", "么么", "love", "heart"], emojis: ["❤️", "🥰", "😍", "😘", "💕"] },
  { keywords: ["心动", "花痴", "好帅", "好美", "crush"], emojis: ["😍", "🥰", "🤩"] },
  { keywords: ["亲亲", "飞吻", "mua", "kiss"], emojis: ["😘", "😚", "😙"] },
  { keywords: ["哭", "难过", "伤心", "委屈", "破防", "泪", "悲伤", "cry", "sad"], emojis: ["😭", "😢", "🥺", "😿"] },
  { keywords: ["流泪", "呜呜", "好惨"], emojis: ["😢", "😭", "😿"] },
  { keywords: ["无语", "翻白眼", "服了", "speechless", "eyeroll"], emojis: ["🙄", "😑", "😐", "🤦", "😅"] },
  { keywords: ["尴尬", "汗", "社死", "流汗", "awkward", "sweat"], emojis: ["😅", "😓", "😬"] },
  { keywords: ["思考", "疑惑", "想想", "问号", "沉思", "think", "hmm"], emojis: ["🤔", "🧐", "❓"] },
  { keywords: ["震惊", "卧槽", "离谱", "炸裂", "惊呆", "wow", "shock", "omg"], emojis: ["🤯", "😱", "😮", "😳"] },
  { keywords: ["害怕", "吓死", "惊恐", "吓人", "炸毛", "吓坏", "慌", "scared", "afraid", "fear"], emojis: ["😱", "😨", "😰", "🙀", "😖"] },
  { keywords: ["生气", "怒", "气死", "愤怒", "火大", "angry", "mad"], emojis: ["😡", "🤬", "😠", "💢"] },
  { keywords: ["庆祝", "恭喜", "撒花", "派对", "干杯", "party", "congrats"], emojis: ["🎉", "🥳", "🎊", "🥂"] },
  { keywords: ["火", "燃", "绝了", "太强", "牛逼", "fire", "lit"], emojis: ["🔥", "⚡", "💥"] },
  { keywords: ["鼓掌", "拍手", "啪啪", "clap"], emojis: ["👏", "🙌"] },
  { keywords: ["谢谢", "感谢", "拜托", "求求", "合十", "thanks", "please"], emojis: ["🙏", "🙇", "🥹"] },
  { keywords: ["酷", "帅", "墨镜", "大佬", "cool", "swag"], emojis: ["😎", "🕶️"] },
  { keywords: ["困", "睡", "晚安", "好累", "犯困", "sleep", "tired"], emojis: ["😴", "🥱", "😪"] },
  { keywords: ["抱抱", "安慰", "贴贴", "拥抱", "hug"], emojis: ["🤗", "🫂", "🥰"] },
  { keywords: ["吐", "恶心", "yue", "呕", "vomit"], emojis: ["🤮", "🤢"] },
  { keywords: ["小丑", "竟是我自己", "clown"], emojis: ["🤡"] },
  { keywords: ["偷看", "吃瓜", "盯", "看戏", "eyes", "peek"], emojis: ["👀", "🫣"] },
  { keywords: ["满分", "一百", "100", "完美", "perfect"], emojis: ["💯", "🏆"] },
  { keywords: ["鬼", "幽灵", "吓", "ghost"], emojis: ["👻"] },
  { keywords: ["猫", "猫咪", "喵", "cat", "meow"], emojis: ["🐱", "😺", "😹", "🙀", "😿"] },
  { keywords: ["狗", "狗狗", "汪", "dog"], emojis: ["🐶", "🐕"] },
  { keywords: ["鸭", "鸭子", "duck"], emojis: ["🦆"] },
  { keywords: ["猴子", "捂眼", "没眼看"], emojis: ["🙈", "🙊", "🙉"] },
  { keywords: ["星星眼", "崇拜", "期待", "star"], emojis: ["🤩", "✨"] },
  { keywords: ["敬礼", "收到", "salute"], emojis: ["🫡"] },
  { keywords: ["摊手", "没办法", "随缘", "shrug"], emojis: ["🤷", "🤷‍♂️", "🤷‍♀️"] },
];

const QUESTION_GUARD_REGEX =
  /(?:怎么|如何|为什么|为啥|啥是|什么是|教程|制作|生成|推荐哪个|哪个好|哪里|解释|意思|含义|代表|吗[?？]?$|[?？])/;
const EXPLICIT_STICKER_COMMAND_REGEX =
  /^(?:\/st|\/sticker|\/表情|\/贴纸)(?:@[a-zA-Z0-9_]+)?(?:\s+([\s\S]*))?$/i;
const EXPLICIT_STICKER_PHRASE_REGEX =
  /(?:^(?:给我|帮我|请)?(?:发|来|给|丢|整|配|回|要|求|换|再来)(?:我)?(?:一)?(?:个|张|枚|组)?.*(?:表情包|贴纸|表情|sticker)[吧呀啊呗嘛呢哦哈！!。~～]*$|^(?:[\u4e00-\u9fa5a-zA-Z0-9_\s]{0,14})(?:表情包|贴纸|表情|sticker)[吧呀啊呗嘛呢哦哈！!。~～]*$)/i;

/**
 * 识别访客模式下明确的“直出贴纸”意图，避免等待 Gemini 响应导致 guest_query_id 超时。
 */
export function parseGuestStickerIntent(rawText: string): { query: string } | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  const cmdMatch = trimmed.match(EXPLICIT_STICKER_COMMAND_REGEX);
  if (cmdMatch) {
    return { query: (cmdMatch[1] ?? "").trim() };
  }

  if (PURE_SHORT_EMOJI_REGEX.test(trimmed)) {
    return { query: trimmed };
  }

  if (trimmed.length <= 30 && !QUESTION_GUARD_REGEX.test(trimmed) && EXPLICIT_STICKER_PHRASE_REGEX.test(trimmed)) {
    const cleaned = trimmed
      .replace(/^(?:给我|帮我|请)?(?:发|来|给|丢|整|配|回|要|求|换|再来)(?:我)?(?:一)?(?:个|张|枚|组)?/i, "")
      .replace(/(?:的)?(?:表情包|贴纸|表情|sticker)[吧呀啊呗嘛呢哦哈！!。~～]*$/gi, "")
      .trim();
    return { query: cleaned || trimmed };
  }

  return null;
}

/**
 * 在流式刷新预览时，剥离已完成或尚未闭合的 `[[sticker:...]]` / `[[react:...]]` 控制标签。
 */
export function stripPendingControlTags(text: string): string {
  return text
    .replace(/\[\[\s*(?:sticker|react)\s*:[^\]\n]*\]\]/gi, "")
    .replace(/\[\[(?:[^\]]*)?$/s, "")
    .replace(/[ \t]+\n/g, "\n")
    .trimEnd();
}

const STICKER_TAG_REGEX = /\[\[\s*sticker\s*:\s*([^\]\n]+?)\s*\]\]/gi;
const REACT_TAG_REGEX = /\[\[\s*react\s*:\s*([^\]\n]+?)\s*\]\]/gi;

/**
 * 提取并移除回复中的 `[[sticker:...]]` 与 `[[react:...]]` 控制标签。
 */
export function extractReplyDirectives(text: string): ReplyDirectives {
  let stickerEmoji: string | undefined;
  let reactEmoji: string | undefined;

  for (const match of text.matchAll(STICKER_TAG_REGEX)) {
    const candidate = extractFirstEmoji(match[1] ?? "");
    if (candidate) {
      stickerEmoji = candidate;
    }
  }

  for (const match of text.matchAll(REACT_TAG_REGEX)) {
    const candidate = extractFirstEmoji(match[1] ?? "");
    const supported = candidate ? toSupportedReactionEmoji(candidate) : undefined;
    if (supported) {
      reactEmoji = supported;
    }
  }

  const cleanText = text
    .replace(STICKER_TAG_REGEX, "")
    .replace(REACT_TAG_REGEX, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return {
    cleanText,
    stickerEmoji,
    reactEmoji,
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function pickRandom<T>(items: T[]): T | undefined {
  if (items.length === 0) return undefined;
  return items[Math.floor(Math.random() * items.length)];
}

interface IndexedSticker {
  fileId: string;
  setIndex: number;
}

function pickHighestPrioritySticker(items: IndexedSticker[]): string | undefined {
  if (items.length === 0) return undefined;
  let minSetIndex = items[0].setIndex;
  for (const item of items) {
    if (item.setIndex < minSetIndex) {
      minSetIndex = item.setIndex;
    }
  }
  const topCandidates = items
    .filter((item) => item.setIndex === minSetIndex)
    .map((item) => item.fileId);
  return pickRandom(topCandidates);
}

/**
 * 缓存 Telegram 官方/公开贴纸包与自定义表情包索引。
 */
export class StickerCatalog {
  private readonly stickersByEmoji = new Map<string, IndexedSticker[]>();
  private readonly stickerDisplayEmojis = new Map<string, string>();
  private readonly allStickers: IndexedSticker[] = [];
  private readonly customEmojiByEmoji = new Map<string, CustomEmojiEntry>();
  private readonly loadedStickerSets: string[] = [];
  private readonly loadedCustomEmojiSets: string[] = [];

  private addRegularSticker(fileId: string, setIndex: number, rawEmoji?: string): void {
    if (!fileId) return;
    const entry: IndexedSticker = { fileId, setIndex };
    this.allStickers.push(entry);
    const emoji = rawEmoji?.trim();
    if (!emoji) return;
    const key = normalizeEmoji(emoji);
    if (!key) return;

    const existing = this.stickersByEmoji.get(key);
    if (existing) {
      if (!existing.some((item) => item.fileId === fileId)) {
        existing.push(entry);
      }
    } else {
      this.stickersByEmoji.set(key, [entry]);
      this.stickerDisplayEmojis.set(key, emoji);
    }
  }

  private addCustomEmoji(customEmojiId: string, rawEmoji?: string): void {
    const fallbackEmoji = rawEmoji?.trim();
    if (!customEmojiId || !fallbackEmoji) return;
    const key = normalizeEmoji(fallbackEmoji);
    if (!key || this.customEmojiByEmoji.has(key)) return;
    this.customEmojiByEmoji.set(key, {
      customEmojiId,
      fallbackEmoji,
    });
  }

  async loadSets(
    api: StickerSetApiLike,
    stickerSetNames: string[],
    customEmojiSetNames: string[]
  ): Promise<void> {
    for (let setIndex = 0; setIndex < stickerSetNames.length; setIndex += 1) {
      const setName = stickerSetNames[setIndex];
      try {
        const set = await api.getStickerSet(setName);
        if (set.sticker_type === "custom_emoji") {
          let added = 0;
          for (const item of set.stickers) {
            if (item.custom_emoji_id && item.emoji) {
              this.addCustomEmoji(item.custom_emoji_id, item.emoji);
              added += 1;
            }
          }
          if (added > 0) {
            this.loadedCustomEmojiSets.push(setName);
          }
        } else {
          for (const item of set.stickers) {
            this.addRegularSticker(item.file_id, setIndex, item.emoji);
          }
          if (set.stickers.length > 0) {
            this.loadedStickerSets.push(setName);
          }
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`⚠️ 加载贴纸包 "${setName}" 失败（已跳过）：${message}`);
      }
    }

    for (const setName of customEmojiSetNames) {
      try {
        const set = await api.getStickerSet(setName);
        let added = 0;
        for (const item of set.stickers) {
          if (item.custom_emoji_id && item.emoji) {
            this.addCustomEmoji(item.custom_emoji_id, item.emoji);
            added += 1;
          }
        }
        if (added > 0 && !this.loadedCustomEmojiSets.includes(setName)) {
          this.loadedCustomEmojiSets.push(setName);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`⚠️ 加载动态表情包 "${setName}" 失败（已跳过）：${message}`);
      }
    }
  }

  hasStickers(): boolean {
    return this.allStickers.length > 0;
  }

  hasCustomEmojis(): boolean {
    return this.customEmojiByEmoji.size > 0;
  }

  getStats(): StickerCatalogStats {
    return {
      stickerCount: this.allStickers.length,
      stickerEmojiCount: this.stickersByEmoji.size,
      customEmojiCount: this.customEmojiByEmoji.size,
      loadedStickerSets: [...this.loadedStickerSets],
      loadedCustomEmojiSets: [...this.loadedCustomEmojiSets],
    };
  }

  pickStickerByEmoji(emoji: string): string | undefined {
    const key = normalizeEmoji(emoji);
    if (!key) return undefined;
    const list = this.stickersByEmoji.get(key);
    return list ? pickHighestPrioritySticker(list) : undefined;
  }

  private collectCandidateItems(text: string): IndexedSticker[] {
    const items: IndexedSticker[] = [];
    const seenFileIds = new Set<string>();

    const addFromEmoji = (emoji: string): void => {
      const list = this.stickersByEmoji.get(normalizeEmoji(emoji));
      if (!list) return;
      for (const entry of list) {
        if (!seenFileIds.has(entry.fileId)) {
          seenFileIds.add(entry.fileId);
          items.push(entry);
        }
      }
    };

    const directEmoji = extractFirstEmoji(text);
    if (directEmoji) {
      addFromEmoji(directEmoji);
    }

    const lower = text.toLowerCase();
    for (const entry of KEYWORD_EMOJI_MAP) {
      if (entry.keywords.some((kw) => lower.includes(kw))) {
        for (const emoji of entry.emojis) {
          addFromEmoji(emoji);
        }
      }
    }
    return items;
  }

  resolveStickerForQuery(query: string, fallbackContext?: string): string | undefined {
    if (!this.hasStickers()) return undefined;

    const trimmedQuery = query.trim();
    if (trimmedQuery) {
      const direct = this.pickStickerByEmoji(trimmedQuery);
      if (direct) return direct;

      const candidates = this.collectCandidateItems(trimmedQuery);
      const picked = pickHighestPrioritySticker(candidates);
      if (picked) return picked;
    }

    if (fallbackContext?.trim()) {
      const contextCandidates = this.collectCandidateItems(fallbackContext);
      const picked = pickHighestPrioritySticker(contextCandidates);
      if (picked) return picked;
    }

    return pickHighestPrioritySticker(this.allStickers);
  }

  /**
   * 将 Telegram HTML 正文中（非标签、非代码块内的）标准 Emoji 升级为 `<tg-emoji>` 动态自定义表情。
   */
  enhanceHtmlWithCustomEmojis(html: string, maxReplacements: number = 12): string {
    if (!this.hasCustomEmojis() || maxReplacements <= 0) {
      return html;
    }

    const variantToEntry = new Map<string, CustomEmojiEntry>();
    for (const entry of this.customEmojiByEmoji.values()) {
      variantToEntry.set(entry.fallbackEmoji, entry);
      const stripped = normalizeEmoji(entry.fallbackEmoji);
      if (stripped && !variantToEntry.has(stripped)) {
        variantToEntry.set(stripped, entry);
      }
    }

    const variants = Array.from(variantToEntry.keys()).sort((a, b) => b.length - a.length);
    if (variants.length === 0) {
      return html;
    }

    const emojiRegex = new RegExp(variants.map(escapeRegExp).join("|"), "g");
    const segments = html.split(/(<pre[\s\S]*?<\/pre>|<code[\s\S]*?<\/code>|<[^>]+>)/g);

    let replacements = 0;
    return segments
      .map((segment) => {
        if (!segment || segment.startsWith("<")) {
          return segment;
        }
        if (replacements >= maxReplacements) {
          return segment;
        }
        return segment.replace(emojiRegex, (matched) => {
          if (replacements >= maxReplacements) {
            return matched;
          }
          const entry = variantToEntry.get(matched);
          if (!entry) {
            return matched;
          }
          replacements += 1;
          return `<tg-emoji emoji-id="${entry.customEmojiId}">${entry.fallbackEmoji}</tg-emoji>`;
        });
      })
      .join("");
  }

  buildPromptAddendum(mode: "chat" | "guest"): string {
    const customList = Array.from(this.customEmojiByEmoji.values())
      .slice(0, 20)
      .map((e) => e.fallbackEmoji)
      .join(" ");
    const stickerList = Array.from(this.stickerDisplayEmojis.values())
      .slice(0, 20)
      .join(" ");

    if (mode === "guest") {
      const lines = [
        "[Telegram 表情表达说明（访客模式）]",
        "你可以在文字中适度自然地使用常见 Emoji 让语气更生动（但不要堆砌）。",
        "注意：访客模式下每次只能发送当前这一条消息，不要假装已经单独发了一张贴纸或图片。",
      ];
      if (customList) {
        lines.push(`优先使用这些与系统动态表情匹配的 Emoji：${customList}`);
      }
      lines.push(
        "若对方只是发来调侃、寒暄或情绪表达，且最适合只用一个表情回应时，可以直接只回复单个标准 Emoji（例如 😂、🎉、👍、🤔），Telegram 会自动放大播放动画。"
      );
      return lines.join("\n");
    }

    const lines = [
      "[Telegram 表情包与表态说明]",
      "你可以在文字中适度自然地使用常见 Emoji。",
    ];
    if (customList) {
      lines.push(`文本中优先选用这些支持动态渲染的 Emoji：${customList}`);
    }
    if (this.hasStickers() || true) {
      lines.push(
        "仅在情绪、玩笑或赞同非常契合时（不要每条都加），可在整段回复的最后一行附带以下隐藏标签（系统会自动转为真实贴纸或消息表态）："
      );
      if (stickerList) {
        lines.push(`- 发送贴纸：[[sticker:<emoji>]]（可用表情：${stickerList}）`);
      }
      lines.push(
        "- 对用户消息点表态：[[react:<emoji>]]（常用：👍 ❤️ 🔥 😂 😭 🤔 🤯 🎉 👏 🙏 😎）"
      );
    }
    return lines.join("\n");
  }
}
