import { useMemo, useState } from "react";
import {
  LiquidButton,
  LiquidInput,
  LiquidMenu,
  LiquidSegmented,
  LiquidSheet,
  LiquidSwitch,
} from "../components/LiquidUI";
import { apiRequest, avatarColor, firstChar, triggerHaptic } from "../api";
import { Avatar } from "../components/Avatar";
import { ChevronDownIcon, PlusIcon, SparklesIcon } from "../components/Icons";
import type { BusinessChatItem, ChatItem, PersonaItem, PersonasPayload } from "../types";

const THINKING_LEVELS = [
  { id: "default", label: "默认" },
  { id: "minimal", label: "Minimal" },
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
  { id: "xhigh", label: "XHigh" },
];

interface MergedTarget {
  key: string;
  chatId: number | null;
  title: string;
  username: string | null;
  avatarUrl: string | null;
  business: BusinessChatItem | null;
  chat: ChatItem | null;
  activeChannel: "global" | "business" | "chat";
  sub: string;
}

interface PersonasTabProps {
  data: PersonasPayload;
  onReload: (forceRefresh?: boolean) => Promise<void>;
  onToast: (msg: string) => void;
}

export function PersonasTab({ data, onReload, onToast }: PersonasTabProps) {
  const [selectedPersonKey, setSelectedPersonKey] = useState<string>("global");
  const [channelByPerson, setChannelByPerson] = useState<Record<string, "business" | "chat">>({});

  // Persona Sheet state
  const [personaSheetOpen, setPersonaSheetOpen] = useState(false);
  const [editingPersona, setEditingPersona] = useState<PersonaItem | null>(null);
  const [personaName, setPersonaName] = useState("");
  const [personaPrompt, setPersonaPrompt] = useState("");
  const [savingPersona, setSavingPersona] = useState(false);

  // Rule Sheet state
  const [ruleSheetOpen, setRuleSheetOpen] = useState(false);
  const [ruleUid, setRuleUid] = useState("");
  const [ruleLabel, setRuleLabel] = useState("");
  const [ruleText, setRuleText] = useState("");
  const [savingRule, setSavingRule] = useState(false);

  const personaNameById = (id: string | null | undefined): string => {
    if (!id) return "默认";
    const found = data.items.find((p) => p.id === id);
    return found ? found.name : "默认";
  };

  // 按个人/群聊 ID 去重合并
  const targets = useMemo<MergedTarget[]>(() => {
    const map = new Map<
      string,
      {
        key: string;
        chatId: number;
        business: BusinessChatItem | null;
        chat: ChatItem | null;
        updatedAt: number;
      }
    >();

    for (const b of data.businessChats) {
      const key = String(b.peerChatId);
      const cur = map.get(key) ?? {
        key,
        chatId: b.peerChatId,
        business: null,
        chat: null,
        updatedAt: 0,
      };
      cur.business = b;
      cur.updatedAt = Math.max(cur.updatedAt, b.updatedAt || 0);
      map.set(key, cur);
    }

    for (const c of data.chats.slice(0, 16)) {
      const key = String(c.chatId);
      const cur = map.get(key) ?? {
        key,
        chatId: c.chatId,
        business: null,
        chat: null,
        updatedAt: 0,
      };
      cur.chat = c;
      cur.updatedAt = Math.max(cur.updatedAt, c.updatedAt || 0);
      map.set(key, cur);
    }

    const people = Array.from(map.values())
      .sort((a, b) => {
        if (Boolean(a.business) !== Boolean(b.business)) return a.business ? -1 : 1;
        return (b.updatedAt || 0) - (a.updatedAt || 0);
      })
      .map<MergedTarget>((p) => {
        const display =
          p.business?.peerLabel ||
          p.chat?.chatLabel ||
          p.business?.peerUsername ||
          p.chat?.chatUsername ||
          (p.chatId < 0 ? "群聊" : "私聊");
        const username = p.business?.peerUsername || p.chat?.chatUsername || null;
        const avatarUrl = p.business?.avatarUrl || p.chat?.avatarUrl || null;
        const preferred = channelByPerson[p.key] ?? (p.business ? "business" : "chat");
        const activeChannel: "business" | "chat" =
          preferred === "business" && p.business
            ? "business"
            : preferred === "chat" && p.chat
              ? "chat"
              : p.business
                ? "business"
                : "chat";
        const activePersonaId =
          activeChannel === "business"
            ? p.business?.activePersonaId
            : p.chat?.activePersonaId;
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
          chatId: p.chatId,
          title: display,
          username,
          avatarUrl,
          business: p.business,
          chat: p.chat,
          activeChannel,
          sub: `${subPrefix} · ${personaNameById(activePersonaId)}`,
        };
      });

    return [
      {
        key: "global",
        chatId: null,
        title: "全局默认",
        username: null,
        avatarUrl: null,
        business: null,
        chat: null,
        activeChannel: "global",
        sub: `当前：${personaNameById(data.globalActivePersonaId)}`,
      },
      ...people,
    ];
  }, [data, channelByPerson]);

  const activePerson = targets.find((t) => t.key === selectedPersonKey) ?? targets[0];
  const hasBothChannels = Boolean(activePerson.business && activePerson.chat);

  const selectedTarget = useMemo(() => {
    if (activePerson.key === "global") {
      return { scope: "global" as const, targetId: "global", label: "全局默认" };
    }
    if (activePerson.activeChannel === "business" && activePerson.business) {
      return {
        scope: "business" as const,
        targetId: activePerson.business.key,
        label: `${activePerson.title} (Business)`,
      };
    }
    if (activePerson.chat) {
      return {
        scope: "chat" as const,
        targetId: String(activePerson.chat.chatId),
        label: `${activePerson.title} (私聊 Bot)`,
      };
    }
    return { scope: "global" as const, targetId: "global", label: "全局默认" };
  }, [activePerson]);

  const settingsState = useMemo(() => {
    let targetChatId: number | null = data.adminUser?.id ?? null;
    let scopeLabel = "主账号会话";

    if (selectedTarget.scope === "chat" && activePerson.chat) {
      targetChatId = activePerson.chat.chatId;
      scopeLabel =
        targetChatId < 0
          ? `群聊 · ${activePerson.title}`
          : `私聊 Bot · ${activePerson.title}`;
    } else if (selectedTarget.scope === "business" && activePerson.business) {
      targetChatId = activePerson.business.ownerUserId;
      scopeLabel = `Business · ${activePerson.title}`;
    }

    const found = data.chats.find((c) => Number(c.chatId) === Number(targetChatId));
    return {
      chatId: targetChatId,
      scopeLabel,
      model: found?.model || data.availableModels?.[0] || "gemini-helium",
      thinkingLevel: found?.thinkingLevel || "default",
      searchEnabled: Boolean(found?.searchEnabled),
      stickerEnabled: found ? found.stickerEnabled !== false : true,
      voiceEnabled: Boolean(found?.voiceEnabled),
    };
  }, [data, selectedTarget, activePerson]);

  const activePersonaId = useMemo(() => {
    if (selectedTarget.scope === "global") return data.globalActivePersonaId || null;
    if (selectedTarget.scope === "business") return activePerson.business?.activePersonaId ?? null;
    if (selectedTarget.scope === "chat") return activePerson.chat?.activePersonaId ?? null;
    return null;
  }, [data, selectedTarget, activePerson]);

  const allModels = useMemo(
    () => Array.from(new Set([settingsState.model, ...(data.availableModels || [])])),
    [settingsState.model, data.availableModels]
  );

  const updateChatSettings = async (patch: Record<string, unknown>, toastMsg: string) => {
    if (!settingsState.chatId) return;
    try {
      await apiRequest("/chat/settings", {
        method: "POST",
        body: { chatId: settingsState.chatId, ...patch },
      });
      triggerHaptic("success");
      onToast(toastMsg);
      await onReload();
    } catch (err) {
      triggerHaptic("error");
      onToast(err instanceof Error ? err.message : "设置更新失败");
    }
  };

  const switchPersona = async (personaId: string | null) => {
    const payload: Record<string, unknown> = { scope: selectedTarget.scope, personaId };
    if (selectedTarget.scope === "chat") payload.chatId = Number(selectedTarget.targetId);
    if (selectedTarget.scope === "business") payload.businessKey = selectedTarget.targetId;
    try {
      await apiRequest("/personas/switch", { method: "POST", body: payload });
      triggerHaptic("success");
      const name = personaId ? personaNameById(personaId) : "默认";
      onToast(`已静默切换 ${selectedTarget.label} → ${name}`);
      await onReload();
    } catch (err) {
      triggerHaptic("error");
      onToast(err instanceof Error ? err.message : "切换失败");
    }
  };

  const openPersonaSheet = (item: PersonaItem | null) => {
    setEditingPersona(item);
    setPersonaName(item?.name ?? "");
    setPersonaPrompt(item?.prompt ?? "");
    setPersonaSheetOpen(true);
  };

  const handleSavePersona = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = personaName.trim();
    const prompt = personaPrompt.trim();
    if (!name || !prompt) return;
    setSavingPersona(true);
    try {
      if (editingPersona) {
        await apiRequest(`/personas/${encodeURIComponent(editingPersona.id)}`, {
          method: "PUT",
          body: { name, prompt },
        });
        onToast("已更新人格");
      } else {
        await apiRequest("/personas", { method: "POST", body: { name, prompt } });
        onToast("已保存新人格");
      }
      triggerHaptic("success");
      setPersonaSheetOpen(false);
      await onReload();
    } catch (err) {
      triggerHaptic("error");
      onToast(err instanceof Error ? err.message : "保存失败");
    } finally {
      setSavingPersona(false);
    }
  };

  const handleDeletePersona = async () => {
    if (!editingPersona) return;
    setSavingPersona(true);
    try {
      await apiRequest(`/personas/${encodeURIComponent(editingPersona.id)}`, {
        method: "DELETE",
      });
      triggerHaptic("success");
      onToast("已删除人格");
      setPersonaSheetOpen(false);
      await onReload();
    } catch (err) {
      triggerHaptic("error");
      onToast(err instanceof Error ? err.message : "删除失败");
    } finally {
      setSavingPersona(false);
    }
  };

  const handleSaveRule = async (e: React.FormEvent) => {
    e.preventDefault();
    const uid = Number(ruleUid.trim());
    const text = ruleText.trim();
    if (!Number.isSafeInteger(uid) || uid <= 0 || !text) return;
    setSavingRule(true);
    try {
      await apiRequest("/personas/rules", {
        method: "POST",
        body: { userId: uid, label: ruleLabel.trim(), rule: text },
      });
      triggerHaptic("success");
      onToast("态度规则已保存");
      setRuleSheetOpen(false);
      setRuleUid("");
      setRuleLabel("");
      setRuleText("");
      await onReload();
    } catch (err) {
      triggerHaptic("error");
      onToast(err instanceof Error ? err.message : "保存规则失败");
    } finally {
      setSavingRule(false);
    }
  };

  const handleDeleteRule = async (uid: number) => {
    try {
      await apiRequest(`/personas/rules/${uid}`, { method: "DELETE" });
      triggerHaptic("success");
      onToast("已删除态度规则");
      await onReload();
    } catch (err) {
      triggerHaptic("error");
      onToast(err instanceof Error ? err.message : "删除失败");
    }
  };

  return (
    <div className="tab-stack">
      <div className="section-head">
        <span className="section-title">控制目标</span>
      </div>

      <div className="target-strip">
        {targets.map((t) => {
          const isActive = t.key === activePerson.key;
          return (
            <button
              key={t.key}
              type="button"
              className={`target-chip${isActive ? " active" : ""}`}
              onClick={() => {
                triggerHaptic("light");
                setSelectedPersonKey(t.key);
              }}
            >
              {t.key === "global" ? (
                <span className="user-avatar global-avatar" aria-hidden="true">
                  <SparklesIcon size={17} />
                </span>
              ) : (
                <Avatar name={t.title} src={t.avatarUrl} />
              )}
              <div className="target-chip-text">
                <div className="target-chip-title">{t.title}</div>
                <div className="target-chip-sub">{t.sub}</div>
              </div>
            </button>
          );
        })}
      </div>

      {hasBothChannels && (
        <div className="channel-bar">
          <LiquidSegmented
            className="full-segmented"
            aria-label="会话通道"
            options={["Business 对话", "私聊 Bot"]}
            value={activePerson.activeChannel === "business" ? 0 : 1}
            onChange={(idx) => {
              triggerHaptic("light");
              setChannelByPerson((prev) => ({
                ...prev,
                [activePerson.key]: idx === 0 ? "business" : "chat",
              }));
            }}
          />
        </div>
      )}

      {/* 模型与思考深度卡片 */}
      <div className="card">
        <div className="card-head">
          <span className="card-title">模型与思考深度</span>
          <span className="badge quiet-badge">{settingsState.scopeLabel}</span>
        </div>

        <div className="settings-block">
          <div className="model-header-row">
            <div>
              <div className="settings-label" style={{ marginBottom: 2 }}>
                当前模型
              </div>
              <div className="model-current-val tnum">{settingsState.model}</div>
            </div>
            <LiquidMenu
              icon={<ChevronDownIcon size={17} />}
              aria-label="选择模型"
              width={250}
              items={allModels.map((m) => ({
                label: m,
                checked: m === settingsState.model,
                onSelect: () => {
                  if (m !== settingsState.model) {
                    void updateChatSettings({ model: m }, `模型已切换：${m}`);
                  }
                },
              }))}
            />
          </div>

          <div className="pill-wrap" style={{ marginTop: 12, marginBottom: 0 }}>
            {allModels.slice(0, 6).map((m) => {
              const active = m === settingsState.model;
              return (
                <button
                  key={m}
                  type="button"
                  className={`soft-pill${active ? " active" : ""}`}
                  onClick={() => {
                    if (!active) {
                      triggerHaptic("light");
                      void updateChatSettings({ model: m }, `模型已切换：${m}`);
                    }
                  }}
                >
                  {m.replace(/^gemini-/, "")}
                </button>
              );
            })}
          </div>
        </div>

        <div className="hairline-sep" />

        <div className="settings-block">
          <div className="settings-label">思考深度</div>
          <div className="thinking-grid">
            {THINKING_LEVELS.map((lv) => {
              const active = settingsState.thinkingLevel === lv.id;
              return (
                <button
                  key={lv.id}
                  type="button"
                  className={`think-btn${active ? " active" : ""}`}
                  onClick={() => {
                    if (!active) {
                      triggerHaptic("light");
                      void updateChatSettings({ thinkingLevel: lv.id }, `思考深度已设为 ${lv.label}`);
                    }
                  }}
                >
                  {lv.label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="hairline-sep" />

        <div className="switch-list">
          <div className="switch-row">
            <span className="switch-label">联网搜索</span>
            <LiquidSwitch
              checked={settingsState.searchEnabled}
              aria-label="联网搜索"
              onChange={(checked) => {
                triggerHaptic("light");
                void updateChatSettings(
                  { searchEnabled: checked },
                  checked ? "已开启 Google 联网搜索" : "已关闭联网搜索"
                );
              }}
            />
          </div>
          <div className="switch-row">
            <span className="switch-label">表情贴纸</span>
            <LiquidSwitch
              checked={settingsState.stickerEnabled}
              aria-label="表情贴纸"
              onChange={(checked) => {
                triggerHaptic("light");
                void updateChatSettings(
                  { stickerEnabled: checked },
                  checked ? "已开启表情包功能" : "已关闭表情包功能"
                );
              }}
            />
          </div>
          <div className="switch-row">
            <span className="switch-label">语音回复</span>
            <LiquidSwitch
              checked={settingsState.voiceEnabled}
              aria-label="语音回复"
              onChange={(checked) => {
                triggerHaptic("light");
                void updateChatSettings(
                  { voiceEnabled: checked },
                  checked ? "已开启女仆语音回复" : "已关闭语音回复"
                );
              }}
            />
          </div>
        </div>
      </div>

      {/* 人格库 */}
      <div className="section-head between">
        <span className="section-title">人格库</span>
        <LiquidButton
          size="sm"
          variant="filled"
          icon={<PlusIcon size={15} />}
          onClick={() => openPersonaSheet(null)}
        >
          新建人格
        </LiquidButton>
      </div>

      <div className="persona-grid">
        <div
          className={`persona-card${!activePersonaId ? " active" : ""}`}
          role="button"
          tabIndex={0}
          onClick={() => void switchPersona(null)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              void switchPersona(null);
            }
          }}
        >
          <div className="persona-card-top">
            <div className="persona-name-wrap">
              <span className="persona-avatar" style={{ background: "#8E8E93" }}>
                默
              </span>
              <span className="persona-name">恢复默认</span>
            </div>
            {!activePersonaId && <span className="active-dot" aria-label="当前生效" />}
          </div>
          <div className="persona-preview">跟随默认系统提示词</div>
        </div>

        {data.items.map((p) => {
          const isActive = activePersonaId === p.id;
          return (
            <div
              key={p.id}
              className={`persona-card${isActive ? " active" : ""}`}
              role="button"
              tabIndex={0}
              onClick={() => void switchPersona(p.id)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  void switchPersona(p.id);
                }
              }}
            >
              <div className="persona-card-top">
                <div className="persona-name-wrap">
                  <span className="persona-avatar" style={{ background: avatarColor(p.name) }}>
                    {firstChar(p.name)}
                  </span>
                  <span className="persona-name">{p.name}</span>
                </div>
                {isActive && <span className="active-dot" aria-label="当前生效" />}
              </div>
              <div className="persona-preview">{p.prompt}</div>
              <div className="persona-actions">
                <span className="muted-text">{isActive ? "生效中" : ""}</span>
                <button
                  type="button"
                  className="mini-btn"
                  onClick={(e) => {
                    e.stopPropagation();
                    triggerHaptic("light");
                    openPersonaSheet(p);
                  }}
                >
                  编辑
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {/* 态度规则 */}
      <div className="card">
        <div className="card-head">
          <span className="card-title">态度规则</span>
          <button
            type="button"
            className="soft-pill"
            onClick={() => {
              triggerHaptic("light");
              setRuleSheetOpen(true);
            }}
          >
            添加规则
          </button>
        </div>

        <div className="list-stack">
          {!data.rules || data.rules.length === 0 ? (
            <div className="muted-text empty-row">暂未配置态度规则</div>
          ) : (
            data.rules.map((r) => {
              const display = r.label || r.resolvedName || r.resolvedUsername || "用户";
              const secondary =
                r.resolvedUsername && r.resolvedUsername !== display
                  ? r.resolvedUsername
                  : r.resolvedName && r.resolvedName !== display
                    ? r.resolvedName
                    : "";
              return (
                <div key={r.userId} className="list-row">
                  <Avatar name={display} src={r.avatarUrl} size="sm" />
                  <div className="list-row-main">
                    <div className="list-row-title">
                      {display}
                      {secondary && <span className="muted-text"> {secondary}</span>}
                    </div>
                    <div className="list-row-sub">{r.rule}</div>
                  </div>
                  <button
                    type="button"
                    className="mini-btn destructive"
                    onClick={() => void handleDeleteRule(r.userId)}
                  >
                    删除
                  </button>
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* 新建 / 编辑人格 Sheet */}
      <LiquidSheet
        open={personaSheetOpen}
        onClose={() => setPersonaSheetOpen(false)}
        aria-label={editingPersona ? `编辑人格：${editingPersona.name}` : "新建人格"}
      >
        <div className="sheet-inner">
          <h3 className="sheet-title">
            {editingPersona ? `编辑人格：${editingPersona.name}` : "新建人格"}
          </h3>
          <form className="form-stack" onSubmit={handleSavePersona}>
            <LiquidInput
              label="人格名称"
              placeholder="例如：毒舌闺蜜、猫娘"
              maxLength={24}
              value={personaName}
              onChange={(e) => setPersonaName(e.target.value)}
              onClear={() => setPersonaName("")}
              required
            />
            <label className="field-label">
              <span>人格 Prompt 设定</span>
              <textarea
                rows={6}
                maxLength={6000}
                placeholder="描述角色身份、语气与互动习惯..."
                value={personaPrompt}
                onChange={(e) => setPersonaPrompt(e.target.value)}
                required
              />
            </label>
            <div className="modal-actions">
              {editingPersona && (
                <LiquidButton
                  type="button"
                  destructive
                  variant="glass"
                  disabled={savingPersona}
                  onClick={() => void handleDeletePersona()}
                >
                  删除人格
                </LiquidButton>
              )}
              <LiquidButton type="submit" variant="filled" disabled={savingPersona}>
                {savingPersona ? "保存中..." : "保存"}
              </LiquidButton>
            </div>
          </form>
        </div>
      </LiquidSheet>

      {/* 新增态度规则 Sheet */}
      <LiquidSheet
        open={ruleSheetOpen}
        onClose={() => setRuleSheetOpen(false)}
        aria-label="添加态度规则"
      >
        <div className="sheet-inner">
          <h3 className="sheet-title">添加态度规则</h3>
          <form className="form-stack" onSubmit={handleSaveRule}>
            <LiquidInput
              label="目标 User ID"
              type="number"
              placeholder="例如：123456789"
              value={ruleUid}
              onChange={(e) => setRuleUid(e.target.value)}
              required
            />
            <LiquidInput
              label="备注昵称（可选）"
              placeholder="例如：小美 / 主人"
              maxLength={40}
              value={ruleLabel}
              onChange={(e) => setRuleLabel(e.target.value)}
              onClear={() => setRuleLabel("")}
            />
            <label className="field-label">
              <span>态度规则内容</span>
              <textarea
                rows={4}
                maxLength={800}
                placeholder="描述对该用户发言时的语气、立场与习惯..."
                value={ruleText}
                onChange={(e) => setRuleText(e.target.value)}
                required
              />
            </label>
            <div className="modal-actions">
              <LiquidButton type="submit" variant="filled" disabled={savingRule}>
                {savingRule ? "保存中..." : "保存规则"}
              </LiquidButton>
            </div>
          </form>
        </div>
      </LiquidSheet>
    </div>
  );
}
