(() => {
  const tg = window.Telegram && window.Telegram.WebApp ? window.Telegram.WebApp : null;
  const initData = tg && typeof tg.initData === "string" ? tg.initData : "";

  if (tg) {
    tg.ready();
    tg.expand();
  }

  function syncTelegramTheme() {
    const isDark =
      tg && tg.colorScheme
        ? tg.colorScheme === "dark"
        : window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
    document.documentElement.dataset.theme = isDark ? "dark" : "light";
    if (tg) {
      const groundHex = isDark ? "#131316" : "#F2F2F7";
      try {
        if (typeof tg.setBackgroundColor === "function") tg.setBackgroundColor(groundHex);
        if (typeof tg.setHeaderColor === "function") tg.setHeaderColor(groundHex);
      } catch {
        // ignore older Telegram client versions
      }
    }
  }

  syncTelegramTheme();
  if (tg && typeof tg.onEvent === "function") {
    tg.onEvent("themeChanged", () => {
      syncTelegramTheme();
      if (state.activeTab === "dnf" && state.dnfData) renderDnfTab();
      if (state.activeTab === "monitor") {
        if (state.vpsData) renderVpsSection();
        if (state.nonameData) renderNonameSection();
      }
      if (state.activeTab === "billing" && state.billingData) renderBillingSection();
    });
  }

  const state = {
    activeTab: "personas",
    personasData: null,
    selectedPersonKey: "global",
    selectedChannelByPerson: {},
    selectedTarget: { scope: "global", targetId: "global", label: "全局默认" },
    dnfData: null,
    dnfMetric: "yuan",
    dnfSelectedRegions: new Set(["all"]),
    vpsData: null,
    vpsTimer: null,
    nonameDays: 14,
    nonameData: null,
    billingData: null,
    billingMetric: "usd",
    remindersData: null,
    calYear: new Date().getFullYear(),
    calMonth: new Date().getMonth(), // 0-11
    calSelectedDate: null,
    charts: {
      dnf: null,
      vps: null,
      noname: null,
      billing: null,
    },
  };

  const PALETTE = [
    "#0088FF",
    "#FF8D28",
    "#34C759",
    "#6155F5",
    "#FF383C",
    "#00C3D0",
    "#CB30E0",
    "#FF2D55",
  ];

  const TAB_TITLES = {
    personas: "人格管理",
    dnf: "DNF 金价",
    monitor: "系统监控",
    billing: "账单与提醒",
  };

  const $ = (id) => document.getElementById(id);

  function haptic(type = "light") {
    try {
      if (!tg || !tg.HapticFeedback) return;
      if (type === "success" || type === "error") {
        tg.HapticFeedback.notificationOccurred(type);
      } else {
        tg.HapticFeedback.impactOccurred(type);
      }
    } catch {
      // ignore
    }
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), 2200);
  }

  function showAuthGate(message) {
    $("app-shell").classList.add("hidden");
    $("auth-gate").classList.remove("hidden");
    if (message) $("auth-gate-msg").textContent = message;
  }

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function formatBytes(bytes) {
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

  function formatDuration(sec) {
    const s = Math.max(0, Math.floor(sec || 0));
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (d > 0) return `${d}天${h}时${m}分`;
    if (h > 0) return `${h}时${m}分`;
    return `${m}分`;
  }

  function formatUsd(n) {
    const val = Number(n || 0);
    if (val <= 0) return "$0.00";
    if (val < 0.01) return `$${val.toFixed(4)}`;
    return `$${val.toFixed(2)}`;
  }

  function formatCompactNum(n) {
    const val = Number(n || 0);
    if (val >= 1_000_000) return `${(val / 1_000_000).toFixed(2)}M`;
    if (val >= 1_000) return `${(val / 1_000).toFixed(1)}K`;
    return String(val);
  }

  function avatarColor(str) {
    let hash = 0;
    for (let i = 0; i < str.length; i += 1) {
      hash = (hash * 31 + str.charCodeAt(i)) >>> 0;
    }
    return PALETTE[hash % PALETTE.length];
  }

  function firstChar(str) {
    const clean = (str || "?").trim().replace(/^@+/, "");
    return Array.from(clean)[0] || "?";
  }

  function renderUserAvatarHtml(name, avatarUrl, sizeClass = "") {
    const cls = sizeClass ? `user-avatar ${sizeClass}` : "user-avatar";
    const bg = avatarColor(name || "?");
    const ch = escapeHtml(firstChar(name || "?").toUpperCase());
    const imgHtml = avatarUrl
      ? `<img src="${escapeHtml(avatarUrl)}" alt="" loading="lazy" onerror="this.remove()" />`
      : "";
    return `<span class="${cls}" style="background:${bg}">${ch}${imgHtml}</span>`;
  }

  async function apiRequest(path, options = {}) {
    const res = await fetch(`./api${path}`, {
      method: options.method || "GET",
      headers: {
        "Content-Type": "application/json",
        "X-Telegram-Init-Data": initData,
      },
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
    if (res.status === 401 || res.status === 403) {
      showAuthGate(data.error || "仅限管理员在 Telegram 内打开");
      throw new Error(data.error || "Unauthorized");
    }
    if (!res.ok || data.ok === false) {
      throw new Error(data.error || `请求失败 (${res.status})`);
    }
    return data;
  }

  function getChartColors() {
    const cs = getComputedStyle(document.documentElement);
    return {
      text: cs.getPropertyValue("--label").trim() || "#1D1D1F",
      hint: cs.getPropertyValue("--label-2").trim() || "#6E6E73",
      grid: cs.getPropertyValue("--separator").trim() || "rgba(60, 60, 67, 0.13)",
    };
  }

  function destroyChart(key) {
    if (state.charts[key]) {
      state.charts[key].destroy();
      state.charts[key] = null;
    }
  }

  const THINKING_LEVELS = [
    { id: "default", label: "默认" },
    { id: "minimal", label: "Minimal" },
    { id: "low", label: "Low" },
    { id: "medium", label: "Medium" },
    { id: "high", label: "High" },
    { id: "xhigh", label: "XHigh" },
  ];

  // ===================== Tab 1: Personas & Chat Settings =====================
  function resolveSettingsChatState() {
    const d = state.personasData;
    if (!d) return null;
    const t = state.selectedTarget;
    let targetChatId = d.adminUser ? d.adminUser.id : null;
    let scopeLabel = "主账号会话";

    if (t.scope === "chat") {
      targetChatId = Number(t.targetId);
      const chatObj = d.chats.find((c) => Number(c.chatId) === targetChatId);
      const chatName =
        (chatObj && (chatObj.chatLabel || chatObj.chatUsername)) ||
        (targetChatId < 0 ? "群聊" : "私聊");
      scopeLabel = targetChatId < 0 ? `群聊 · ${chatName}` : `私聊 Bot · ${chatName}`;
    } else if (t.scope === "business") {
      const biz = d.businessChats.find((x) => x.key === t.targetId);
      if (biz && biz.ownerUserId) {
        targetChatId = biz.ownerUserId;
        scopeLabel = `Business · ${biz.peerLabel || biz.peerUsername || "好友"}`;
      }
    }

    const found = d.chats.find((c) => Number(c.chatId) === Number(targetChatId));
    return {
      chatId: targetChatId,
      scopeLabel,
      model: found ? found.model : (d.availableModels && d.availableModels[0]) || "gemini-helium",
      thinkingLevel: found ? found.thinkingLevel || "default" : "default",
      searchEnabled: found ? Boolean(found.searchEnabled) : false,
      stickerEnabled: found ? found.stickerEnabled !== false : true,
    };
  }

  async function updateChatSettings(patch, toastMsg) {
    const target = resolveSettingsChatState();
    if (!target || !target.chatId) return;
    try {
      await apiRequest("/chat/settings", {
        method: "POST",
        body: { chatId: target.chatId, ...patch },
      });
      haptic("success");
      showToast(toastMsg);
      await loadPersonas();
    } catch (err) {
      haptic("error");
      showToast(err.message);
    }
  }

  function renderChatSettingsCard() {
    const d = state.personasData;
    const target = resolveSettingsChatState();
    if (!d || !target) return;

    $("settings-target-badge").textContent = target.scopeLabel;

    const models = Array.from(new Set([target.model, ...(d.availableModels || [])]));
    const selectEl = $("chat-model-select");
    selectEl.innerHTML = models
      .map((m) => `<option value="${escapeHtml(m)}" ${m === target.model ? "selected" : ""}>${escapeHtml(m)}</option>`)
      .join("");

    const quickModels = models.slice(0, 6);
    const pillsEl = $("quick-model-pills");
    pillsEl.innerHTML = quickModels
      .map(
        (m) =>
          `<button type="button" class="region-pill ${m === target.model ? "active" : ""}" data-model="${escapeHtml(m)}">${escapeHtml(m.replace(/^gemini-/, ""))}</button>`
      )
      .join("");
    pillsEl.querySelectorAll(".region-pill").forEach((btn) => {
      btn.addEventListener("click", () => {
        const nextModel = btn.dataset.model;
        if (nextModel && nextModel !== target.model) {
          void updateChatSettings({ model: nextModel }, `模型已切换：${nextModel}`);
        }
      });
    });

    const thinkEl = $("thinking-pills");
    thinkEl.innerHTML = THINKING_LEVELS.map(
      (lv) =>
        `<button type="button" class="think-pill ${target.thinkingLevel === lv.id ? "active" : ""}" data-level="${lv.id}">${lv.label}</button>`
    ).join("");
    thinkEl.querySelectorAll(".think-pill").forEach((btn) => {
      btn.addEventListener("click", () => {
        const lv = btn.dataset.level;
        if (lv && lv !== target.thinkingLevel) {
          void updateChatSettings({ thinkingLevel: lv }, `思考深度已设为 ${lv}`);
        }
      });
    });

    const searchBtn = $("toggle-search-btn");
    searchBtn.classList.toggle("on", target.searchEnabled);
    searchBtn.setAttribute("aria-checked", target.searchEnabled ? "true" : "false");

    const stickerBtn = $("toggle-sticker-btn");
    stickerBtn.classList.toggle("on", target.stickerEnabled);
    stickerBtn.setAttribute("aria-checked", target.stickerEnabled ? "true" : "false");
  }

  function getTargetActivePersonaId() {
    const d = state.personasData;
    if (!d) return null;
    const t = state.selectedTarget;
    if (t.scope === "global") return d.globalActivePersonaId || null;
    if (t.scope === "business") {
      const b = d.businessChats.find((x) => x.key === t.targetId);
      return b ? b.activePersonaId : null;
    }
    if (t.scope === "chat") {
      const c = d.chats.find((x) => String(x.chatId) === String(t.targetId));
      return c ? c.activePersonaId : null;
    }
    return null;
  }

  function personaNameById(id) {
    if (!id || !state.personasData) return "默认";
    const found = state.personasData.items.find((p) => p.id === id);
    return found ? found.name : "默认";
  }

  function renderPersonasTab() {
    const d = state.personasData;
    if (!d) return;

    if (d.adminUser) {
      const name = d.adminUser.firstName || d.adminUser.username || "管理员";
      const handle = d.adminUser.username ? ` · @${d.adminUser.username.replace(/^@+/, "")}` : "";
      $("header-admin").textContent = `${name}${handle}`;
    }

    // 按个人/群聊 ID 去重合并：同一人同时拥有 Business 对话和私聊 Bot 时只显示一张个人卡片
    const personMap = new Map();
    for (const b of d.businessChats) {
      const key = String(b.peerChatId);
      const entry = personMap.get(key) || {
        key,
        chatId: b.peerChatId,
        business: null,
        chat: null,
        updatedAt: 0,
      };
      entry.business = b;
      entry.updatedAt = Math.max(entry.updatedAt, b.updatedAt || 0);
      personMap.set(key, entry);
    }
    for (const c of d.chats.slice(0, 16)) {
      const key = String(c.chatId);
      const entry = personMap.get(key) || {
        key,
        chatId: c.chatId,
        business: null,
        chat: null,
        updatedAt: 0,
      };
      entry.chat = c;
      entry.updatedAt = Math.max(entry.updatedAt, c.updatedAt || 0);
      personMap.set(key, entry);
    }

    const mergedPeople = Array.from(personMap.values())
      .sort((a, b) => {
        if (Boolean(a.business) !== Boolean(b.business)) return a.business ? -1 : 1;
        return (b.updatedAt || 0) - (a.updatedAt || 0);
      })
      .map((p) => {
        const display =
          (p.business && p.business.peerLabel) ||
          (p.chat && p.chat.chatLabel) ||
          (p.business && p.business.peerUsername) ||
          (p.chat && p.chat.chatUsername) ||
          (p.chatId < 0 ? "群聊" : "私聊");
        const username =
          (p.business && p.business.peerUsername) ||
          (p.chat && p.chat.chatUsername) ||
          null;
        const avatarUrl =
          (p.business && p.business.avatarUrl) ||
          (p.chat && p.chat.avatarUrl) ||
          null;
        const preferredChannel =
          state.selectedChannelByPerson[p.key] || (p.business ? "business" : "chat");
        const activeChannel =
          preferredChannel === "business" && p.business
            ? "business"
            : preferredChannel === "chat" && p.chat
              ? "chat"
              : p.business
                ? "business"
                : "chat";
        const activePersonaId =
          activeChannel === "business"
            ? p.business.activePersonaId
            : p.chat.activePersonaId;
        const subPrefix =
          username && username !== display
            ? username
            : p.chatId < 0
              ? "群聊"
              : p.business && !p.chat
                ? "Business"
                : "私聊";
        return {
          key: p.key,
          title: display,
          sub: `${subPrefix} · ${personaNameById(activePersonaId)}`,
          avatarHtml: renderUserAvatarHtml(display, avatarUrl),
          business: p.business,
          chat: p.chat,
          activeChannel,
        };
      });

    const targets = [
      {
        key: "global",
        title: "全局默认",
        sub: `当前：${personaNameById(d.globalActivePersonaId)}`,
        avatarHtml:
          '<span class="user-avatar global-avatar" aria-hidden="true"><svg class="i i--sm"><use href="#i-personas" /></svg></span>',
        business: null,
        chat: null,
        activeChannel: "global",
      },
      ...mergedPeople,
    ];

    // 确保当前选中的个人卡片仍然存在
    let activePerson = targets.find((t) => t.key === state.selectedPersonKey);
    if (!activePerson) {
      activePerson = targets[0];
      state.selectedPersonKey = activePerson.key;
    }

    // 根据选中的个人 + 当前通道，映射为实际操作的 selectedTarget
    if (activePerson.key === "global") {
      state.selectedTarget = { scope: "global", targetId: "global", label: "全局默认" };
    } else if (activePerson.activeChannel === "business" && activePerson.business) {
      state.selectedTarget = {
        scope: "business",
        targetId: activePerson.business.key,
        label: `${activePerson.title} (Business)`,
      };
    } else if (activePerson.chat) {
      state.selectedTarget = {
        scope: "chat",
        targetId: String(activePerson.chat.chatId),
        label: `${activePerson.title} (私聊 Bot)`,
      };
    }

    const stripEl = $("target-strip");
    stripEl.innerHTML = targets
      .map((t) => {
        const active = t.key === state.selectedPersonKey;
        return `<button class="target-chip ${active ? "active" : ""}" data-person-key="${escapeHtml(t.key)}">
          ${t.avatarHtml}
          <div class="target-chip-text">
            <div class="target-chip-title">${escapeHtml(t.title)}</div>
            <div class="target-chip-sub">${escapeHtml(t.sub)}</div>
          </div>
        </button>`;
      })
      .join("");

    stripEl.querySelectorAll(".target-chip").forEach((btn) => {
      btn.addEventListener("click", () => {
        haptic("light");
        state.selectedPersonKey = btn.dataset.personKey;
        renderPersonasTab();
      });
    });

    // 同一人同时存在 Business 和私聊 Bot 时，显示通道切换分段控件
    const channelBar = $("target-channel-bar");
    const hasBothChannels = Boolean(activePerson.business && activePerson.chat);
    channelBar.classList.toggle("hidden", !hasBothChannels);
    if (hasBothChannels) {
      channelBar.querySelectorAll(".seg-btn").forEach((btn) => {
        const on = btn.dataset.channel === activePerson.activeChannel;
        btn.classList.toggle("active", on);
        btn.setAttribute("aria-selected", on ? "true" : "false");
      });
    }

    renderChatSettingsCard();

    const activePersonaId = getTargetActivePersonaId();
    const gridEl = $("persona-grid");

    const defaultCardHtml = `
      <div class="persona-card ${!activePersonaId ? "active" : ""}" data-persona-id="">
        <div class="persona-card-top">
          <div class="persona-name-wrap">
            <span class="persona-avatar" style="background:#8E8E93">默</span>
            <span class="persona-name">恢复默认</span>
          </div>
          ${!activePersonaId ? '<span class="badge">生效中</span>' : ""}
        </div>
        <div class="persona-preview">跟随默认系统提示词</div>
      </div>`;

    const personaCardsHtml = d.items
      .map((p) => {
        const isActive = activePersonaId === p.id;
        return `
        <div class="persona-card ${isActive ? "active" : ""}" data-persona-id="${escapeHtml(p.id)}">
          <div class="persona-card-top">
            <div class="persona-name-wrap">
              <span class="persona-avatar" style="background:${avatarColor(p.name)}">${escapeHtml(firstChar(p.name))}</span>
              <span class="persona-name">${escapeHtml(p.name)}</span>
            </div>
            ${isActive ? '<span class="badge">生效中</span>' : ""}
          </div>
          <div class="persona-preview">${escapeHtml(p.prompt)}</div>
          <div class="persona-actions">
            <span class="muted-text">${escapeHtml(p.id)}</span>
            <button class="mini-btn btn-edit-persona" data-edit-id="${escapeHtml(p.id)}">编辑</button>
          </div>
        </div>`;
      })
      .join("");

    gridEl.innerHTML = defaultCardHtml + personaCardsHtml;

    gridEl.querySelectorAll(".persona-card").forEach((card) => {
      card.addEventListener("click", async (ev) => {
        if (ev.target.closest(".btn-edit-persona")) return;
        const nextId = card.dataset.personaId || null;
        await switchPersonaForSelectedTarget(nextId);
      });
    });

    gridEl.querySelectorAll(".btn-edit-persona").forEach((btn) => {
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const found = d.items.find((x) => x.id === btn.dataset.editId);
        if (found) openPersonaModal(found);
      });
    });

    // 按人态度规则
    const rulesEl = $("rules-list");
    if (!d.rules || d.rules.length === 0) {
      rulesEl.innerHTML = '<div class="muted-text">暂未配置按人态度规则</div>';
    } else {
      rulesEl.innerHTML = d.rules
        .map((r) => {
          const display = r.label || r.resolvedName || r.resolvedUsername || "用户";
          const secondary =
            r.resolvedUsername && r.resolvedUsername !== display
              ? r.resolvedUsername
              : r.resolvedName && r.resolvedName !== display
                ? r.resolvedName
                : "";
          return `
          <div class="list-row">
            ${renderUserAvatarHtml(display, r.avatarUrl, "sm")}
            <div class="list-row-main">
              <div class="list-row-title">${escapeHtml(display)}${secondary ? ` <span class="muted-text">${escapeHtml(secondary)}</span>` : ""}</div>
              <div class="list-row-sub">${escapeHtml(r.rule)}</div>
            </div>
            <button class="mini-btn destructive btn-del-rule" data-uid="${r.userId}">删除</button>
          </div>`;
        })
        .join("");

      rulesEl.querySelectorAll(".btn-del-rule").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const uid = btn.dataset.uid;
          try {
            await apiRequest(`/personas/rules/${uid}`, { method: "DELETE" });
            haptic("success");
            showToast("已删除态度规则");
            await loadPersonas();
          } catch (err) {
            showToast(err.message);
          }
        });
      });
    }
  }

  async function switchPersonaForSelectedTarget(personaId) {
    const t = state.selectedTarget;
    const payload = { scope: t.scope, personaId };
    if (t.scope === "chat") payload.chatId = Number(t.targetId);
    if (t.scope === "business") payload.businessKey = t.targetId;

    try {
      await apiRequest("/personas/switch", { method: "POST", body: payload });
      haptic("success");
      const pName = personaId ? personaNameById(personaId) : "默认";
      showToast(`已静默切换 ${t.label} → ${pName}`);
      await loadPersonas();
    } catch (err) {
      haptic("error");
      showToast(err.message);
    }
  }

  function openPersonaModal(item = null) {
    $("persona-modal-title").textContent = item ? `编辑人格：${item.name}` : "新建人格";
    $("persona-edit-id").value = item ? item.id : "";
    $("persona-name-input").value = item ? item.name : "";
    $("persona-prompt-input").value = item ? item.prompt : "";
    $("persona-delete-btn").classList.toggle("hidden", !item);
    $("persona-modal").classList.remove("hidden");
  }

  function closePersonaModal() {
    $("persona-modal").classList.add("hidden");
  }

  async function loadPersonas(forceRefresh = false) {
    state.personasData = await apiRequest(forceRefresh ? "/personas?refresh=1" : "/personas");
    renderPersonasTab();
  }

  // ===================== Tab 2: DNF Gold History =====================
  function renderDnfTab() {
    const d = state.dnfData;
    if (!d) return;

    $("dnf-updated-at").textContent = d.updatedAt
      ? `更新：${new Date(d.updatedAt).toLocaleString("zh-CN", { hour12: false })}`
      : "暂无历史采样，请点击立即采样";

    const pillsEl = $("dnf-region-pills");
    const allActive = state.dnfSelectedRegions.has("all");
    pillsEl.innerHTML =
      `<button class="region-pill ${allActive ? "active" : ""}" data-region="all">全部跨区</button>` +
      d.regions
        .map((r) => {
          const active = !allActive && state.dnfSelectedRegions.has(r.id);
          return `<button class="region-pill ${active ? "active" : ""}" data-region="${escapeHtml(r.id)}">${escapeHtml(r.name)}</button>`;
        })
        .join("");

    pillsEl.querySelectorAll(".region-pill").forEach((btn) => {
      btn.addEventListener("click", () => {
        haptic("light");
        const id = btn.dataset.region;
        if (id === "all") {
          state.dnfSelectedRegions = new Set(["all"]);
        } else {
          state.dnfSelectedRegions.delete("all");
          if (state.dnfSelectedRegions.has(id)) {
            state.dnfSelectedRegions.delete(id);
            if (state.dnfSelectedRegions.size === 0) state.dnfSelectedRegions.add("all");
          } else {
            state.dnfSelectedRegions.add(id);
          }
        }
        renderDnfTab();
      });
    });

    const visibleRegions = allActive
      ? d.regions
      : d.regions.filter((r) => state.dnfSelectedRegions.has(r.id));

    // Chart
    const canvas = $("dnf-chart");
    const fallback = $("dnf-chart-fallback");
    const hasAnyPoint = visibleRegions.some((r) => r.points.length > 0);

    if (typeof window.Chart === "function" && hasAnyPoint) {
      canvas.classList.remove("hidden");
      fallback.classList.add("hidden");
      destroyChart("dnf");

      const colors = getChartColors();
      const labels = d.dates.map((dt) => dt.slice(5));
      const datasets = visibleRegions.map((region, idx) => {
        const byDate = new Map(region.points.map((pt) => [pt.date, pt]));
        const color = PALETTE[idx % PALETTE.length];
        return {
          label: region.name,
          data: d.dates.map((dt) => {
            const pt = byDate.get(dt);
            if (!pt) return null;
            return state.dnfMetric === "yuan" ? pt.yuanPer100m : pt.scaleWanPerYuan;
          }),
          borderColor: color,
          backgroundColor: color,
          spanGaps: true,
          tension: 0.25,
          pointRadius: 2.5,
          borderWidth: 2,
        };
      });

      state.charts.dnf = new window.Chart(canvas.getContext("2d"), {
        type: "line",
        data: { labels, datasets },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          interaction: { mode: "index", intersect: false },
          plugins: {
            legend: { labels: { color: colors.text, boxWidth: 10, font: { size: 11 } } },
          },
          scales: {
            x: { ticks: { color: colors.hint, maxTicksLimit: 7 }, grid: { display: false } },
            y: {
              ticks: {
                color: colors.hint,
                callback: (v) => (state.dnfMetric === "yuan" ? `¥${v}` : `1:${v}`),
              },
              grid: { color: colors.grid },
            },
          },
        },
      });
    } else {
      destroyChart("dnf");
      canvas.classList.add("hidden");
      fallback.classList.remove("hidden");
      fallback.innerHTML = hasAnyPoint
        ? "图表库加载失败，已切换为下方数据卡片展示。"
        : "暂无近 30 天采样数据，点击右上角「立即采样」即可获取全跨区实时金价。";
    }

    // Cards
    $("dnf-cards").innerHTML = visibleRegions
      .map((r) => {
        const latest = r.latest;
        const nearBottom =
          latest &&
          r.minYuanPer100m !== null &&
          r.points.length >= 2 &&
          latest.yuanPer100m <= r.minYuanPer100m * 1.015;
        return `
        <div class="dnf-card">
          <div class="dnf-card-head">
            <strong>${escapeHtml(r.name)}</strong>
            ${nearBottom ? '<span class="badge low-badge">近30日低点</span>' : ""}
          </div>
          <div class="dnf-price-main">${latest ? `¥${latest.yuanPer100m.toFixed(2)} / 亿` : "--"}</div>
          <div class="dnf-price-sub">${latest ? `买 1:${latest.scaleWanPerYuan.toFixed(2)} 万/元` : "尚未采样"}</div>
          <div class="dnf-price-sub">30日：低 ¥${r.minYuanPer100m ?? "--"} · 均 ¥${r.avgYuanPer100m ?? "--"} · 高 ¥${r.maxYuanPer100m ?? "--"}</div>
        </div>`;
      })
      .join("");
  }

  async function loadDnfHistory() {
    state.dnfData = await apiRequest("/dnf/history?days=30");
    renderDnfTab();
  }

  // ===================== Tab 3: VPS & Noname =====================
  function barSeverity(pct) {
    if (pct >= 85) return "danger";
    if (pct >= 70) return "warn";
    return "";
  }

  function renderVpsSection() {
    const d = state.vpsData;
    if (!d) return;
    const s = d.snapshot;

    $("vps-uptime-badge").textContent = `Bot 运行 ${formatDuration(s.processUptimeSec)}`;

    const bars = [
      {
        label: `CPU (${s.cpuCores} 核 · 负载 ${s.loadAvg.map((x) => x.toFixed(2)).join("/")})`,
        pct: s.cpuUsagePercent,
        right: `${s.cpuUsagePercent.toFixed(1)}%`,
      },
      {
        label: `内存 (${formatBytes(s.memory.usedBytes)} / ${formatBytes(s.memory.totalBytes)})`,
        pct: s.memory.usedPercent,
        right: `${s.memory.usedPercent.toFixed(1)}%`,
      },
    ];
    if (s.disk) {
      bars.push({
        label: `磁盘 (${formatBytes(s.disk.usedBytes)} / ${formatBytes(s.disk.totalBytes)})`,
        pct: s.disk.usedPercent,
        right: `${s.disk.usedPercent.toFixed(1)}%`,
      });
    }

    $("vps-bars").innerHTML = bars
      .map(
        (b) => `
      <div>
        <div class="bar-row-head">
          <span>${escapeHtml(b.label)}</span>
          <strong>${escapeHtml(b.right)}</strong>
        </div>
        <div class="bar-track">
          <div class="bar-fill ${barSeverity(b.pct)}" style="width:${Math.min(100, Math.max(0, b.pct))}%"></div>
        </div>
      </div>`
      )
      .join("");

    $("vps-meta").innerHTML = `
      <div class="meta-item">Bot 内存 RSS<b>${formatBytes(s.processRssBytes)}</b></div>
      <div class="meta-item">宿主机运行<b>${formatDuration(s.systemUptimeSec)}</b></div>
      <div class="meta-item">data 目录<b>${formatBytes(s.dataDir.totalBytes)} (${s.dataDir.fileCount} 文件)</b></div>
      <div class="meta-item">运行环境<b>${escapeHtml(s.platform)}/${escapeHtml(s.arch)} · ${escapeHtml(s.nodeVersion)}</b></div>
    `;

    const canvas = $("vps-chart");
    const fallback = $("vps-chart-fallback");
    const hist = d.history || [];

    if (typeof window.Chart === "function" && hist.length > 0) {
      canvas.classList.remove("hidden");
      fallback.classList.add("hidden");
      destroyChart("vps");

      const colors = getChartColors();
      const labels = hist.map((p) => {
        const dt = new Date(p.timestamp);
        return `${String(dt.getHours()).padStart(2, "0")}:${String(dt.getMinutes()).padStart(2, "0")}`;
      });

      state.charts.vps = new window.Chart(canvas.getContext("2d"), {
        type: "line",
        data: {
          labels,
          datasets: [
            {
              label: "CPU %",
              data: hist.map((p) => p.cpuPercent),
              borderColor: "#0088FF",
              backgroundColor: "rgba(0, 136, 255, 0.14)",
              fill: true,
              tension: 0.3,
              pointRadius: 1.5,
            },
            {
              label: "内存 %",
              data: hist.map((p) => p.memPercent),
              borderColor: "#34C759",
              backgroundColor: "rgba(52, 199, 89, 0.10)",
              fill: true,
              tension: 0.3,
              pointRadius: 1.5,
            },
          ],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          plugins: { legend: { labels: { color: colors.text, boxWidth: 10, font: { size: 11 } } } },
          scales: {
            x: { ticks: { color: colors.hint, maxTicksLimit: 6 }, grid: { display: false } },
            y: {
              min: 0,
              max: 100,
              ticks: { color: colors.hint, callback: (v) => `${v}%` },
              grid: { color: colors.grid },
            },
          },
        },
      });
    } else {
      destroyChart("vps");
      canvas.classList.add("hidden");
      fallback.classList.remove("hidden");
      fallback.textContent = `当前已采集 ${hist.length} 个点位（每 60 秒自动记录，最多保留 3 小时）。`;
    }
  }

  function renderNonameSection() {
    const d = state.nonameData;
    if (!d) return;

    $("noname-kpis").innerHTML = `
      <div class="kpi-box"><div class="kpi-label">总访问 PV</div><div class="kpi-val">${d.totalVisits}</div></div>
      <div class="kpi-box"><div class="kpi-label">去重用户 UV</div><div class="kpi-val">${d.uniqueUsers}</div></div>
      <div class="kpi-box"><div class="kpi-label">今日访问</div><div class="kpi-val">${d.todayVisits}</div></div>
    `;

    const canvas = $("noname-chart");
    const fallback = $("noname-chart-fallback");
    const daily = d.daily || [];

    if (typeof window.Chart === "function" && daily.length > 0) {
      canvas.classList.remove("hidden");
      fallback.classList.add("hidden");
      destroyChart("noname");
      const colors = getChartColors();

      state.charts.noname = new window.Chart(canvas.getContext("2d"), {
        type: "bar",
        data: {
          labels: daily.map((pt) => pt.date.slice(5)),
          datasets: [
            {
              type: "bar",
              label: "访问次数 PV",
              data: daily.map((pt) => pt.pv),
              backgroundColor: "rgba(0, 136, 255, 0.42)",
              borderRadius: 6,
            },
            {
              type: "line",
              label: "独立访客 UV",
              data: daily.map((pt) => pt.uv),
              borderColor: "#FF8D28",
              backgroundColor: "#FF8D28",
              tension: 0.25,
              pointRadius: 2.5,
              borderWidth: 2,
            },
          ],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          plugins: { legend: { labels: { color: colors.text, boxWidth: 10, font: { size: 11 } } } },
          scales: {
            x: { ticks: { color: colors.hint, maxTicksLimit: 7 }, grid: { display: false } },
            y: { beginAtZero: true, ticks: { color: colors.hint, precision: 0 }, grid: { color: colors.grid } },
          },
        },
      });
    } else {
      destroyChart("noname");
      canvas.classList.add("hidden");
      fallback.classList.remove("hidden");
      fallback.textContent = d.fileExists ? "暂无趋势数据" : "未检测到无名杀访问日志文件";
    }

    const listEl = $("noname-recent-list");
    if (!d.recentVisits || d.recentVisits.length === 0) {
      listEl.innerHTML = '<div class="muted-text">暂无无名杀小程序访问记录</div>';
    } else {
      listEl.innerHTML = d.recentVisits
        .slice(0, 15)
        .map(
          (v) => `
        <div class="list-row">
          <div class="list-row-main">
            <div class="list-row-title">${escapeHtml(v.name || "未知用户")} ${v.username ? `<span class="muted-text">${escapeHtml(v.username)}</span>` : ""}</div>
            <div class="list-row-sub">${escapeHtml(v.time)} · UID ${escapeHtml(v.uid || "-")} · ${escapeHtml(v.platform || "-")} ${escapeHtml(v.ver || "")} ${v.tier ? `· ${escapeHtml(v.tier)}` : ""}</div>
          </div>
        </div>`
        )
        .join("");
    }
  }

  async function loadMonitorTab() {
    const [vpsRes, nonameRes] = await Promise.all([
      apiRequest("/vps/metrics"),
      apiRequest(`/noname/trends?days=${state.nonameDays}`),
    ]);
    state.vpsData = vpsRes;
    state.nonameData = nonameRes;
    renderVpsSection();
    renderNonameSection();
  }

  function startVpsPolling() {
    stopVpsPolling();
    state.vpsTimer = setInterval(async () => {
      if (state.activeTab !== "monitor") return;
      try {
        state.vpsData = await apiRequest("/vps/metrics");
        renderVpsSection();
      } catch {
        // ignore transient poll error
      }
    }, 15_000);
  }

  function stopVpsPolling() {
    if (state.vpsTimer) {
      clearInterval(state.vpsTimer);
      state.vpsTimer = null;
    }
  }

  // ===================== Tab 4: Billing & Reminders Calendar =====================
  function renderBillingSection() {
    const d = state.billingData;
    if (!d) return;

    $("billing-kpis").innerHTML = `
      <div class="kpi-box"><div class="kpi-label">预估总费用</div><div class="kpi-val">${formatUsd(d.totals.estimatedUsd)}</div></div>
      <div class="kpi-box"><div class="kpi-label">总 Token</div><div class="kpi-val">${formatCompactNum(d.totals.totalTokens)}</div></div>
      <div class="kpi-box"><div class="kpi-label">累计请求</div><div class="kpi-val">${d.totals.requestCount}</div></div>
    `;

    const canvas = $("billing-chart");
    const fallback = $("billing-chart-fallback");
    const models = d.models || [];

    if (typeof window.Chart === "function" && models.length > 0) {
      canvas.classList.remove("hidden");
      fallback.classList.add("hidden");
      destroyChart("billing");
      const colors = getChartColors();

      state.charts.billing = new window.Chart(canvas.getContext("2d"), {
        type: "doughnut",
        data: {
          labels: models.map((m) => m.model),
          datasets: [
            {
              data: models.map((m) => (state.billingMetric === "usd" ? m.estimatedUsd : m.totalTokens)),
              backgroundColor: models.map((_, idx) => PALETTE[idx % PALETTE.length]),
              borderWidth: 0,
            },
          ],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          cutout: "60%",
          plugins: {
            legend: {
              position: "bottom",
              labels: { color: colors.text, boxWidth: 10, font: { size: 11 } },
            },
          },
        },
      });
    } else {
      destroyChart("billing");
      canvas.classList.add("hidden");
      fallback.classList.remove("hidden");
      fallback.textContent = models.length === 0 ? "暂无模型用量记录" : "图表库未加载，详见下方列表";
    }

    $("billing-models-list").innerHTML =
      models.length === 0
        ? '<div class="muted-text">暂无记录</div>'
        : models
            .map(
              (m, idx) => `
          <div class="list-row">
            <div class="list-row-main">
              <div class="list-row-title"><span style="color:${PALETTE[idx % PALETTE.length]}">●</span> ${escapeHtml(m.model)}</div>
              <div class="list-row-sub">输入 ${formatCompactNum(m.inputTokens)} · 输出 ${formatCompactNum(m.outputTokens)} · ${m.requestCount} 次</div>
            </div>
            <strong>${formatUsd(m.estimatedUsd)}</strong>
          </div>`
            )
            .join("");

    const chats = d.chats || [];
    $("billing-chats-list").innerHTML =
      chats.length === 0
        ? '<div class="muted-text">暂无会话用量</div>'
        : chats
            .slice(0, 20)
            .map((c) => {
              const title = c.chatLabel || c.chatUsername || (c.chatId < 0 ? "群聊" : "私聊");
              const handle =
                c.chatUsername && c.chatUsername !== title ? ` ${c.chatUsername}` : "";
              return `
          <div class="list-row">
            ${renderUserAvatarHtml(title, c.avatarUrl, "sm")}
            <div class="list-row-main">
              <div class="list-row-title">${escapeHtml(title)}${handle ? `<span class="muted-text">${escapeHtml(handle)}</span>` : ""}</div>
              <div class="list-row-sub">${escapeHtml(c.model)} · ${formatCompactNum(c.totalTokens)} Token · ${c.requestCount} 次</div>
            </div>
            <strong>${formatUsd(c.estimatedUsd)}</strong>
          </div>`;
            })
            .join("");
  }

  function reminderMatchesDate(item, year, month1to12, day, lastDayOfMonth) {
    const dateKey = `${year}-${String(month1to12).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    const nextDateKey = (item.nextRunText || "").slice(0, 10);
    if (item.repeat === "once") {
      return nextDateKey === dateKey;
    }
    if (nextDateKey && dateKey < nextDateKey) {
      return false;
    }
    const dow = new Date(Date.UTC(year, month1to12 - 1, day)).getUTCDay();
    switch (item.repeat) {
      case "daily":
        return true;
      case "weekday":
      case "cn_workday":
        return dow >= 1 && dow <= 5;
      case "weekend":
      case "cn_offday":
        return dow === 0 || dow === 6;
      case "weekly":
        return Array.isArray(item.daysOfWeek) && item.daysOfWeek.includes(dow);
      case "monthly": {
        const list = Array.isArray(item.daysOfMonth) ? item.daysOfMonth : [];
        return list.some((t) => (t === -1 ? day === lastDayOfMonth : day === Math.min(t, lastDayOfMonth)));
      }
      default:
        return nextDateKey === dateKey;
    }
  }

  function renderRemindersSection() {
    const d = state.remindersData;
    if (!d) return;
    const items = d.items || [];

    const y = state.calYear;
    const m0 = state.calMonth;
    const m1 = m0 + 1;
    $("cal-month-label").textContent = `${y}年${m1}月`;

    const firstDow = new Date(Date.UTC(y, m0, 1)).getUTCDay();
    const daysInMonth = new Date(Date.UTC(y, m0 + 1, 0)).getUTCDate();
    const today = new Date();
    const todayKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;

    let cellsHtml = "";
    for (let i = 0; i < firstDow; i += 1) {
      cellsHtml += '<div class="cal-cell empty"></div>';
    }
    for (let day = 1; day <= daysInMonth; day += 1) {
      const dateKey = `${y}-${String(m1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      const hasRem = items.some((it) => reminderMatchesDate(it, y, m1, day, daysInMonth));
      const isToday = dateKey === todayKey;
      const isSelected = state.calSelectedDate === dateKey;
      cellsHtml += `<button class="cal-cell ${isToday ? "today" : ""} ${isSelected ? "selected" : ""}" data-date="${dateKey}">
        <span>${day}</span>
        ${hasRem ? '<span class="cal-dot"></span>' : ""}
      </button>`;
    }

    const calGrid = $("cal-grid");
    calGrid.innerHTML = cellsHtml;
    calGrid.querySelectorAll(".cal-cell[data-date]").forEach((btn) => {
      btn.addEventListener("click", () => {
        haptic("light");
        const dk = btn.dataset.date;
        state.calSelectedDate = state.calSelectedDate === dk ? null : dk;
        renderRemindersSection();
      });
    });

    let visibleItems = items;
    if (state.calSelectedDate) {
      const [sy, sm, sd] = state.calSelectedDate.split("-").map(Number);
      const lastDay = new Date(Date.UTC(sy, sm, 0)).getUTCDate();
      visibleItems = items.filter((it) => reminderMatchesDate(it, sy, sm, sd, lastDay));
      $("reminders-list-title").textContent = `${state.calSelectedDate} 的提醒（${visibleItems.length}）`;
      $("cal-clear-filter").classList.remove("hidden");
    } else {
      $("reminders-list-title").textContent = `全部待触发提醒（${items.length}）`;
      $("cal-clear-filter").classList.add("hidden");
    }

    const listEl = $("reminders-list");
    if (visibleItems.length === 0) {
      listEl.innerHTML = '<div class="muted-text">当前无匹配提醒</div>';
    } else {
      listEl.innerHTML = visibleItems
        .map((it) => {
          const targetName = it.chatLabel || it.chatUsername || "";
          const targetSuffix = targetName ? ` · ${targetName}` : "";
          return `
        <div class="list-row">
          <div class="list-row-main">
            <div class="list-row-title">${escapeHtml(it.text)}</div>
            <div class="list-row-sub">${escapeHtml(it.repeatBadge)} · 下次 ${escapeHtml(it.nextRunText)}${escapeHtml(targetSuffix)}</div>
          </div>
          <button class="mini-btn destructive btn-del-reminder" data-id="${it.id}">删除</button>
        </div>`;
        })
        .join("");

      listEl.querySelectorAll(".btn-del-reminder").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const id = btn.dataset.id;
          try {
            await apiRequest(`/reminders/${id}`, { method: "DELETE" });
            haptic("success");
            showToast("提醒已删除");
            state.remindersData = await apiRequest("/reminders");
            renderRemindersSection();
          } catch (err) {
            showToast(err.message);
          }
        });
      });
    }
  }

  async function loadBillingTab() {
    const [billingRes, remRes] = await Promise.all([
      apiRequest("/billing/summary"),
      apiRequest("/reminders"),
    ]);
    state.billingData = billingRes;
    state.remindersData = remRes;
    renderBillingSection();
    renderRemindersSection();
  }

  // ===================== Navigation & Events =====================
  async function activateTab(tabName, options = {}) {
    state.activeTab = tabName;
    $("header-title").textContent = TAB_TITLES[tabName] || "管理员控制台";

    document.querySelectorAll(".tab-panel").forEach((el) => {
      el.classList.toggle("active", el.id === `tab-${tabName}`);
    });
    document.querySelectorAll(".nav-btn").forEach((btn) => {
      const isActive = btn.dataset.tab === tabName;
      btn.classList.toggle("active", isActive);
      btn.setAttribute("aria-selected", isActive ? "true" : "false");
    });

    stopVpsPolling();
    try {
      if (tabName === "personas") {
        await loadPersonas(Boolean(options.forceRefresh));
      } else if (tabName === "dnf") {
        await loadDnfHistory();
      } else if (tabName === "monitor") {
        await loadMonitorTab();
        startVpsPolling();
      } else if (tabName === "billing") {
        await loadBillingTab();
      }
    } catch (err) {
      showToast(err.message || "加载失败");
    }
  }

  function bindGlobalEvents() {
    document.querySelectorAll(".nav-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        haptic("light");
        void activateTab(btn.dataset.tab);
      });
    });

    $("header-refresh-btn").addEventListener("click", () => {
      haptic("light");
      const btn = $("header-refresh-btn");
      btn.classList.remove("spinning");
      void btn.offsetWidth;
      btn.classList.add("spinning");
      void activateTab(state.activeTab, { forceRefresh: true });
    });

    // Business / 私聊 Bot 通道切换
    $("target-channel-bar").querySelectorAll(".seg-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (state.selectedPersonKey === "global") return;
        haptic("light");
        state.selectedChannelByPerson[state.selectedPersonKey] = btn.dataset.channel;
        renderPersonasTab();
      });
    });

    // Chat model / toggles
    $("chat-model-select").addEventListener("change", (ev) => {
      const nextModel = ev.target.value;
      if (nextModel) {
        void updateChatSettings({ model: nextModel }, `模型已切换：${nextModel}`);
      }
    });
    $("toggle-search-btn").addEventListener("click", () => {
      const target = resolveSettingsChatState();
      if (!target) return;
      const next = !target.searchEnabled;
      void updateChatSettings({ searchEnabled: next }, next ? "已开启 Google 联网搜索" : "已关闭联网搜索");
    });
    $("toggle-sticker-btn").addEventListener("click", () => {
      const target = resolveSettingsChatState();
      if (!target) return;
      const next = !target.stickerEnabled;
      void updateChatSettings({ stickerEnabled: next }, next ? "已开启表情包功能" : "已关闭表情包功能");
    });

    // Persona Modal
    $("btn-new-persona").addEventListener("click", () => openPersonaModal(null));
    $("persona-modal-close").addEventListener("click", closePersonaModal);
    $("persona-modal").querySelector(".modal-backdrop").addEventListener("click", closePersonaModal);

    $("persona-form").addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const id = $("persona-edit-id").value.trim();
      const name = $("persona-name-input").value.trim();
      const prompt = $("persona-prompt-input").value.trim();
      try {
        if (id) {
          await apiRequest(`/personas/${encodeURIComponent(id)}`, {
            method: "PUT",
            body: { name, prompt },
          });
          showToast("已更新人格");
        } else {
          await apiRequest("/personas", { method: "POST", body: { name, prompt } });
          showToast("已保存新人格");
        }
        haptic("success");
        closePersonaModal();
        await loadPersonas();
      } catch (err) {
        haptic("error");
        showToast(err.message);
      }
    });

    $("persona-delete-btn").addEventListener("click", async () => {
      const id = $("persona-edit-id").value.trim();
      if (!id) return;
      try {
        await apiRequest(`/personas/${encodeURIComponent(id)}`, { method: "DELETE" });
        haptic("success");
        showToast("已删除人格");
        closePersonaModal();
        await loadPersonas();
      } catch (err) {
        haptic("error");
        showToast(err.message);
      }
    });

    // Rule Modal
    const closeRuleModal = () => $("rule-modal").classList.add("hidden");
    $("btn-new-rule").addEventListener("click", () => {
      $("rule-uid-input").value = "";
      $("rule-label-input").value = "";
      $("rule-text-input").value = "";
      $("rule-modal").classList.remove("hidden");
    });
    $("rule-modal-close").addEventListener("click", closeRuleModal);
    $("rule-modal").querySelector(".modal-backdrop").addEventListener("click", closeRuleModal);
    $("rule-form").addEventListener("submit", async (ev) => {
      ev.preventDefault();
      try {
        await apiRequest("/personas/rules", {
          method: "POST",
          body: {
            userId: Number($("rule-uid-input").value),
            label: $("rule-label-input").value.trim(),
            rule: $("rule-text-input").value.trim(),
          },
        });
        haptic("success");
        showToast("态度规则已保存");
        closeRuleModal();
        await loadPersonas();
      } catch (err) {
        haptic("error");
        showToast(err.message);
      }
    });

    // DNF controls
    $("dnf-metric-toggle").querySelectorAll(".seg-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        haptic("light");
        state.dnfMetric = btn.dataset.metric;
        $("dnf-metric-toggle")
          .querySelectorAll(".seg-btn")
          .forEach((b) => {
            const on = b === btn;
            b.classList.toggle("active", on);
            b.setAttribute("aria-selected", on ? "true" : "false");
          });
        renderDnfTab();
      });
    });

    $("btn-dnf-sample").addEventListener("click", async () => {
      const btn = $("btn-dnf-sample");
      btn.disabled = true;
      btn.textContent = "采集中...";
      try {
        state.dnfData = await apiRequest("/dnf/sample", { method: "POST" });
        haptic("success");
        showToast("已完成全跨区实时采样");
        renderDnfTab();
      } catch (err) {
        haptic("error");
        showToast(err.message);
      } finally {
        btn.disabled = false;
        btn.textContent = "立即采样";
      }
    });

    // Noname days toggle
    $("noname-days-toggle").querySelectorAll(".seg-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        haptic("light");
        state.nonameDays = Number(btn.dataset.days);
        $("noname-days-toggle")
          .querySelectorAll(".seg-btn")
          .forEach((b) => {
            const on = b === btn;
            b.classList.toggle("active", on);
            b.setAttribute("aria-selected", on ? "true" : "false");
          });
        try {
          state.nonameData = await apiRequest(`/noname/trends?days=${state.nonameDays}`);
          renderNonameSection();
        } catch (err) {
          showToast(err.message);
        }
      });
    });

    // Billing toggle
    $("billing-metric-toggle").querySelectorAll(".seg-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        haptic("light");
        state.billingMetric = btn.dataset.metric;
        $("billing-metric-toggle")
          .querySelectorAll(".seg-btn")
          .forEach((b) => {
            const on = b === btn;
            b.classList.toggle("active", on);
            b.setAttribute("aria-selected", on ? "true" : "false");
          });
        renderBillingSection();
      });
    });

    // Calendar nav
    $("cal-prev").addEventListener("click", () => {
      state.calMonth -= 1;
      if (state.calMonth < 0) {
        state.calMonth = 11;
        state.calYear -= 1;
      }
      state.calSelectedDate = null;
      renderRemindersSection();
    });
    $("cal-next").addEventListener("click", () => {
      state.calMonth += 1;
      if (state.calMonth > 11) {
        state.calMonth = 0;
        state.calYear += 1;
      }
      state.calSelectedDate = null;
      renderRemindersSection();
    });
    $("cal-clear-filter").addEventListener("click", () => {
      state.calSelectedDate = null;
      renderRemindersSection();
    });
  }

  // Lightweight Liquid Glass rim refraction for Chromium engines (ported from xenitv1/liquid-glass-skill)
  function initLiquidGlassRefraction() {
    if (window.matchMedia && window.matchMedia("(prefers-reduced-transparency: reduce)").matches) return;
    const ua = navigator.userAgent || "";
    const isChromium = /Chrome\/\d+/.test(ua) && !/Firefox|FxiOS|EdgiOS|CriOS/.test(ua);
    if (!isChromium || !window.CSS || !CSS.supports("backdrop-filter", "url(#a)")) return;

    const SVG_NS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("aria-hidden", "true");
    svg.style.cssText = "position:absolute;width:0;height:0;overflow:hidden;pointer-events:none";
    const defs = document.createElementNS(SVG_NS, "defs");
    svg.appendChild(defs);
    document.body.appendChild(svg);

    let seq = 0;
    const apply = (el) => {
      const rect = el.getBoundingClientRect();
      const w = Math.round(rect.width);
      const h = Math.round(rect.height);
      if (w < 24 || h < 24) return;
      const cs = getComputedStyle(el);
      const r = Math.min(parseFloat(cs.borderTopLeftRadius) || 20, w / 2, h / 2);
      const bezel = Math.max(8, Math.min(18, r * 0.5, Math.min(w, h) * 0.3));
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      const img = ctx.createImageData(w, h);
      const d = img.data;
      const hw = w / 2;
      const hh = h / 2;
      const qx0 = hw - r;
      const qy0 = hh - r;
      for (let py = 0; py < h; py += 1) {
        const y = py + 0.5 - hh;
        for (let px = 0; px < w; px += 1) {
          const x = px + 0.5 - hw;
          const ax = Math.abs(x) - qx0;
          const ay = Math.abs(y) - qy0;
          let dist;
          let nx = 0;
          let ny = 0;
          if (ax > 0 && ay > 0) {
            const len = Math.hypot(ax, ay);
            dist = len - r;
            nx = (ax / len) * Math.sign(x);
            ny = (ay / len) * Math.sign(y);
          } else if (ax > ay) {
            dist = ax - r;
            nx = Math.sign(x);
          } else {
            dist = ay - r;
            ny = Math.sign(y);
          }
          const idx = (py * w + px) * 4;
          const depth = -dist;
          if (depth > 0 && depth < bezel) {
            const t = 1 - depth / bezel;
            const bend = t * t * (3 - 2 * t);
            d[idx] = Math.round(128 - nx * bend * 120);
            d[idx + 1] = Math.round(128 - ny * bend * 120);
          } else {
            d[idx] = 128;
            d[idx + 1] = 128;
          }
          d[idx + 2] = 128;
          d[idx + 3] = 255;
        }
      }
      ctx.putImageData(img, 0, 0);

      let fid = el.dataset.lgFid;
      if (!fid) {
        fid = `lg-refract-${++seq}`;
        el.dataset.lgFid = fid;
      }
      const old = document.getElementById(fid);
      if (old) old.remove();

      const filter = document.createElementNS(SVG_NS, "filter");
      filter.id = fid;
      filter.setAttribute("x", "0");
      filter.setAttribute("y", "0");
      filter.setAttribute("width", String(w));
      filter.setAttribute("height", String(h));
      filter.setAttribute("filterUnits", "userSpaceOnUse");
      filter.setAttribute("color-interpolation-filters", "sRGB");

      const feImg = document.createElementNS(SVG_NS, "feImage");
      feImg.setAttribute("href", canvas.toDataURL());
      feImg.setAttribute("x", "0");
      feImg.setAttribute("y", "0");
      feImg.setAttribute("width", String(w));
      feImg.setAttribute("height", String(h));
      feImg.setAttribute("result", "map");

      const feDisp = document.createElementNS(SVG_NS, "feDisplacementMap");
      feDisp.setAttribute("in", "SourceGraphic");
      feDisp.setAttribute("in2", "map");
      feDisp.setAttribute("scale", String(Math.round(bezel * 0.6)));
      feDisp.setAttribute("xChannelSelector", "R");
      feDisp.setAttribute("yChannelSelector", "G");

      filter.appendChild(feImg);
      filter.appendChild(feDisp);
      defs.appendChild(filter);

      el.style.backdropFilter = `url(#${fid}) saturate(180%) blur(12px)`;
      el.classList.add("is-refracting");
    };

    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) apply(entry.target);
    });
    document.querySelectorAll("[data-refract]").forEach((el) => {
      apply(el);
      ro.observe(el);
    });
  }

  async function bootstrap() {
    if (!initData) {
      showAuthGate("未检测到 Telegram 客户端环境，仅限管理员在 Telegram 内打开本控制台。");
      return;
    }

    bindGlobalEvents();
    try {
      state.personasData = await apiRequest("/personas");
      $("auth-gate").classList.add("hidden");
      $("app-shell").classList.remove("hidden");
      renderPersonasTab();
      initLiquidGlassRefraction();
    } catch {
      // auth gate already shown on 401/403
    }
  }

  void bootstrap();
})();
