/**
 * The OS notification centre: one store of toast notifications per browser tab, framework-free. Any code raises one
 * with `notify.success(...)` (or info, warning, error); a <Toaster /> from `@asafarim/notify/react` shows them.
 *
 * The API follows @asafarim/toast (`success/info/warning/error(message, options)`, `dismiss`, `clear`, dedupe keys,
 * a visible limit with a FIFO queue), so code written for it reads the same. Errors and warnings stay until closed;
 * the rest close after a few seconds, a pause on hover or focus holding them.
 *
 * Server actions can't call the store: they redirect with `?done=<code>` or `?error=<code>`, and the app turns that
 * into a toast with <FlashToast /> (see flashFromParams below for the plain mapping).
 */

export type NotifyVariant = "success" | "info" | "warning" | "error";

export interface NotifyOptions {
  /** A second, quieter line under the message. */
  description?: string;
  /** Milliseconds before it closes by itself. Default: 5000 (success, info), never (warning, error). 0 = never. */
  durationMs?: number;
  /** Replaces a notification with the same key instead of stacking a second one. */
  dedupeKey?: string;
  /** Your own id (else one is made). */
  id?: string;
}

export interface Notification {
  id: string;
  variant: NotifyVariant;
  message: string;
  description?: string;
  /** 0 = stays until closed. */
  durationMs: number;
  dedupeKey?: string;
  createdAt: number;
}

export type Listener = (visible: readonly Notification[]) => void;

export const DEFAULT_DURATION_MS = 5000;
export const DEFAULT_MAX_VISIBLE = 4;
const MAX_MESSAGE = 300;
const MAX_DESCRIPTION = 600;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export interface NotifyStore {
  show(variant: NotifyVariant, message: string, options?: NotifyOptions): string;
  success(message: string, options?: NotifyOptions): string;
  info(message: string, options?: NotifyOptions): string;
  warning(message: string, options?: NotifyOptions): string;
  error(message: string, options?: NotifyOptions): string;
  dismiss(id: string): void;
  clear(): void;
  /** Called with the visible notifications now and on every change; returns the unsubscribe. */
  subscribe(listener: Listener): () => void;
  visible(): readonly Notification[];
  setMaxVisible(n: number): void;
}

/**
 * A store of its own (tests, or an app that wants two). Timers are the caller's: the store never closes anything by
 * itself, the Toaster does (so a hover can pause it), which keeps this module free of timers and easy to test.
 */
export function createNotifyStore(opts: { maxVisible?: number; now?: () => number } = {}): NotifyStore {
  let maxVisible = Math.max(1, opts.maxVisible ?? DEFAULT_MAX_VISIBLE);
  const now = opts.now ?? Date.now;
  let shown: Notification[] = [];
  let queue: Notification[] = [];
  let seq = 0;
  const listeners = new Set<Listener>();
  const emit = () => {
    for (const l of listeners) l(shown);
  };
  const fill = () => {
    while (shown.length < maxVisible && queue.length) shown = [...shown, queue.shift()!];
  };

  const show = (variant: NotifyVariant, message: string, options: NotifyOptions = {}) => {
    const n: Notification = {
      id: options.id ?? `n${++seq}-${now().toString(36)}`,
      variant,
      message: clip(String(message), MAX_MESSAGE),
      description: options.description ? clip(String(options.description), MAX_DESCRIPTION) : undefined,
      durationMs: Math.max(
        0,
        options.durationMs ?? (variant === "error" || variant === "warning" ? 0 : DEFAULT_DURATION_MS),
      ),
      dedupeKey: options.dedupeKey,
      createdAt: now(),
    };
    if (n.dedupeKey) {
      const at = shown.findIndex((s) => s.dedupeKey === n.dedupeKey);
      if (at >= 0) {
        // Same place, fresh content and id (so a Toaster restarts its timer).
        shown = shown.map((s, i) => (i === at ? n : s));
        emit();
        return n.id;
      }
      const queued = queue.findIndex((q) => q.dedupeKey === n.dedupeKey);
      if (queued >= 0) {
        // Still waiting: keep its place in the queue.
        queue = queue.map((q, i) => (i === queued ? n : q));
        emit();
        return n.id;
      }
    }
    if (shown.length < maxVisible) shown = [...shown, n];
    else queue = [...queue, n];
    emit();
    return n.id;
  };

  return {
    show,
    success: (m, o) => show("success", m, o),
    info: (m, o) => show("info", m, o),
    warning: (m, o) => show("warning", m, o),
    error: (m, o) => show("error", m, o),
    dismiss(id) {
      const before = shown.length + queue.length;
      shown = shown.filter((s) => s.id !== id);
      queue = queue.filter((q) => q.id !== id);
      if (shown.length + queue.length === before) return;
      fill();
      emit();
    },
    clear() {
      shown = [];
      queue = [];
      emit();
    },
    subscribe(listener) {
      listeners.add(listener);
      listener(shown);
      return () => {
        listeners.delete(listener);
      };
    },
    visible: () => shown,
    setMaxVisible(n) {
      maxVisible = Math.max(1, Math.floor(n));
      if (shown.length > maxVisible) {
        // The overflow waits again, ahead of what was already queued.
        queue = [...shown.slice(maxVisible), ...queue];
        shown = shown.slice(0, maxVisible);
      }
      fill();
      emit();
    },
  };
}

/** The tab's notification centre: what `notify.success(...)` and <Toaster /> share. */
export const notify: NotifyStore = createNotifyStore();

/**
 * A server action's outcome, read from the page's query: `?done=<code>` is a success, `?error=<code>` an error. Each
 * code is looked up in the app's own messages; an unknown code shows nothing (the query is the visitor's to edit,
 * so its text is never shown as is).
 */
export function flashFromParams(
  params: { done?: string | null; error?: string | null },
  messages: { done: Record<string, string>; error: Record<string, string> },
): { variant: NotifyVariant; message: string; key: string }[] {
  const out: { variant: NotifyVariant; message: string; key: string }[] = [];
  const own = (table: Record<string, string>, code: string) =>
    Object.prototype.hasOwnProperty.call(table, code) ? table[code] : undefined;
  if (params.error) {
    const m = own(messages.error, params.error);
    if (m) out.push({ variant: "error", message: m, key: `error:${params.error}` });
  }
  if (params.done) {
    const m = own(messages.done, params.done);
    if (m) out.push({ variant: "success", message: m, key: `done:${params.done}` });
  }
  return out;
}
