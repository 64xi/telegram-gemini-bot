import fs from "node:fs";
import path from "node:path";

export interface HolidayDayRecord {
  name: string;
  date: string; // YYYY-MM-DD
  isOffDay: boolean;
}

export interface HolidayYearFile {
  year: number;
  days: HolidayDayRecord[];
  fetchedAt?: number;
}

export interface DayWorkdayInfo {
  dateKey: string;
  isWorkday: boolean;
  isOffDay: boolean;
  holidayName?: string;
  isMakeupWorkday: boolean;
}

const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const FAILED_RETRY_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 6000;

function formatDateKey(year: number, month: number, day: number): string {
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function getDayOfWeek(year: number, month: number, day: number): number {
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay(); // 0=周日..6=周六
}

export type HolidayFetcher = (year: number) => Promise<HolidayDayRecord[] | null>;

async function defaultFetchHolidayYear(year: number): Promise<HolidayDayRecord[] | null> {
  const urls = [
    `https://raw.githubusercontent.com/NateScarlet/holiday-cn/master/${year}.json`,
    `https://fastly.jsdelivr.net/gh/NateScarlet/holiday-cn@master/${year}.json`,
    `https://cdn.jsdelivr.net/gh/NateScarlet/holiday-cn@master/${year}.json`,
  ];

  for (const url of urls) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        signal: controller.signal,
        headers: { Accept: "application/json" },
      });
      if (!res.ok) continue;
      const data = (await res.json()) as Partial<HolidayYearFile>;
      if (!Array.isArray(data.days)) continue;
      const cleaned = data.days.filter(
        (d): d is HolidayDayRecord =>
          Boolean(d) &&
          typeof d.date === "string" &&
          /^\d{4}-\d{2}-\d{2}$/.test(d.date) &&
          typeof d.isOffDay === "boolean" &&
          typeof d.name === "string"
      );
      return cleaned;
    } catch {
      continue;
    } finally {
      clearTimeout(timer);
    }
  }

  return null;
}

export interface CnHolidayCalendarOptions {
  dataDir?: string;
  fetcher?: HolidayFetcher;
  preloadedDays?: HolidayDayRecord[];
}

export class CnHolidayCalendar {
  private readonly holidaysDir: string | null;
  private readonly fetcher: HolidayFetcher;
  private readonly dayMap = new Map<string, HolidayDayRecord>();
  private readonly loadedYears = new Set<number>();
  private readonly freshUntilByYear = new Map<number, number>();
  private readonly lastFailedAtByYear = new Map<number, number>();

  constructor(options: CnHolidayCalendarOptions = {}) {
    this.holidaysDir = options.dataDir ? path.join(options.dataDir, "holidays") : null;
    if (this.holidaysDir) {
      fs.mkdirSync(this.holidaysDir, { recursive: true });
    }
    this.fetcher = options.fetcher ?? defaultFetchHolidayYear;

    if (options.preloadedDays) {
      for (const item of options.preloadedDays) {
        this.dayMap.set(item.date, item);
        const year = Number.parseInt(item.date.slice(0, 4), 10);
        if (Number.isFinite(year)) {
          this.loadedYears.add(year);
        }
      }
    }
  }

  private getYearFilePath(year: number): string | null {
    return this.holidaysDir ? path.join(this.holidaysDir, `${year}.json`) : null;
  }

  private ingestDays(year: number, days: HolidayDayRecord[]): void {
    const prefix = `${year}-`;
    for (const key of Array.from(this.dayMap.keys())) {
      if (key.startsWith(prefix)) {
        this.dayMap.delete(key);
      }
    }
    for (const item of days) {
      this.dayMap.set(item.date, item);
    }
    this.loadedYears.add(year);
  }

  private readCache(year: number): { days: HolidayDayRecord[]; fresh: boolean } | null {
    const filePath = this.getYearFilePath(year);
    if (!filePath || !fs.existsSync(filePath)) return null;
    try {
      const raw = fs.readFileSync(filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<HolidayYearFile>;
      if (!Array.isArray(parsed.days)) return null;
      const fetchedAt = typeof parsed.fetchedAt === "number" ? parsed.fetchedAt : 0;
      const fresh = Date.now() - fetchedAt < CACHE_TTL_MS;
      return { days: parsed.days, fresh };
    } catch {
      return null;
    }
  }

  private writeCache(year: number, days: HolidayDayRecord[]): void {
    const filePath = this.getYearFilePath(year);
    if (!filePath) return;
    const payload: HolidayYearFile = {
      year,
      days,
      fetchedAt: Date.now(),
    };
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), "utf8");
    fs.renameSync(tmpPath, filePath);
  }

  async ensureYearLoaded(year: number): Promise<boolean> {
    if (!Number.isSafeInteger(year) || year < 2000 || year > 2100) {
      return false;
    }

    const now = Date.now();
    const freshUntil = this.freshUntilByYear.get(year) ?? 0;
    if (this.loadedYears.has(year) && now < freshUntil) {
      return true;
    }

    const cached = this.readCache(year);
    if (cached) {
      this.ingestDays(year, cached.days);
      if (cached.fresh) {
        this.freshUntilByYear.set(year, now + CACHE_TTL_MS);
        return true;
      }
    }

    const lastFailedAt = this.lastFailedAtByYear.get(year) ?? 0;
    if (now - lastFailedAt < FAILED_RETRY_COOLDOWN_MS) {
      return Boolean(cached) || this.loadedYears.has(year);
    }

    const fetched = await this.fetcher(year);
    if (fetched) {
      this.ingestDays(year, fetched);
      this.writeCache(year, fetched);
      this.freshUntilByYear.set(year, now + CACHE_TTL_MS);
      this.lastFailedAtByYear.delete(year);
      return true;
    }

    this.lastFailedAtByYear.set(year, now);
    return Boolean(cached) || this.loadedYears.has(year);
  }

  async ensureYearsLoaded(years: number[]): Promise<number[]> {
    const unique = Array.from(new Set(years));
    await Promise.all(unique.map((y) => this.ensureYearLoaded(y).catch(() => false)));
    return this.getLoadedYears();
  }

  getLoadedYears(): number[] {
    return Array.from(this.loadedYears).sort((a, b) => a - b);
  }

  getDayInfo(year: number, month: number, day: number): DayWorkdayInfo {
    const dateKey = formatDateKey(year, month, day);
    const dow = getDayOfWeek(year, month, day);
    const isStandardWeekend = dow === 0 || dow === 6;

    const override = this.dayMap.get(dateKey);
    if (override) {
      const isOffDay = override.isOffDay;
      const isWorkday = !isOffDay;
      return {
        dateKey,
        isWorkday,
        isOffDay,
        holidayName: override.name,
        isMakeupWorkday: isWorkday && isStandardWeekend,
      };
    }

    return {
      dateKey,
      isWorkday: !isStandardWeekend,
      isOffDay: isStandardWeekend,
      isMakeupWorkday: false,
    };
  }

  isWorkday(year: number, month: number, day: number): boolean {
    return this.getDayInfo(year, month, day).isWorkday;
  }

  isOffDay(year: number, month: number, day: number): boolean {
    return this.getDayInfo(year, month, day).isOffDay;
  }
}
