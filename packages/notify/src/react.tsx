"use client";
/**
 * The notification centre for React apps. Put <Toaster /> once in the root layout (and load
 * `@asafarim/notify/notify.css`); then raise a toast from any client code with `notify.success("Saved.")`, or from a
 * server action's redirect with <FlashToast /> on the page it lands on.
 *
 * Layout after @asafarim/toast: a card with an accent edge and a soft tint of the variant's colour, an icon, the
 * message in bold with an optional description below, and a close button. Top right on wide screens, full width at
 * the bottom of a phone. Success and info close after a few seconds (paused while hovered or focused); warnings and
 * errors stay until closed. Screen readers hear them through a polite (or, for errors, assertive) live region.
 */
import { useEffect, useRef, useState } from "react";
import { notify, type Notification, type NotifyStore, type NotifyVariant } from "./index.ts";

export { notify } from "./index.ts";
export type { Notification, NotifyOptions, NotifyVariant } from "./index.ts";

/** The store, for components that prefer a hook. */
export function useNotify(): NotifyStore {
  return notify;
}

const LABEL: Record<NotifyVariant, string> = {
  success: "Done",
  info: "Note",
  warning: "Warning",
  error: "Error",
};

function Icon({ variant }: { variant: NotifyVariant }) {
  const common = {
    width: 20,
    height: 20,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 2,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true,
    className: "asafarim-notify__icon",
  };
  switch (variant) {
    case "success":
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="9" />
          <path d="M8 12.5l2.6 2.5L16 9.5" />
        </svg>
      );
    case "info":
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="9" />
          <path d="M12 11v5M12 8h.01" />
        </svg>
      );
    case "warning":
      return (
        <svg {...common}>
          <path d="M12 3.5L2.5 20h19z" />
          <path d="M12 10v4M12 17h.01" />
        </svg>
      );
    default:
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="9" />
          <path d="M9 9l6 6M15 9l-6 6" />
        </svg>
      );
  }
}

function Toast({ n, store }: { n: Notification; store: NotifyStore }) {
  const [paused, setPaused] = useState(false);
  const left = useRef(n.durationMs);
  const startedAt = useRef(0);

  useEffect(() => {
    if (!n.durationMs || paused) return;
    startedAt.current = Date.now();
    const t = setTimeout(() => store.dismiss(n.id), left.current);
    return () => {
      clearTimeout(t);
      left.current = Math.max(800, left.current - (Date.now() - startedAt.current));
    };
  }, [n.id, n.durationMs, paused, store]);

  const urgent = n.variant === "error" || n.variant === "warning";
  return (
    <li
      className={`asafarim-notify__toast asafarim-notify__toast--${n.variant}`}
      role={urgent ? "alert" : "status"}
      data-testid="notify-toast"
      data-variant={n.variant}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
    >
      <Icon variant={n.variant} />
      <div className="asafarim-notify__body">
        <p className="asafarim-notify__message">
          <span className="asafarim-notify__sr">{LABEL[n.variant]}: </span>
          {n.message}
        </p>
        {n.description ? <p className="asafarim-notify__description">{n.description}</p> : null}
      </div>
      <button
        type="button"
        className="asafarim-notify__close"
        aria-label="Close notification"
        onClick={() => store.dismiss(n.id)}
      >
        <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
          <path d="M6 6l12 12M18 6L6 18" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
        </svg>
      </button>
      {n.durationMs ? (
        <span
          className="asafarim-notify__timer"
          style={{ animationDuration: `${n.durationMs}ms`, animationPlayState: paused ? "paused" : "running" }}
          aria-hidden="true"
        />
      ) : null}
    </li>
  );
}

/**
 * Shows the tab's notifications. Once per page tree, in the root layout. Escape closes the newest one while focus is
 * inside the stack.
 */
export function Toaster({
  store = notify,
  maxVisible,
  label = "Notifications",
}: {
  store?: NotifyStore;
  maxVisible?: number;
  label?: string;
}) {
  const [items, setItems] = useState<readonly Notification[]>([]);
  useEffect(() => {
    if (maxVisible) store.setMaxVisible(maxVisible);
    return store.subscribe((v) => setItems(v));
  }, [store, maxVisible]);

  const assertive = items.some((n) => n.variant === "error");
  return (
    <section className="asafarim-notify" aria-label={label} data-testid="notify">
      <ol
        className="asafarim-notify__stack"
        aria-live={assertive ? "assertive" : "polite"}
        onKeyDown={(e) => {
          if (e.key === "Escape" && items.length) store.dismiss(items[items.length - 1]!.id);
        }}
      >
        {items.map((n) => (
          <Toast key={n.id} n={n} store={store} />
        ))}
      </ol>
    </section>
  );
}

/**
 * Turns a server action's outcome into a toast on the page it redirected to. Render it with the message the app
 * resolved from `?done=` / `?error=` (never the raw query text); it shows once, then takes those parameters out of
 * the address bar so a reload or a shared link doesn't repeat it. The hash (#settings) is kept.
 */
export function FlashToast({
  variant,
  message,
  description,
  params = ["done", "error"],
  store = notify,
}: {
  variant: NotifyVariant;
  message: string;
  description?: string;
  params?: string[];
  store?: NotifyStore;
}) {
  const key = `${variant}:${message}`;
  useEffect(() => {
    store.show(variant, message, { description, dedupeKey: key });
    try {
      const url = new URL(window.location.href);
      let changed = false;
      for (const p of params) {
        if (url.searchParams.has(p)) {
          url.searchParams.delete(p);
          changed = true;
        }
      }
      if (changed) window.history.replaceState(window.history.state, "", url.toString());
    } catch {
      // An address we can't rewrite is only cosmetic.
    }
    // Once per outcome: a new redirect with another code renders it again with another key.
  }, [key]);
  return null;
}
