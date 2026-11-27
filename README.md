# Telegram Gemini Bot

基于 **TypeScript + Node.js (`grammy` + 官方 `@google/genai` v3)** 构建的 Telegram Gemini 机器人，专为 **Linux VPS 24 小时常驻**设计，支持 **Gemini 4 全系模型**、**Telegram 访客模式（Guest Mode）**、**内联模式（Inline Mode）**、**多模态**与 **Google 联网搜索**。

## 核心特性

- **长轮询运行**：无需域名、无需 HTTPS 证书、无需配置 Webhook，放到 VPS 即可跑。
- **支持 Gemini 4 全系模型**：原生接入 `@google/genai` v3，支持 `gemini-4-hydrogen` / `gemini-4-argon` / `gemini-4-neon` / `gemini-4-carbon` 及 Gemini 2.5/3 系列；同时兼容 Google AI Studio（默认）与 Vertex AI Express Mode（`GEMINI_USE_VERTEXAI=true`）。
- **访客模式（Guest Mode，类似 Mira Bot）**：在 `@BotFather` 开启 Guest Mode 后，无需拉群，直接在与好友的私聊或任意群聊中发送 `@机器人 问题`（支持引用好友文字/图片消息），机器人自带头像引用回复并流式刷新。
- **内联模式 & 群聊 `@` 触发**：支持任意聊天框 `@机器人 问题` 内联卡片召唤（含单次强制联网搜索选项），以及拉入群聊后仅在 `@机器人` 或回复机器人时触发。
- **严格白名单保护**：仅 `ALLOWED_USER_IDS` 中的用户可调用 Gemini API（支持多人英文逗号分隔），内置 `/id` 方便快速查询 Telegram User ID。
- **多轮记忆与防膨胀裁剪**：按聊天持久化到 `data/chats/*.json`（原子写入，重启不丢失），支持 `/reset` 清空与轮数/字符上限自动裁剪。
- **流式打字机回复 & 503 自动重试**：实时刷新回答内容，支持 Markdown 转 Telegram HTML、超长消息自动分段，以及遇到 Google `503` 高负载时自动退避重试。
- **全多模态支持**：支持图片、语音条、音频、PDF、代码/文本文件与短视频理解。
- **Google 联网搜索 & 用量统计**：`/search` 按需开关 Google Search Grounding（附带参考来源链接），`/usage` 查看累计 Token 消耗与记忆轮数。

---

## 快速部署（VPS）

### 1. 准备密钥

1. **Telegram Bot Token**：在 Telegram 找 `@BotFather` 发送 `/newbot` 获取。
2. **Gemini API Key**：在 [Google AI Studio API Keys](https://aistudio.google.com/apikey) 创建（新版密钥为 `AQ.` 开头）。

### 2. 拉取代码并配置 `.env`

```bash
git clone https://github.com/64xi/telegram-gemini-bot.git /opt/telegram-gemini-bot
cd /opt/telegram-gemini-bot
cp .env.example .env
nano .env
```

填入 `TELEGRAM_BOT_TOKEN` 和 `GEMINI_API_KEY`（如果还不知道自己的 Telegram User ID，`ALLOWED_USER_IDS` 可先留空）。

### 3. 启动机器人（二选一）

#### 方式 A：Docker Compose（推荐）

```bash
docker compose up -d --build
docker compose logs -f
```

> ⚠️ 每次修改 `.env`（如增减白名单、更换 API Key）后，必须重建容器才能重载环境变量（`docker compose restart` 不会重读 `.env`）：
> ```bash
> docker compose up -d --force-recreate
> ```

#### 方式 B：Node.js 22+ 与 systemd 常驻

```bash
npm install
npm run build
npm start

# 配置 systemd 后台常驻（按需修改 deploy/telegram-gemini-bot.service 路径）
sudo cp deploy/telegram-gemini-bot.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now telegram-gemini-bot
```

### 4. 绑定白名单

1. 给你的机器人发送 `/id` 获取数字 `User ID`。
2. 写入 `.env`（多人用英文逗号隔开）：
   ```env
   ALLOWED_USER_IDS=123456789,987654321
   ```
3. 执行 `docker compose up -d --force-recreate` 生效。

---

## 开启聊天框直接召唤（Guest Mode，类似 Mira Bot）

1. 打开 `@BotFather` → 点击左下角 **`Open`** 打开 BotFather 小程序。
2. 选择你的机器人 → **Settings** → 开启 **`Guest Mode`**。
3. 在你和朋友的私聊窗口直接发送 `@你的机器人 问题`（或引用朋友发的消息/图片再 `@你的机器人`），机器人即可带着自己的头像直接引用回复。

---

## 常用命令一览

| 命令 | 说明 |
| --- | --- |
| `/help` | 查看帮助、当前模型与联网搜索状态 |
| `/reset` | 清空当前多轮对话记忆 |
| `/model` | 弹出按钮一键切换 Gemini 模型，或 `/model 模型ID` 手动指定 |
| `/search` | 开关 Google 联网搜索（`/search on` / `/search off`） |
| `/system` | 查看或自定义系统提示词（`/system reset` 恢复默认） |
| `/usage` | 查看累计 Token 消耗、请求次数与当前记忆轮数 |
| `/id` | 查看自己的 Telegram User ID 与授权状态 |

## 省额度小贴士

- **日常用 `gemini-4-hydrogen` / `gemini-2.5-flash`**，复杂问题再 `/model` 切换 `gemini-4-neon` 或 `gemini-4-carbon`。
- **联网搜索按需开启**：日常闲聊保持 `/search off`，查实时资讯时再 `/search on`。
- **换话题发 `/reset`**：清空旧上下文可大幅降低输入 Token 消耗。
- **VPS 地区建议**：选择美国、日本、新加坡或欧洲节点，避免 Gemini API 地区限制。
