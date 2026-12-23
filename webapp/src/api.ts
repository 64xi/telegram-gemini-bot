import type { TelegramWebApp } from "./types";

export const PALETTE = [
  "#007AFF",
  "#FF9500",
  "#34C759",
  "#5856D6",
  "#FF3B30",
  "#32ADE6",
  "#AF52DE",
  "#FF2D55",
];

export function getTelegramWebApp(): TelegramWebApp | null {
  return window.Telegram?.WebApp ?? null;
}

export function getInitData(): string {
  const tg = getTelegramWebApp();
  return typeof tg?.initData === "string" ? tg.initData : "";
}

export function triggerHaptic(type: "light" | "medium" | "success" | "error" = "light"): void {
  try {
    const hf = getTelegramWebApp()?.HapticFeedback;
    if (!hf) return;
    if (type === "success" || type === "error") {
      hf.notificationOccurred?.(type);
    } else {
      hf.impactOccurred?.(type);
    }
  } catch {
    // ignore
  }
}

export function detectTheme(): "light" | "dark" {
  const tg = getTelegramWebApp();
  if (tg?.colorScheme === "dark" || tg?.colorScheme === "light") {
    return tg.colorScheme;
  }
  if (window.matchMedia?.("(prefers-color-scheme: dark)").matches) {
    return "dark";
  }
  return "light";
}

export function applyTelegramTheme(theme: "light" | "dark"): void {
  document.documentElement.dataset.theme = theme;
  const tg = getTelegramWebApp();
  if (!tg) return;
  try {
    tg.setBackgroundColor?.("secondary_bg_color");
    tg.setHeaderColor?.("secondary_bg_color");
  } catch {
    try {
      const fallback = theme === "dark" ? "#0f0f0f" : "#efeff4";
      tg.setBackgroundColor?.(fallback);
      tg.setHeaderColor?.(fallback);
    } catch {
      // ignore older clients
    }
  }
}

export class AuthError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export async function apiRequest<T>(
  path: string,
  options?: { method?: string; body?: unknown }
): Promise<T> {
  const res = await fetch(`./api${path}`, {
    method: options?.method ?? "GET",
    headers: {
      "Content-Type": "application/json",
      "X-Telegram-Init-Data": getInitData(),
    },
    body: options?.body !== undefined ? JSON.stringify(options.body) : undefined,
  });

  const data = (await res.json().catch(() => ({
    ok: false,
    error: `HTTP ${res.status}`,
  }))) as { ok?: boolean; error?: string };

  if (res.status === 401 || res.status === 403) {
    throw new AuthError(data.error || "仅限授权用户在 Telegram 内打开", res.status);
  }
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `请求失败 (${res.status})`);
  }
  return data as T;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let val = bytes;
  let i = 0;
  while (val >= 1024 && i < units.length - 1) {
    val /= 1024;
    i += 1;
  }
  return `${val.toFixed(i === 0 ? 0 : val >= 100 ? 1 : 2)} ${units[i]}`;
}

export function formatDuration(sec: number): string {
  const s = Math.max(0, Math.floor(sec || 0));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}天${h}时${m}分`;
  if (h > 0) return `${h}时${m}分`;
  return `${m}分`;
}

export function formatUsd(n: number): string {
  const val = Number(n || 0);
  if (val <= 0) return "$0.00";
  if (val < 0.01) return `$${val.toFixed(4)}`;
  return `$${val.toFixed(2)}`;
}

export function formatCompactNum(n: number): string {
  const val = Number(n || 0);
  if (val >= 1_000_000) return `${(val / 1_000_000).toFixed(2)}M`;
  if (val >= 1_000) return `${(val / 1_000).toFixed(1)}K`;
  return String(val);
}

export function avatarColor(str: string): string {
  let hash = 0;
  for (let i = 0; i < str.length; i += 1) {
    hash = (hash * 31 + str.charCodeAt(i)) >>> 0;
  }
  return PALETTE[hash % PALETTE.length];
}

export function firstChar(str: string): string {
  const clean = (str || "?").trim().replace(/^@+/, "");
  return (Array.from(clean)[0] || "?").toUpperCase();
}
