import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { GlassButton, GlassCard, GlassNav } from "@zakisheriff/liquid-glass";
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
  SparklesIcon,
  TrendIcon,
  WalletIcon,
} from "./components/Icons";
import { BillingTab } from "./tabs/BillingTab";
import { DnfTab } from "./tabs/DnfTab";
import { MonitorTab } from "./tabs/MonitorTab";
import { PersonasTab } from "./tabs/PersonasTab";
import type {
  BillingSummaryPayload,
  DnfHistoryPayload,
  NonameTrendsPayload,
  PersonasPayload,
  RemindersPayload,
  VpsMetricsPayload,
} from "./types";

const TAB_KEYS = ["personas", "dnf", "monitor", "billing"] as const;
type TabKey = (typeof TAB_KEYS)[number];

const TAB_TITLES: Record<TabKey, string> = {
  personas: "人格管理",
  dnf: "DNF 金价",
  monitor: "系统监控",
  billing: "账单与提醒",
};

export function App() {
  const [theme, setTheme] = useState<"light" | "dark">(() => detectTheme());
  const [authError, setAuthError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [activeTab, setActiveTab] = useState<TabKey>("personas");
  const [refreshing, setRefreshing] = useState(false);

  const [personasData, setPersonasData] = useState<PersonasPayload | null>(null);
  const [dnfData, setDnfData] = useState<DnfHistoryPayload | null>(null);
  const [vpsData, setVpsData] = useState<VpsMetricsPayload | null>(null);
  const [nonameDays, setNonameDays] = useState<14 | 30>(14);
  const [nonameData, setNonameData] = useState<NonameTrendsPayload | null>(null);
  const [billingData, setBillingData] = useState<BillingSummaryPayload | null>(null);
  const [remindersData, setRemindersData] = useState<RemindersPayload | null>(null);

  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToastMsg(null);
      toastTimerRef.current = null;
    }, 2200);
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

  const loadPersonas = useCallback(
    async (forceRefresh = false) => {
      const data = await apiRequest<PersonasPayload>(
        forceRefresh ? "/personas?refresh=1" : "/personas"
      );
      setPersonasData(data);
    },
    []
  );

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

  // 启动鉴权 + 首次加载 Tab 1
  useEffect(() => {
    const initData = getInitData();
    if (!initData) {
      setAuthError("未检测到 Telegram 客户端环境，仅限管理员在 Telegram 内打开本控制台。");
      return;
    }
    void (async () => {
      try {
        await loadPersonas();
        setReady(true);
      } catch (err) {
        handleRequestError(err);
      }
    })();
  }, [loadPersonas, handleRequestError]);

  const loadActiveTab = useCallback(
    async (tab: TabKey, forceRefresh = false) => {
      try {
        if (tab === "personas") {
          await loadPersonas(forceRefresh);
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
    [loadPersonas, loadDnf, loadMonitor, loadBilling, nonameDays, handleRequestError]
  );

  // 切换到监控 Tab 时开启 15 秒轮询
  useEffect(() => {
    if (!ready || activeTab !== "monitor") return;
    const timer = window.setInterval(() => {
      void apiRequest<VpsMetricsPayload>("/vps/metrics")
        .then(setVpsData)
        .catch(() => undefined);
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [ready, activeTab]);

  const handleSelectTab = (index: number) => {
    const next = TAB_KEYS[index] ?? "personas";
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

  const navItems = useMemo(
    () => [
      {
        label: "人格",
        icon: <SparklesIcon size={21} />,
        activeIcon: <SparklesIcon size={21} filled />,
      },
      {
        label: "金价",
        icon: <TrendIcon size={21} />,
        activeIcon: <TrendIcon size={21} filled />,
      },
      {
        label: "监控",
        icon: <ActivityIcon size={21} />,
        activeIcon: <ActivityIcon size={21} filled />,
      },
      {
        label: "账单",
        icon: <WalletIcon size={21} />,
        activeIcon: <WalletIcon size={21} filled />,
      },
    ],
    []
  );

  const adminSubtitle = useMemo(() => {
    const u = personasData?.adminUser;
    if (!u) return "管理员控制台";
    const name = u.firstName || u.username || "管理员";
    const handle = u.username ? ` · @${u.username.replace(/^@+/, "")}` : "";
    return `${name}${handle}`;
  }, [personasData]);

  if (authError) {
    return (
      <div className="auth-gate">
        <GlassCard className="auth-card" padding="32px 24px" radius="26px">
          <div className="auth-icon-wrap">
            <LockIcon size={28} />
          </div>
          <h2>仅限管理员在 Telegram 内打开</h2>
          <p>{authError}</p>
        </GlassCard>
      </div>
    );
  }

  if (!ready || !personasData) {
    return (
      <div className="auth-gate">
        <div className="loading-pill">正在加载控制台...</div>
      </div>
    );
  }

  return (
    <div className="app-shell">
      <header className="top-bar">
        <div className="top-bar-left">
          <span className="top-title">{TAB_TITLES[activeTab]}</span>
          <span className="top-sub">{adminSubtitle}</span>
        </div>
        <GlassButton
          size="sm"
          variant="glass"
          icon={<RefreshIcon size={18} className={refreshing ? "spinning-svg" : undefined} />}
          aria-label="刷新当前页"
          onClick={() => void handleRefresh()}
        />
      </header>
      <div className="scroll-edge" aria-hidden="true" />

      <main className="main-content">
        {activeTab === "personas" && (
          <PersonasTab
            data={personasData}
            onReload={loadPersonas}
            onToast={showToast}
          />
        )}

        {activeTab === "dnf" &&
          (dnfData ? (
            <DnfTab
              data={dnfData}
              theme={theme}
              onUpdate={setDnfData}
              onToast={showToast}
            />
          ) : (
            <div className="loading-card">正在加载金价数据...</div>
          ))}

        {activeTab === "monitor" &&
          (vpsData && nonameData ? (
            <MonitorTab
              vpsData={vpsData}
              nonameData={nonameData}
              nonameDays={nonameDays}
              theme={theme}
              onChangeNonameDays={(d) => void handleChangeNonameDays(d)}
            />
          ) : (
            <div className="loading-card">正在采集监控数据...</div>
          ))}

        {activeTab === "billing" &&
          (billingData && remindersData ? (
            <BillingTab
              billingData={billingData}
              remindersData={remindersData}
              theme={theme}
              onRemindersChange={setRemindersData}
              onToast={showToast}
            />
          ) : (
            <div className="loading-card">正在加载账单与提醒...</div>
          ))}
      </main>

      <div className="bottom-nav-wrap">
        <GlassNav
          className="floating-glass-nav"
          aria-label="控制台导航"
          items={navItems}
          activeIndex={TAB_KEYS.indexOf(activeTab)}
          onChange={handleSelectTab}
        />
      </div>

      {toastMsg && (
        <div className="toast-wrap" role="status" aria-live="polite">
          <GlassCard padding="10px 18px" radius="999px" className="toast-card">
            <span className="toast-text">{toastMsg}</span>
          </GlassCard>
        </div>
      )}
    </div>
  );
}
