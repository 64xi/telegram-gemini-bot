import { createBot, startReminderScheduler, startVpsAlertScheduler } from "./bot.js";
import { loadConfig } from "./config.js";
import { DnfGoldService } from "./dnf.js";
import { GeminiService } from "./gemini.js";
import { CnHolidayCalendar } from "./holidays.js";
import { PersonaStore } from "./personas.js";
import { ReminderStore, getZonedParts } from "./reminders.js";
import { StickerCatalog } from "./stickers.js";
import { ChatStore } from "./storage.js";
import { StyleStore } from "./styles.js";
import { VpsMonitor } from "./vps.js";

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
  });
  const gemini = new GeminiService(config.geminiApiKey, config.useVertexAi);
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
  const vps = new VpsMonitor({ dataDir: config.dataDir });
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

  await bot.api.setMyCommands([
    { command: "help", description: "查看使用帮助与当前状态" },
    { command: "reset", description: "清空多轮对话记忆（保留长期记忆）" },
    { command: "model", description: "查看并一键切换 Gemini 模型" },
    { command: "persona", description: "人格库、后台切好友人格与按人态度规则（仅管理员）" },
    { command: "think", description: "调节思考深度（low 省钱极速 / medium / high / xhigh）" },
    { command: "memory", description: "管理跨 /reset 保留的长期个人记忆" },
    { command: "remind", description: "定时提醒与每日 AI 早报（如 30m / 18:30 / 每天 09:00）" },
    { command: "sum", description: "总结网页、GitHub 或 YouTube 链接内容" },
    { command: "dnf", description: "查询 DNF 跨一～跨七实时金价（UU898 买金/收货）" },
    { command: "search", description: "开关 Google 联网搜索" },
    { command: "sticker", description: "开关表情包与动态表情功能" },
    { command: "system", description: "管理全局及指定用户系统提示词（仅管理员）" },
    { command: "style", description: "学习并模仿指定用户的说话方式（仅管理员）" },
    { command: "vps", description: "VPS 探针监控（CPU/内存/磁盘/API延迟与告警，仅管理员）" },
    { command: "nonamelog", description: "查看无名杀小程序访问登录日志（仅管理员）" },
    { command: "usage", description: "查看 Token 用量与美元估算（管理员支持 /usage all）" },
    { command: "id", description: "查看我的 Telegram User ID" },
  ]);

  const stopReminders = startReminderScheduler(bot, {
    config,
    store,
    gemini,
    reminders,
    stickers,
    holidays,
    personas,
  });
  const stopVpsMonitor = startVpsAlertScheduler(bot, {
    config,
    vps,
  });

  const stop = (signal: string) => {
    console.log(`\n收到 ${signal}，正在优雅停止机器人...`);
    stopReminders();
    stopVpsMonitor();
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
