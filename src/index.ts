import { createBot } from "./bot.js";
import { loadConfig } from "./config.js";
import { GeminiService } from "./gemini.js";
import { ChatStore } from "./storage.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const store = new ChatStore({
    dataDir: config.dataDir,
    defaultModel: config.defaultModel,
    defaultSearchEnabled: config.defaultSearchEnabled,
    maxHistoryTurns: config.maxHistoryTurns,
    maxHistoryChars: config.maxHistoryChars,
  });
  const gemini = new GeminiService(config.geminiApiKey, config.useVertexAi);
  const bot = createBot({ config, store, gemini });

  await bot.api.setMyCommands([
    { command: "help", description: "查看使用帮助与当前状态" },
    { command: "reset", description: "清空多轮对话记忆" },
    { command: "model", description: "查看并一键切换 Gemini 模型" },
    { command: "search", description: "开关 Google 联网搜索" },
    { command: "system", description: "查看或自定义系统提示词" },
    { command: "usage", description: "查看累计 Token 用量与记忆轮数" },
    { command: "id", description: "查看我的 Telegram User ID" },
  ]);

  const stop = (signal: string) => {
    console.log(`\n收到 ${signal}，正在优雅停止机器人...`);
    bot.stop();
  };

  process.once("SIGINT", () => stop("SIGINT"));
  process.once("SIGTERM", () => stop("SIGTERM"));

  if (config.allowedUserIds.size === 0) {
    console.warn(
      "⚠️ ALLOWED_USER_IDS 当前为空：任何人发消息都会被拦截。请先给机器人发 /id 获取你的 User ID 并填入 .env 后重启！"
    );
  } else {
    console.log(`🔐 白名单已启用，共 ${config.allowedUserIds.size} 位授权用户。`);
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
