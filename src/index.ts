import {
  createBot,
  startReminderScheduler,
  startVpsAlertScheduler,
  syncBotCommands,
} from "./bot.js";
import { loadConfig } from "./config.js";
import { DnfGoldService } from "./dnf.js";
import { DnfHistoryStore, startDnfHistoryScheduler } from "./dnfHistory.js";
import { GeminiService } from "./gemini.js";
import { CnHolidayCalendar } from "./holidays.js";
import { MediaClipStore, MediaDownloader } from "./mediaDownloader.js";
import { PersonaStore } from "./personas.js";
import { ReminderStore, getZonedParts } from "./reminders.js";
import { StickerCatalog } from "./stickers.js";
import { ChatStore } from "./storage.js";
import { StyleStore } from "./styles.js";
import { TelegraphService } from "./telegraph.js";
import { TtsService, VoiceClipStore } from "./tts.js";
import { VpsMonitor } from "./vps.js";
import { createWebappServer } from "./webappServer.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const store = new ChatStore({
    dataDir: config.dataDir,
    defaultModel: config.defaultModel,
    defaultThinkingLevel: config.defaultThinkingLevel,
    defaultSearchEnabled: config.defaultSearchEnabled,
    defaultStickerEnabled: config.defaultStickerEnabled,
    maxHistoryTurns: config.maxHistoryTurns,
    maxHistoryChars: config.maxHistoryChars,
    maxMemories: config.maxMemories,
    businessMaxRecentMessages: config.businessMaxRecentMessages,
    businessSummarizeBatchSize: config.businessSummarizeBatchSize,
  });
  const gemini = new GeminiService(config.geminiApiKey, config.useVertexAi, {
    bilibiliSessdata: config.bilibiliSessdata,
    bilibiliCookiesPath: config.ytDlpCookiesPath,
  });
  const stickers = new StickerCatalog();
  const holidays = new CnHolidayCalendar({ dataDir: config.dataDir });
  const reminders = new ReminderStore({
    dataDir: config.dataDir,
    timeZone: config.timeZone,
    maxRemindersPerUser: config.maxRemindersPerUser,
    calendar: holidays,
  });
  const styles = new StyleStore({
    dataDir: config.dataDir,
    learnBatchSize: config.styleLearnBatchSize,
  });
  const personas = new PersonaStore({ dataDir: config.dataDir });
  const dnfGold = new DnfGoldService();
  const dnfHistory = new DnfHistoryStore({
    dataDir: config.dataDir,
    timeZone: config.timeZone,
  });
  const vps = new VpsMonitor({ dataDir: config.dataDir });
  const telegraph = new TelegraphService({ dataDir: config.dataDir });
  const tts = new TtsService({ baseUrl: config.ttsApiUrl ?? null });
  const voiceClips = new VoiceClipStore();
  const mediaDownloader = new MediaDownloader({
    cookiesPath: config.ytDlpCookiesPath ?? null,
  });
  const mediaClips = new MediaClipStore();
  const bot = createBot({
    config,
    store,
    gemini,
    stickers,
    holidays,
    reminders,
    styles,
    personas,
    dnfGold,
    vps,
    telegraph,
    tts,
    voiceClips,
    mediaDownloader,
    mediaClips,
  });

  const currentYear = getZonedParts(Date.now(), config.timeZone).year;
  const loadedHolidayYears = await holidays.ensureYearsLoaded([currentYear, currentYear + 1]);
  console.log(
    loadedHolidayYears.length > 0
      ? `📅 中国大陆节假日与调休表已加载：${loadedHolidayYears.join(", ")}（缓存目录：data/holidays）`
      : "📅 中国大陆节假日调休表暂未拉取到（工作日规则将暂时按周一至周五计算，稍后自动重试）。"
  );

  await stickers.loadSets(bot.api, config.stickerSetNames, config.customEmojiSetNames);
  const stickerStats = stickers.getStats();
  console.log(
    `🎭 已索引官方/公开贴纸 ${stickerStats.stickerCount} 张（${stickerStats.loadedStickerSets.length} 个包），动态表情 ${stickerStats.customEmojiCount} 个（${stickerStats.loadedCustomEmojiSets.length} 个包）。`
  );

  await syncBotCommands(bot, config);

  const stopReminders = startReminderScheduler(bot, {
    config,
    store,
    gemini,
    reminders,
    stickers,
    holidays,
    personas,
    tts,
  });
  const stopVpsMonitor = startVpsAlertScheduler(bot, {
    config,
    vps,
  });
  const stopVpsHistorySampler = vps.startHistorySampler(60_000);
  const stopDnfHistorySampler = startDnfHistoryScheduler(dnfHistory, dnfGold, config.timeZone);

  let webappServer: ReturnType<typeof createWebappServer> | null = null;
  if (config.webappEnabled) {
    const port = config.webappPort ?? 8090;
    webappServer = createWebappServer({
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
      sendTelegramMessage: async (chatId, html) => {
        // 不禁用网页预览，让 Telegram 原生弹出 Telegraph Instant View 按钮
        await bot.api.sendMessage(chatId, html, {
          parse_mode: "HTML",
        });
      },
      lookupTelegramChat: async (chatId) => {
        try {
          const chat = await bot.api.getChat(chatId);
          const title = "title" in chat && typeof chat.title === "string" ? chat.title.trim() : "";
          const fullName = [
            "first_name" in chat && typeof chat.first_name === "string" ? chat.first_name.trim() : "",
            "last_name" in chat && typeof chat.last_name === "string" ? chat.last_name.trim() : "",
          ]
            .filter(Boolean)
            .join(" ");
          const username =
            "username" in chat && typeof chat.username === "string" && chat.username.trim()
              ? `@${chat.username.trim().replace(/^@+/, "")}`
              : undefined;
          let avatarFileId =
            "photo" in chat && chat.photo && typeof chat.photo.small_file_id === "string"
              ? chat.photo.small_file_id
              : undefined;
          if (!avatarFileId && chatId > 0) {
            try {
              const photos = await bot.api.getUserProfilePhotos(chatId, { limit: 1 });
              const firstSizes = photos.photos?.[0];
              const chosen = firstSizes?.[1] ?? firstSizes?.[0];
              if (chosen?.file_id) {
                avatarFileId = chosen.file_id;
              }
            } catch {
              // ignore privacy-restricted user profile photos
            }
          }
          return {
            id: chatId,
            displayName: title || fullName || undefined,
            username,
            type: chat.type,
            avatarFileId,
          };
        } catch {
          return null;
        }
      },
      fetchTelegramAvatar: async (fileId) => {
        try {
          const file = await bot.api.getFile(fileId);
          if (!file.file_path) return null;
          const url = `https://api.telegram.org/file/bot${config.telegramBotToken}/${file.file_path}`;
          const res = await fetch(url, { signal: AbortSignal.timeout(8_000) });
          if (!res.ok) return null;
          const arrayBuf = await res.arrayBuffer();
          const data = Buffer.from(arrayBuf);
          if (data.length === 0 || data.length > 2 * 1024 * 1024) return null;
          const contentType = res.headers.get("content-type") || "image/jpeg";
          return { data, contentType };
        } catch {
          return null;
        }
      },
    });
    webappServer.listen(port, "0.0.0.0", () => {
      console.log(
        `🎛️ 管理员 Mini App 控制台已监听 http://0.0.0.0:${port}${config.webappUrl ? `（公网入口：${config.webappUrl}）` : ""}`
      );
      if (config.webappClipToken) {
        console.log("📎 网页剪藏 Instant View 接口已启用：POST /api/clip-iv");
      }
    });
  }

  const stop = (signal: string) => {
    console.log(`\n收到 ${signal}，正在优雅停止机器人...`);
    stopReminders();
    stopVpsMonitor();
    stopVpsHistorySampler();
    stopDnfHistorySampler();
    if (webappServer) {
      webappServer.close();
      webappServer = null;
    }
    mediaClips.dispose();
    bot.stop();
  };

  process.once("SIGINT", () => stop("SIGINT"));
  process.once("SIGTERM", () => stop("SIGTERM"));

  if (config.allowedUserIds.size === 0 && config.adminUserIds.size === 0) {
    console.warn(
      "⚠️ ALLOWED_USER_IDS 当前为空：任何人发消息都会被拦截。请先给机器人发 /id 获取你的 User ID 并填入 .env 后重启！"
    );
  } else {
    console.log(
      `🔐 白名单已启用，共 ${config.allowedUserIds.size} 位授权用户；👑 管理员共 ${config.adminUserIds.size} 位（${Array.from(config.adminUserIds).join(", ")}）。`
    );
  }

  console.log(
    `🚀 机器人启动成功（接入模式：${config.useVertexAi ? "Vertex AI Express Mode" : "Google AI Studio"}，默认模型：${config.defaultModel}，数据目录：${config.dataDir}）`
  );
  if (tts.isEnabled()) {
    console.log(`🎙️ 离线女仆语音合成（中/日/英）已启用：${config.ttsApiUrl}`);
  }
  await bot.start({
    drop_pending_updates: true,
    onStart: (botInfo) => {
      console.log(`🤖 已连接 Telegram：@${botInfo.username}`);
    },
  });
}

main().catch((error) => {
  console.error("启动失败：", error);
  process.exit(1);
});
