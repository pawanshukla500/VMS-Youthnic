import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { User, onAuthStateChanged, signOut } from 'firebase/auth';
import { doc, getDoc } from 'firebase/firestore';
import { auth, db } from '../utils/firebase';
import { getApiBaseUrl } from '../utils/apiBase';
import { serverClockNeedsSync, syncServerClock } from '../utils/serverClock';
import { authFetch } from '../utils/authFetch';
import { clearAllCaches, installCacheMessageBridge, PvmsCacheMessage } from '../utils/clearAllCaches';
import { AssignedStation, resolveStationCode } from '../utils/station';
import {
  clearVerifiedProfile,
  MeLookupResult,
  parseMeStation,
  PermissionStatus,
  readVerifiedProfile,
  resolvePermissionOutcome,
  resolveUploadOrganization,
  VerifiedProfile,
  writeVerifiedProfile,
} from '../utils/authState';
import { DEFAULT_SECONDS_PER_ITEM, normalizeSecondsPerItem } from '../utils/recordingDuration';

interface AuthContextType {
  currentUser: User | null;
  // Resolved station CODE for display + watermark + metadata (server
  // assignment wins, legacy Firestore users-doc value is the fallback).
  stationId: string | null;
  // Full server-assigned station (id/code/name) when the admin linked one.
  station: AssignedStation | null;
  // Org role (ADMIN/MANAGER/PACKER). Null until verified for this sign-in.
  role: string | null;
  // Org UUID from /api/me. Used by the upload worker for the Storage path.
  organizationId: string | null;
  // Upload-only continuity for this sign-in. API attempt registration still
  // verifies current membership; this never grants route/role access.
  uploadOrganizationId: string | null;
  // See PermissionStatus in utils/authState.ts.
  permissionStatus: PermissionStatus;
  permissionError: string | null;
  // True only while Firebase restores the session or the first role lookup
  // of a sign-in is running.
  loading: boolean;
  // Signed in, but the role shown is not freshly verified (stale) or no role
  // could be verified at all (error). Call refreshPermissions to retry.
  authLimited: boolean;
  // Admin-configured recording allowance per physical item (seconds).
  recordingSecondsPerItem: number;
  refreshPermissions: () => Promise<void>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType>({
  currentUser: null,
  stationId: null,
  station: null,
  role: null,
  organizationId: null,
  uploadOrganizationId: null,
  permissionStatus: 'checking',
  permissionError: null,
  loading: true,
  authLimited: false,
  recordingSecondsPerItem: DEFAULT_SECONDS_PER_ITEM,
  refreshPermissions: async () => {},
  logout: async () => {},
});

export function useAuth() {
  return useContext(AuthContext);
}

// Boot-network guard: any auth-adjacent fetch that never settles (stalled
// Firestore / token refresh / role lookup) resolves null after the timeout
// instead of hanging the boot spinner forever. Rejections pass through to
// the caller's catch.
export const AUTH_BOOT_TIMEOUT_MS = 10000;

// While no verified role is available, try again on this schedule instead of
// waiting for the 5-minute refresh, so a transient blip heals itself.
export const PERMISSION_RETRY_DELAYS_MS = [2000, 5000, 15000, 30000, 60000];

export function withBootTimeout<T>(work: Promise<T>, label: string): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      console.warn(`Auth boot timed out: ${label} — continuing with safe defaults.`);
      resolve(null);
    }, AUTH_BOOT_TIMEOUT_MS);
  });
  return Promise.race([work, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function lookupMe(user: User): Promise<{ result: MeLookupResult; claimsUpdated: boolean; secondsPerItem: number | null; tokenOrgId?: unknown; tokenRole?: unknown }> {
  const token = await withBootTimeout(user.getIdToken(), 'ID token').catch(() => null);
  if (!token) return { result: { kind: 'unavailable', reason: 'Could not refresh your sign-in token.' }, claimsUpdated: false, secondsPerItem: null };
  let res: Response | null;
  const sentAt = Date.now();
  try {
    res = await withBootTimeout(authFetch(`${getApiBaseUrl()}/api/me`, { method: 'GET', cache: 'no-store' }), 'role lookup');
  } catch {
    res = null;
  }
  if (!res) return { result: { kind: 'unavailable', reason: 'The server did not answer. Check the network connection.' }, claimsUpdated: false, secondsPerItem: null };
  if (res.status === 401 || res.status === 403) {
    return { result: { kind: 'denied', status: res.status }, claimsUpdated: false, secondsPerItem: null };
  }
  if (!res.ok) {
    return { result: { kind: 'unavailable', reason: `The server answered HTTP ${res.status}.` }, claimsUpdated: false, secondsPerItem: null };
  }
  let me: any;
  try {
    me = await res.json();
  } catch {
    return { result: { kind: 'unavailable', reason: 'The server sent an unreadable answer.' }, claimsUpdated: false, secondsPerItem: null };
  }
  syncServerClock(me?.serverTimeMs, sentAt, Date.now());
  return {
    result: { kind: 'ok', role: me?.role, organizationId: me?.organization_id, station: parseMeStation(me?.station) },
    claimsUpdated: Boolean(me?.claimsUpdated),
    secondsPerItem: normalizeSecondsPerItem(me?.packing?.recordingSecondsPerItem),
  };
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [firestoreStation, setFirestoreStation] = useState<string | null>(null);
  const [station, setStation] = useState<AssignedStation | null>(null);
  const [role, setRole] = useState<string | null>(null);
  const [organizationId, setOrganizationId] = useState<string | null>(null);
  const [uploadOrganizationId, setUploadOrganizationId] = useState<string | null>(null);
  const [permissionStatus, setPermissionStatus] = useState<PermissionStatus>('checking');
  const [permissionError, setPermissionError] = useState<string | null>(null);
  const [recordingSecondsPerItem, setRecordingSecondsPerItem] = useState(DEFAULT_SECONDS_PER_ITEM);
  // Bumped after every permission load so a failed retry re-arms the next.
  const [permissionsCheckedAt, setPermissionsCheckedAt] = useState(0);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryAttemptRef = useRef(0);

  // Every lookup carries the generation it started under; answers from an
  // older sign-in (or an older overlapping lookup) are dropped.
  const generationRef = useRef(0);
  const uidRef = useRef<string | null>(null);
  const profileRef = useRef<VerifiedProfile | null>(null);
  const inFlightRef = useRef<Promise<void> | null>(null);

  const lastStationIdRef = useRef<string | null>(null);
  const lastRoleRef = useRef<string | null>(null);

  const applyProfileState = (profile: VerifiedProfile | null) => {
    setRole(profile?.role ?? null);
    setOrganizationId(profile?.organizationId ?? null);
    setStation(profile?.station ?? null);
  };

  const loadPermissions = useCallback(async (user: User): Promise<void> => {
    if (inFlightRef.current && uidRef.current === user.uid) return inFlightRef.current;
    const generation = generationRef.current;
    const run = (async () => {
      // The legacy Firestore station profile is display-only: it never gates
      // the role decision and is read in parallel.
      void withBootTimeout(getDoc(doc(db, 'users', user.uid)), 'station profile')
        .then((snap) => {
          if (generation !== generationRef.current) return;
          try {
            setFirestoreStation(snap && snap.exists() ? (snap.data().stationId || null) : null);
          } catch {
            setFirestoreStation(null);
          }
        })
        .catch(() => undefined);

      const lookup = await lookupMe(user);
      if (generation !== generationRef.current || uidRef.current !== user.uid) return;
      setUploadOrganizationId((previous) => resolveUploadOrganization(previous, lookup.result));
      const outcome = resolvePermissionOutcome({
        uid: user.uid,
        result: lookup.result,
        previous: profileRef.current,
        cached: readVerifiedProfile(user.uid),
      });
      if (outcome.status === 'ready' && outcome.profile) {
        profileRef.current = outcome.profile;
        writeVerifiedProfile(outcome.profile);
      } else if (outcome.status === 'error') {
        profileRef.current = null;
        clearVerifiedProfile();
      }
      applyProfileState(outcome.profile);
      if (lookup.secondsPerItem !== null) setRecordingSecondsPerItem(lookup.secondsPerItem);
      setPermissionError(outcome.reason);
      setPermissionStatus(outcome.status);

      // Storage rules read orgId/orgRole custom claims: refresh the ID token
      // when the server just changed them. Never affects the role decision.
      if (outcome.status === 'ready') {
        try {
          const tokenResult = await withBootTimeout(user.getIdTokenResult(), 'token claims');
          if (
            lookup.claimsUpdated ||
            (tokenResult && (
              (outcome.organizationId && tokenResult.claims.orgId !== outcome.organizationId) ||
              tokenResult.claims.orgRole !== outcome.role
            ))
          ) {
            await withBootTimeout(user.getIdToken(true), 'claims refresh');
          }
        } catch (error) {
          console.warn('Token claims refresh skipped:', error);
        }
      }
    })();
    inFlightRef.current = run;
    try {
      await run;
    } finally {
      if (inFlightRef.current === run) inFlightRef.current = null;
      if (generation === generationRef.current) setPermissionsCheckedAt(Date.now());
    }
  }, []);

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, async (user) => {
      generationRef.current += 1;
      inFlightRef.current = null;
      if (user) {
        const previousUid = uidRef.current;
        uidRef.current = user.uid;
        if (previousUid !== user.uid) {
          setUploadOrganizationId(null);
          // A different account: nothing of the previous one may show while
          // this one's role is looked up.
          profileRef.current = null;
          applyProfileState(null);
          setFirestoreStation(null);
          setPermissionError(null);
          setPermissionStatus('checking');
          setRecordingSecondsPerItem(DEFAULT_SECONDS_PER_ITEM);
          retryAttemptRef.current = 0;
          if (previousUid) {
            await clearAllCaches({ reason: 'fresh-session', keepFirebaseAuth: true });
          }
        }
        setCurrentUser(user);
        await loadPermissions(user);
      } else {
        setUploadOrganizationId(null);
        uidRef.current = null;
        profileRef.current = null;
        lastStationIdRef.current = null;
        lastRoleRef.current = null;
        setCurrentUser(null);
        setFirestoreStation(null);
        applyProfileState(null);
        setPermissionError(null);
        setRecordingSecondsPerItem(DEFAULT_SECONDS_PER_ITEM);
        setPermissionStatus('signed-out');
      }
    });

    // Re-check when the tab returns to the foreground and every 5 minutes
    // while visible. A failed re-check keeps the verified role (stale) and
    // never demotes the screen to another role's interface.
    const onVisibility = () => {
      if (!document.hidden && auth.currentUser) void loadPermissions(auth.currentUser);
    };
    document.addEventListener('visibilitychange', onVisibility);
    const interval = setInterval(() => {
      if (!document.hidden && auth.currentUser) void loadPermissions(auth.currentUser);
    }, 5 * 60 * 1000);
    // Video stamps use server time: ask again as soon as the network is back or
    // the PC clock jumps, not at the next 5-minute check.
    const onOnline = () => {
      if (auth.currentUser) void loadPermissions(auth.currentUser);
    };
    window.addEventListener('online', onOnline);
    const clockWatch = setInterval(() => {
      if (serverClockNeedsSync() && navigator.onLine) onOnline();
    }, 30 * 1000);

    return () => {
      unsubscribe();
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('online', onOnline);
      clearInterval(clockWatch);
      clearInterval(interval);
    };
  }, [loadPermissions]);

  // Cross-tab cache messaging. When another tab logs out, switches
  // station, or finishes signing in, this tab refreshes its permissions.
  useEffect(() => {
    const bridge = (msg: PvmsCacheMessage) => {
      if (msg.kind === 'logout' || msg.kind === 'fresh-session') {
        void (async () => {
          await clearAllCaches({ reason: msg.kind, keepFirebaseAuth: msg.kind === 'fresh-session', broadcast: false });
          if (auth.currentUser) await loadPermissions(auth.currentUser);
        })();
      } else if ((msg.kind === 'station-change' || msg.kind === 'role-change') && auth.currentUser) {
        void loadPermissions(auth.currentUser);
      }
    };
    return installCacheMessageBridge(bridge);
  }, [loadPermissions]);

  const stationId = resolveStationCode(station, firestoreStation);

  // Station or role changed inside THIS tab: clear SPA caches (never the
  // video queue) and tell other tabs to re-fetch their permissions.
  useEffect(() => {
    if (stationId && lastStationIdRef.current && lastStationIdRef.current !== stationId) {
      void clearAllCaches({ reason: 'station-change', keepFirebaseAuth: true });
    }
    lastStationIdRef.current = stationId;
    if (role && lastRoleRef.current && lastRoleRef.current !== role) {
      void clearAllCaches({ reason: 'role-change', keepFirebaseAuth: true });
    }
    if (role) lastRoleRef.current = role;
  }, [stationId, role]);

  const refreshPermissions = useCallback(async () => {
    const user = auth.currentUser;
    if (!user) return;
    await loadPermissions(user);
  }, [loadPermissions]);

  const logout = useCallback(async () => {
    try {
      await signOut(auth);
    } finally {
      clearVerifiedProfile();
      // Clear every SPA-owned cache layer and tell other tabs. Recorded
      // videos waiting to upload are kept (see clearAllCaches).
      await clearAllCaches({ reason: 'logout', keepFirebaseAuth: false });
    }
  }, []);

  const loading = permissionStatus === 'checking';
  const authLimited = Boolean(currentUser && (permissionStatus === 'stale' || permissionStatus === 'error'));

  useEffect(() => {
    if (retryTimerRef.current) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    if (!authLimited) {
      retryAttemptRef.current = 0;
      return;
    }
    const attempt = retryAttemptRef.current;
    const delay = PERMISSION_RETRY_DELAYS_MS[Math.min(attempt, PERMISSION_RETRY_DELAYS_MS.length - 1)];
    retryTimerRef.current = setTimeout(() => {
      retryAttemptRef.current = attempt + 1;
      if (auth.currentUser) void loadPermissions(auth.currentUser);
    }, delay);
    return () => {
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
    };
  }, [authLimited, permissionsCheckedAt, loadPermissions]);

  return (
    <AuthContext.Provider
      value={{
        currentUser,
        stationId,
        station,
        role,
        organizationId,
        uploadOrganizationId,
        permissionStatus,
        permissionError,
        loading,
        authLimited,
        recordingSecondsPerItem,
        refreshPermissions,
        logout,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}
