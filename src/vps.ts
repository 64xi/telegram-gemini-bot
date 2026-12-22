import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface CpuSample {
  idle: number;
  total: number;
}

export interface MemoryMetrics {
  totalBytes: number;
  usedBytes: number;
  availableBytes: number;
  usedPercent: number;
  source: "proc_meminfo" | "os_freemem";
}

export interface DiskMetrics {
  mountPath: string;
  totalBytes: number;
  usedBytes: number;
  availableBytes: number;
  usedPercent: number;
}

export interface NetworkProbeResult {
  name: string;
  ok: boolean;
  latencyMs: number | null;
  statusCode?: number;
  error?: string;
}

export interface DataDirStats {
  totalBytes: number;
  fileCount: number;
}

export interface VpsSnapshot {
  platform: string;
  arch: string;
  release: string;
  nodeVersion: string;
  cpuModel: string;
  cpuCores: number;
  cpuUsagePercent: number;
  loadAvg: [number, number, number];
  systemUptimeSec: number;
  processUptimeSec: number;
  processRssBytes: number;
  processHeapUsedBytes: number;
  memory: MemoryMetrics;
  disk: DiskMetrics | null;
  dataDir: DataDirStats;
  network?: NetworkProbeResult[];
  collectedAt: number;
}

export interface VpsAlertConfig {
  enabled: boolean;
  diskThresholdPct: number;
  memThresholdPct: number;
  updatedAt: number;
}

export interface VpsAlertEvent {
  metric: "disk" | "memory";
  usedPercent: number;
  thresholdPct: number;
  summary: string;
}

export interface VpsHistoryPoint {
  timestamp: number;
  cpuPercent: number;
  memPercent: number;
  memUsedBytes: number;
  load1m: number;
}

const DEFAULT_ALERT_CONFIG: VpsAlertConfig = {
  enabled: true,
  diskThresholdPct: 85,
  memThresholdPct: 90,
  updatedAt: 0,
};

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  const decimals = idx === 0 ? 0 : val >= 100 ? 1 : 2;
  return `${val.toFixed(decimals)} ${units[idx]}`;
}

export function formatDurationZh(totalSeconds: number): string {
  const sec = Math.max(0, Math.floor(totalSeconds));
  const days = Math.floor(sec / 86400);
  const hours = Math.floor((sec % 86400) / 3600);
  const minutes = Math.floor((sec % 3600) / 60);
  const seconds = sec % 60;

  const parts: string[] = [];
  if (days > 0) parts.push(`${days}天`);
  if (hours > 0 || days > 0) parts.push(`${hours}小时`);
  if (minutes > 0 || hours > 0 || days > 0) parts.push(`${minutes}分`);
  if (parts.length === 0) parts.push(`${seconds}秒`);
  return parts.join("");
}

export function renderProgressBar(percent: number, width: number = 10): string {
  const clamped = Math.max(0, Math.min(100, Number.isFinite(percent) ? percent : 0));
  const filled = Math.round((clamped / 100) * width);
  const bar = "█".repeat(filled) + "░".repeat(Math.max(0, width - filled));
  return `${bar} ${clamped.toFixed(1)}%`;
}

export function parseLinuxMeminfo(content: string): MemoryMetrics | null {
  const getKb = (key: string): number | null => {
    const m = content.match(new RegExp(`^${key}:\\s+(\\d+)\\s+kB`, "m"));
    if (!m) return null;
    const val = Number.parseInt(m[1], 10);
    return Number.isFinite(val) ? val : null;
  };

  const totalKb = getKb("MemTotal");
  if (!totalKb || totalKb <= 0) return null;

  let availKb = getKb("MemAvailable");
  if (availKb === null) {
    const freeKb = getKb("MemFree") ?? 0;
    const buffersKb = getKb("Buffers") ?? 0;
    const cachedKb = getKb("Cached") ?? 0;
    availKb = freeKb + buffersKb + cachedKb;
  }

  const totalBytes = totalKb * 1024;
  const availableBytes = Math.min(totalBytes, Math.max(0, availKb * 1024));
  const usedBytes = Math.max(0, totalBytes - availableBytes);
  const usedPercent = totalBytes > 0 ? (usedBytes / totalBytes) * 100 : 0;

  return {
    totalBytes,
    usedBytes,
    availableBytes,
    usedPercent,
    source: "proc_meminfo",
  };
}

