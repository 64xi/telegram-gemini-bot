import crypto from "node:crypto";
import fs from "node:fs";
import http, { type IncomingMessage, type Server, type ServerResponse } from "node:http";
import path from "node:path";
import type { DnfGoldService } from "./dnf.js";
import type { DnfHistoryStore } from "./dnfHistory.js";
import { parseThinkingLevel } from "./config.js";
import { escapeHtml } from "./formatting.js";
import {
  FALLBACK_MODELS,
  VERTEX_EXPRESS_MODELS,
  isModelAllowedForNonAdmin,
  resolveModelForRole,
} from "./gemini.js";
import { aggregateNonameDailyTrends, readNonameLogSummary } from "./nonameLog.js";
import type { PersonaStore } from "./personas.js";
import { estimateUsageCost } from "./pricing.js";
import { formatRepeatBadge, formatZonedDateTime, type ReminderStore } from "./reminders.js";
import type { ChatStore } from "./storage.js";
import type { TelegraphService } from "./telegraph.js";
import { verifyMediaClipSignature, type MediaClipStore } from "./mediaDownloader.js";
import { verifyVoiceClipSignature, type VoiceClipStore } from "./tts.js";
import type { AppConfig } from "./types.js";
import type { VpsMonitor } from "./vps.js";

const DEFAULT_AUTH_MAX_AGE_SEC = 24 * 60 * 60;
const MAX_CLOCK_SKEW_SEC = 300;
const MAX_JSON_BODY_BYTES = 64 * 1024;
const MAX_CLIP_JSON_BODY_BYTES = 4 * 1024 * 1024;

const CLIP_CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Clip-Token, Authorization",
  "Access-Control-Max-Age": "86400",
};

export interface VerifiedTelegramUser {
  id: number;
  firstName?: string;
  lastName?: string;
  username?: string;
}

export type WebappUserRole = "admin" | "user";

export type InitDataVerifyResult =
  | { ok: true; user: VerifiedTelegramUser; authDate: number; role: WebappUserRole }
  | { ok: false; status: 401 | 403; error: string };

/**
 * 按 Telegram Mini App 官方规范校验 initData：
 * secret_key = HMAC_SHA256("WebAppData", botToken)
 * hash = HMAC_SHA256(secret_key, sorted key=value lines)
 */
export function verifyTelegramInitData(
  rawInitData: string | undefined,
  botToken: string,
  adminUserIds: Set<number>,
  options?: { nowSec?: number; maxAgeSec?: number; allowedUserIds?: Set<number> }
): InitDataVerifyResult {
  const initData = (rawInitData ?? "").trim();
  if (!initData) {
    return { ok: false, status: 401, error: "缺少 Telegram 身份凭证，仅限授权用户在 Telegram 内打开。" };
  }

  const params = new URLSearchParams(initData);
  const hashHex = (params.get("hash") ?? "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hashHex)) {
    return { ok: false, status: 401, error: "无效的 Telegram 签名格式。" };
  }

  const pairs: Array<[string, string]> = [];
  for (const [key, value] of params.entries()) {
    if (key === "hash") continue;
    pairs.push([key, value]);
  }
  pairs.sort(([a], [b]) => a.localeCompare(b));
  const dataCheckString = pairs.map(([k, v]) => `${k}=${v}`).join("\n");

  const secretKey = crypto.createHmac("sha256", "WebAppData").update(botToken).digest();
  const expectedBuf = crypto.createHmac("sha256", secretKey).update(dataCheckString).digest();
  const providedBuf = Buffer.from(hashHex, "hex");

  if (
    expectedBuf.length !== providedBuf.length ||
    !crypto.timingSafeEqual(expectedBuf, providedBuf)
  ) {
    return { ok: false, status: 401, error: "Telegram 签名校验失败。" };
  }

  const authDateRaw = params.get("auth_date") ?? "";
  const authDate = Number.parseInt(authDateRaw, 10);
  const nowSec = options?.nowSec ?? Math.floor(Date.now() / 1000);
  const maxAgeSec = options?.maxAgeSec ?? DEFAULT_AUTH_MAX_AGE_SEC;

  if (!Number.isSafeInteger(authDate) || authDate <= 0) {
    return { ok: false, status: 401, error: "缺少有效的 auth_date。" };
  }
  if (nowSec - authDate > maxAgeSec || authDate - nowSec > MAX_CLOCK_SKEW_SEC) {
    return { ok: false, status: 401, error: "会话凭证已过期，请关闭后在 Telegram 内重新打开面板。" };
  }

  const userRaw = params.get("user");
  if (!userRaw) {
    return { ok: false, status: 401, error: "缺少 Telegram 用户信息。" };
  }

  let parsedUser: { id?: unknown; first_name?: unknown; last_name?: unknown; username?: unknown };
  try {
    parsedUser = JSON.parse(userRaw) as typeof parsedUser;
  } catch {
    return { ok: false, status: 401, error: "无法解析 Telegram 用户信息。" };
  }

  const userId = typeof parsedUser.id === "number" ? parsedUser.id : Number.NaN;
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    return { ok: false, status: 401, error: "无效的 Telegram User ID。" };
  }

  const isAdmin = adminUserIds.has(userId);
  const isWhitelisted = Boolean(options?.allowedUserIds?.has(userId));
  if (!isAdmin && !isWhitelisted) {
    return {
      ok: false,
      status: 403,
      error: options?.allowedUserIds
        ? "⛔ 仅限授权白名单用户访问此面板。"
        : "⛔ 仅限管理员访问此控制台。",
    };
  }

  return {
    ok: true,
    authDate,
    role: isAdmin ? "admin" : "user",
    user: {
      id: userId,
      firstName: typeof parsedUser.first_name === "string" ? parsedUser.first_name : undefined,
      lastName: typeof parsedUser.last_name === "string" ? parsedUser.last_name : undefined,
      username: typeof parsedUser.username === "string" ? parsedUser.username : undefined,
    },
  };
}

export interface TelegramChatProfile {
  id: number;
  displayName?: string;
  username?: string;
  type?: string;
  avatarFileId?: string;
}

export interface TelegramAvatarBinary {
  data: Buffer;
  contentType: string;
}

