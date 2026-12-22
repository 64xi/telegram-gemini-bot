# Telegram Gemini Bot

基于 **TypeScript + Node.js (`grammy` + 官方 `@google/genai` v3)** 构建的 Telegram Gemini 机器人，专为 **Linux VPS 24 小时常驻**设计，支持 **Gemini 4 全系模型**、**Telegram 访客模式（Guest Mode）**、**内联模式（Inline Mode）**、**多模态**与 **Google 联网搜索**。

## 核心特性

- **长轮询运行**：无需域名、无需 HTTPS 证书、无需配置 Webhook，放到 VPS 即可跑。
- **支持 Gemini Helium（氦）与 Gemini 4 全系模型**：原生接入 `@google/genai` v3，支持 `gemini-helium`（支持 `/model 氦` / `/model helium` 快捷切换）、`gemini-4-hydrogen` / `gemini-4-argon` / `gemini-4-neon` / `gemini-4-carbon` 及 Gemini 2.5/3 系列；同时兼容 Google AI Studio（默认）与 Vertex AI Express Mode（`GEMINI_USE_VERTEXAI=true`）。
- **Telegram Business / Secretary Mode（私聊静默旁听 + 滚动压缩记忆）**：绑定 Telegram Business 后，平时你和好友正常私聊完全闭嘴（0 费用）并持久化缓存近期 80 条原文；超出条数自动进入滚动前情摘要压缩，聊几百条也不失忆；双方发 **`@哈基米`** / **`@ai`** / **`@机器人用户名`** 或直接回复机器人气泡即可带着完整上下文接话。
- **访客模式（Guest Mode，类似 Mira Bot）**：在 `@BotFather` 开启 Guest Mode 后，无需拉群，直接在与好友的私聊或任意群聊中发送 `@机器人 问题`（支持引用好友文字/图片消息），机器人自带头像引用回复并流式刷新。
- **内联模式 & 群聊 `@` 触发**：支持任意聊天框 `@机器人 问题` 内联卡片召唤（含单次强制联网搜索选项），以及拉入群聊后仅在 `@机器人` 或回复机器人时触发。
- **严格白名单与管理员权限**：仅 `ALLOWED_USER_IDS` 中的用户可调用 Gemini API（支持多人英文逗号分隔），内置 `/id` 方便快速查询 Telegram User ID；支持 `ADMIN_USER_IDS`（未配置时默认首位白名单用户），仅管理员可使用高阶模型（`neon`/`argon`/`carbon`/`pro` 等，普通白名单用户最高封顶 `gemini-helium` 氦及以下模型）并通过 `/system` 统一控制全局与指定用户的系统提示词。
- **多轮记忆、跨 `/reset` 长期个人记忆与防膨胀裁剪**：按聊天持久化到 `data/chats/*.json`（原子写入，重启不丢失），支持 `/reset` 清空与轮数/字符上限自动裁剪；支持 `/memory` 管理跨 `/reset` 持久保留的个人长期记忆（并在私聊、群聊、内联与访客模式下自动生效）。
- **人格库录入与一键切换（`/persona`，仅管理员，别名 `/role`、`/p`）**：持久化存储到 `data/personas.json`，支持单行/多行及「回复消息直接录入」长人设、按钮一键切换、全局默认人格设置、**私聊后台静默切换好友 Business 人格（`/p biz` / `🤫 后台切好友人格`，对方完全无感知）**，以及**独立于人格库的按 `User ID` 专属态度规则（`/p rule`）与全场景说话人 `User ID`/身份自动标注**。
- **思考深度调节（`/think`）**：支持一键切换 `minimal`（Gemini Helium 专属极速省钱档） / `low` / `medium` / `high` / `xhigh` / `default` 思考深度（自动兼容 Gemini 2.5 预算、非 Helium 模型自动降级 `minimal` 为 `low`，以及 `gemini-4-carbon` 上限），日常闲聊开 `minimal` 或 `low` 速度更快、费用立减。
- **流式打字机回复 & 503 自动重试**：实时刷新回答内容，支持 Markdown 转 Telegram HTML、超长消息自动分段，以及遇到 Google `503` 高负载时自动退避重试。
- **全多模态支持**：支持图片、语音条、音频、PDF、代码/文本文件与短视频理解。
- **链接 / 文章 / 推文 / 视频自动总结（`/sum` 或直接发链接）**：自动识别网页、GitHub、**X/Twitter 推文与长文（VPS 本地预抓取正文/引用/配图）**、**微信公众号文章（VPS 本地提取纯净正文）**、**B站视频（支持 `BV`/`av`/`b23.tv` 短链，抓简介/分P/高赞热评，可选 `BILIBILI_SESSDATA` 抓完整字幕逐字稿）**以及 YouTube 视频（原生 `fileData` 直看）；在朋友聊天框引用链接 `@机器人` 同样生效。
- **定时提醒 & 每日 AI 早报（`/remind`）**：基于 `data/reminders.json` 持久化（VPS 重启不丢），支持相对时间（`30m`、`1h30m`、`半小时`）、绝对时间（`18:30`、`明天 09:00`、`2026-12-08 09:00`）、**中国大陆法定工作日/休息日（自动同步国务院放假与调休补班表 `holiday-cn` 并缓存到 `data/holidays/`）**、常规周一至周五/周末、每周指定日（如 `每周一三五 20:00`）以及**按月重复（如 `每月1号 09:00`、`每月1,15日 10:00`、`每月月底 18:00`，31 号遇小月/2 月自动落该月最后一天）**；内容前加 `ai` 或 `[ai]` 可到点自动调用 Gemini 生成早报推送，也支持在好友私聊框用 `@哈基米 /remind 工作日 09:00 打卡`。
- **渐进式说话风格学习（`/style`）**：支持静默采集指定用户的真实聊天发言（持久化到 `data/styles/<UserID>.json`），也支持 `/style add` 手动粘贴多行原话快速喂料；每攒满一批或发 `/style learn` 自动提炼「风格画像 + 精选真实原话范例（Few-shot）」，支持 `light`（微调语气）与 `full`（深度还原）两档模仿强度。
- **微信公众号 Instant View 即时预览（`/iv`）**：将 `mp.weixin.qq.com/s/...` 文章一键转存为 Telegram 官方 `Telegraph` 页面（保留标题/段落/引用/加粗，微信配图自动走 `wsrv.nl` 去防盗链代理），0 AI 费用并自动弹出 Telegram 即时预览卡片（支持回复链接、Business 好友私聊与访客模式）。
- **DNF 实时金价查询（`/dnf` 或 `/gold`）**：直连 UU898 实时挂单（0 Gemini Token 消耗、60 秒缓存），覆盖现役全部 7 大跨区（跨1/跨2/跨3A/跨3B/跨5/跨6/跨7，兼容原跨4/跨8与省区名），同时展示买金主流比例、最高比例、商人收货比例与 1 亿金币折合人民币，支持按钮一键切换与全跨区总览（好友私聊框也支持 `@哈基米 /dnf 跨6`）。
- **VPS 实时探针与资源告警（`/vps`，仅管理员）**：0 AI 费用实时采集 CPU 占用/负载、Linux 真实可用内存（`/proc/meminfo`）、磁盘空间、`data/` 目录占用、机器人进程 RSS 与运行时长，以及 Telegram / Gemini API 实时延迟；支持按钮一键刷新与后台低频巡检（默认磁盘 ≥85% 或内存 ≥90% 主动私聊告警，内置 6 小时冷却防刷屏）。
- **Google 联网搜索 & 美元费用账单**：`/search` 按需开关 Google Search Grounding（附带参考来源链接）；`/usage` 分模型统计累计 Token（含思考 Token）并自动折算美元估算费用，管理员支持 `/usage all` 查看全部用户全局账单排行。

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