export function collectMemoryMetrics(): MemoryMetrics {
  if (process.platform === "linux") {
    try {
      const content = fs.readFileSync("/proc/meminfo", "utf8");
      const parsed = parseLinuxMeminfo(content);
      if (parsed) return parsed;
    } catch {
      // 回退到 os.totalmem / os.freemem
    }
  }

  const totalBytes = os.totalmem();
  const availableBytes = Math.min(totalBytes, Math.max(0, os.freemem()));
  const usedBytes = Math.max(0, totalBytes - availableBytes);
  const usedPercent = totalBytes > 0 ? (usedBytes / totalBytes) * 100 : 0;
  return {
    totalBytes,
    usedBytes,
    availableBytes,
    usedPercent,
    source: "os_freemem",
  };
}

function takeCpuSample(): CpuSample {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    idle += cpu.times.idle;
    total +=
      cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.idle + cpu.times.irq;
  }
  return { idle, total };
}

export function computeCpuPercentFromSamples(start: CpuSample, end: CpuSample): number {
  const totalDelta = end.total - start.total;
  const idleDelta = end.idle - start.idle;
  if (totalDelta <= 0) return 0;
  const busy = Math.max(0, totalDelta - idleDelta);
  return Math.max(0, Math.min(100, (busy / totalDelta) * 100));
}

async function sampleCpuUsagePercent(sampleMs: number = 220): Promise<number> {
  const start = takeCpuSample();
  await new Promise((resolve) => setTimeout(resolve, sampleMs));
  const end = takeCpuSample();
  return computeCpuPercentFromSamples(start, end);
}

export function collectDiskMetrics(targetPath: string): DiskMetrics | null {
  try {
    const resolved = path.resolve(targetPath);
    const stat = fs.statfsSync(resolved);
    const blockSize = Number(stat.bsize) || 4096;
    const totalBytes = Number(stat.blocks) * blockSize;
    const availableBytes = Number(stat.bavail) * blockSize;
    const freeBytes = Number(stat.bfree) * blockSize;
    // 与 df 一致：已用 = 总容量 - 系统总剩余，百分比基于非 root 可用空间或总空间
    const usedBytes = Math.max(0, totalBytes - freeBytes);
    const denom = usedBytes + availableBytes;
    const usedPercent = denom > 0 ? (usedBytes / denom) * 100 : totalBytes > 0 ? (usedBytes / totalBytes) * 100 : 0;

    return {
      mountPath: resolved,
      totalBytes,
      usedBytes,
      availableBytes,
      usedPercent,
    };
  } catch {
    return null;
  }
}

export function measureDirSize(dirPath: string): DataDirStats {
  let totalBytes = 0;
  let fileCount = 0;

  const walk = (current: string, depth: number): void => {
    if (depth > 6) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        try {
          const st = fs.statSync(fullPath);
          totalBytes += st.size;
          fileCount += 1;
        } catch {
          // 忽略并发原子替换的临时文件
        }
      }
    }
  };

  if (fs.existsSync(dirPath)) {
    walk(dirPath, 0);
  }
  return { totalBytes, fileCount };
}

export type NetworkProbeFn = (name: string, url: string, timeoutMs: number) => Promise<NetworkProbeResult>;

async function defaultNetworkProbe(
  name: string,
  url: string,
  timeoutMs: number
): Promise<NetworkProbeResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const start = Date.now();
  try {
    const res = await fetch(url, {
      method: "HEAD",
      signal: controller.signal,
    });
    const latencyMs = Math.max(1, Date.now() - start);
    return {
      name,
      ok: true,
      latencyMs,
      statusCode: res.status,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      name,
      ok: false,
      latencyMs: null,
      error: msg.includes("abort") ? "超时" : "不可达",
    };
  } finally {
    clearTimeout(timer);
  }
}

