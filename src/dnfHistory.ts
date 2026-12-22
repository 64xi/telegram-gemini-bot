import fs from "node:fs";
import path from "node:path";
import { DNF_REGIONS, type DnfGoldQuote, type DnfGoldService } from "./dnf.js";
import { getZonedParts } from "./reminders.js";

const DEFAULT_RETENTION_DAYS = 60;
const DEFAULT_SAMPLE_DELAY_MS = 350;

export interface DnfHistoryPoint {
  date: string;
  timestamp: number;
  scaleWanPerYuan: number;
  yuanPer100m: number;
  bestSellScale: number | null;
}

interface DnfHistoryFileData {
  /** regionId -> points sorted by date ascending */
  byRegion: Record<string, DnfHistoryPoint[]>;
  updatedAt: number;
}

export interface DnfRegionHistorySummary {
  id: string;
  name: string;
  provinces: string;
  points: DnfHistoryPoint[];
  latest: DnfHistoryPoint | null;
  minYuanPer100m: number | null;
  maxYuanPer100m: number | null;
  avgYuanPer100m: number | null;
  minScale: number | null;
  maxScale: number | null;
  avgScale: number | null;
}

export interface DnfHistoryReport {
  days: number;
  dates: string[];
  regions: DnfRegionHistorySummary[];
  updatedAt: number;
}