export interface WebappServerDependencies {
  config: AppConfig;
  store: ChatStore;
  personas: PersonaStore;
  reminders: ReminderStore;
  vps: VpsMonitor;
  dnfGold: DnfGoldService;
  dnfHistory: DnfHistoryStore;
  telegraph?: TelegraphService;
  voiceClips?: VoiceClipStore;
  mediaClips?: MediaClipStore;
  sendTelegramMessage?: (chatId: number, html: string) => Promise<void>;
  lookupTelegramChat?: (chatId: number) => Promise<TelegramChatProfile | null>;
  fetchTelegramAvatar?: (fileId: string) => Promise<TelegramAvatarBinary | null>;
  publicDir?: string;
}

const MIME_MAP: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon",
};

class PayloadTooLargeError extends Error {
  constructor(message = "请求体过大") {
    super(message);
    this.name = "PayloadTooLargeError";
  }
}

class InvalidJsonBodyError extends Error {
  constructor(message = "JSON 解析失败") {
    super(message);
    this.name = "InvalidJsonBodyError";
  }
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  data: unknown,
  extraHeaders?: Record<string, string>
): void {
  const payload = JSON.stringify(data);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    ...extraHeaders,
  });
  res.end(payload);
}

function extractClipToken(req: IncomingMessage): string {
  const xClip = req.headers["x-clip-token"];
  const xClipVal = (Array.isArray(xClip) ? xClip[0] : xClip)?.trim();
  if (xClipVal) {
    return xClipVal;
  }
  const authHeader = req.headers.authorization;
  const authVal = (Array.isArray(authHeader) ? authHeader[0] : authHeader)?.trim() ?? "";
  const bearerMatch = authVal.match(/^Bearer\s+(.+)$/i);
  return bearerMatch ? bearerMatch[1].trim() : "";
}

function verifyClipToken(provided: string, expected: string): boolean {
  const providedBuf = Buffer.from(provided, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (providedBuf.length === 0 || providedBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

async function readJsonBody(
  req: IncomingMessage,
  maxBytes: number = MAX_JSON_BODY_BYTES
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let rejected = false;

    req.on("data", (chunk: Buffer) => {
      if (rejected) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        rejected = true;
        reject(new PayloadTooLargeError("请求体过大"));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (rejected) return;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          reject(new InvalidJsonBodyError("JSON 请求体必须为对象"));
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(new InvalidJsonBodyError("JSON 解析失败"));
      }
    });
    req.on("error", (err) => {
      if (!rejected) reject(err);
    });
  });
}

function resolveDefaultPublicDir(): string {
  const cwdCandidate = path.resolve(process.cwd(), "public", "webapp");
  if (fs.existsSync(cwdCandidate)) {
    return cwdCandidate;
  }
  return path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "public", "webapp");
}

function serveStaticFile(
  res: ServerResponse,
  publicDir: string,
  reqPath: string,
  assetVersion: string
): void {
  const cleanPath = reqPath === "/" || reqPath === "" ? "/index.html" : reqPath;
  if (cleanPath.includes("\0")) {
    sendJson(res, 400, { ok: false, error: "Invalid path" });
    return;
  }

  const normalized = path.posix.normalize(cleanPath).replace(/^\/+/, "");
  const fullPath = path.resolve(publicDir, normalized);
  const rootWithSep = publicDir.endsWith(path.sep) ? publicDir : `${publicDir}${path.sep}`;

  if (fullPath !== publicDir && !fullPath.startsWith(rootWithSep)) {
    sendJson(res, 403, { ok: false, error: "Forbidden" });
    return;
  }

  if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not Found");
    return;
  }

  const ext = path.extname(fullPath).toLowerCase();
  const contentType = MIME_MAP[ext] ?? "application/octet-stream";
  let content: Buffer | string = fs.readFileSync(fullPath);

  // 为 index.html 中的静态资源自动附加启动版本号，彻底防止 Cloudflare / iOS WebView 缓存旧版 JS/CSS
  if (ext === ".html") {
    content = content
      .toString("utf8")
      .replace(/(href|src)="\.\/(styles\.css|app\.js)(?:\?[^"]*)?"/g, `$1="./$2?v=${assetVersion}"`);
  }

  const isHashedAsset = normalized.startsWith("assets/") && ext !== ".html";
  res.writeHead(200, {
    "Content-Type": contentType,
    "Cache-Control": isHashedAsset
      ? "public, max-age=31536000, immutable"
      : "no-store, no-cache, must-revalidate, max-age=0",
    ...(isHashedAsset ? {} : { Pragma: "no-cache" }),
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  });
  res.end(content);
}