export interface VpsMonitorOptions {
  dataDir: string;
  probeFn?: NetworkProbeFn;
  alertCooldownMs?: number;
  cpuSampleMs?: number;
  maxHistoryPoints?: number;
}

export class VpsMonitor {
  private readonly dataDir: string;
  private readonly configFilePath: string;
  private readonly probeFn: NetworkProbeFn;
  private readonly alertCooldownMs: number;
  private readonly cpuSampleMs: number;
  private readonly maxHistoryPoints: number;
  private readonly lastAlertAt = new Map<"disk" | "memory", number>();
  private readonly history: VpsHistoryPoint[] = [];

  constructor(options: VpsMonitorOptions) {
    this.dataDir = options.dataDir;
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.configFilePath = path.join(this.dataDir, "vps-monitor.json");
    this.probeFn = options.probeFn ?? defaultNetworkProbe;
    this.alertCooldownMs = options.alertCooldownMs ?? 6 * 60 * 60 * 1000;
    this.cpuSampleMs = options.cpuSampleMs ?? 220;
    this.maxHistoryPoints = Math.max(10, options.maxHistoryPoints ?? 180);
  }

  recordHistoryPoint(snapshot: VpsSnapshot): VpsHistoryPoint {
    const point: VpsHistoryPoint = {
      timestamp: snapshot.collectedAt,
      cpuPercent: Number(snapshot.cpuUsagePercent.toFixed(1)),
      memPercent: Number(snapshot.memory.usedPercent.toFixed(1)),
      memUsedBytes: snapshot.memory.usedBytes,
      load1m: Number((snapshot.loadAvg[0] ?? 0).toFixed(2)),
    };
    this.history.push(point);
    if (this.history.length > this.maxHistoryPoints) {
      this.history.splice(0, this.history.length - this.maxHistoryPoints);
    }
    return point;
  }

  getHistory(): VpsHistoryPoint[] {
    return [...this.history];
  }

  startHistorySampler(intervalMs: number = 60_000): () => void {
    let sampling = false;
    const tick = async () => {
      if (sampling) return;
      sampling = true;
      try {
        const snapshot = await this.collectSnapshot({ includeNetwork: false });
        this.recordHistoryPoint(snapshot);
      } catch {
        // 静默忽略单次采样异常
      } finally {
        sampling = false;
      }
    };

    void tick();
    const timer = setInterval(() => {
      void tick();
    }, intervalMs);

    return () => {
      clearInterval(timer);
    };
  }