export function formatZonedDateKey(utcMs: number, timeZone: string): string {
  const p = getZonedParts(utcMs, timeZone);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

function buildRecentDateKeys(days: number, nowMs: number, timeZone: string): string[] {
  const safeDays = Math.max(1, Math.min(60, Math.floor(days)));
  const p = getZonedParts(nowMs, timeZone);
  const pad = (n: number) => String(n).padStart(2, "0");
  const keys: string[] = [];
  for (let offset = safeDays - 1; offset >= 0; offset -= 1) {
    const d = new Date(Date.UTC(p.year, p.month - 1, p.day - offset));
    keys.push(`${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`);
  }
  return keys;
}

function cutoffDateKey(retentionDays: number, nowMs: number, timeZone: string): string {
  const p = getZonedParts(nowMs, timeZone);
  const pad = (n: number) => String(n).padStart(2, "0");
  const d = new Date(Date.UTC(p.year, p.month - 1, p.day - Math.max(1, retentionDays - 1)));
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

export interface DnfHistoryStoreOptions {
  dataDir: string;
  timeZone: string;
  retentionDays?: number;
}

export class DnfHistoryStore {
  private readonly filePath: string;
  private readonly timeZone: string;
  private readonly retentionDays: number;
  private activeSamplePromise: Promise<DnfHistoryReport> | null = null;
  private lastManualSampleAt = 0;

  constructor(options: DnfHistoryStoreOptions) {
    fs.mkdirSync(options.dataDir, { recursive: true });
    this.filePath = path.join(options.dataDir, "dnf-history.json");
    this.timeZone = options.timeZone;
    this.retentionDays = options.retentionDays ?? DEFAULT_RETENTION_DAYS;
  }

  private load(): DnfHistoryFileData {
    if (!fs.existsSync(this.filePath)) {
      return { byRegion: {}, updatedAt: 0 };
    }
    try {
      const raw = fs.readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<DnfHistoryFileData>;
      const byRegion: Record<string, DnfHistoryPoint[]> = {};
      if (parsed.byRegion && typeof parsed.byRegion === "object") {
        for (const [regionId, list] of Object.entries(parsed.byRegion)) {
          if (!Array.isArray(list)) continue;
          byRegion[regionId] = list
            .filter(
              (pt): pt is DnfHistoryPoint =>
                Boolean(pt) &&
                typeof pt.date === "string" &&
                /^\d{4}-\d{2}-\d{2}$/.test(pt.date) &&
                typeof pt.scaleWanPerYuan === "number" &&
                Number.isFinite(pt.scaleWanPerYuan) &&
                pt.scaleWanPerYuan > 0
            )
            .map((pt) => ({
              date: pt.date,
              timestamp: typeof pt.timestamp === "number" ? pt.timestamp : Date.now(),
              scaleWanPerYuan: Number(pt.scaleWanPerYuan.toFixed(2)),
              yuanPer100m:
                typeof pt.yuanPer100m === "number" && Number.isFinite(pt.yuanPer100m)
                  ? Number(pt.yuanPer100m.toFixed(2))
                  : Number((10000 / pt.scaleWanPerYuan).toFixed(2)),
              bestSellScale:
                typeof pt.bestSellScale === "number" && Number.isFinite(pt.bestSellScale)
                  ? Number(pt.bestSellScale.toFixed(2))
                  : null,
            }))
            .sort((a, b) => a.date.localeCompare(b.date));
        }
      }
      return {
        byRegion,
        updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
      };
    } catch {
      return { byRegion: {}, updatedAt: 0 };
    }
  }

  private save(data: DnfHistoryFileData): void {
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf8");
    fs.renameSync(tmpPath, this.filePath);
  }

  recordQuotes(quotes: DnfGoldQuote[], nowMs: number = Date.now()): void {
    if (quotes.length === 0) return;
    const data = this.load();
    const dateKey = formatZonedDateKey(nowMs, this.timeZone);
    const minKeepDate = cutoffDateKey(this.retentionDays, nowMs, this.timeZone);

    for (const quote of quotes) {
      const scale = quote.medianBuyScale ?? quote.bestBuyScale;
      if (!scale || !Number.isFinite(scale) || scale <= 0) continue;

      const point: DnfHistoryPoint = {
        date: dateKey,
        timestamp: quote.fetchedAt || nowMs,
        scaleWanPerYuan: Number(scale.toFixed(2)),
        yuanPer100m: Number((10000 / scale).toFixed(2)),
        bestSellScale:
          quote.bestSellScale && Number.isFinite(quote.bestSellScale)
            ? Number(quote.bestSellScale.toFixed(2))
            : null,
      };

      const existing = data.byRegion[quote.region.id] ?? [];
      const filtered = existing.filter((p) => p.date >= minKeepDate && p.date !== dateKey);
      filtered.push(point);
      filtered.sort((a, b) => a.date.localeCompare(b.date));
      data.byRegion[quote.region.id] = filtered;
    }

    // 也顺手裁剪未出现在本次 quotes 里的历史大区记录
    for (const regionId of Object.keys(data.byRegion)) {
      data.byRegion[regionId] = data.byRegion[regionId]
        .filter((p) => p.date >= minKeepDate)
        .sort((a, b) => a.date.localeCompare(b.date));
    }

    data.updatedAt = nowMs;
    this.save(data);
  }

  hasSampleForDate(dateKey: string): boolean {
    const data = this.load();
    return Object.values(data.byRegion).some((list) => list.some((pt) => pt.date === dateKey));
  }

  getReport(days: number = 30, nowMs: number = Date.now()): DnfHistoryReport {
    const safeDays = Math.max(1, Math.min(60, Math.floor(days)));
    const data = this.load();
    const dates = buildRecentDateKeys(safeDays, nowMs, this.timeZone);
    const startDate = dates[0];

    const regions: DnfRegionHistorySummary[] = DNF_REGIONS.map((region) => {
      const rawPoints = (data.byRegion[region.id] ?? []).filter((p) => p.date >= startDate);
      const latest = rawPoints.length > 0 ? rawPoints[rawPoints.length - 1] : null;
      const yuans = rawPoints.map((p) => p.yuanPer100m);
      const scales = rawPoints.map((p) => p.scaleWanPerYuan);

      return {
        id: region.id,
        name: region.name,
        provinces: region.provinces,
        points: rawPoints,
        latest,
        minYuanPer100m: yuans.length > 0 ? Math.min(...yuans) : null,
        maxYuanPer100m: yuans.length > 0 ? Math.max(...yuans) : null,
        avgYuanPer100m:
          yuans.length > 0
            ? Number((yuans.reduce((s, v) => s + v, 0) / yuans.length).toFixed(2))
            : null,
        minScale: scales.length > 0 ? Math.min(...scales) : null,
        maxScale: scales.length > 0 ? Math.max(...scales) : null,
        avgScale:
          scales.length > 0
            ? Number((scales.reduce((s, v) => s + v, 0) / scales.length).toFixed(2))
            : null,
      };
    });

    return {
      days: safeDays,
      dates,
      regions,
      updatedAt: data.updatedAt,
    };
  }

  /**
   * 节流采集中枢：按顺序间隔抓取全跨区（防止瞬时并发触发源站限流），并内置防抖与并发锁。
   */
  async sampleAllRegions(
    dnfGold: DnfGoldService,
    options?: {
      forceRefresh?: boolean;
      delayMs?: number;
      minDebounceMs?: number;
      days?: number;
    }
  ): Promise<DnfHistoryReport> {
    if (this.activeSamplePromise) {
      return this.activeSamplePromise;
    }

    const now = Date.now();
    const minDebounceMs = options?.minDebounceMs ?? 15_000;
    if (now - this.lastManualSampleAt < minDebounceMs && this.hasSampleForDate(formatZonedDateKey(now, this.timeZone))) {
      return this.getReport(options?.days ?? 30, now);
    }

    const delayMs = options?.delayMs ?? DEFAULT_SAMPLE_DELAY_MS;
    const run = async (): Promise<DnfHistoryReport> => {
      const quotes: DnfGoldQuote[] = [];
      for (let i = 0; i < DNF_REGIONS.length; i += 1) {
        const region = DNF_REGIONS[i];
        try {
          const q = await dnfGold.fetchRegion(region, {
            forceRefresh: Boolean(options?.forceRefresh),
          });
          quotes.push(q);
        } catch (err) {
          console.warn(`⚠️ DNF 金价定时采样 ${region.name} 失败：`, err);
        }
        if (delayMs > 0 && i < DNF_REGIONS.length - 1) {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
      }

      if (quotes.length > 0) {
        this.recordQuotes(quotes, Date.now());
      }
      this.lastManualSampleAt = Date.now();
      return this.getReport(options?.days ?? 30, Date.now());
    };

    this.activeSamplePromise = run().finally(() => {
      this.activeSamplePromise = null;
    });
    return this.activeSamplePromise;
  }
}

export function startDnfHistoryScheduler(
  historyStore: DnfHistoryStore,
  dnfGold: DnfGoldService,
  timeZone: string,
  options?: { sampleHours?: number[]; checkIntervalMs?: number }
): () => void {
  const sampleHours = options?.sampleHours ?? [12, 20];
  const checkIntervalMs = options?.checkIntervalMs ?? 10 * 60 * 1000;
  const completedSlots = new Set<string>();
  let stopped = false;

  const tick = async () => {
    if (stopped) return;
    const now = Date.now();
    const parts = getZonedParts(now, timeZone);
    const dateKey = formatZonedDateKey(now, timeZone);

    // 首次启动若当天尚无记录，补采一次
    if (!historyStore.hasSampleForDate(dateKey)) {
      const initSlot = `${dateKey}@init`;
      if (!completedSlots.has(initSlot)) {
        completedSlots.add(initSlot);
        await historyStore
          .sampleAllRegions(dnfGold, { forceRefresh: false, minDebounceMs: 0 })
          .catch((err) => console.warn("⚠️ DNF 首次补采失败：", err));
        return;
      }
    }

    // 每天固定小时（默认 12:00 与 20:00）自动更新一次
    for (const targetHour of sampleHours) {
      if (parts.hour === targetHour) {
        const slot = `${dateKey}@${targetHour}`;
        if (!completedSlots.has(slot)) {
          completedSlots.add(slot);
          await historyStore
            .sampleAllRegions(dnfGold, { forceRefresh: true, minDebounceMs: 0 })
            .catch((err) => console.warn(`⚠️ DNF 定时采样(${slot})失败：`, err));
        }
      }
    }

    // 防止内存集合无限增长
    if (completedSlots.size > 30) {
      for (const s of completedSlots) {
        if (!s.startsWith(dateKey)) completedSlots.delete(s);
      }
    }
  };

  const initTimer = setTimeout(() => {
    void tick();
  }, 5_000);
  const timer = setInterval(() => {
    void tick();
  }, checkIntervalMs);

  return () => {
    stopped = true;
    clearTimeout(initTimer);
    clearInterval(timer);
  };
}
