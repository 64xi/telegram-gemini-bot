import React, { useEffect, useRef, useState } from "react";

/* ============================================================================
   120Hz ProMotion Pure-CSS Spring Liquid Glass Kit
   Zero JS requestAnimationFrame physics loops -> runs natively at 120fps on
   iOS WKWebView CoreAnimation using GPU-composited transform/opacity + CSS
   linear() damped spring curves.
   ========================================================================== */

/**
 * Interruptible mount/unmount presence controller so CSS 120Hz critically-damped
 * enter AND exit transitions always run smoothly without abrupt DOM unmounting.
 */
function usePresence(open: boolean, exitMs: number): { mounted: boolean; visible: boolean } {
  const [mounted, setMounted] = useState(open);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    let raf1 = 0;
    let raf2 = 0;
    let timer = 0;

    if (open) {
      setMounted(true);
      raf1 = window.requestAnimationFrame(() => {
        raf2 = window.requestAnimationFrame(() => {
          setVisible(true);
        });
      });
    } else {
      setVisible(false);
      timer = window.setTimeout(() => {
        setMounted(false);
      }, exitMs);
    }

    return () => {
      if (raf1) window.cancelAnimationFrame(raf1);
      if (raf2) window.cancelAnimationFrame(raf2);
      if (timer) window.clearTimeout(timer);
    };
  }, [open, exitMs]);

  return { mounted, visible };
}

interface LiquidButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: "glass" | "filled";
  destructive?: boolean;
  size?: "sm" | "md";
  icon?: React.ReactNode;
}

export function LiquidButton({
  variant = "glass",
  destructive = false,
  size = "md",
  icon,
  children,
  className,
  type = "button",
  ...rest
}: LiquidButtonProps) {
  const isIconOnly = Boolean(icon) && !children;
  const cls = [
    "lq-btn",
    `lq-btn--${variant}`,
    `lq-btn--${size}`,
    destructive ? "lq-btn--destructive" : "",
    isIconOnly ? "lq-btn--circle" : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <button type={type} className={cls} {...rest}>
      {icon && <span className="lq-btn-icon">{icon}</span>}
      {children && <span className="lq-btn-label">{children}</span>}
    </button>
  );
}

interface LiquidSwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  "aria-label": string;
  disabled?: boolean;
}

export function LiquidSwitch({
  checked,
  onChange,
  "aria-label": ariaLabel,
  disabled = false,
}: LiquidSwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      className={`lq-switch${checked ? " is-on" : ""}`}
      onClick={() => !disabled && onChange(!checked)}
    >
      <span className="lq-switch-knob" aria-hidden="true" />
    </button>
  );
}

interface LiquidSegmentedProps {
  options: string[];
  value: number;
  onChange: (index: number) => void;
  size?: "sm" | "md";
  className?: string;
  "aria-label"?: string;
}

export function LiquidSegmented({
  options,
  value,
  onChange,
  size = "md",
  className,
  "aria-label": ariaLabel,
}: LiquidSegmentedProps) {
  const safeIndex = Math.max(0, Math.min(options.length - 1, value));
  return (
    <div
      className={`lq-seg lq-seg--${size}${className ? ` ${className}` : ""}`}
      role="tablist"
      aria-label={ariaLabel}
      style={
        {
          "--seg-count": options.length,
          "--seg-idx": safeIndex,
        } as React.CSSProperties
      }
    >
      <span className="lq-seg-thumb" aria-hidden="true" />
      {options.map((label, idx) => {
        const active = idx === safeIndex;
        return (
          <button
            key={label}
            type="button"
            role="tab"
            aria-selected={active}
            className={`lq-seg-item${active ? " is-active" : ""}`}
            onClick={() => onChange(idx)}
          >
            {label}
          </button>
        );
      })}
    </div>
  );
}

export interface LiquidNavItem {
  label: string;
  icon: React.ReactNode;
  activeIcon?: React.ReactNode;
}

interface LiquidNavProps {
  items: LiquidNavItem[];
  activeIndex: number;
  onChange: (index: number) => void;
  className?: string;
  "aria-label"?: string;
}

