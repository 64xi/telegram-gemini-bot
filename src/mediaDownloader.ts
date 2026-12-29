import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { extractUrls, isPrivateOrUnsafeHost } from "./urls.js";

const execFileAsync = promisify(execFile);

export type MediaDownloadMode = "video" | "audio";

export interface ParsedDownloadArgs {
  mode: MediaDownloadMode;
  url: string | null;
  invalidReason?: string;
}

export interface DownloadedMedia {
  mode: MediaDownloadMode;
  filePath: string;
  filename: string;
  sizeBytes: number;
  title: string;
  uploader: string | null;
  webpageUrl: string;
  extractor: string | null;
  durationSec?: number;
  width?: number;
  height?: number;
  thumbnailPath?: string;
  cleanup: () => Promise<void>;
}

export interface MediaDownloadOptions {
  mode?: MediaDownloadMode;
  maxUploadBytes?: number;
  allowTranscode?: boolean;
  timeoutMs?: number;
}

export interface MediaDownloaderLike {
  download(url: string, options?: MediaDownloadOptions): Promise<DownloadedMedia>;
}

export interface MediaDownloaderOptions {
  cookiesPath?: string | null;
  ytDlpBin?: string;
  ffmpegBin?: string;
  ffprobeBin?: string;
  maxUploadBytes?: number;
  maxDownloadBytes?: number;
  timeoutMs?: number;
  maxConcurrent?: number;
}

const DEFAULT_MAX_UPLOAD_BYTES = 48 * 1024 * 1024; // 48 MiB（留足余量低于 Telegram Bot API 50 MB 上限）
const DEFAULT_MAX_DOWNLOAD_BYTES = 120 * 1024 * 1024; // 120 MiB 硬上限，防止拉取超大 4K 长视频打爆 VPS
const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_CONCURRENT = 2;
const MAX_TRANSCODE_DURATION_SEC = 600; // 超过 10 分钟的视频不在 2 vCPU 上硬转码

const AUDIO_MODE_TOKENS = new Set([
  "audio",
  "mp3",
  "music",
  "sound",
  "a",
  "音频",
  "音乐",
  "纯音频",
]);

const VIDEO_MODE_TOKENS = new Set(["video", "mp4", "v", "视频"]);

export function validateMediaUrl(rawUrl: string): { ok: true; url: string } | { ok: false; reason: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, reason: "链接为空。" };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "链接格式无效，请提供完整的 http(s) 链接。" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: "仅支持 http:// 或 https:// 公网链接。" };
  }
  if (isPrivateOrUnsafeHost(parsed.hostname)) {
    return { ok: false, reason: "出于安全限制，不允许访问本地或内网地址。" };
  }
  return { ok: true, url: parsed.toString() };
}

