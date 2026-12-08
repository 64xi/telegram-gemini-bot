export interface DnfRegionDef {
  id: string;
  name: string;
  areaId: number;
  serverId: number;
  sampleServer: string;
  provinces: string;
  aliases: string[];
}

export interface DnfGoldQuote {
  region: DnfRegionDef;
  /** 买金挂单比例列表（1元=多少万金，数字越大买金越划算） */
  buyScales: number[];
  /** 卖金/收货比例列表（1元=多少万金，数字越小卖金越划算） */
  sellScales: number[];
  /** 买金最高比例（首单可能是小额引流单） */
  bestBuyScale: number | null;
  /** 买金主流参考比例（前 5 单中位数，避免被小额引流单误导） */
  medianBuyScale: number | null;
  /** 卖金最优收货比例（最小数字 = 1 亿换最多元） */
  bestSellScale: number | null;
  sourceUrl: string;
  fetchedAt: number;
  mergedNote?: string;
}

export const DNF_REGIONS: DnfRegionDef[] = [
  {
    id: "kua1",
    name: "跨1",
    areaId: 2322,
    serverId: 24986,
    sampleServer: "广东1区",
    provinces: "广东、广西",
    aliases: ["1", "一", "跨1", "跨一", "跨1区", "跨一区", "kua1", "广东", "广西"],
  },
  {
    id: "kua2",
    name: "跨2",
    areaId: 2326,
    serverId: 25010,
    sampleServer: "湖北1区",
    provinces: "湖北、湖南",
    aliases: ["2", "二", "跨2", "跨二", "跨2区", "跨二区", "kua2", "湖北", "湖南"],
  },
  {
    id: "kua3a",
    name: "跨3A",
    areaId: 2324,
    serverId: 25054,
    sampleServer: "四川1区",
    provinces: "四川、西北、新疆",
    aliases: ["3a", "三a", "跨3a", "跨三a", "跨3a区", "跨三a区", "kua3a", "四川", "西北", "新疆"],
  },
  {
    id: "kua3b",
    name: "跨3B",
    areaId: 2342,
    serverId: 25049,
    sampleServer: "陕西1区",
    provinces: "陕西、西南、重庆、云贵",
    aliases: ["3b", "三b", "跨3b", "跨三b", "跨3b区", "跨三b区", "kua3b", "陕西", "西南", "重庆", "云贵"],
  },
  {
    id: "kua5",
    name: "跨5",
    areaId: 2331,
    serverId: 25018,
    sampleServer: "上海1区",
    provinces: "上海、江苏、浙江、安徽、福建、江西（含原跨4）",
    aliases: [
      "5",
      "五",
      "跨5",
      "跨五",
      "跨5区",
      "跨五区",
      "kua5",
      "上海",
      "江苏",
      "浙江",
      "安徽",
      "福建",
      "江西",
    ],
  },
  {
    id: "kua6",
    name: "跨6",
    areaId: 2323,
    serverId: 25076,
    sampleServer: "北京1区",
    provinces: "北京、山东、河南、河北、山西、华北、东北、辽宁、吉林、黑龙江（含原跨8）",
    aliases: [
      "6",
      "六",
      "跨6",
      "跨六",
      "跨6区",
      "跨六区",
      "kua6",
      "北京",
      "山东",
      "河南",
      "河北",
      "山西",
      "华北",
      "东北",
      "辽宁",
      "吉林",
      "黑龙江",
    ],
  },
  {
    id: "kua7",
    name: "跨7",
    areaId: 2345,
    serverId: 25071,
    sampleServer: "天津1区",
    provinces: "天津、内蒙古",
    aliases: ["7", "七", "跨7", "跨七", "跨7区", "跨七区", "kua7", "天津", "内蒙古", "内蒙"],
  },
];

const MERGED_REGION_MAP: Record<string, { targetId: string; note: string }> = {
  "4": { targetId: "kua5", note: "原跨4已合入跨5" },
  四: { targetId: "kua5", note: "原跨4已合入跨5" },
  跨4: { targetId: "kua5", note: "原跨4已合入跨5" },
  跨四: { targetId: "kua5", note: "原跨4已合入跨5" },
  跨4区: { targetId: "kua5", note: "原跨4已合入跨5" },
  跨四区: { targetId: "kua5", note: "原跨4已合入跨5" },
  kua4: { targetId: "kua5", note: "原跨4已合入跨5" },
  "8": { targetId: "kua6", note: "原跨8已合入跨6" },
  八: { targetId: "kua6", note: "原跨8已合入跨6" },
  跨8: { targetId: "kua6", note: "原跨8已合入跨6" },
  跨八: { targetId: "kua6", note: "原跨8已合入跨6" },
  跨8区: { targetId: "kua6", note: "原跨8已合入跨6" },
  跨八区: { targetId: "kua6", note: "原跨8已合入跨6" },
  kua8: { targetId: "kua6", note: "原跨8已合入跨6" },
};