  getAlertConfig(): VpsAlertConfig {
    if (!fs.existsSync(this.configFilePath)) {
      return { ...DEFAULT_ALERT_CONFIG };
    }
    try {
      const raw = fs.readFileSync(this.configFilePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<VpsAlertConfig>;
      const diskThresholdPct =
        typeof parsed.diskThresholdPct === "number" &&
        parsed.diskThresholdPct >= 50 &&
        parsed.diskThresholdPct <= 99
          ? Math.round(parsed.diskThresholdPct)
          : DEFAULT_ALERT_CONFIG.diskThresholdPct;
      const memThresholdPct =
        typeof parsed.memThresholdPct === "number" &&
        parsed.memThresholdPct >= 50 &&
        parsed.memThresholdPct <= 99
          ? Math.round(parsed.memThresholdPct)
          : DEFAULT_ALERT_CONFIG.memThresholdPct;
      return {
        enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : DEFAULT_ALERT_CONFIG.enabled,
        diskThresholdPct,
        memThresholdPct,
        updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
      };
    } catch {
      return { ...DEFAULT_ALERT_CONFIG };
    }
  }

  updateAlertConfig(patch: Partial<Pick<VpsAlertConfig, "enabled" | "diskThresholdPct" | "memThresholdPct">>): VpsAlertConfig {
    const current = this.getAlertConfig();
    const next: VpsAlertConfig = {
      enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : current.enabled,
      diskThresholdPct:
        patch.diskThresholdPct !== undefined
          ? Math.max(50, Math.min(99, Math.round(patch.diskThresholdPct)))
          : current.diskThresholdPct,
      memThresholdPct:
        patch.memThresholdPct !== undefined
          ? Math.max(50, Math.min(99, Math.round(patch.memThresholdPct)))
          : current.memThresholdPct,
      updatedAt: Date.now(),
    };
    const tmpPath = `${this.configFilePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(next, null, 2), "utf8");
    fs.renameSync(tmpPath, this.configFilePath);
    return next;
  }

  async collectSnapshot(options?: { includeNetwork?: boolean }): Promise<VpsSnapshot> {
    const cpus = os.cpus();
    const cpuModel = (cpus[0]?.model ?? "Unknown CPU").trim();
    const cpuPromise = sampleCpuUsagePercent(this.cpuSampleMs);
    const networkPromise = options?.includeNetwork
      ? Promise.all([
          this.probeFn("Telegram API", "https://api.telegram.org", 3500),
          this.probeFn("Gemini API", "https://generativelanguage.googleapis.com", 3500),
        ])
      : Promise.resolve(undefined);

    const [cpuUsagePercent, network] = await Promise.all([cpuPromise, networkPromise]);
    const rawLoad = os.loadavg();
    const loadAvg: [number, number, number] = [
      Number(rawLoad[0] ?? 0),
      Number(rawLoad[1] ?? 0),
      Number(rawLoad[2] ?? 0),
    ];
    const procMem = process.memoryUsage();

    return {
      platform: os.platform(),
      arch: os.arch(),
      release: os.release(),
      nodeVersion: process.version,
      cpuModel,
      cpuCores: cpus.length || 1,
      cpuUsagePercent,
      loadAvg,
      systemUptimeSec: os.uptime(),
      processUptimeSec: process.uptime(),
      processRssBytes: procMem.rss,
      processHeapUsedBytes: procMem.heapUsed,
      memory: collectMemoryMetrics(),
      disk: collectDiskMetrics(this.dataDir),
      dataDir: measureDirSize(this.dataDir),
      network,
      collectedAt: Date.now(),
    };
  }

  /**
   * 检查给定快照是否触发磁盘或内存告警（内置冷却期防刷屏）。
   */
  evaluateAlerts(snapshot: VpsSnapshot, nowMs: number = Date.now()): VpsAlertEvent[] {
    const cfg = this.getAlertConfig();
    if (!cfg.enabled) return [];

    const events: VpsAlertEvent[] = [];

    if (snapshot.disk && snapshot.disk.usedPercent >= cfg.diskThresholdPct) {
      const last = this.lastAlertAt.get("disk") ?? 0;
      if (nowMs - last >= this.alertCooldownMs) {
        this.lastAlertAt.set("disk", nowMs);
        events.push({
          metric: "disk",
          usedPercent: snapshot.disk.usedPercent,
          thresholdPct: cfg.diskThresholdPct,
          summary:
            `磁盘占用已达 <b>${snapshot.disk.usedPercent.toFixed(1)}%</b>（阈值 ${cfg.diskThresholdPct}%）\n` +
            `已用 ${formatBytes(snapshot.disk.usedBytes)} / 总计 ${formatBytes(snapshot.disk.totalBytes)}，仅剩 ${formatBytes(snapshot.disk.availableBytes)}。`,
        });
      }
    }

    if (snapshot.memory.usedPercent >= cfg.memThresholdPct) {
      const last = this.lastAlertAt.get("memory") ?? 0;
      if (nowMs - last >= this.alertCooldownMs) {
        this.lastAlertAt.set("memory", nowMs);
        events.push({
          metric: "memory",
          usedPercent: snapshot.memory.usedPercent,
          thresholdPct: cfg.memThresholdPct,
          summary:
            `内存占用已达 <b>${snapshot.memory.usedPercent.toFixed(1)}%</b>（阈值 ${cfg.memThresholdPct}%）\n` +
            `已用 ${formatBytes(snapshot.memory.usedBytes)} / 总计 ${formatBytes(snapshot.memory.totalBytes)}，可用 ${formatBytes(snapshot.memory.availableBytes)}。`,
        });
      }
    }

    return events;
  }
}
