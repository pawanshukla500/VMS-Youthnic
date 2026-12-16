import { useEffect, useRef } from 'react';
import { useAuth } from '../context/AuthContext';
import { getApiBaseUrl } from '../utils/apiBase';
import { acquireUploadWorker, releaseUploadWorker } from '../utils/uploadWorkerHost';
import { getOrCreateUploadDeviceId } from '../utils/uploadDevice';
import { reconcileDesktopMirror } from '../utils/desktopMirror';
import { autoResumeFailedRecordings, getPendingRecordings } from '../utils/videoQueue';
import { filterOwnedUploadRecords } from '../utils/uploadOwnership';

// App-wide owner of the Firebase upload worker: ANY signed-in user on ANY
// page automatically restores mirrored files, force-resumes stuck/failed
// shipments in FIFO order on boot/login/reconnect, and keeps retrying.
export default function UploadWorkerManager() {
  const { currentUser, organizationId } = useAuth();
  const workerRef = useRef<Worker | null>(null);
  const orgIdRef = useRef(organizationId || '');
  const authRefreshInFlightRef = useRef(false);

  useEffect(() => {
    orgIdRef.current = organizationId || '';
  }, [organizationId]);

  useEffect(() => {
    if (!currentUser) return;
    let cancelled = false;
    let worker: Worker;
    const userEmail = currentUser.email || '';

    const sendFreshIdentity = async (
      type: 'UPDATE_AUTH' | 'PROCESS_QUEUE',
      forceRefreshToken = true,
      forceResume = false,
    ) => {
      try {
        const token = await currentUser.getIdToken(forceRefreshToken);
        if (cancelled) return;
        worker.postMessage({
          type,
          payload: {
            token,
            orgId: orgIdRef.current,
            userEmail,
            ...(type === 'PROCESS_QUEUE' ? { forceResume } : {}),
          },
        });
      } catch {
        // The queue remains local; the next auth refresh/reconnect retries.
      }
    };

    const forceResumeAndKick = async () => {
      try {
        await reconcileDesktopMirror().catch(() => undefined);
        if (cancelled) return;
        await autoResumeFailedRecordings(userEmail, orgIdRef.current, { force: true });
      } catch {
        // Worker still drains any pending rows.
      }
      if (!cancelled && workerRef.current) {
        await sendFreshIdentity('PROCESS_QUEUE', false, true);
      }
    };

    const onWorkerMessage = (e: MessageEvent) => {
      const type = (e as MessageEvent & { data?: { type?: string } }).data?.type;
      if (type === 'AUTH_REQUIRED' && !authRefreshInFlightRef.current) {
        authRefreshInFlightRef.current = true;
        void sendFreshIdentity('UPDATE_AUTH', true, false)
          .then(() => autoResumeFailedRecordings(userEmail, orgIdRef.current, { force: true }).catch(() => 0))
          .then(() => sendFreshIdentity('PROCESS_QUEUE', false, true))
          .finally(() => {
            authRefreshInFlightRef.current = false;
          });
      }
    };
    worker = acquireUploadWorker(onWorkerMessage);
    workerRef.current = worker;

    // Initialize the worker first with a fresh token, restore desktop mirror,
    // then force-resume any stuck/failed shipments so oldest uploads go FIFO immediately.
    void (async () => {
      await reconcileDesktopMirror().catch(() => undefined);
      if (cancelled) return;
      await autoResumeFailedRecordings(userEmail, orgIdRef.current, { force: true }).catch(() => 0);
      if (cancelled) return;
      try {
        const token = await currentUser.getIdToken();
        if (cancelled) return;
        worker.postMessage({
          type: 'INIT',
          payload: {
            apiUrl: getApiBaseUrl(),
            orgId: orgIdRef.current,
            token,
            deviceId: getOrCreateUploadDeviceId(),
            userEmail,
          },
        });
      } catch {
        if (cancelled) return;
        worker.postMessage({
          type: 'INIT',
          payload: {
            apiUrl: getApiBaseUrl(),
            orgId: orgIdRef.current,
            deviceId: getOrCreateUploadDeviceId(),
            userEmail,
          },
        });
      }
    })();

    const refreshInterval = window.setInterval(() => {
      void sendFreshIdentity('UPDATE_AUTH', true);
    }, 10 * 60 * 1000);

    // Periodic check while active: promotes failed recordings whose backoff elapsed
    // and kicks the queue automatically with a fresh token whenever local recordings exist.
    const autoRetryInterval = window.setInterval(() => {
      void (async () => {
        const resumed = await autoResumeFailedRecordings(userEmail, orgIdRef.current).catch(() => 0);
        if (cancelled || !workerRef.current) return;
        if (resumed > 0) {
          await sendFreshIdentity('PROCESS_QUEUE', false);
          return;
        }
        const pending = await getPendingRecordings().catch(() => []);
        const owned = filterOwnedUploadRecords(pending, { email: userEmail, organizationId: orgIdRef.current });
        if (!cancelled && workerRef.current && owned.length > 0 && navigator.onLine) {
          await sendFreshIdentity('PROCESS_QUEUE', false);
        }
      })();
    }, 30 * 1000);

    const kickQueue = () => { void forceResumeAndKick(); };
    const onVisibility = () => {
      if (!document.hidden) void forceResumeAndKick();
    };
    window.addEventListener('online', kickQueue);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelled = true;
      window.clearInterval(refreshInterval);
      window.clearInterval(autoRetryInterval);
      window.removeEventListener('online', kickQueue);
      document.removeEventListener('visibilitychange', onVisibility);
      // Clear the long-lived worker identity before releasing it. In-flight
      // resumable tasks are cancelled, and no old-org token survives sign-out.
      worker.postMessage({ type: 'RESET_IDENTITY' });
      releaseUploadWorker(onWorkerMessage);
      if (workerRef.current === worker) workerRef.current = null;
    };
  }, [currentUser]);

  // Push the resolved organization on every auth/org transition, force-resuming
  // stuck shipments so any queued videos begin draining FIFO right after sign-in.
  useEffect(() => {
    if (!currentUser || !workerRef.current) return;
    let cancelled = false;
    const worker = workerRef.current;
    const userEmail = currentUser.email || '';
    const orgId = organizationId || '';

    void (async () => {
      await autoResumeFailedRecordings(userEmail, orgId, { force: true }).catch((err) => {
        console.warn('Auto-resuming failed recordings on org transition skipped:', err);
      });
      if (cancelled) return;
      try {
        const token = await currentUser.getIdToken(true);
        if (cancelled) return;
        worker.postMessage({ type: 'UPDATE_ORG', payload: { orgId, token, userEmail } });
      } catch {
        if (cancelled) return;
        worker.postMessage({ type: 'UPDATE_ORG', payload: { orgId, userEmail } });
      }
    })();
    return () => { cancelled = true; };
  }, [currentUser, organizationId]);

  return null;
}
