import { useMemo } from "react";
import {
  Badge,
  Cell,
  Chip,
  List,
  Section,
  Select,
  Switch,
} from "@telegram-apps/telegram-ui";
import { apiRequest, triggerHaptic } from "../api";
import { Avatar } from "../components/Avatar";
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
    <List className="tab-stack tgui-list">
      <Section header="我的会话">
        <Cell
          before={<Avatar name={userName} src={me.user.avatarUrl} size={40} />}
          subtitle={me.user.username ? `@${me.user.username.replace(/^@+/, "")}` : undefined}
          after={<Badge type="number" mode="secondary">当前生效</Badge>}
          readOnly
        >
          {userName}
        </Cell>
      </Section>

      <Section header="当前模型">
        <Select
          value={s.model}
          aria-label="选择模型"
          onChange={(e) => {
            const next = e.target.value;
            if (next && next !== s.model) {
              triggerHaptic("light");
              void updateSettings({ model: next }, `模型已切换：${next}`);
            }
          }}
        >
          {models.map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
        </Select>
        <div className="section-pad chip-wrap">
          {models.slice(0, 6).map((m) => {
            const active = m === s.model;
            return (
              <Chip
                key={m}
                mode={active ? "elevated" : "mono"}
                className={active ? "tgui-chip-active" : "tgui-chip"}
                onClick={() => {
                  if (!active) {
                    triggerHaptic("light");
                    void updateSettings({ model: m }, `模型已切换：${m}`);
                  }
                }}
              >
                {m.replace(/^gemini-/, "")}
              </Chip>
            );
          })}
        </div>
      </Section>

      <Section header="思考深度">
        <div className="section-pad thinking-grid">
          {THINKING_LEVELS.map((lv) => {
            const active = s.thinkingLevel === lv.id;
            return (
              <Chip
                key={lv.id}
                mode={active ? "elevated" : "mono"}
                className={active ? "tgui-chip-active think-chip" : "tgui-chip think-chip"}
                onClick={() => {
                  if (!active) {
                    triggerHaptic("light");
                    void updateSettings({ thinkingLevel: lv.id }, `思考深度已设为 ${lv.label}`);
                  }
                }}
              >
                {lv.label}
              </Chip>
            );
          })}
        </div>
      </Section>

      <Section header="功能开关">
        <Cell
          Component="label"
          after={
            <Switch
              checked={s.searchEnabled}
              onChange={(e) => {
                const checked = e.target.checked;
                triggerHaptic("light");
                void updateSettings(
                  { searchEnabled: checked },
                  checked ? "已开启 Google 联网搜索" : "已关闭联网搜索"
                );
              }}
            />
          }
        >
          联网搜索
        </Cell>
        <Cell
          Component="label"
          after={
            <Switch
              checked={s.stickerEnabled}
              onChange={(e) => {
                const checked = e.target.checked;
                triggerHaptic("light");
                void updateSettings(
                  { stickerEnabled: checked },
                  checked ? "已开启表情包功能" : "已关闭表情包功能"
                );
              }}
            />
          }
        >
          表情贴纸
        </Cell>
      </Section>
    </List>
  );
}