export function createWebappServer(deps: WebappServerDependencies): Server {
  const {
    config,
    store,
    personas,
    reminders,
    vps,
    dnfGold,
    dnfHistory,
    telegraph,
    voiceClips,
    mediaClips,
    sendTelegramMessage,
    lookupTelegramChat,
    fetchTelegramAvatar,
  } = deps;
  const publicDir = path.resolve(deps.publicDir ?? resolveDefaultPublicDir());
  const assetVersion = String(Date.now());

  // 实时拉取 Telegram 昵称 / @用户名 / 头像的轻量 TTL 缓存（命中 10 分钟，失败 2 分钟，支持 ?refresh=1 强刷）
  const PROFILE_HIT_TTL_MS = 10 * 60 * 1000;
  const PROFILE_MISS_TTL_MS = 2 * 60 * 1000;
  const AVATAR_BIN_TTL_MS = 30 * 60 * 1000;
  const AVATAR_BUCKET_SEC = 60 * 60;
  const MAX_AVATAR_CACHE_ENTRIES = 120;
  const avatarSignKey = crypto
    .createHmac("sha256", "WebAppAvatar")
    .update(config.telegramBotToken)
    .digest();

  const profileCache = new Map<number, { profile: TelegramChatProfile | null; expiresAt: number }>();
  const profileInFlight = new Map<number, Promise<TelegramChatProfile | null>>();
  const avatarBinCache = new Map<
    string,
    { binary: TelegramAvatarBinary | null; expiresAt: number }
  >();

  const computeAvatarSig = (chatId: number, expSec: number): string =>
    crypto
      .createHmac("sha256", avatarSignKey)
      .update(`${chatId}:${expSec}`)
      .digest("hex")
      .slice(0, 32);

  const buildSignedAvatarUrl = (
    chatId: number,
    profile: TelegramChatProfile | undefined
  ): string | null => {
    if (!fetchTelegramAvatar || !profile?.avatarFileId) return null;
    // 按整小时桶对齐（始终保证剩余有效期 1~2 小时），同一小时内 URL 完全稳定，完美命中浏览器本地缓存
    const expSec = (Math.floor(Date.now() / 1000 / AVATAR_BUCKET_SEC) + 2) * AVATAR_BUCKET_SEC;
    const sig = computeAvatarSig(chatId, expSec);
    return `./api/avatar/${chatId}?exp=${expSec}&sig=${sig}`;
  };

  const verifyAvatarSignature = (
    chatId: number,
    expRaw: string | null,
    sigRaw: string | null
  ): boolean => {
    if (!expRaw || !sigRaw || !/^[0-9a-f]{32}$/i.test(sigRaw)) return false;
    const expSec = Number.parseInt(expRaw, 10);
    if (!Number.isSafeInteger(expSec) || expSec < Math.floor(Date.now() / 1000)) return false;
    const expected = Buffer.from(computeAvatarSig(chatId, expSec), "hex");
    const provided = Buffer.from(sigRaw.toLowerCase(), "hex");
    return expected.length === provided.length && crypto.timingSafeEqual(expected, provided);
  };

  const loadAvatarBinary = async (fileId: string): Promise<TelegramAvatarBinary | null> => {
    if (!fetchTelegramAvatar) return null;
    const now = Date.now();
    const cached = avatarBinCache.get(fileId);
    if (cached && cached.expiresAt > now) {
      return cached.binary;
    }
    const binary = await fetchTelegramAvatar(fileId).catch(() => null);
    if (avatarBinCache.size >= MAX_AVATAR_CACHE_ENTRIES) {
      const oldestKey = avatarBinCache.keys().next().value;
      if (oldestKey !== undefined) avatarBinCache.delete(oldestKey);
    }
    avatarBinCache.set(fileId, {
      binary,
      expiresAt: Date.now() + (binary ? AVATAR_BIN_TTL_MS : PROFILE_MISS_TTL_MS),
    });
    return binary;
  };

  const resolveChatProfile = async (
    chatId: number,
    forceRefresh = false
  ): Promise<TelegramChatProfile | null> => {
    if (!lookupTelegramChat || !Number.isSafeInteger(chatId) || chatId === 0) {
      return null;
    }
    const now = Date.now();
    if (!forceRefresh) {
      const cached = profileCache.get(chatId);
      if (cached && cached.expiresAt > now) {
        return cached.profile;
      }
    }
    const existing = profileInFlight.get(chatId);
    if (existing) {
      return existing;
    }
    const promise = (async () => {
      try {
        const raw = await lookupTelegramChat(chatId);
        const normalized: TelegramChatProfile | null = raw
          ? {
              id: chatId,
              displayName: raw.displayName?.trim() || undefined,
              username: raw.username?.trim()
                ? `@${raw.username.trim().replace(/^@+/, "")}`
                : undefined,
              type: raw.type,
              avatarFileId: raw.avatarFileId?.trim() || undefined,
            }
          : null;
        profileCache.set(chatId, {
          profile: normalized,
          expiresAt: Date.now() + (normalized ? PROFILE_HIT_TTL_MS : PROFILE_MISS_TTL_MS),
        });
        return normalized;
      } catch {
        profileCache.set(chatId, {
          profile: null,
          expiresAt: Date.now() + PROFILE_MISS_TTL_MS,
        });
        return null;
      } finally {
        profileInFlight.delete(chatId);
      }
    })();
    profileInFlight.set(chatId, promise);
    return promise;
  };

  const resolveProfilesBatch = async (
    chatIds: number[],
    authUser: VerifiedTelegramUser,
    forceRefresh = false
  ): Promise<Map<number, TelegramChatProfile>> => {
    const uniqueIds = Array.from(new Set(chatIds.filter((id) => Number.isSafeInteger(id) && id !== 0)));
    const result = new Map<number, TelegramChatProfile>();
    const resolvedList = await Promise.all(
      uniqueIds.map(async (id) => ({ id, profile: await resolveChatProfile(id, forceRefresh) }))
    );
    for (const { id, profile } of resolvedList) {
      if (profile && (profile.displayName || profile.username || profile.avatarFileId)) {
        result.set(id, profile);
      }
    }
    // 管理员自身若未从 getChat 拿到，直接用 Telegram WebApp initData 补全
    if (!result.has(authUser.id)) {
      const adminDisplay = [authUser.firstName, authUser.lastName].filter(Boolean).join(" ").trim();
      const adminUsername = authUser.username
        ? `@${authUser.username.replace(/^@+/, "")}`
        : undefined;
      if (adminDisplay || adminUsername) {
        result.set(authUser.id, {
          id: authUser.id,
          displayName: adminDisplay || undefined,
          username: adminUsername,
          type: "private",
        });
      }
    }
    return result;
  };

  const buildRuleLabelMap = (): Map<number, string> => {
    const map = new Map<number, string>();
    for (const r of personas.listRules()) {
      if (r.label?.trim()) {
        map.set(r.userId, r.label.trim());
      }
    }
    return map;
  };

  const formatChatDisplay = (
    chatId: number,
    profiles: Map<number, TelegramChatProfile>,
    ruleLabels: Map<number, string>
  ): { label: string; username: string | null } => {
    const p = profiles.get(chatId);
    const username = p?.username ?? null;
    const ruleLabel = ruleLabels.get(chatId);
    const label =
      p?.displayName ||
      username ||
      ruleLabel ||
      (chatId < 0 ? `群聊 ${chatId}` : `私聊 ${chatId}`);
    return { label, username };
  };

  const server = http.createServer(async (req, res) => {
    try {
      const method = (req.method ?? "GET").toUpperCase();
      const parsedUrl = new URL(req.url ?? "/", "http://localhost");
      const pathname = parsedUrl.pathname;

      // 健康检查无需鉴权
      if (method === "GET" && pathname === "/api/health") {
        sendJson(res, 200, {
          ok: true,
          uptimeSec: Math.floor(process.uptime()),
          timestamp: Date.now(),
        });
        return;
      }

      // 访客模式临时语音条签名下载接口（仅校验 HMAC 签名与短 TTL，供 Telegram 服务器拉取 OGG）
      const voiceClipMatch = pathname.match(/^\/api\/voice-clip\/([0-9a-f]{16,32})$/i);
      if (voiceClipMatch && (method === "GET" || method === "HEAD")) {
        const clipId = voiceClipMatch[1].toLowerCase();
        const expRaw = parsedUrl.searchParams.get("exp");
        const sigRaw = parsedUrl.searchParams.get("sig");
        if (!voiceClips || !verifyVoiceClipSignature(clipId, expRaw, sigRaw, config.telegramBotToken)) {
          res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
          res.end("Forbidden");
          return;
        }
        const buf = voiceClips.get(clipId);
        if (!buf) {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
          res.end("Not Found");
          return;
        }
        res.writeHead(200, {
          "Content-Type": "audio/ogg",
          "Content-Length": String(buf.length),
          "Cache-Control": "private, max-age=300",
          "X-Content-Type-Options": "nosniff",
        });
        if (method === "HEAD") {
          res.end();
        } else {
          res.end(buf);
        }
        return;
      }

      // 访客模式临时视频/音频与缩略图签名流式下载接口（磁盘流式传输、零内存占用、HMAC + 短 TTL）
      const mediaClipMatch = pathname.match(/^\/api\/media-clip\/([0-9a-f]{16,32})(\/thumb)?$/i);
      if (mediaClipMatch && (method === "GET" || method === "HEAD")) {
        const clipId = mediaClipMatch[1].toLowerCase();
        const kind = mediaClipMatch[2] ? "thumb" : "media";
        const expRaw = parsedUrl.searchParams.get("exp");
        const sigRaw = parsedUrl.searchParams.get("sig");
        if (
          !mediaClips ||
          !verifyMediaClipSignature(clipId, kind, expRaw, sigRaw, config.telegramBotToken)
        ) {
          res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
          res.end("Forbidden");
          return;
        }
        const entry = mediaClips.get(clipId);
        const targetPath = kind === "thumb" ? entry?.thumbnailPath : entry?.filePath;
        if (!entry || !targetPath || !fs.existsSync(targetPath)) {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
          res.end("Not Found");
          return;
        }
        const fileStat = fs.statSync(targetPath);
        const totalSize = fileStat.size;
        const contentType = kind === "thumb" ? "image/jpeg" : entry.contentType;
        const rangeHeader = typeof req.headers.range === "string" ? req.headers.range : "";
        const rangeMatch = rangeHeader.match(/^bytes=(\d*)-(\d*)$/);

        if (rangeMatch && method === "GET" && totalSize > 0) {
          const start = rangeMatch[1] ? Number.parseInt(rangeMatch[1], 10) : 0;
          const end = rangeMatch[2]
            ? Math.min(totalSize - 1, Number.parseInt(rangeMatch[2], 10))
            : totalSize - 1;
          if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= totalSize) {
            res.writeHead(416, { "Content-Range": `bytes */${totalSize}` });
            res.end();
            return;
          }
          res.writeHead(206, {
            "Content-Type": contentType,
            "Content-Length": String(end - start + 1),
            "Content-Range": `bytes ${start}-${end}/${totalSize}`,
            "Accept-Ranges": "bytes",
            "Cache-Control": "private, max-age=300",
            "X-Content-Type-Options": "nosniff",
          });
          const stream = fs.createReadStream(targetPath, { start, end });
          stream.on("error", () => res.destroy());
          stream.pipe(res);
          return;
        }

        res.writeHead(200, {
          "Content-Type": contentType,
          "Content-Length": String(totalSize),
          "Accept-Ranges": "bytes",
          "Cache-Control": "private, max-age=300",
          "X-Content-Type-Options": "nosniff",
        });
        if (method === "HEAD") {
          res.end();
        } else {
          const stream = fs.createReadStream(targetPath);
          stream.on("error", () => res.destroy());
          stream.pipe(res);
        }
        return;
      }

      // 浏览器小书签 / iOS 快捷指令网页剪藏 → Telegraph Instant View 推送接口
      if (pathname === "/api/clip-iv") {
        if (method === "OPTIONS") {
          res.writeHead(204, CLIP_CORS_HEADERS);
          res.end();
          return;
        }
        if (method !== "POST") {
          sendJson(res, 405, { ok: false, error: "Method Not Allowed" }, CLIP_CORS_HEADERS);
          return;
        }

        const expectedToken = (config.webappClipToken ?? "").trim();
        if (!config.webappEnabled || !expectedToken || !telegraph) {
          sendJson(
            res,
            503,
            { ok: false, error: "剪藏接口未启用（需开启 WEBAPP_ENABLED=true 并配置 WEBAPP_CLIP_TOKEN）。" },
            CLIP_CORS_HEADERS
          );
          return;
        }

        const providedToken = extractClipToken(req);
        if (!verifyClipToken(providedToken, expectedToken)) {
          sendJson(
            res,
            401,
            { ok: false, error: "剪藏令牌无效或缺失（请通过 X-Clip-Token 或 Authorization: Bearer 传入）。" },
            CLIP_CORS_HEADERS
          );
          return;
        }

        let body: Record<string, unknown>;
        try {
          body = await readJsonBody(req, MAX_CLIP_JSON_BODY_BYTES);
        } catch (err) {
          if (err instanceof PayloadTooLargeError) {
            sendJson(
              res,
              413,
              { ok: false, error: "剪藏内容超过 4MB 上限。" },
              CLIP_CORS_HEADERS
            );
            return;
          }
          sendJson(
            res,
            400,
            { ok: false, error: err instanceof Error ? err.message : "无效的 JSON 请求体。" },
            CLIP_CORS_HEADERS
          );
          return;
        }

        const rawUrl = typeof body.url === "string" ? body.url.trim() : "";
        let parsedSourceUrl: URL;
        try {
          parsedSourceUrl = new URL(rawUrl);
          if (parsedSourceUrl.protocol !== "http:" && parsedSourceUrl.protocol !== "https:") {
            throw new Error("invalid protocol");
          }
        } catch {
          sendJson(
            res,
            400,
            { ok: false, error: "请提供合法的 http:// 或 https:// 原文链接 url。" },
            CLIP_CORS_HEADERS
          );
          return;
        }
        const sourceUrl = parsedSourceUrl.toString();

        if (body.title !== undefined && typeof body.title !== "string") {
          sendJson(res, 400, { ok: false, error: "title 必须为字符串。" }, CLIP_CORS_HEADERS);
          return;
        }
        const title = (typeof body.title === "string" ? body.title.trim() : "") || parsedSourceUrl.hostname;
        const author = typeof body.author === "string" && body.author.trim() ? body.author.trim() : undefined;
        const html = typeof body.html === "string" && body.html.trim() ? body.html : undefined;
        const text = typeof body.text === "string" && body.text.trim() ? body.text : undefined;

        if (!html && !text) {
          sendJson(
            res,
            400,
            { ok: false, error: "html 与 text 至少需要提供一项非空正文内容。" },
            CLIP_CORS_HEADERS
          );
          return;
        }

        let targetChatId: number | undefined;
        if (body.chatId === undefined || body.chatId === null || body.chatId === "") {
          targetChatId = config.adminUserIds.values().next().value;
          if (targetChatId === undefined) {
            sendJson(
              res,
              400,
              { ok: false, error: "未配置默认管理员 ADMIN_USER_IDS，且未指定 chatId。" },
              CLIP_CORS_HEADERS
            );
            return;
          }
        } else {
          const parsedChatId =
            typeof body.chatId === "number"
              ? body.chatId
              : Number.parseInt(String(body.chatId).trim(), 10);
          if (!Number.isSafeInteger(parsedChatId) || parsedChatId === 0) {
            sendJson(res, 400, { ok: false, error: "请提供有效的 chatId。" }, CLIP_CORS_HEADERS);
            return;
          }
          if (!config.adminUserIds.has(parsedChatId) && !config.allowedUserIds.has(parsedChatId)) {
            sendJson(
              res,
              403,
              { ok: false, error: "⛔ 目标 chatId 不在允许的管理员或白名单用户范围内。" },
              CLIP_CORS_HEADERS
            );
            return;
          }
          targetChatId = parsedChatId;
        }

        try {
          const page = await telegraph.createClipInstantView({
            url: sourceUrl,
            title,
            author,
            html,
            text,
          });

          if (sendTelegramMessage) {
            const msgLines = [
              `📰 <b>${escapeHtml(page.title)}</b>`,
              ...(author ? [`✍️ ${escapeHtml(author)}`] : []),
              `⚡ <a href="${escapeHtml(page.url)}">打开 Instant View（Telegraph）</a>`,
              `🔗 <a href="${escapeHtml(sourceUrl)}">原文链接</a>`,
            ];
            await sendTelegramMessage(targetChatId, msgLines.join("\n"));
          }

          sendJson(
            res,
            200,
            {
              ok: true,
              title: page.title,
              telegraphUrl: page.url,
              sourceUrl,
              cached: page.cached,
            },
            CLIP_CORS_HEADERS
          );
        } catch (err) {
          sendJson(
            res,
            502,
            {
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            },
            CLIP_CORS_HEADERS
          );
        }
        return;
      }

      // 签名头像代理接口（由已鉴权的 /api/* 接口下发限时 HMAC 签名，防止泄露 Bot Token 且拒绝未签名枚举）
      const avatarMatch = pathname.match(/^\/api\/avatar\/(-?\d+)$/);
      if (method === "GET" && avatarMatch) {
        const targetChatId = Number.parseInt(avatarMatch[1], 10);
        const expRaw = parsedUrl.searchParams.get("exp");
        const sigRaw = parsedUrl.searchParams.get("sig");
        if (!Number.isSafeInteger(targetChatId) || !verifyAvatarSignature(targetChatId, expRaw, sigRaw)) {
          sendJson(res, 403, { ok: false, error: "头像签名无效或已过期。" });
          return;
        }
        const profile = await resolveChatProfile(targetChatId);
        if (!profile?.avatarFileId) {
          res.writeHead(404, { "Cache-Control": "no-store" });
          res.end();
          return;
        }
        const binary = await loadAvatarBinary(profile.avatarFileId);
        if (!binary) {
          res.writeHead(404, { "Cache-Control": "no-store" });
          res.end();
          return;
        }
        res.writeHead(200, {
          "Content-Type": binary.contentType,
          "Content-Length": String(binary.data.length),
          "Cache-Control": "private, max-age=1800",
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
        });
        res.end(binary.data);
        return;
      }

      // 所有其余 /api/* 路由强制 Telegram Mini App 验签（区分 admin 与白名单普通用户）
      if (pathname.startsWith("/api/")) {
        const initDataHeader = req.headers["x-telegram-init-data"];
        const rawInitData = Array.isArray(initDataHeader) ? initDataHeader[0] : initDataHeader;
        const auth = verifyTelegramInitData(
          rawInitData,
          config.telegramBotToken,
          config.adminUserIds,
          { allowedUserIds: config.allowedUserIds }
        );
        if (!auth.ok) {
          sendJson(res, auth.status, { ok: false, error: auth.error });
          return;
        }

        const isAdmin = auth.role === "admin";

        // ---------- 公共路由（管理员 + 白名单普通用户均可访问） ----------
        if (method === "GET" && pathname === "/api/me") {
          const forceRefresh = parsedUrl.searchParams.get("refresh") === "1";
          const selfState = store.get(auth.user.id);
          const effectiveModel = resolveModelForRole(selfState.model, isAdmin);
          const profiles = await resolveProfilesBatch([auth.user.id], auth.user, forceRefresh);
          const selfProfile = profiles.get(auth.user.id);
          const baseModels = config.useVertexAi ? VERTEX_EXPRESS_MODELS : FALLBACK_MODELS;
          const rawModels = Array.from(
            new Set([effectiveModel, config.defaultModel, ...baseModels])
          );
          const availableModels = isAdmin
            ? rawModels
            : rawModels.filter((m) => isModelAllowedForNonAdmin(m));

          sendJson(res, 200, {
            ok: true,
            role: auth.role,
            user: {
              ...auth.user,
              displayName:
                selfProfile?.displayName ||
                [auth.user.firstName, auth.user.lastName].filter(Boolean).join(" ").trim() ||
                auth.user.username ||
                "用户",
              username:
                selfProfile?.username ||
                (auth.user.username ? `@${auth.user.username.replace(/^@+/, "")}` : null),
              avatarUrl: buildSignedAvatarUrl(auth.user.id, selfProfile),
            },
            availableModels,
            selfSettings: {
              chatId: selfState.chatId,
              model: effectiveModel,
              thinkingLevel: selfState.thinkingLevel,
              searchEnabled: selfState.searchEnabled,
              stickerEnabled: selfState.stickerEnabled,
              voiceEnabled: Boolean(selfState.voiceEnabled),
            },
          });
          return;
        }

        if (method === "POST" && pathname === "/api/chat/settings") {
          const body = await readJsonBody(req);
          const chatId =
            body.chatId === undefined || body.chatId === null || body.chatId === ""
              ? auth.user.id
              : typeof body.chatId === "number"
                ? body.chatId
                : Number.parseInt(String(body.chatId), 10);
          if (!Number.isSafeInteger(chatId) || chatId === 0) {
            sendJson(res, 400, { ok: false, error: "请提供有效的 chatId。" });
            return;
          }
          if (!isAdmin && chatId !== auth.user.id) {
            sendJson(res, 403, { ok: false, error: "⛔ 普通用户仅可调整自己的模型与设置。" });
            return;
          }

          if (typeof body.model === "string") {
            const cleanModel = body.model.trim();
            if (!cleanModel || cleanModel.length > 80 || /\s/.test(cleanModel)) {
              sendJson(res, 400, { ok: false, error: "无效的模型名称。" });
              return;
            }
            if (!isAdmin && !isModelAllowedForNonAdmin(cleanModel)) {
              sendJson(res, 403, {
                ok: false,
                error: "⛔ 当前账号无权切换到 Argon / Neon / Carbon / Pro 等高阶模型。",
              });
              return;
            }
            store.setModel(chatId, cleanModel);
          }

          if (typeof body.thinkingLevel === "string") {
            const rawLevel = body.thinkingLevel.trim().toLowerCase();
            const validLevels = new Set(["default", "minimal", "low", "medium", "high", "xhigh"]);
            if (!validLevels.has(rawLevel)) {
              sendJson(res, 400, { ok: false, error: "无效的思考等级。" });
              return;
            }
            store.setThinkingLevel(chatId, parseThinkingLevel(rawLevel, "default"));
          }

          if (typeof body.searchEnabled === "boolean") {
            store.setSearchEnabled(chatId, body.searchEnabled);
          }

          if (typeof body.stickerEnabled === "boolean") {
            store.setStickerEnabled(chatId, body.stickerEnabled);
          }

          if (typeof body.voiceEnabled === "boolean") {
            store.setVoiceEnabled(chatId, body.voiceEnabled);
          }

          const updated = store.get(chatId);
          sendJson(res, 200, {
            ok: true,
            chat: {
              chatId: updated.chatId,
              model: resolveModelForRole(updated.model, isAdmin),
              thinkingLevel: updated.thinkingLevel,
              searchEnabled: updated.searchEnabled,
              stickerEnabled: updated.stickerEnabled,
              voiceEnabled: Boolean(updated.voiceEnabled),
              activePersonaId: isAdmin ? (updated.activePersonaId ?? null) : null,
            },
          });
          return;
        }

        // ---------- Tab 2 (只读部分): DNF 30 天金价折线图（管理员 + 白名单普通用户） ----------
        if (method === "GET" && pathname === "/api/dnf/history") {
          const daysRaw = Number.parseInt(parsedUrl.searchParams.get("days") ?? "30", 10);
          const days = Number.isFinite(daysRaw) ? daysRaw : 30;
          const report = dnfHistory.getReport(days);
          sendJson(res, 200, { ok: true, ...report });
          return;
        }

        // ---------- 以下所有路由均严格限制仅管理员访问 ----------
        if (!isAdmin) {
          sendJson(res, 403, { ok: false, error: "⛔ 仅限管理员访问此功能。" });
          return;
        }

        // ---------- Tab 1: 人格库、好友后台盲切与会话参数（仅管理员） ----------
        if (method === "GET" && pathname === "/api/personas") {
          const forceRefresh = parsedUrl.searchParams.get("refresh") === "1";
          const items = personas.list();
          const rawRules = personas.listRules();
          const globalActivePersonaId = store.getGlobalPersonaId();
          const rawChats = store.listAllChatStates();
          if (!rawChats.some((c) => c.chatId === auth.user.id)) {
            rawChats.push(store.get(auth.user.id));
          }
          const rawBiz = store.listAllBusinessStates();
          const profiles = await resolveProfilesBatch(
            [
              ...rawChats.map((c) => c.chatId),
              ...rawBiz.map((b) => b.peerChatId),
              ...rawRules.map((r) => r.userId),
            ],
            auth.user,
            forceRefresh
          );
          const ruleLabels = buildRuleLabelMap();

          const chats = rawChats
            .sort((a, b) => b.updatedAt - a.updatedAt)
            .map((c) => {
              const resolved = formatChatDisplay(c.chatId, profiles, ruleLabels);
              return {
                chatId: c.chatId,
                chatLabel: resolved.label,
                chatUsername: resolved.username,
                avatarUrl: buildSignedAvatarUrl(c.chatId, profiles.get(c.chatId)),
                model: c.model,
                thinkingLevel: c.thinkingLevel,
                searchEnabled: c.searchEnabled,
                stickerEnabled: c.stickerEnabled,
                voiceEnabled: Boolean(c.voiceEnabled),
                activePersonaId: c.activePersonaId ?? null,
                hasCustomPrompt: Boolean(c.systemPrompt),
                messageCount: c.history.length,
                updatedAt: c.updatedAt,
              };
            });

          const businessChats = rawBiz.map((b) => {
            const live = profiles.get(b.peerChatId);
            const fallbackMsgName = [...b.recentMessages]
              .reverse()
              .find((m) => !m.isBot && m.senderId === b.peerChatId && m.senderName?.trim())
              ?.senderName?.trim();
            const cleanStoredLabel =
              b.peerLabel && !/^好友\s+\d+$/.test(b.peerLabel.trim()) ? b.peerLabel.trim() : undefined;
            const resolvedLabel =
              live?.displayName ||
              cleanStoredLabel ||
              fallbackMsgName ||
              ruleLabels.get(b.peerChatId) ||
              live?.username ||
              b.peerUsername ||
              `好友 ${b.peerChatId}`;
            const resolvedUsername = live?.username ?? b.peerUsername ?? null;

            if (live?.displayName || live?.username) {
              store.touchBusinessPeerLabel(
                b.ownerUserId,
                b.peerChatId,
                live.displayName,
                live.username
              );
            }

            return {
              key: b.key,
              ownerUserId: b.ownerUserId,
              peerChatId: b.peerChatId,
              peerLabel: resolvedLabel,
              peerUsername: resolvedUsername,
              avatarUrl: buildSignedAvatarUrl(b.peerChatId, live),
              activePersonaId: b.activePersonaId ?? null,
              recentCount: b.recentMessages.length,
              updatedAt: b.updatedAt,
            };
          });

          const rules = rawRules.map((r) => {
            const live = profiles.get(r.userId);
            return {
              ...r,
              resolvedName: live?.displayName ?? null,
              resolvedUsername: live?.username ?? null,
              avatarUrl: buildSignedAvatarUrl(r.userId, live),
            };
          });

          const baseModels = config.useVertexAi ? VERTEX_EXPRESS_MODELS : FALLBACK_MODELS;
          const availableModels = Array.from(
            new Set([config.defaultModel, ...baseModels, ...chats.map((c) => c.model)])
          );
          sendJson(res, 200, {
            ok: true,
            adminUser: auth.user,
            availableModels,
            items,
            rules,
            globalActivePersonaId,
            chats,
            businessChats,
          });
          return;
        }

        if (method === "POST" && pathname === "/api/personas/switch") {
          const body = await readJsonBody(req);
          const scope = typeof body.scope === "string" ? body.scope.trim() : "";
          const personaId =
            body.personaId === null || body.personaId === "" || body.personaId === undefined
              ? null
              : typeof body.personaId === "string"
                ? body.personaId.trim()
                : null;

          if (personaId !== null && !personas.getById(personaId)) {
            sendJson(res, 404, { ok: false, error: "目标人格不存在。" });
            return;
          }

          if (scope === "global") {
            store.setGlobalPersona(personaId);
            sendJson(res, 200, { ok: true, scope, personaId });
            return;
          }

          if (scope === "chat") {
            const chatId =
              typeof body.chatId === "number"
                ? body.chatId
                : typeof body.targetId === "number"
                  ? body.targetId
                  : Number.parseInt(String(body.chatId ?? body.targetId ?? ""), 10);
            if (!Number.isSafeInteger(chatId) || chatId === 0) {
              sendJson(res, 400, { ok: false, error: "请提供有效的 chatId。" });
              return;
            }
            store.setActivePersona(chatId, personaId);
            sendJson(res, 200, { ok: true, scope, chatId, personaId });
            return;
          }

          if (scope === "business") {
            const businessKey = String(body.businessKey ?? body.targetId ?? "").trim();
            const updated = store.setBusinessPersonaByKey(businessKey, personaId);
            if (!updated) {
              sendJson(res, 400, { ok: false, error: "请提供有效的 businessKey。" });
              return;
            }
            sendJson(res, 200, { ok: true, scope, businessKey: updated.key, personaId });
            return;
          }

          sendJson(res, 400, { ok: false, error: "无效的 scope，支持 global / chat / business。" });
          return;
        }

        if (method === "POST" && pathname === "/api/personas") {
          const body = await readJsonBody(req);
          const name = typeof body.name === "string" ? body.name : "";
          const prompt = typeof body.prompt === "string" ? body.prompt : "";
          try {
            const result = personas.upsert(name, prompt, auth.user.id);
            sendJson(res, result.updated ? 200 : 201, { ok: true, ...result });
          } catch (error) {
            sendJson(res, 400, {
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            });
          }
          return;
        }

        const personaIdMatch = pathname.match(/^\/api\/personas\/([a-zA-Z0-9_-]+)$/);
        if (personaIdMatch && method === "PUT") {
          const id = personaIdMatch[1];
          const body = await readJsonBody(req);
          const name = typeof body.name === "string" ? body.name : "";
          const prompt = typeof body.prompt === "string" ? body.prompt : "";
          try {
            const updated = personas.updateById(id, name, prompt);
            if (!updated) {
              sendJson(res, 404, { ok: false, error: "未找到指定人格。" });
              return;
            }
            sendJson(res, 200, { ok: true, item: updated });
          } catch (error) {
            sendJson(res, 400, {
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            });
          }
          return;
        }

        if (personaIdMatch && method === "DELETE") {
          const id = personaIdMatch[1];
          const removed = personas.removeById(id);
          if (!removed) {
            sendJson(res, 404, { ok: false, error: "未找到指定人格。" });
            return;
          }
          if (store.getGlobalPersonaId() === removed.id) {
            store.setGlobalPersona(null);
          }
          sendJson(res, 200, { ok: true, removed });
          return;
        }

        if (method === "POST" && pathname === "/api/personas/rules") {
          const body = await readJsonBody(req);
          const userId = Number.parseInt(String(body.userId ?? ""), 10);
          const rule = typeof body.rule === "string" ? body.rule : "";
          const label = typeof body.label === "string" ? body.label : undefined;
          try {
            const saved = personas.upsertRule(userId, rule, label);
            sendJson(res, 200, { ok: true, ...saved });
          } catch (error) {
            sendJson(res, 400, {
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            });
          }
          return;
        }

        const ruleDeleteMatch = pathname.match(/^\/api\/personas\/rules\/(\d+)$/);
        if (ruleDeleteMatch && method === "DELETE") {
          const uid = Number.parseInt(ruleDeleteMatch[1], 10);
          const removed = personas.removeRule(uid);
          if (!removed) {
            sendJson(res, 404, { ok: false, error: "未找到该用户的态度规则。" });
            return;
          }
          sendJson(res, 200, { ok: true, removed });
          return;
        }

        // ---------- Tab 2 (管理员写操作): 手动触发 DNF 全跨区即时采样 ----------
        if (method === "POST" && pathname === "/api/dnf/sample") {
          const report = await dnfHistory.sampleAllRegions(dnfGold, {
            forceRefresh: true,
            days: 30,
          });
          sendJson(res, 200, { ok: true, ...report });
          return;
        }

        // ---------- Tab 3: VPS 实时监控 & 无名杀访客趋势 ----------
        if (method === "GET" && pathname === "/api/vps/metrics") {
          const includeNetwork = parsedUrl.searchParams.get("network") === "1";
          const snapshot = await vps.collectSnapshot({ includeNetwork });
          const history = vps.getHistory();
          if (history.length === 0) {
            vps.recordHistoryPoint(snapshot);
          }
          sendJson(res, 200, {
            ok: true,
            snapshot,
            history: vps.getHistory(),
            alertConfig: vps.getAlertConfig(),
          });
          return;
        }

        if (method === "GET" && pathname === "/api/noname/trends") {
          const daysRaw = Number.parseInt(parsedUrl.searchParams.get("days") ?? "30", 10);
          const days = Number.isFinite(daysRaw) ? daysRaw : 30;
          const summary = readNonameLogSummary(config.nonameTgLogPath, {
            timeZone: config.timeZone,
          });
          const report = aggregateNonameDailyTrends(summary, {
            days,
            timeZone: config.timeZone,
          });
          sendJson(res, 200, { ok: true, ...report });
          return;
        }

        // ---------- Tab 4: 分模型 Token 账单 & 提醒日历 ----------
        if (method === "GET" && pathname === "/api/billing/summary") {
          const allChats = store.listAllChatStates();
          const profiles = await resolveProfilesBatch(
            allChats.map((c) => c.chatId),
            auth.user
          );
          const ruleLabels = buildRuleLabelMap();
          const modelAgg = new Map<
            string,
            {
              model: string;
              inputTokens: number;
              outputTokens: number;
              totalTokens: number;
              requestCount: number;
              estimatedUsd: number;
            }
          >();

          let totalInputTokens = 0;
          let totalOutputTokens = 0;
          let totalRequests = 0;
          let totalEstimatedUsd = 0;

          const chatRows = allChats
            .map((chat) => {
              const breakdown = estimateUsageCost(chat.usage, chat.model);
              totalInputTokens += chat.usage.totalInputTokens;
              totalOutputTokens += chat.usage.totalOutputTokens;
              totalRequests += chat.usage.requestCount;
              totalEstimatedUsd += breakdown.totalCostUsd;

              for (const entry of breakdown.byModel) {
                const cur = modelAgg.get(entry.model) ?? {
                  model: entry.model,
                  inputTokens: 0,
                  outputTokens: 0,
                  totalTokens: 0,
                  requestCount: 0,
                  estimatedUsd: 0,
                };
                cur.inputTokens += entry.stats.inputTokens;
                cur.outputTokens += entry.stats.outputTokens;
                cur.totalTokens += entry.stats.inputTokens + entry.stats.outputTokens;
                cur.requestCount += entry.stats.requestCount;
                cur.estimatedUsd += entry.costUsd;
                modelAgg.set(entry.model, cur);
              }

              if (breakdown.unattributedCostUsd > 0) {
                const trackedIn = breakdown.byModel.reduce((s, e) => s + e.stats.inputTokens, 0);
                const trackedOut = breakdown.byModel.reduce((s, e) => s + e.stats.outputTokens, 0);
                const remIn = Math.max(0, chat.usage.totalInputTokens - trackedIn);
                const remOut = Math.max(0, chat.usage.totalOutputTokens - trackedOut);
                const cur = modelAgg.get(chat.model) ?? {
                  model: chat.model,
                  inputTokens: 0,
                  outputTokens: 0,
                  totalTokens: 0,
                  requestCount: 0,
                  estimatedUsd: 0,
                };
                cur.inputTokens += remIn;
                cur.outputTokens += remOut;
                cur.totalTokens += remIn + remOut;
                cur.estimatedUsd += breakdown.unattributedCostUsd;
                modelAgg.set(chat.model, cur);
              }

              const resolved = formatChatDisplay(chat.chatId, profiles, ruleLabels);
              return {
                chatId: chat.chatId,
                chatLabel: resolved.label,
                chatUsername: resolved.username,
                avatarUrl: buildSignedAvatarUrl(chat.chatId, profiles.get(chat.chatId)),
                model: chat.model,
                inputTokens: chat.usage.totalInputTokens,
                outputTokens: chat.usage.totalOutputTokens,
                totalTokens: chat.usage.totalInputTokens + chat.usage.totalOutputTokens,
                requestCount: chat.usage.requestCount,
                estimatedUsd: Number(breakdown.totalCostUsd.toFixed(6)),
                updatedAt: chat.updatedAt,
              };
            })
            .filter((row) => row.totalTokens > 0 || row.requestCount > 0)
            .sort((a, b) => b.estimatedUsd - a.estimatedUsd || b.totalTokens - a.totalTokens);

          const models = Array.from(modelAgg.values())
            .map((m) => ({ ...m, estimatedUsd: Number(m.estimatedUsd.toFixed(6)) }))
            .sort((a, b) => b.estimatedUsd - a.estimatedUsd || b.totalTokens - a.totalTokens);

          sendJson(res, 200, {
            ok: true,
            totals: {
              inputTokens: totalInputTokens,
              outputTokens: totalOutputTokens,
              totalTokens: totalInputTokens + totalOutputTokens,
              requestCount: totalRequests,
              estimatedUsd: Number(totalEstimatedUsd.toFixed(6)),
            },
            models,
            chats: chatRows,
          });
          return;
        }

        if (method === "GET" && pathname === "/api/reminders") {
          const rawItems = reminders.listAll();
          const profiles = await resolveProfilesBatch(
            rawItems.map((it) => it.chatId),
            auth.user
          );
          const ruleLabels = buildRuleLabelMap();
          const items = rawItems.map((item) => {
            const resolved = formatChatDisplay(item.chatId, profiles, ruleLabels);
            return {
              ...item,
              chatLabel: resolved.label,
              chatUsername: resolved.username,
              repeatBadge: formatRepeatBadge(item),
              nextRunText: formatZonedDateTime(item.nextRunAt, config.timeZone),
            };
          });
          sendJson(res, 200, {
            ok: true,
            timeZone: config.timeZone,
            items,
          });
          return;
        }

        const reminderDeleteMatch = pathname.match(/^\/api\/reminders\/(\d+)$/);
        if (reminderDeleteMatch && method === "DELETE") {
          const id = Number.parseInt(reminderDeleteMatch[1], 10);
          const removed = reminders.removeById(id);
          if (!removed) {
            sendJson(res, 404, { ok: false, error: "未找到该提醒。" });
            return;
          }
          sendJson(res, 200, { ok: true, removed });
          return;
        }

        sendJson(res, 404, { ok: false, error: "API 路由不存在。" });
        return;
      }

      // 静态前端托管（GET / HEAD）
      if (method === "GET" || method === "HEAD") {
        serveStaticFile(res, publicDir, pathname, assetVersion);
        return;
      }

      sendJson(res, 405, { ok: false, error: "Method Not Allowed" });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: msg });
      }
    }
  });

  return server;
}
