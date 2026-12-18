import { AlertCircle, Loader2, LogOut, RefreshCw } from 'lucide-react';
import { useState } from 'react';
import { useAuth } from '../context/AuthContext';

export function AuthLoadingScreen({ label = 'Checking your access' }: { label?: string }) {
  return (
    <div className="flex-1 min-h-screen flex flex-col items-center justify-center gap-4 bg-surface-bg" role="status" aria-live="polite">
      <span className="inline-block w-10 h-10 rounded-full border-4 border-primary border-t-transparent animate-spin" aria-hidden="true" />
      <p className="font-body-sm text-body-sm text-secondary">{label}…</p>
    </div>
  );
}

// Signed in, but no role could be verified. No role-specific screen or menu
// is shown until one is: an admin must never land on the packer screen.
export default function AccessCheckScreen() {
  const { currentUser, permissionError, refreshPermissions, logout } = useAuth();
  const [busy, setBusy] = useState<'retry' | 'logout' | null>(null);

  const retry = async () => {
    setBusy('retry');
    try {
      await refreshPermissions();
    } finally {
      setBusy(null);
    }
  };

  const signOut = async () => {
    setBusy('logout');
    try {
      await logout();
    } finally {
      setBusy(null);
    }
  };

  return (
    <main className="min-h-screen flex items-center justify-center bg-surface-bg p-6">
      <section aria-labelledby="access-check-title" className="w-full max-w-md bg-surface-card border border-border-subtle rounded-xl shadow-sm p-8 flex flex-col gap-5">
        <div className="flex items-center gap-3 text-warning">
          <AlertCircle className="w-6 h-6 shrink-0" aria-hidden="true" />
          <h1 id="access-check-title" className="font-headline-2 text-headline-2 text-on-surface">We could not confirm your access</h1>
        </div>
        <p className="font-body text-body text-on-surface-variant">
          {permissionError || 'The server did not confirm your role.'} Nothing is shown until your role is confirmed, so no one sees the wrong screens.
        </p>
        {currentUser?.email && (
          <p className="font-metadata text-metadata text-secondary">Signed in as {currentUser.email}</p>
        )}
        <p className="font-body-sm text-body-sm text-secondary">
          Recorded videos stay on this computer and keep their place in the upload queue. We retry automatically.
        </p>
        <div className="flex flex-col sm:flex-row gap-3">
          <button
            type="button"
            onClick={retry}
            disabled={busy !== null}
            className="flex-1 min-h-11 inline-flex items-center justify-center gap-2 rounded-lg bg-primary text-on-primary font-semibold px-4 py-2.5 transition-transform hover:-translate-y-px active:translate-y-0 disabled:opacity-60"
          >
            {busy === 'retry' ? <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> : <RefreshCw className="w-4 h-4" aria-hidden="true" />}
            Check access again
          </button>
          <button
            type="button"
            onClick={signOut}
            disabled={busy !== null}
            className="flex-1 min-h-11 inline-flex items-center justify-center gap-2 rounded-lg border border-outline-variant text-on-surface font-semibold px-4 py-2.5 transition-transform hover:-translate-y-px active:translate-y-0 disabled:opacity-60"
          >
            <LogOut className="w-4 h-4" aria-hidden="true" />
            Sign out
          </button>
        </div>
        <a href="/docs" className="font-body-sm text-body-sm text-primary underline-offset-4 hover:underline self-start">Read the user guide</a>
      </section>
    </main>
  );
}
