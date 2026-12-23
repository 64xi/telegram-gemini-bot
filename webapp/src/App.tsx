import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AppRoot,
  IconButton,
  Placeholder,
  Snackbar,
  Spinner,
  Tabbar,
} from "@telegram-apps/telegram-ui";
import {
  apiRequest,
  applyTelegramTheme,
  AuthError,
  detectTheme,
  getInitData,
  getTelegramWebApp,
  triggerHaptic,
} from "./api";
import {
  ActivityIcon,
  LockIcon,
  RefreshIcon,
  SlidersIcon,
  SparklesIcon,
  TrendIcon,
  WalletIcon,
} from "./components/Icons";
import { BillingTab } from "./tabs/BillingTab";
import { DnfTab } from "./tabs/DnfTab";
import { ModelTab } from "./tabs/ModelTab";
import { MonitorTab } from "./tabs/MonitorTab";
import { PersonasTab } from "./tabs/PersonasTab";
import type {
  BillingSummaryPayload,
  DnfHistoryPayload,
  MePayload,
  NonameTrendsPayload,
  PersonasPayload,
  RemindersPayload,
  VpsMetricsPayload,
} from "./types";

type AdminTabKey = "personas" | "dnf" | "monitor" | "billing";
type UserTabKey = "model" | "dnf";
type TabKey = AdminTabKey | UserTabKey;

const TAB_TITLES: Record<TabKey, string> = {
  personas: "人格管理",
  model: "模型设置",
  dnf: "DNF 金价",
  monitor: "系统监控",
  billing: "账单与提醒",
};

interface ToastState {
  id: number;
  text: string;
}