export function resolveDnfRegion(
  query: string
): { region: DnfRegionDef; mergedNote?: string } | null {
  const normalized = query.trim().toLowerCase().replace(/\s+/g, "");
  if (!normalized) return null;

  const merged = MERGED_REGION_MAP[normalized];
  if (merged) {
    const target = DNF_REGIONS.find((r) => r.id === merged.targetId);
    if (target) {
      return { region: target, mergedNote: merged.note };
    }
  }

  for (const region of DNF_REGIONS) {
    if (region.id === normalized || region.aliases.includes(normalized)) {
      return { region };
    }
  }

  // 模糊匹配省份名（如 "广东一区" / "北京1区"）
  for (const region of DNF_REGIONS) {
    if (region.aliases.some((alias) => alias.length >= 2 && normalized.includes(alias))) {
      return { region };
    }
  }

  return null;
}

export function buildUu898RegionUrl(region: DnfRegionDef): string {
  return `https://www.uu898.com/newTrade-95-c-3-${region.areaId}-s${region.serverId}/`;
}

export function parseUu898GoldHtml(html: string): {
  buyScales: number[];
  sellScales: number[];
} {
  const buyMatches = [
    ...html.matchAll(/每一元人民币对应的物品数量。">\s*<span>1元=([\d.]+)万金<\/span>/g),
  ];
  const sellMatches = [
    ...html.matchAll(/收货比例：<\/label>\s*<span[^>]*>1元=([\d.]+)万金<\/span>/g),
  ];

  const buyScales = buyMatches
    .map((m) => Number.parseFloat(m[1]))
    .filter((n) => Number.isFinite(n) && n > 1 && n < 10000);

  const sellScales = sellMatches
    .map((m) => Number.parseFloat(m[1]))
    .filter((n) => Number.isFinite(n) && n > 1 && n < 10000);

  return { buyScales, sellScales };
}

function computeMedian(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function yuanPer100m(scaleWanPerYuan: number | null): string {
  if (!scaleWanPerYuan || scaleWanPerYuan <= 0) return "--";
  // 1 亿金币 = 10,000 万金
  return `¥${(10000 / scaleWanPerYuan).toFixed(2)}`;
}

export function formatScale(scale: number | null): string {
  if (!scale || !Number.isFinite(scale)) return "--";
  return `1:${scale.toFixed(2)}`;
}

export type DnfHtmlFetcher = (url: string) => Promise<string>;

const DEFAULT_CACHE_TTL_MS = 60_000;
const FETCH_TIMEOUT_MS = 10_000;

async function defaultFetchHtml(url: string): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "zh-CN,zh;q=0.9",
      },
    });
    if (!res.ok) {
      throw new Error(`UU898 返回 HTTP ${res.status}`);
    }
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

export interface DnfGoldServiceOptions {
  fetcher?: DnfHtmlFetcher;
  cacheTtlMs?: number;
}

export class DnfGoldService {
  private readonly fetcher: DnfHtmlFetcher;
  private readonly cacheTtlMs: number;
  private readonly cache = new Map<string, DnfGoldQuote>();

  constructor(options: DnfGoldServiceOptions = {}) {
    this.fetcher = options.fetcher ?? defaultFetchHtml;
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  }

  async fetchRegion(
    region: DnfRegionDef,
    options?: { forceRefresh?: boolean; mergedNote?: string }
  ): Promise<DnfGoldQuote> {
    const now = Date.now();
    const cached = this.cache.get(region.id);
    if (!options?.forceRefresh && cached && now - cached.fetchedAt < this.cacheTtlMs) {
      return options?.mergedNote ? { ...cached, mergedNote: options.mergedNote } : cached;
    }

    const sourceUrl = buildUu898RegionUrl(region);
    const html = await this.fetcher(sourceUrl);
    const { buyScales, sellScales } = parseUu898GoldHtml(html);

    if (buyScales.length === 0 && sellScales.length === 0) {
      throw new Error(`暂未解析到 ${region.name} 的实时挂单数据（数据源可能临时波动）。`);
    }

    const sortedBuy = [...buyScales].sort((a, b) => b - a);
    const sortedSell = [...sellScales].sort((a, b) => a - b);

    const quote: DnfGoldQuote = {
      region,
      buyScales: sortedBuy.slice(0, 8),
      sellScales: sortedSell.slice(0, 5),
      bestBuyScale: sortedBuy[0] ?? null,
      medianBuyScale: computeMedian(sortedBuy.slice(0, 5)),
      bestSellScale: sortedSell[0] ?? null,
      sourceUrl,
      fetchedAt: now,
      mergedNote: options?.mergedNote,
    };

    this.cache.set(region.id, quote);
    return quote;
  }

  async fetchAllRegions(forceRefresh = false): Promise<DnfGoldQuote[]> {
    const settled = await Promise.allSettled(
      DNF_REGIONS.map((region) => this.fetchRegion(region, { forceRefresh }))
    );
    const quotes: DnfGoldQuote[] = [];
    for (const item of settled) {
      if (item.status === "fulfilled") {
        quotes.push(item.value);
      }
    }
    if (quotes.length === 0) {
      throw new Error("未能获取到任何跨区的实时金价，请稍后重试。");
    }
    return quotes;
  }
}