export function LiquidNav({
  items,
  activeIndex,
  onChange,
  className,
  "aria-label": ariaLabel,
}: LiquidNavProps) {
  const safeIndex = Math.max(0, Math.min(items.length - 1, activeIndex));
  return (
    <nav
      className={`lq-nav lq-glass${className ? ` ${className}` : ""}`}
      role="tablist"
      aria-label={ariaLabel}
      style={
        {
          "--nav-count": items.length,
          "--nav-idx": safeIndex,
        } as React.CSSProperties
      }
    >
      <div className="lq-nav-track">
        <span className="lq-nav-thumb" aria-hidden="true" />
        {items.map((item, idx) => {
          const active = idx === safeIndex;
          return (
            <button
              key={item.label}
              type="button"
              role="tab"
              aria-selected={active}
              className={`lq-nav-item${active ? " is-active" : ""}`}
              onClick={() => onChange(idx)}
            >
              <span className="lq-nav-icon">
                {active && item.activeIcon ? item.activeIcon : item.icon}
              </span>
              <span className="lq-nav-label">{item.label}</span>
            </button>
          );
        })}
      </div>
    </nav>
  );
}

export interface LiquidMenuItem {
  label: string;
  checked?: boolean;
  destructive?: boolean;
  onSelect: () => void;
}

interface LiquidMenuProps {
  icon: React.ReactNode;
  items: LiquidMenuItem[];
  "aria-label": string;
  width?: number;
}