export function parseDownloadCommandArgs(rawArg: string, replyText?: string): ParsedDownloadArgs {
  const trimmed = rawArg.trim();
  let mode: MediaDownloadMode = "video";

  const tokens = trimmed ? trimmed.split(/\s+/).filter(Boolean) : [];
  const remainingTokens: string[] = [];

  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (AUDIO_MODE_TOKENS.has(lower)) {
      mode = "audio";
      continue;
    }
    if (VIDEO_MODE_TOKENS.has(lower)) {
      mode = "video";
      continue;
    }
    remainingTokens.push(token);
  }

  const remainingText = remainingTokens.join(" ");
  const fromArgs = extractUrls(remainingText).allUrls[0] ?? null;
  if (fromArgs) {
    return { mode, url: fromArgs };
  }

  // 若用户传入了非公网链接（如 http://127.0.0.1/...），给明确安全提示而非泛泛提示缺链接
  const rawUrlMatch = remainingText.match(/[a-z][a-z0-9+.-]*:\/\/[^\s<>()[\]{}"']+/i);
  if (rawUrlMatch) {
    const check = validateMediaUrl(rawUrlMatch[0]);
    if (!check.ok) {
      return { mode, url: null, invalidReason: check.reason };
    }
    return { mode, url: check.url };
  }

  if (replyText) {
    const fromReply = extractUrls(replyText).allUrls[0] ?? null;
    if (fromReply) {
      return { mode, url: fromReply };
    }
  }

  return { mode, url: null };
}

export function formatMediaDownloadError(rawMessage: string): string {
  const text = rawMessage.trim();
  const lower = text.toLowerCase();

  if (lower.includes("sign in to confirm you") || lower.includes("not a bot")) {
    return "YouTube 触发了机房 IP 人机校验，暂时无法匿名拉取。可在服务器 data/cookies.txt 放入小号 Cookie 后自动解锁。";
  }
  if (lower.includes("file is larger than max-filesize") || lower.includes("aborting") && lower.includes("max-filesize")) {
    return "目标视频体积过大（超出单次下载上限），可以试试 `/dl audio 链接` 仅提取纯音频。";
  }
  if (lower.includes("unsupported url")) {
    return "暂不支持该链接格式，或该页面里没有可提取的视频/音频流。";
  }
  if (lower.includes("video unavailable") || lower.includes("this video is unavailable")) {
    return "视频已删除、设为私密或不可访问。";
  }
  if (lower.includes("private video") || lower.includes("login required") || lower.includes("cookies")) {
    return "该视频需要登录权限或为私密内容，当前匿名模式无法拉取。";
  }
  if (lower.includes("geo") || lower.includes("not available in your country") || lower.includes("region")) {
    return "该视频受地区版权限制，当前美国服务器节点无法访问。";
  }
  if (lower.includes("timed out") || lower.includes("etimedout") || lower.includes("sigterm")) {
    return "下载超时，源站响应过慢或视频过大，请稍后再试。";
  }
  if (lower.includes("enoent") && lower.includes("yt-dlp")) {
    return "服务器尚未安装 yt-dlp 运行环境。";
  }
  if (lower.includes("http error 412") || lower.includes("precondition failed")) {
    return "源站（如 B站）拦截了当前机房 IP（HTTP 412），可在服务器 data/cookies.txt 放入小号 Cookie 后自动解锁。";
  }
  if (lower.includes("http error 403") || lower.includes("http error 429")) {
    return "源站拒绝访问或触发频率限制（403/429），请稍后再试。";
  }
  if (lower.includes("http error 404") || lower.includes("status 404")) {
    return "链接不存在或内容已被删除（404）。";
  }

  const firstMeaningfulLine =
    text
      .split(/\r?\n/)
      .map((line) => line.replace(/^ERROR:\s*/i, "").trim())
      .filter((line) => line && !line.startsWith("WARNING:"))
      .slice(-1)[0] ?? text;

  const clipped = firstMeaningfulLine.length > 180 ? `${firstMeaningfulLine.slice(0, 180)}…` : firstMeaningfulLine;
  return clipped || "未知下载错误，请稍后重试。";
}

function sanitizeFilename(title: string, ext: string): string {
  const cleaned = title
    .replace(/[\\/:*?"<>|\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
  const base = cleaned || "media";
  return `${base}.${ext.replace(/^\./, "")}`;
}

interface ProbeInfo {
  vcodec: string | null;
  acodec: string | null;
  width?: number;
  height?: number;
  durationSec?: number;
}

interface YtDlpInfoJson {
  title?: string;
  fulltitle?: string;
  uploader?: string;
  channel?: string;
  uploader_id?: string;
  webpage_url?: string;
  extractor_key?: string;
  extractor?: string;
  duration?: number;
  width?: number;
  height?: number;
}

export class MediaDownloader implements MediaDownloaderLike {
  private readonly cookiesPath: string | null;
  private readonly ytDlpBin: string;
  private readonly ffmpegBin: string;
  private readonly ffprobeBin: string;
  private readonly maxUploadBytes: number;
  private readonly maxDownloadBytes: number;
  private readonly timeoutMs: number;
  private readonly maxConcurrent: number;
  private activeCount = 0;

  constructor(options: MediaDownloaderOptions = {}) {
    this.cookiesPath = options.cookiesPath?.trim() || null;
    this.ytDlpBin = options.ytDlpBin?.trim() || "yt-dlp";
    this.ffmpegBin = options.ffmpegBin?.trim() || "ffmpeg";
    this.ffprobeBin = options.ffprobeBin?.trim() || "ffprobe";
    this.maxUploadBytes = options.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES;
    this.maxDownloadBytes = options.maxDownloadBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxConcurrent = options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT;
  }

  private getExistingCookiesPath(): string | null {
    if (!this.cookiesPath) return null;
    try {
      const stat = fs.statSync(this.cookiesPath);
      if (stat.isFile() && stat.size > 0) {
        return this.cookiesPath;
      }
    } catch {
      // ignore missing cookies file
    }
    return null;
  }

  private async probeMedia(filePath: string): Promise<ProbeInfo> {
    try {
      const { stdout } = await execFileAsync(
        this.ffprobeBin,
        [
          "-v",
          "error",
          "-show_entries",
          "format=duration:stream=codec_type,codec_name,width,height",
          "-of",
          "json",
          filePath,
        ],
        { timeout: 15_000, maxBuffer: 2 * 1024 * 1024 }
      );
      const parsed = JSON.parse(stdout) as {
        format?: { duration?: string };
        streams?: Array<{
          codec_type?: string;
          codec_name?: string;
          width?: number;
          height?: number;
        }>;
      };
      const videoStream = parsed.streams?.find((s) => s.codec_type === "video");
      const audioStream = parsed.streams?.find((s) => s.codec_type === "audio");
      const durationNum = Number.parseFloat(parsed.format?.duration ?? "");
      return {
        vcodec: videoStream?.codec_name?.toLowerCase() ?? null,
        acodec: audioStream?.codec_name?.toLowerCase() ?? null,
        width:
          typeof videoStream?.width === "number" && videoStream.width > 0
            ? Math.round(videoStream.width)
            : undefined,
        height:
          typeof videoStream?.height === "number" && videoStream.height > 0
            ? Math.round(videoStream.height)
            : undefined,
        durationSec:
          Number.isFinite(durationNum) && durationNum > 0 ? Math.round(durationNum) : undefined,
      };
    } catch {
      return { vcodec: null, acodec: null };
    }
  }

  private async transcodeForTelegram(
    inputPath: string,
    outputPath: string,
    probe: ProbeInfo,
    targetBytes: number
  ): Promise<void> {
    const durationSec = Math.max(1, probe.durationSec ?? 30);
    const totalKbps = Math.floor((targetBytes * 8) / durationSec / 1000);
    const audioKbps = totalKbps < 350 ? 64 : 128;
    const videoKbps = Math.max(220, Math.min(2800, totalKbps - audioKbps - 40));

    const vfArgs =
      probe.height && probe.height > 720
        ? ["-vf", "scale=-2:720"]
        : ["-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2"];

    await execFileAsync(
      this.ffmpegBin,
      [
        "-y",
        "-i",
        inputPath,
        ...vfArgs,
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-pix_fmt",
        "yuv420p",
        "-b:v",
        `${videoKbps}k`,
        "-maxrate",
        `${Math.round(videoKbps * 1.25)}k`,
        "-bufsize",
        `${Math.round(videoKbps * 2)}k`,
        "-c:a",
        "aac",
        "-b:a",
        `${audioKbps}k`,
        "-movflags",
        "+faststart",
        outputPath,
      ],
      { timeout: this.timeoutMs, maxBuffer: 4 * 1024 * 1024 }
    );
  }

  async download(
    rawUrl: string,
    options?: MediaDownloadOptions
  ): Promise<DownloadedMedia> {
    const mode: MediaDownloadMode = options?.mode ?? "video";
    const effectiveMaxUploadBytes =
      options?.maxUploadBytes && options.maxUploadBytes > 0
        ? Math.min(options.maxUploadBytes, this.maxUploadBytes)
        : this.maxUploadBytes;
    const allowTranscode = options?.allowTranscode ?? true;
    const effectiveTimeoutMs =
      options?.timeoutMs && options.timeoutMs > 0
        ? Math.min(options.timeoutMs, this.timeoutMs)
        : this.timeoutMs;
    const validated = validateMediaUrl(rawUrl);
    if (!validated.ok) {
      throw new Error(validated.reason);
    }

    if (this.activeCount >= this.maxConcurrent) {
      throw new Error("当前已有下载任务正在进行中，请稍候几秒再试。");
    }

    this.activeCount += 1;
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "tg-dl-"));
    const cleanup = async (): Promise<void> => {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    };

    try {
      const outputTemplate = path.join(tmpDir, "media.%(ext)s");
      const maxUploadMb = Math.max(4, Math.floor(effectiveMaxUploadBytes / (1024 * 1024)));
      const videoBudgetMb = Math.max(3, Math.floor(maxUploadMb * 0.8));
      const audioBudgetMb = Math.max(2, maxUploadMb - videoBudgetMb);
      // 禁用转码模式（如访客模式）适当收紧单次拉取硬上限，防止先花半分钟拉大流才发现超限
      const effectiveMaxDownloadBytes = allowTranscode
        ? this.maxDownloadBytes
        : Math.min(this.maxDownloadBytes, Math.max(effectiveMaxUploadBytes * 2, 30 * 1024 * 1024));
      const maxDownloadMb = Math.max(10, Math.floor(effectiveMaxDownloadBytes / (1024 * 1024)));
      const args: string[] = [
        "--no-playlist",
        "--playlist-items",
        "1",
        "--no-warnings",
        "--no-progress",
        "--max-filesize",
        `${maxDownloadMb}M`,
        "--write-info-json",
        "--write-thumbnail",
        "--convert-thumbnails",
        "jpg",
        "--js-runtimes",
        "node",
        "-o",
        outputTemplate,
      ];

      const cookiesFile = this.getExistingCookiesPath();
      if (cookiesFile) {
        args.push("--cookies", cookiesFile);
      }

      if (mode === "audio") {
        args.push(
          "-f",
          `bestaudio[filesize_approx<${maxUploadMb}M]/bestaudio/best`,
          "-x",
          "--audio-format",
          "mp3",
          "--audio-quality",
          "192K"
        );
      } else {
        args.push(
          "-S",
          "res:1080,vcodec:h264,acodec:aac,ext:mp4:m4a",
          "-f",
          [
            `bestvideo[vcodec^=avc1][filesize_approx<${videoBudgetMb}M]+bestaudio[ext=m4a][filesize_approx<${audioBudgetMb}M]`,
            `bestvideo[vcodec^=avc1][filesize_approx<${videoBudgetMb}M]+bestaudio[ext=m4a]`,
            `best[ext=mp4][filesize_approx<${maxUploadMb}M]`,
            `bestvideo[filesize_approx<${videoBudgetMb}M]+bestaudio[filesize_approx<${audioBudgetMb}M]`,
            `bestvideo[vcodec^=avc1][height<=720]+bestaudio[ext=m4a]`,
            `bestvideo[vcodec^=avc1][height<=480]+bestaudio[ext=m4a]`,
            "best[height<=720]",
            "best",
          ].join("/"),
          "--merge-output-format",
          "mp4",
          "--remux-video",
          "mp4",
          "--postprocessor-args",
          "Merger+ffmpeg_o:-movflags +faststart"
        );
      }

      args.push("--", validated.url);

      try {
        await execFileAsync(this.ytDlpBin, args, {
          timeout: effectiveTimeoutMs,
          maxBuffer: 8 * 1024 * 1024,
        });
      } catch (err) {
        const execErr = err as { stderr?: string; stdout?: string; message?: string; killed?: boolean };
        const rawMsg =
          (execErr.stderr && execErr.stderr.trim()) ||
          (execErr.stdout && execErr.stdout.trim()) ||
          execErr.message ||
          String(err);
        if (execErr.killed) {
          throw new Error("下载超时，源站响应过慢或视频过大，请稍后再试。");
        }
        throw new Error(formatMediaDownloadError(rawMsg));
      }

      const files = await fsp.readdir(tmpDir);
      const infoFile = files.find((f) => f.endsWith(".info.json"));
      let info: YtDlpInfoJson = {};
      if (infoFile) {
        try {
          info = JSON.parse(await fsp.readFile(path.join(tmpDir, infoFile), "utf8")) as YtDlpInfoJson;
        } catch {
          // ignore malformed info.json
        }
      }

      const expectedExt = mode === "audio" ? ".mp3" : ".mp4";
      const mediaFileName =
        files.find((f) => f.endsWith(expectedExt)) ??
        files.find(
          (f) =>
            !f.endsWith(".info.json") &&
            !f.endsWith(".jpg") &&
            !f.endsWith(".jpeg") &&
            !f.endsWith(".png") &&
            !f.endsWith(".webp") &&
            !f.endsWith(".part")
        );

      if (!mediaFileName) {
        throw new Error("未能在该链接中提取到可用的媒体文件。");
      }

      let mediaPath = path.join(tmpDir, mediaFileName);
      let stat = await fsp.stat(mediaPath);
      const probe = await this.probeMedia(mediaPath);

      const durationSec =
        probe.durationSec ??
        (typeof info.duration === "number" && Number.isFinite(info.duration) && info.duration > 0
          ? Math.round(info.duration)
          : undefined);

      // 视频模式：若超出目标大小上限，或编码不是 iPhone 友好的 h264/hevc（如 vp9/av1），尝试轻量转码压制
      // 访客模式禁用耗时 CPU 转码（allowTranscode=false），避免超过 Telegram 响应超时窗口
      if (mode === "video") {
        const needsSizeShrink = stat.size > effectiveMaxUploadBytes;
        const incompatibleCodec =
          Boolean(probe.vcodec) && !["h264", "hevc", "h265"].includes(probe.vcodec!);

        if (!allowTranscode && needsSizeShrink) {
          const sizeMb = (stat.size / (1024 * 1024)).toFixed(1);
          const limitMb = Math.round(effectiveMaxUploadBytes / (1024 * 1024));
          throw new Error(
            `该视频最小可用清晰度仍有 ${sizeMb} MB，超出访客模式 ${limitMb} MB 直发上限。可改用 /dl audio 提取纯音频，或在私聊发 /dl（支持 48 MB）。`
          );
        }

        if (allowTranscode && (needsSizeShrink || incompatibleCodec)) {
          if (durationSec && durationSec > MAX_TRANSCODE_DURATION_SEC) {
            if (needsSizeShrink) {
              const sizeMb = (stat.size / (1024 * 1024)).toFixed(1);
              const limitMb = Math.round(effectiveMaxUploadBytes / (1024 * 1024));
              throw new Error(
                `视频体积 ${sizeMb} MB 且时长超过 10 分钟，超出当前 ${limitMb} MB 上限。可改用 /dl audio 提取纯音频。`
              );
            }
          } else {
            const transcodedPath = path.join(tmpDir, "telegram_compat.mp4");
            const targetBytes = Math.floor(effectiveMaxUploadBytes * 0.88);
            await this.transcodeForTelegram(
              mediaPath,
              transcodedPath,
              { ...probe, durationSec },
              targetBytes
            );
            mediaPath = transcodedPath;
            stat = await fsp.stat(mediaPath);
          }
        }
      }

      if (stat.size === 0) {
        throw new Error("下载到的媒体文件为空，请检查链接是否有效。");
      }
      if (stat.size > effectiveMaxUploadBytes) {
        const sizeMb = (stat.size / (1024 * 1024)).toFixed(1);
        const limitMb = Math.round(effectiveMaxUploadBytes / (1024 * 1024));
        throw new Error(
          mode === "audio"
            ? `音频体积为 ${sizeMb} MB，超出了当前 ${limitMb} MB 上限。`
            : `视频压缩后仍有 ${sizeMb} MB，超出了当前 ${limitMb} MB 上限。可以试试 /dl audio 仅提取音频。`
        );
      }

      const finalProbe = mediaPath.endsWith("telegram_compat.mp4")
        ? await this.probeMedia(mediaPath)
        : probe;

      const thumbFile = files.find((f) => f.endsWith(".jpg") || f.endsWith(".jpeg"));
      let thumbnailPath: string | undefined;
      if (thumbFile) {
        const candidateThumb = path.join(tmpDir, thumbFile);
        const thumbStat = await fsp.stat(candidateThumb).catch(() => null);
        // Telegram 缩略图要求 <= 200 KB；原封面超限时毫秒级缩放保留真封面
        if (thumbStat && thumbStat.size > 0 && thumbStat.size <= 200 * 1024) {
          thumbnailPath = candidateThumb;
        } else if (thumbStat && thumbStat.size > 200 * 1024) {
          const resizedThumb = path.join(tmpDir, "thumb_resized.jpg");
          try {
            await execFileAsync(
              this.ffmpegBin,
              ["-y", "-i", candidateThumb, "-vf", "scale='min(320,iw)':-2", "-q:v", "6", resizedThumb],
              { timeout: 10_000, maxBuffer: 1024 * 1024 }
            );
            const rStat = await fsp.stat(resizedThumb).catch(() => null);
            if (rStat && rStat.size > 0 && rStat.size <= 200 * 1024) {
              thumbnailPath = resizedThumb;
            }
          } catch {
            // fallback below
          }
        }
      }
      // 若视频缺少缩略图（或原图超过 200 KB），用 ffmpeg 截取首帧生成轻量封面，保证访客模式与预览图始终可用
      if (!thumbnailPath && mode === "video") {
        const fallbackThumb = path.join(tmpDir, "thumb_fallback.jpg");
        try {
          await execFileAsync(
            this.ffmpegBin,
            [
              "-y",
              "-ss",
              "0",
              "-i",
              mediaPath,
              "-vframes",
              "1",
              "-vf",
              "scale='min(320,iw)':-2",
              "-q:v",
              "5",
              fallbackThumb,
            ],
            { timeout: 15_000, maxBuffer: 2 * 1024 * 1024 }
          );
          const fbStat = await fsp.stat(fallbackThumb).catch(() => null);
          if (fbStat && fbStat.size > 0 && fbStat.size <= 200 * 1024) {
            thumbnailPath = fallbackThumb;
          }
        } catch {
          // ignore fallback thumbnail failure
        }
      }

      const title = (info.title || info.fulltitle || "未命名媒体").trim();
      const uploader = (info.uploader || info.channel || info.uploader_id || "").trim() || null;
      const ext = path.extname(mediaPath).replace(/^\./, "") || (mode === "audio" ? "mp3" : "mp4");

      return {
        mode,
        filePath: mediaPath,
        filename: sanitizeFilename(title, ext),
        sizeBytes: stat.size,
        title,
        uploader,
        webpageUrl: info.webpage_url || validated.url,
        extractor: info.extractor_key || info.extractor || null,
        durationSec: finalProbe.durationSec ?? durationSec,
        width: finalProbe.width ?? (typeof info.width === "number" ? Math.round(info.width) : undefined),
        height: finalProbe.height ?? (typeof info.height === "number" ? Math.round(info.height) : undefined),
        thumbnailPath,
        cleanup,
      };
    } catch (err) {
      await cleanup();
      throw err;
    } finally {
      this.activeCount = Math.max(0, this.activeCount - 1);
    }
  }
}

const DEFAULT_MEDIA_CLIP_TTL_MS = 5 * 60 * 1000;
const MAX_MEDIA_CLIPS = 12;

export type MediaClipKind = "media" | "thumb";

export interface MediaClipEntry {
  filePath: string;
  contentType: string;
  sizeBytes: number;
  thumbnailPath?: string;
  expiresAt: number;
  cleanup: () => Promise<void>;
}

function computeMediaClipSig(
  id: string,
  kind: MediaClipKind,
  expSec: number,
  botToken: string
): string {
  const key = crypto.createHmac("sha256", "MediaClipUrl").update(botToken).digest();
  return crypto
    .createHmac("sha256", key)
    .update(`${id}:${kind}:${expSec}`)
    .digest("hex")
    .slice(0, 32);
}

export function verifyMediaClipSignature(
  id: string,
  kind: MediaClipKind,
  expRaw: string | null,
  sigRaw: string | null,
  botToken: string,
  nowSec: number = Math.floor(Date.now() / 1000)
): boolean {
  if (!/^[0-9a-f]{16,32}$/i.test(id)) return false;
  if (!expRaw || !sigRaw || !/^[0-9a-f]{32}$/i.test(sigRaw)) return false;
  const expSec = Number.parseInt(expRaw, 10);
  if (!Number.isSafeInteger(expSec) || expSec < nowSec) return false;
  const expected = Buffer.from(computeMediaClipSig(id, kind, expSec, botToken), "hex");
  const provided = Buffer.from(sigRaw.toLowerCase(), "hex");
  return expected.length === provided.length && crypto.timingSafeEqual(expected, provided);
}

/**
 * 磁盘流式临时媒体缓存（带 HMAC 签名与短 TTL），供 Telegram Guest Mode
 * `answerGuestQuery({ type: "video" | "audio", ... })` 让 Telegram 服务器拉取音视频与封面，
 * 零常驻内存并在到期/淘汰/退出时自动清理临时目录。
 */
export class MediaClipStore {
  private readonly items = new Map<string, MediaClipEntry>();
  private readonly ttlMs: number;
  private readonly maxItems: number;
  private readonly sweepTimer: ReturnType<typeof setInterval>;

  constructor(options?: { ttlMs?: number; maxItems?: number }) {
    this.ttlMs = options?.ttlMs ?? DEFAULT_MEDIA_CLIP_TTL_MS;
    this.maxItems = options?.maxItems ?? MAX_MEDIA_CLIPS;
    this.sweepTimer = setInterval(() => {
      this.prune();
    }, 60_000);
    this.sweepTimer.unref?.();
  }

  private evictEntry(id: string, entry: MediaClipEntry): void {
    this.items.delete(id);
    void entry.cleanup().catch(() => undefined);
  }

  prune(nowMs: number = Date.now()): void {
    for (const [id, entry] of this.items.entries()) {
      if (entry.expiresAt <= nowMs) {
        this.evictEntry(id, entry);
      }
    }
    while (this.items.size > this.maxItems) {
      const oldestKey = this.items.keys().next().value;
      if (!oldestKey) break;
      const oldest = this.items.get(oldestKey);
      if (oldest) {
        this.evictEntry(oldestKey, oldest);
      } else {
        this.items.delete(oldestKey);
      }
    }
  }

  put(media: DownloadedMedia, nowMs: number = Date.now()): { id: string; expiresAt: number } {
    this.prune(nowMs);
    const id = crypto.randomBytes(12).toString("hex");
    const expiresAt = nowMs + this.ttlMs;
    const contentType = media.mode === "audio" ? "audio/mpeg" : "video/mp4";
    this.items.set(id, {
      filePath: media.filePath,
      contentType,
      sizeBytes: media.sizeBytes,
      thumbnailPath: media.thumbnailPath,
      expiresAt,
      cleanup: media.cleanup,
    });
    this.prune(nowMs);
    return { id, expiresAt };
  }

  get(id: string, nowMs: number = Date.now()): MediaClipEntry | null {
    const entry = this.items.get(id);
    if (!entry) return null;
    if (entry.expiresAt <= nowMs) {
      this.evictEntry(id, entry);
      return null;
    }
    return entry;
  }

  remove(id: string): void {
    const entry = this.items.get(id);
    if (entry) {
      this.evictEntry(id, entry);
    }
  }

  dispose(): void {
    clearInterval(this.sweepTimer);
    for (const [id, entry] of this.items.entries()) {
      this.evictEntry(id, entry);
    }
  }

  buildSignedPublicUrl(
    publicBaseUrl: string,
    id: string,
    kind: MediaClipKind,
    expiresAtMs: number,
    botToken: string
  ): string {
    const cleanBase = publicBaseUrl.trim().replace(/\/+$/, "");
    const expSec = Math.ceil(expiresAtMs / 1000);
    const sig = computeMediaClipSig(id, kind, expSec, botToken);
    const suffix = kind === "thumb" ? "/thumb" : "";
    return `${cleanBase}/api/media-clip/${id}${suffix}?exp=${expSec}&sig=${sig}`;
  }
}