export function App() {
  const [theme, setTheme] = useState<"light" | "dark">(() => detectTheme());
  const [authError, setAuthError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [meData, setMeData] = useState<MePayload | null>(null);
  const [activeTab, setActiveTab] = useState<TabKey>("personas");
  const [refreshing, setRefreshing] = useState(false);

  const [personasData, setPersonasData] = useState<PersonasPayload | null>(null);
  const [dnfData, setDnfData] = useState<DnfHistoryPayload | null>(null);
  const [vpsData, setVpsData] = useState<VpsMetricsPayload | null>(null);
  const [nonameDays, setNonameDays] = useState<14 | 30>(14);
  const [nonameData, setNonameData] = useState<NonameTrendsPayload | null>(null);
  const [billingData, setBillingData] = useState<BillingSummaryPayload | null>(null);
  const [remindersData, setRemindersData] = useState<RemindersPayload | null>(null);

  const [toast, setToast] = useState<ToastState | null>(null);

  const isAdmin = meData?.role === "admin";

  const showToast = useCallback((text: string) => {
    setToast({ id: Date.now(), text });
  }, []);

  const handleRequestError = useCallback(
    (err: unknown) => {
      if (err instanceof AuthError) {
        setAuthError(err.message);
        return;
      }
      showToast(err instanceof Error ? err.message : "加载失败");
    },
    [showToast]
  );

  // 初始化 Telegram WebApp 并监听深浅主题切换
  useEffect(() => {
    const tg = getTelegramWebApp();
    tg?.ready?.();
    tg?.expand?.();

    const syncTheme = () => {
      const next = detectTheme();
      setTheme(next);
      applyTelegramTheme(next);
    };
    syncTheme();

    tg?.onEvent?.("themeChanged", syncTheme);
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    mq?.addEventListener?.("change", syncTheme);
    return () => {
      tg?.offEvent?.("themeChanged", syncTheme);
      mq?.removeEventListener?.("change", syncTheme);
    };
  }, []);

  const loadMe = useCallback(async (forceRefresh = false) => {
    const data = await apiRequest<MePayload>(forceRefresh ? "/me?refresh=1" : "/me");
    setMeData(data);
    return data;
  }, []);

  const loadPersonas = useCallback(async (forceRefresh = false) => {
    const data = await apiRequest<PersonasPayload>(
      forceRefresh ? "/personas?refresh=1" : "/personas"
    );
    setPersonasData(data);
  }, []);

  const loadDnf = useCallback(async () => {
    const data = await apiRequest<DnfHistoryPayload>("/dnf/history?days=30");
    setDnfData(data);
  }, []);

  const loadMonitor = useCallback(async (days: 14 | 30) => {
    const [vpsRes, nonameRes] = await Promise.all([
      apiRequest<VpsMetricsPayload>("/vps/metrics"),
      apiRequest<NonameTrendsPayload>(`/noname/trends?days=${days}`),
    ]);
    setVpsData(vpsRes);
    setNonameData(nonameRes);
  }, []);

  const loadBilling = useCallback(async () => {
    const [billRes, remRes] = await Promise.all([
      apiRequest<BillingSummaryPayload>("/billing/summary"),
      apiRequest<RemindersPayload>("/reminders"),
    ]);
    setBillingData(billRes);
    setRemindersData(remRes);
  }, []);

  // 启动鉴权 + 根据角色初始化默认 Tab
  useEffect(() => {
    const initData = getInitData();
    if (!initData) {
      setAuthError("未检测到 Telegram 客户端环境，仅限授权用户在 Telegram 内打开本面板。");
      return;
    }
    void (async () => {
      try {
        const me = await loadMe();
        if (me.role === "admin") {
          setActiveTab("personas");
          await loadPersonas();
        } else {
          setActiveTab("model");
        }
        setReady(true);
      } catch (err) {
        handleRequestError(err);
      }
    })();
  }, [loadMe, loadPersonas, handleRequestError]);

  const loadActiveTab = useCallback(
    async (tab: TabKey, forceRefresh = false) => {
      try {
        if (tab === "personas") {
          await loadPersonas(forceRefresh);
        } else if (tab === "model") {
          await loadMe(forceRefresh);
        } else if (tab === "dnf") {
          await loadDnf();
        } else if (tab === "monitor") {
          await loadMonitor(nonameDays);
        } else if (tab === "billing") {
          await loadBilling();
        }
      } catch (err) {
        handleRequestError(err);
      }
    },
    [loadPersonas, loadMe, loadDnf, loadMonitor, loadBilling, nonameDays, handleRequestError]
  );

  // 仅管理员在监控 Tab 开启 15 秒轮询
  useEffect(() => {
    if (!ready || !isAdmin || activeTab !== "monitor") return;
    const timer = window.setInterval(() => {
      void apiRequest<VpsMetricsPayload>("/vps/metrics")
        .then(setVpsData)
        .catch(() => undefined);
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [ready, isAdmin, activeTab]);

  const handleSelectTab = (next: TabKey) => {
    if (next === activeTab) return;
    triggerHaptic("light");
    setActiveTab(next);
    void loadActiveTab(next, false);
  };

  const handleRefresh = async () => {
    triggerHaptic("light");
    setRefreshing(true);
    try {
      await loadActiveTab(activeTab, true);
    } finally {
      window.setTimeout(() => setRefreshing(false), 380);
    }
  };

  const handleChangeNonameDays = async (days: 14 | 30) => {
    setNonameDays(days);
    try {
      const res = await apiRequest<NonameTrendsPayload>(`/noname/trends?days=${days}`);
      setNonameData(res);
    } catch (err) {
      handleRequestError(err);
    }
  };

  const tabMeta = useMemo(() => {
    if (isAdmin) {
      return [
        { key: "personas" as TabKey, text: "人格", icon: SparklesIcon },
        { key: "dnf" as TabKey, text: "金价", icon: TrendIcon },
        { key: "monitor" as TabKey, text: "监控", icon: ActivityIcon },
        { key: "billing" as TabKey, text: "账单", icon: WalletIcon },
      ];
    }
    return [
      { key: "model" as TabKey, text: "模型", icon: SlidersIcon },
      { key: "dnf" as TabKey, text: "金价", icon: TrendIcon },
    ];
  }, [isAdmin]);

  const headerSubtitle = useMemo(() => {
    const u = meData?.user;
    if (!u) return isAdmin ? "管理员控制台" : "个人面板";
    const name = u.displayName || u.firstName || u.username || (isAdmin ? "管理员" : "用户");
    const cleanHandle = u.username ? `@${u.username.replace(/^@+/, "")}` : "";
    const handle = cleanHandle && cleanHandle !== name ? ` · ${cleanHandle}` : "";
    return `${name}${handle}`;
  }, [meData, isAdmin]);

  return (
    <AppRoot appearance={theme} className="tgui-app-root">
      {authError ? (
        <div className="center-screen">
          <Placeholder
            header="仅限授权用户在 Telegram 内打开"
            description={authError}
          >
            <div className="auth-icon-wrap">
              <LockIcon size={32} />
            </div>
          </Placeholder>
        </div>
      ) : !ready || !meData || (isAdmin && !personasData) ? (
        <div className="center-screen">
          <Spinner size="l" />
        </div>
      ) : (
        <div className="app-shell">
          <header className="top-bar">
            <div className="top-bar-left">
              <span className="top-title">{TAB_TITLES[activeTab]}</span>
              <span className="top-sub">{headerSubtitle}</span>
            </div>
            <IconButton
              mode="bezeled"
              size="s"
              aria-label="刷新当前页"
              onClick={() => void handleRefresh()}
            >
              <RefreshIcon size={18} className={refreshing ? "spinning-svg" : undefined} />
            </IconButton>
          </header>

          <main className="main-content">
            {isAdmin && activeTab === "personas" && personasData && (
              <PersonasTab data={personasData} onReload={loadPersonas} onToast={showToast} />
            )}

            {!isAdmin && activeTab === "model" && (
              <ModelTab
                me={meData}
                onReload={async (force) => {
                  await loadMe(force);
                }}
                onToast={showToast}
              />
            )}

            {activeTab === "dnf" &&
              (dnfData ? (
                <DnfTab
                  data={dnfData}
                  theme={theme}
                  canSample={isAdmin}
                  onUpdate={setDnfData}
                  onToast={showToast}
                />
              ) : (
                <div className="tab-loading">
                  <Spinner size="m" />
                </div>
              ))}

            {isAdmin &&
              activeTab === "monitor" &&
              (vpsData && nonameData ? (
                <MonitorTab
                  vpsData={vpsData}
                  nonameData={nonameData}
                  nonameDays={nonameDays}
                  theme={theme}
                  onChangeNonameDays={(d) => void handleChangeNonameDays(d)}
                />
              ) : (
                <div className="tab-loading">
                  <Spinner size="m" />
                </div>
              ))}

            {isAdmin &&
              activeTab === "billing" &&
              (billingData && remindersData ? (
                <BillingTab
                  billingData={billingData}
                  remindersData={remindersData}
                  theme={theme}
                  onRemindersChange={setRemindersData}
                  onToast={showToast}
                />
              ) : (
                <div className="tab-loading">
                  <Spinner size="m" />
                </div>
              ))}
          </main>

          <Tabbar className="app-tabbar">
            {tabMeta.map(({ key, text, icon: Icon }) => {
              const selected = activeTab === key;
              return (
                <Tabbar.Item
                  key={key}
                  text={text}
                  selected={selected}
                  onClick={() => handleSelectTab(key)}
                >
                  <Icon size={24} filled={selected} />
                </Tabbar.Item>
              );
            })}
          </Tabbar>

          {toast && (
            <Snackbar
              key={toast.id}
              className="app-snackbar"
              duration={2200}
              onClose={() => setToast(null)}
            >
              {toast.text}
            </Snackbar>
          )}
        </div>
      )}
    </AppRoot>
  );
}
