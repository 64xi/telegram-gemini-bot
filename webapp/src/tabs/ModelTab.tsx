import { useMemo } from "react";
import { apiRequest, triggerHaptic } from "../api";
import { Avatar } from "../components/Avatar";
import { ChevronDownIcon } from "../components/Icons";
import { LiquidMenu, LiquidSwitch } from "../components/LiquidUI";
import type { MePayload } from "../types";

const THINKING_LEVELS = [
  { id: "default", label: "默认" },
  { id: "minimal", label: "Minimal" },
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
  { id: "xhigh", label: "XHigh" },
];

interface ModelTabProps {
  me: MePayload;
  onReload: (forceRefresh?: boolean) => Promise<void>;
  onToast: (msg: string) => void;
}

export function ModelTab({ me, onReload, onToast }: ModelTabProps) {
  const s = me.selfSettings;
  const userName = me.user.displayName || me.user.firstName || me.user.username || "我的会话";

  const models = useMemo(
    () => Array.from(new Set([s.model, ...(me.availableModels || [])])),
    [s.model, me.availableModels]
  );

  const updateSettings = async (patch: Record<string, unknown>, toastMsg: string) => {
    try {
      await apiRequest("/chat/settings", {
        method: "POST",
        body: { chatId: s.chatId, ...patch },
      });
      triggerHaptic("success");
      onToast(toastMsg);
      await onReload();
    } catch (err) {
      triggerHaptic("error");
      onToast(err instanceof Error ? err.message : "设置更新失败");
    }
  };

  return (
    <div className="tab-stack">
      <div className="card">
        <div className="card-head">
          <div className="user-card-head">
            <Avatar name={userName} src={me.user.avatarUrl} size="sm" />
            <span className="card-title">模型与思考深度</span>
          </div>
          <span className="badge quiet-badge">我的会话</span>
        </div>

        <div className="settings-block">
          <div className="model-header-row">
            <div>
              <div className="settings-label" style={{ marginBottom: 2 }}>
                当前模型
              </div>
              <div className="model-current-val tnum">{s.model}</div>
            </div>
            <LiquidMenu
              icon={<ChevronDownIcon size={17} />}
              aria-label="选择模型"
              width={250}
              items={models.map((m) => ({
                label: m,
                checked: m === s.model,
                onSelect: () => {
                  if (m !== s.model) {
                    void updateSettings({ model: m }, `模型已切换：${m}`);
                  }
                },
              }))}
            />
          </div>

          <div className="pill-wrap" style={{ marginTop: 12, marginBottom: 0 }}>
            {models.slice(0, 6).map((m) => {
              const active = m === s.model;
              return (
                <button
                  key={m}
                  type="button"
                  className={`soft-pill${active ? " active" : ""}`}
                  onClick={() => {
                    if (!active) {
                      triggerHaptic("light");
                      void updateSettings({ model: m }, `模型已切换：${m}`);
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
              const active = s.thinkingLevel === lv.id;
              return (
                <button
                  key={lv.id}
                  type="button"
                  className={`think-btn${active ? " active" : ""}`}
                  onClick={() => {
                    if (!active) {
                      triggerHaptic("light");
                      void updateSettings({ thinkingLevel: lv.id }, `思考深度已设为 ${lv.label}`);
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
              checked={s.searchEnabled}
              aria-label="联网搜索"
              onChange={(checked) => {
                triggerHaptic("light");
                void updateSettings(
                  { searchEnabled: checked },
                  checked ? "已开启 Google 联网搜索" : "已关闭联网搜索"
                );
              }}
            />
          </div>
          <div className="switch-row">
            <span className="switch-label">表情贴纸</span>
            <LiquidSwitch
              checked={s.stickerEnabled}
              aria-label="表情贴纸"
              onChange={(checked) => {
                triggerHaptic("light");
                void updateSettings(
                  { stickerEnabled: checked },
                  checked ? "已开启表情包功能" : "已关闭表情包功能"
                );
              }}
            />
          </div>
          <div className="switch-row">
            <span className="switch-label">语音回复</span>
            <LiquidSwitch
              checked={Boolean(s.voiceEnabled)}
              aria-label="语音回复"
              onChange={(checked) => {
                triggerHaptic("light");
                void updateSettings(
                  { voiceEnabled: checked },
                  checked ? "已开启女仆语音回复" : "已关闭语音回复"
                );
              }}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
