// Shared UI primitives: one visual language for every page.
// Pages must compose these instead of inventing their own cards/badges.
// Theme tokens come from tailwind.config.js (surface-*, on-*, primary…).
import React, { useCallback, useEffect, useId, useRef, useState } from 'react';

export function PageHeader({ title, description, actions }: { title: string; description?: string; actions?: React.ReactNode }) {
  return (
    <header className="bg-surface-container-lowest flex flex-col sm:flex-row sm:justify-between sm:items-center gap-3 px-gutter py-3 min-h-[64px] border-b border-border-subtle shrink-0">
      <div className="min-w-0">
        <h2 className="font-headline-1 text-headline-1 font-bold text-on-background">{title}</h2>
        {description && <p className="font-body-sm text-body-sm text-secondary">{description}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2 sm:justify-end">{actions}</div>}
    </header>
  );
}

export function Card({ children, className = '' }: { children: React.ReactNode; className?: string }) {
  return (
    <div className={`bg-surface-card rounded-lg border border-border-subtle shadow-sm overflow-hidden ${className}`}>
      {children}
    </div>
  );
}

export function CardHeader({ icon, title, description, action }: { icon: string; title: string; description?: string; action?: React.ReactNode }) {
  return (
    <div className="p-5 border-b border-border-subtle bg-surface-container-lowest flex items-center justify-between gap-3">
      <div className="flex items-center gap-3 min-w-0">
        <div className="w-10 h-10 rounded-full bg-primary/10 flex items-center justify-center text-primary shrink-0">
          <span className="material-symbols-outlined">{icon}</span>
        </div>
        <div className="min-w-0">
          <h3 className="font-headline-2 text-headline-2 text-on-surface">{title}</h3>
          {description && <p className="font-body-sm text-body-sm text-secondary">{description}</p>}
        </div>
      </div>
      {action}
    </div>
  );
}

const STATUS_TONE: Record<string, string> = {
  ok: 'bg-success/10 text-success border-success/20',
  uploaded: 'bg-success/10 text-success border-success/20',
  completed: 'bg-success/10 text-success border-success/20',
  resolved: 'bg-success/10 text-success border-success/20',
  active: 'bg-success/10 text-success border-success/20',
  warn: 'bg-warning/10 text-warning border-warning/20',
  pending: 'bg-warning/10 text-warning border-warning/20',
  uploading: 'bg-warning/10 text-warning border-warning/20',
  fail: 'bg-critical/10 text-critical border-critical/20',
  failed: 'bg-critical/10 text-critical border-critical/20',
  disputed: 'bg-critical/10 text-critical border-critical/20',
  info: 'bg-primary/10 text-primary border-primary/20',
};

function formatStatusLabel(status: string): string {
  const s = (status || 'pending').trim().toLowerCase();
  if (s === 'ok') return 'OK';
  if (s === 'awb') return 'AWB';
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export function StatusBadge({ status, pulse = false }: { status: string; pulse?: boolean }) {
  const key = (status || 'pending').toLowerCase();
  return (
    <span className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md text-xs font-medium border ${STATUS_TONE[key] || STATUS_TONE.info}`}>
      {pulse && <span className="w-1.5 h-1.5 rounded-full bg-current"></span>}
      {formatStatusLabel(status)}
    </span>
  );
}

export function StatCard({ title, value, sub, icon, color = 'text-primary' }: { title: string; value: React.ReactNode; sub?: string; icon: string; color?: string }) {
  return (
    <div className="bg-surface-card border border-border-subtle rounded-xl p-5 shadow-xs hover:border-border-heavy transition-colors group flex items-center justify-between">
      <div className="min-w-0">
        <p className="text-xs font-medium text-secondary mb-1">{title}</p>
        <p className={`text-2xl font-bold tracking-tight ${color}`}>{value}</p>
        {sub && <p className="font-body-sm text-body-sm text-secondary mt-1">{sub}</p>}
      </div>
      <div className={`w-11 h-11 rounded-lg flex items-center justify-center bg-surface-container shrink-0 ${color}`}>
        <span className="material-symbols-outlined text-xl">{icon}</span>
      </div>
    </div>
  );
}

export function EmptyState({ icon = 'inbox', title, hint, action }: { icon?: string; title: string; hint?: string; action?: React.ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center text-center p-8 sm:p-12 gap-2 max-w-md mx-auto">
      <div className="w-12 h-12 rounded-xl bg-surface-container flex items-center justify-center text-secondary mb-1">
        <span className="material-symbols-outlined text-2xl">{icon}</span>
      </div>
      <p className="font-headline-2 text-base font-semibold text-on-surface">{title}</p>
      {hint && <p className="font-body-sm text-body-sm text-secondary leading-relaxed">{hint}</p>}
      {action && <div className="mt-3">{action}</div>}
    </div>
  );
}

// SafeImage: the only <img> wrapper we ship.
//
// Why this exists: every previous <img> in this codebase used
// `onError={(e) => { (e.target as HTMLImageElement).style.display = 'none'; }}`.
// That worked but it (1) hides the image with an inline style, leaking layout
// size, (2) mutates the DOM directly, (3) makes the fallback icon shrink to
// zero, (4) keeps firing onError on every render until the parent re-renders.
//
// This wrapper tracks state, shows a real fallback icon, and resets cleanly if
// the src ever changes (e.g. switching SKUs in the packing grid). The fallback
// is rendered as a real positioned element so callers can use `absolute`,
// `object-cover`, etc. without leaking layout.
export function SafeImage({
  src,
  alt,
  className = '',
  fallbackIcon = 'image_not_supported',
  loading = 'lazy',
  decoding = 'async',
  draggable = false,
}: {
  src?: string | null;
  alt: string;
  className?: string;
  fallbackIcon?: string;
  loading?: 'eager' | 'lazy';
  decoding?: 'async' | 'sync' | 'auto';
  draggable?: boolean;
}) {
  const [failed, setFailed] = useState(false);

  // Reset failure flag whenever the src changes — switching SKUs in the
  // packing grid would otherwise leave a previously-broken src flagged.
  useEffect(() => {
    setFailed(false);
  }, [src]);

  if (!src || failed) {
    return (
      <span
        role="img"
        aria-label={alt}
        className={`flex items-center justify-center bg-surface-container text-on-surface-variant/60 ${className}`}
      >
        <span className="material-symbols-outlined" aria-hidden="true">{fallbackIcon}</span>
      </span>
    );
  }

  return (
    <img
      src={src}
      alt={alt}
      loading={loading}
      decoding={decoding}
      draggable={draggable}
      className={className}
      onError={() => setFailed(true)}
    />
  );
}

// Shared dialog behavior for every modal/drawer in the app: Escape closes,
// Tab is trapped inside the panel, the first control is focused on open,
// focus returns to the triggering element on close, and the page behind
// the backdrop cannot scroll. Wire-up per modal: ref={panelRef}
// tabIndex={-1} on the panel plus a backdrop self-click handler. Modeled
// on the hand-rolled trap in ScanMatchAlert.
const DIALOG_FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function useDialogBehavior(open: boolean, onClose: () => void) {
  const panelRef = useRef<any>(null);
  const restoreRef = useRef<HTMLElement | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    restoreRef.current = document.activeElement as HTMLElement | null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const panel = panelRef.current as HTMLElement | null;
    const focusables = panel
      ? Array.from(panel.querySelectorAll<HTMLElement>(DIALOG_FOCUSABLE))
      : [];
    (focusables[0] ?? panel)?.focus();

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeRef.current();
        return;
      }
      if (e.key !== 'Tab' || !panel) return;
      const items = Array.from(panel.querySelectorAll<HTMLElement>(DIALOG_FOCUSABLE));
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);

    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = prevOverflow;
      restoreRef.current?.focus?.();
    };
  }, [open]);

  return panelRef;
}

// Backdrop click-to-close that ignores clicks originating inside the panel.
export function backdropClose(onClose: () => void) {
  return (e: React.MouseEvent) => {
    if (e.target === e.currentTarget) onClose();
  };
}

// In-app replacement for window.confirm/alert: labelled alertdialog,
// Cancel first in the tab order (so it receives initial focus), Esc and
// backdrop cancel, focus returns to the trigger on close.
export function ConfirmDialog({
  open,
  title,
  message,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  destructive = false,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  title: string;
  message: React.ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const panelRef = useDialogBehavior(open, onCancel);
  const titleId = useId();
  const messageId = useId();
  const handleConfirm = useCallback(() => {
    onConfirm();
  }, [onConfirm]);

  if (!open) return null;
  return (
    <div
      className="fixed inset-0 z-[90] flex items-center justify-center p-4 bg-black/60 overflow-y-auto"
      onMouseDown={backdropClose(onCancel)}
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={messageId}
        className="w-full max-w-md rounded-2xl bg-surface-card border border-border-subtle shadow-2xl p-5 my-auto"
      >
        <h3 id={titleId} className="font-headline-2 text-headline-2 text-on-surface">{title}</h3>
        <div id={messageId} className="font-body-sm text-body-sm text-on-surface-variant mt-2">{message}</div>
        <div className="flex flex-wrap justify-end gap-2 mt-5">
          <button
            type="button"
            onClick={onCancel}
            className="min-h-11 px-4 rounded-lg border border-border-subtle text-on-surface font-semibold text-sm hover:bg-surface-container-low cursor-pointer"
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            onClick={handleConfirm}
            className={`min-h-11 px-4 rounded-lg font-semibold text-sm cursor-pointer ${
              destructive ? 'bg-critical text-white' : 'bg-primary text-white'
            }`}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