## 开启 Telegram Business / Secretary Mode（好友私聊共享记忆）

如果你开通了 **Telegram Premium**，希望机器人像群聊成员一样记住你和好友双方的私聊上下文（无需拉群）：

1. 打开 `@BotFather` → `/mybots` → 选择你的机器人 → **Bot Settings** → **Business Mode** → **Turn on**（或在 BotFather 小程序里开启 Business Mode）。
2. 在 Telegram 设置 → **Telegram Business** → **Chatbots** 中输入你的机器人用户名，选择要生效的好友私聊，并开启回复权限。
3. 使用方式：
   - **平时聊天**：机器人静默记录近期原文（默认 80 条，存在 `data/business/`，重启不丢），不调用 Gemini（0 费用）。
   - **召唤接话**：你或好友发 **`@哈基米 问题`**、**`@ai 问题`**、**`@你的机器人 问题`**，或直接**引用回复机器人发过的气泡**即可（触发词可在 `.env` 的 `BUSINESS_TRIGGERS` 自定义）。
   - **滚动不失忆**：超出 80 条的旧消息攒满 30 条后，下次召唤时自动用 `low` 思考深度压缩合并进「前情提要」。
   - **快捷命令**：在私聊框发 `@哈基米 /status` 查看当前缓存与摘要状态；账号主人发 `@哈基米 /reset` 清空该好友的私聊共享记忆。

---

## 开启聊天框直接召唤（Guest Mode，类似 Mira Bot）

1. 打开 `@BotFather` → 点击左下角 **`Open`** 打开 BotFather 小程序。
2. 选择你的机器人 → **Settings** → 开启 **`Guest Mode`**。
3. 在你和朋友的私聊窗口直接发送 `@你的机器人 问题`（或引用朋友发的消息/图片再 `@你的机器人`），机器人即可带着自己的头像直接引用回复。
4. **访客模式原生表情包玩法**：
   - **直出官方动态贴纸**：发送 `@机器人 /st 开心`、`@机器人 发个无语表情包` 或直接 `@机器人 😂`（1~2 个纯 Emoji），机器人会跳过文字占位直接发出一张 Telegram 官方/公开贴纸包中的贴纸。
   - **文字内嵌动态表情（`<tg-emoji>`）**：启动时自动索引 `CUSTOM_EMOJI_SET_NAMES`（默认 `RestrictedEmoji`），若 Bot 创建者开通了 Telegram Premium，文字回复中的匹配 Emoji 会自动升级为 Telegram 动态表情；未开通或受限时自动安全降级为普通 Emoji。

