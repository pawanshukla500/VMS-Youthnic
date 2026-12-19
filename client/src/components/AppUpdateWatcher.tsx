import { useEffect } from 'react';
import toast from 'react-hot-toast';
import { entryScriptFromDocument, entryScriptFromHtml, isNewBuild, isReloadBlocked } from '../utils/appUpdate';

const CHECK_INTERVAL_MS = 5 * 60 * 1000;
const SAFE_RELOAD_POLL_MS = 15 * 1000;

export default function AppUpdateWatcher() {
  useEffect(() => {
    if (!/^https?:$/.test(window.location.protocol)) return;
    const current = entryScriptFromDocument(document);
    if (!current) return; // Vite dev server: no hashed entry script.
    let updateFound = false;
    let reloadTimer: number | null = null;

    const reloadWhenSafe = () => {
      if (isReloadBlocked()) return;
      if (reloadTimer !== null) window.clearInterval(reloadTimer);
      toast('Updating PVMS to the latest version…', { duration: 3000 });
      window.setTimeout(() => window.location.reload(), 1500);
    };

    const check = async () => {
      if (updateFound || !navigator.onLine) return;
      try {
        const response = await fetch(`/?build-check=${Date.now()}`, { cache: 'no-store', credentials: 'omit' });
        if (!response.ok) return;
        if (!isNewBuild(current, entryScriptFromHtml(await response.text()))) return;
        updateFound = true;
        reloadWhenSafe();
        reloadTimer = window.setInterval(reloadWhenSafe, SAFE_RELOAD_POLL_MS);
      } catch {
        // Offline or server restarting: the next check retries.
      }
    };

    const interval = window.setInterval(() => { void check(); }, CHECK_INTERVAL_MS);
    const onVisible = () => { if (!document.hidden) void check(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onVisible);
    void check();
    return () => {
      window.clearInterval(interval);
      if (reloadTimer !== null) window.clearInterval(reloadTimer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onVisible);
    };
  }, []);
  return null;
}