export function LiquidMenu({
  icon,
  items,
  "aria-label": ariaLabel,
  width = 240,
}: LiquidMenuProps) {
  const [open, setOpen] = useState(false);
  const { mounted, visible } = usePresence(open, 420);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  return (
    <div className={`lq-menu-wrap${open ? " is-open" : ""}`} ref={wrapRef}>
      <LiquidButton
        size="sm"
        variant="glass"
        icon={icon}
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-haspopup="menu"
        onClick={() => setOpen((v) => !v)}
      />
      {mounted && (
        <div
          className={`lq-menu lq-glass${visible ? " is-visible" : ""}`}
          role="menu"
          style={{ width: `min(${width}px, calc(100vw - 44px))` }}
        >
          {items.map((item) => (
            <button
              key={item.label}
              type="button"
              role="menuitemradio"
              aria-checked={Boolean(item.checked)}
              className={`lq-menu-item${item.checked ? " is-checked" : ""}${
                item.destructive ? " is-destructive" : ""
              }`}
              onClick={() => {
                setOpen(false);
                item.onSelect();
              }}
            >
              <span className="lq-menu-label">{item.label}</span>
              <span className="lq-menu-check" aria-hidden="true">
                {item.checked ? "✓" : ""}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

interface LiquidSheetProps {
  open: boolean;
  onClose: () => void;
  "aria-label"?: string;
  children: React.ReactNode;
}

export function LiquidSheet({
  open,
  onClose,
  "aria-label": ariaLabel,
  children,
}: LiquidSheetProps) {
  const { mounted, visible } = usePresence(open, 520);
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const scrimRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{
    active: boolean;
    pointerId: number;
    startY: number;
    lastY: number;
    lastTime: number;
    velocityY: number;
    fromGrabber: boolean;
  } | null>(null);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  const resetDragStyles = () => {
    const sheet = sheetRef.current;
    const scrim = scrimRef.current;
    if (sheet) {
      sheet.classList.remove("is-dragging");
      sheet.style.transform = "";
      sheet.style.opacity = "";
    }
    if (scrim) {
      scrim.classList.remove("is-dragging");
      scrim.style.opacity = "";
    }
  };

  useEffect(() => {
    if (open) {
      resetDragStyles();
    }
  }, [open]);

  const handleDragStart = (e: React.PointerEvent<HTMLDivElement>, fromGrabber: boolean) => {
    const sheet = sheetRef.current;
    if (!sheet) return;
    // 在内容区下拉时，仅当滚动条在顶部才接管手势，避免影响输入框/长文本滚动
    if (!fromGrabber) {
      const target = e.target as HTMLElement | null;
      if (target?.closest("input, textarea, button, select")) return;
      if (sheet.scrollTop > 0) return;
    }
    dragRef.current = {
      active: true,
      pointerId: e.pointerId,
      startY: e.clientY,
      lastY: e.clientY,
      lastTime: performance.now(),
      velocityY: 0,
      fromGrabber,
    };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
  };

  const handleDragMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    const sheet = sheetRef.current;
    const scrim = scrimRef.current;
    if (!drag || !drag.active || drag.pointerId !== e.pointerId || !sheet) return;

    const dy = e.clientY - drag.startY;
    const now = performance.now();
    const dt = Math.max(1, now - drag.lastTime);
    drag.velocityY = (e.clientY - drag.lastY) / dt;
    drag.lastY = e.clientY;
    drag.lastTime = now;

    // 向下拖动 1:1 跟手，向上拖动给 iOS 橡皮筋阻尼
    const offset = dy >= 0 ? dy : dy * 0.16;
    sheet.classList.add("is-dragging");
    sheet.style.transform = `translate3d(0, ${offset}px, 0)`;
    if (scrim && dy >= 0) {
      scrim.classList.add("is-dragging");
      scrim.style.opacity = String(Math.max(0.08, 1 - dy / 340));
    }
  };

  const handleDragEnd = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || !drag.active || drag.pointerId !== e.pointerId) return;
    dragRef.current = null;

    const dy = e.clientY - drag.startY;
    const shouldClose =
      dy > 88 ||
      (dy > 24 && drag.velocityY > 0.42) ||
      (drag.fromGrabber && Math.abs(dy) < 6);

    if (shouldClose) {
      const sheet = sheetRef.current;
      const scrim = scrimRef.current;
      if (sheet) {
        sheet.classList.remove("is-dragging");
        sheet.style.transform = `translate3d(0, ${Math.max(dy + 96, 140)}px, 0) scale(0.96)`;
        sheet.style.opacity = "0";
      }
      if (scrim) {
        scrim.classList.remove("is-dragging");
        scrim.style.opacity = "0";
      }
      onClose();
    } else {
      resetDragStyles();
    }
  };

  if (!mounted) return null;

  return (
    <div
      className={`lq-sheet-overlay${visible ? " is-visible" : ""}`}
      role="dialog"
      aria-modal="true"
      aria-label={ariaLabel}
    >
      <div ref={scrimRef} className="lq-sheet-scrim" onClick={onClose} />
      <div
        ref={sheetRef}
        className="lq-sheet lq-glass"
        onPointerDown={(e) => handleDragStart(e, false)}
        onPointerMove={handleDragMove}
        onPointerUp={handleDragEnd}
        onPointerCancel={handleDragEnd}
      >
        <div
          className="lq-sheet-handle"
          role="button"
          tabIndex={0}
          aria-label="下拉或点击关闭抽屉"
          onPointerDown={(e) => {
            e.stopPropagation();
            handleDragStart(e, true);
          }}
          onPointerMove={handleDragMove}
          onPointerUp={handleDragEnd}
          onPointerCancel={handleDragEnd}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              onClose();
            }
          }}
        >
          <div className="lq-sheet-grabber" aria-hidden="true" />
        </div>
        <div className="lq-sheet-body">{children}</div>
      </div>
    </div>
  );
}

interface LiquidToastProps {
  message: string | null;
}

export function LiquidToast({ message }: LiquidToastProps) {
  const [cachedText, setCachedText] = useState("");
  const open = Boolean(message);
  const { mounted, visible } = usePresence(open, 420);

  useEffect(() => {
    if (message) setCachedText(message);
  }, [message]);

  if (!mounted || !cachedText) return null;

  return (
    <div className="toast-wrap" role="status" aria-live="polite">
      <div className={`toast-pill${visible ? " is-visible" : ""}`}>
        <span className="toast-text">{cachedText}</span>
      </div>
    </div>
  );
}

interface LiquidInputProps extends React.InputHTMLAttributes<HTMLInputElement> {
  label?: string;
  onClear?: () => void;
}

export function LiquidInput({ label, value, onClear, className, ...rest }: LiquidInputProps) {
  const showClear = Boolean(onClear) && typeof value === "string" && value.length > 0;
  return (
    <label className="field-label">
      {label && <span>{label}</span>}
      <div className="lq-input-wrap">
        <input
          className={`lq-input${className ? ` ${className}` : ""}`}
          value={value}
          {...rest}
        />
        {showClear && (
          <button
            type="button"
            className="lq-input-clear"
            aria-label="清空"
            onClick={onClear}
          >
            ✕
          </button>
        )}
      </div>
    </label>
  );
}