---

## 常用命令一览

| 命令 | 说明 |
| --- | --- |
| `/help` | 查看帮助、当前模型、思考深度、长期记忆与联网搜索状态 |
| `/reset` | 清空当前多轮对话记忆（自动保留 `/memory` 长期个人记忆） |
| `/model` | 弹出按钮一键切换 Gemini 模型，或 `/model 模型ID`（支持 `/model 氦` / `helium` 等快捷别名；普通用户最高封顶 `gemini-helium`，高阶模型仅限管理员） |
| `/persona` | **仅管理员**：录入与切换人格、私聊后台隐身切好友人格（`/p biz`）及按 User ID 专属态度规则（`/p rule`），别名 `/role`、`/p` |
| `/think` | 弹出按钮或 `/think minimal \| low \| medium \| high \| xhigh \| default` 调节思考深度 |
| `/memory` | 管理跨 `/reset` 保留的长期个人记忆（`add` / `list` / `del <编号>` / `clear`，支持别名 `/mem`） |
| `/remind` | 定时提醒与 AI 早报（支持 `30m`、`18:30`、`工作日 09:00` 含中国大陆调休、`休息日`、`每周一三五`、`每月1号`/`每月月底`、`ai` 早报） |
| `/sum` | 总结网页、GitHub、X/Twitter、微信公众号、B站或 YouTube 链接（支持 `/sum 链接`、回复含链接消息发 `/sum` 或直接丢链接） |
| `/iv` | 微信公众号链接一键转 Telegram 官方 `Telegraph` 即时预览（支持 `/iv 链接` 或回复含链接消息发 `/iv`，0 AI 费用） |
| `/dnf` | 查询 DNF 实时金价（如 `/dnf 跨6`、`/dnf all` 或点按钮选跨区，别名 `/gold`） |
| `/search` | 开关 Google 联网搜索（`/search on` / `/search off`） |
| `/sticker` | 开关表情包与动态表情（`/sticker on` / `off` / `status`） |
| `/system` | **仅管理员**：管理全局及指定用户/群聊系统提示词（支持 `global`、`user <ID>`、`list`、`reset`、`resetall`） |
| `/style` | **仅管理员 / Business 主人**：学习并模仿指定用户的说话方式（`watch` / `add` / `learn` / `on` / `off` / `mode light\|full` / `reset`） |
| `/vps` | **仅管理员**：查看 VPS CPU/内存/磁盘/数据目录与 API 延迟探针，支持 `/vps alert disk\|mem\|on\|off` 自动告警 |
| `/nonamelog` | **仅管理员**：查看无名杀 Telegram 小程序访问登录日志（支持 `/nonamelog [1-50]` 与 `/nonamelog users` 去重汇总） |
| `/panel` | **仅管理员**：打开 Telegram Mini App 管理员图形控制台（人格盲切、DNF 30 天金价曲线、VPS 监控、账单饼图与提醒日历） |
| `/usage` | 查看累计 Token、分模型美元估算与记忆轮数；**管理员**可用 `/usage all` 查看全局用户账单 |
| `/id` | 查看自己的 Telegram User ID 与授权/管理员状态 |

### 管理员系统提示词管理（`/system`）

仅管理员（`ADMIN_USER_IDS`，留空时默认取 `ALLOWED_USER_IDS` 的第一位用户）可执行 `/system` 命令，支持实时修改并持久化到 `data/global.json` 与各会话配置（无需重启）：

- **查看状态**：`/system`（查看全局与当前生效提示词）、`/system list`（查看全局与所有专属覆盖及白名单用户）
- **全局控制**：`/system global <提示词>` 设置全局提示词（对所有未单独设置专属提示词的用户和会话生效），`/system global reset` 恢复为 `.env` 中的 `SYSTEM_PROMPT`
- **精准控制单人/群聊**：`/system user <UserID或群ID> <提示词>` 为指定用户或群聊设置专属提示词，`/system user <ID>` 查看，`/system user <ID> reset` 清除专属并恢复跟随全局
- **统一重置**：`/system resetall` 清空所有专属提示词，让全体用户统一跟随全局设置
- **优先级**：群聊专属 > 用户专属 > 动态全局（`/system global`） > `.env` 的 `SYSTEM_PROMPT`

## 省额度小贴士

- **日常推荐用 `gemini-helium`（氦）配合 `/think minimal` 或 `/think low`**（或 `gemini-2.5-flash`），复杂问题再 `/model` 切换 `gemini-4-neon` 或 `gemini-4-carbon`。
- **联网搜索按需开启**：日常闲聊保持 `/search off`，查实时资讯时再 `/search on`。
- **换话题发 `/reset`**：清空旧上下文可大幅降低输入 Token 消耗。
- **VPS 地区建议**：选择美国、日本、新加坡或欧洲节点，避免 Gemini API 地区限制。
