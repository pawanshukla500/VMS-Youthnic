import React, { useEffect, useState } from 'react';
import useSWR from 'swr';
import { useNavigate } from 'react-router-dom';
import { authFetch } from '../utils/authFetch';
import { getApiBaseUrl } from '../utils/apiBase';
import toast from 'react-hot-toast';
import { clearQueue } from '../utils/videoQueue';
import { useAuth } from '../context/AuthContext';
import { runDiagnostics, buildDiagnosticReport, DiagnosticLine } from '../utils/diagnostics';
import { isAdminRole } from '../utils/roles';
import { backdropClose, ConfirmDialog, useDialogBehavior } from '../components/ui';
import { auth } from '../utils/firebase';

const API_URL = getApiBaseUrl();

const fetcher = async (url: string) => {
  const res = await authFetch(url);
  if (!res.ok) throw new Error('Failed to load settings');
  return res.json();
};

function DashboardMetric({ title, value, sub, icon, color = 'text-primary', to }: { title: string; value: React.ReactNode; sub?: string; icon: string; color?: string; to?: string }) {
  const navigate = useNavigate();
  const clickable = Boolean(to);
  const className = `bg-surface-card border border-border-subtle rounded-2xl p-6 shadow-sm transition-shadow group flex items-center justify-between text-left w-full ${clickable ? 'hover:shadow-md cursor-pointer' : 'cursor-default'}`;
  const content = (
    <>
      <div>
        <p className="font-metadata text-metadata text-secondary uppercase tracking-wider mb-2">{title}</p>
        <p className={`font-headline-1 text-3xl font-bold ${color}`}>{value}</p>
        {sub && <p className="font-body-sm text-body-sm text-secondary mt-1 flex items-center gap-1">{sub}{clickable && <span className="material-symbols-outlined text-[16px]">arrow_forward</span>}</p>}
      </div>
      <div className={`w-12 h-12 rounded-xl flex items-center justify-center opacity-80 group-hover:opacity-100 transition-opacity bg-surface-container ${color}`}>
        <span className="material-symbols-outlined text-2xl">{icon}</span>
      </div>
    </>
  );
  if (!clickable) return <div className={className}>{content}</div>;
  return (
    <button type="button" onClick={() => navigate(to!)} className={className}>
      {content}
    </button>
  );
}

function SectionHeader({ icon, title, description, action }: { icon: string; title: string; description?: string; action?: React.ReactNode }) {
  return (
    <div className="p-5 border-b border-border-subtle bg-surface-container-lowest flex flex-wrap items-center justify-between gap-3">
      <div className="flex items-center gap-3">
        <div className="w-10 h-10 rounded-full bg-primary/10 flex items-center justify-center text-primary shrink-0">
          <span className="material-symbols-outlined">{icon}</span>
        </div>
        <div>
          <h3 className="font-headline-2 text-headline-2 text-on-surface">{title}</h3>
          {description && <p className="font-body-sm text-body-sm text-secondary">{description}</p>}
        </div>
      </div>
      {action}
    </div>
  );
}

export default function Settings() {
  const navigate = useNavigate();
  const { role } = useAuth();
  // Retention edits and data wipe are admin-only (system settings).
  // Null role (loading/offline) keeps controls enabled; server enforces.
  const isAdminUI = isAdminRole(role);
  const { data, error, isLoading, mutate } = useSWR(`${API_URL}/api/admin/overview`, fetcher, {
    refreshInterval: 30000
  });
  const { data: retentionData, error: retentionError, isLoading: retentionLoading, mutate: mutateRetention } = useSWR(`${API_URL}/api/admin/retention-policies`, fetcher, {
    refreshInterval: 30000
  });
  const [wipeOpen, setWipeOpen] = useState(false);
  const [wipeText, setWipeText] = useState('');
  const wipePanelRef = useDialogBehavior(wipeOpen, () => { setWipeOpen(false); setWipeText(''); });
  const { data: purgePreview, mutate: mutatePurgePreview } = useSWR(
    isAdminUI ? `${API_URL}/api/admin/retention-purge/preview` : null,
    fetcher,
    { refreshInterval: 60000 }
  );

  const handleWipeData = async () => {
    if (!isAdminUI) {
      toast.error('Data wipe is restricted to admins.');
      return;
    }
    setWipeOpen(true);
  };

  const doWipeData = async () => {
    setWipeOpen(false);
    setWipeText('');
    try {
      // Clear the backend database
      const res = await authFetch(`${API_URL}/api/admin/clear-data`, {
        method: 'POST'
      });
      if (!res.ok) throw new Error('Failed to wipe data on server');

      // Clear the local indexedDB queue
      await clearQueue();

      toast.success('System data has been completely wiped.');
      
      // Refresh the page or data
      window.location.reload();
    } catch (err) {
      console.error('Failed to wipe data', err);
      toast.error('Failed to wipe system data');
    }
  };

  return (
    <div className="flex-1 flex flex-col min-h-screen bg-surface-bg">
      {wipeOpen && (
        <div ref={wipePanelRef} tabIndex={-1} role="alertdialog" aria-modal="true" aria-labelledby="wipe-title" aria-describedby="wipe-desc" onMouseDown={backdropClose(() => { setWipeOpen(false); setWipeText(''); })} className="fixed inset-0 z-[90] flex items-center justify-center p-4 bg-black/60 overflow-y-auto">
          <div className="w-full max-w-md rounded-2xl bg-surface-card border border-critical/30 shadow-2xl p-5 my-auto">
            <h3 id="wipe-title" className="font-headline-2 text-headline-2 text-critical">Delete all system data?</h3>
            <p id="wipe-desc" className="font-body-sm text-body-sm text-on-surface-variant mt-2">
              This permanently deletes all scan records, videos, and order imports from the system. This cannot be undone. Type WIPE below to unlock the delete button.
            </p>
            <label htmlFor="wipe-confirm-text" className="block font-body-sm text-body-sm font-medium text-on-surface mt-4 mb-1">Type WIPE to confirm</label>
            <input
              id="wipe-confirm-text"
              value={wipeText}
              onChange={(e) => setWipeText(e.target.value)}
              autoComplete="off"
              className="w-full bg-surface-bg border border-border-heavy rounded-lg px-3 py-2 font-technical text-technical text-on-surface focus:outline-none focus:border-primary"
            />
            <div className="flex flex-wrap justify-end gap-2 mt-5">
              <button type="button" onClick={() => { setWipeOpen(false); setWipeText(''); }} className="min-h-11 px-4 rounded-lg border border-border-subtle text-on-surface font-semibold text-sm hover:bg-surface-container-low cursor-pointer">Cancel</button>
              <button type="button" disabled={wipeText !== 'WIPE'} onClick={() => void doWipeData()} className="min-h-11 px-4 rounded-lg bg-critical text-white font-semibold text-sm disabled:opacity-40 cursor-pointer">Delete everything</button>
            </div>
          </div>
        </div>
      )}
      <header className="bg-surface-container-lowest flex flex-wrap items-center justify-between gap-3 px-gutter py-3 min-h-[64px] border-b border-border-subtle shrink-0">
        <div>
          <h2 className="font-headline-1 text-headline-1 text-on-background">Settings</h2>
          <p className="font-body-sm text-body-sm text-secondary">System health, storage, retention and troubleshooting.</p>
        </div>
        {error ? (
          <span className="px-3 py-1 bg-critical/10 text-critical rounded-full font-metadata text-metadata border border-critical/20 flex items-center gap-2">
            <span className="w-1.5 h-1.5 rounded-full bg-critical"></span>Offline
          </span>
        ) : data ? (
          <span className="px-3 py-1 bg-success/10 text-success rounded-full font-metadata text-metadata border border-success/20 flex items-center gap-2">
            <span className="w-1.5 h-1.5 rounded-full bg-success animate-pulse"></span>Live
          </span>
        ) : null}
      </header>
      <main className="flex-1 overflow-y-auto p-gutter space-y-6">
        {isAdminUI && <section className="bg-surface-card border border-border-subtle rounded-2xl p-6 flex flex-wrap items-center justify-between gap-4">
          <div><h2 className="text-lg font-semibold">Application API access</h2><p className="text-secondary">Manage API keys, endpoint permissions, documentation and usage logs.</p></div>
          <button type="button" onClick={() => navigate('/settings/api/management')} className="min-h-11 px-4 py-2 bg-primary text-white rounded-lg hover:bg-primary/90 transition-colors">Manage API access</button>
        </section>}
        {isAdminUI && <RecordingLimitSettings />}
        {isLoading && <div className="p-8 text-secondary">Loading overview...</div>}
        {error && (
          <div className="p-4 bg-error-container text-on-error-container rounded-lg flex flex-wrap items-center justify-between gap-3">
            <span>{error.message}</span>
            <button type="button" onClick={() => mutate()} className="px-4 py-2 bg-surface-card border border-outline-variant rounded-lg text-body-sm text-on-surface">Retry</button>
          </div>
        )}
        {data && (
          <>
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6 mb-6">
              <DashboardMetric title="Team Users" value={data.users} sub={`${data.stations.active}/${data.stations.total} stations active`} icon="group" />
              <DashboardMetric title="Videos" value={data.videos} sub={data.averageDurationSeconds ? `Avg ${data.averageDurationSeconds}s each` : `${data.orderMappings} order mappings`} icon="video_library" />
              <DashboardMetric title="Failed Uploads" value={data.failedUploads} sub="Open upload queue" icon="error" color="text-critical" to="/upload-queue" />
              <DashboardMetric title="Marketplaces" value={data.marketplacesWithRecordings} icon="storefront" />
              <DashboardMetric title="Firebase Files" value={data.storage?.firebase?.fileCount ?? '-'} sub={data.storage?.firebase?.formatted} icon="cloud_done" />
              <DashboardMetric title="Recorded Today" value={data.recordingsToday} icon="today" />
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 mb-6">
              <section className="bg-surface-card border border-border-subtle rounded-2xl shadow-sm overflow-hidden h-max flex flex-col">
                <SectionHeader icon="hard_drive" title="Storage Usage" description="Cloud files vs database metadata recorded." />
                <div className="p-6 grid grid-cols-1 sm:grid-cols-2 gap-6 bg-surface-bg/50 flex-1">
                  <div>
                    <p className="font-metadata text-metadata text-secondary uppercase tracking-wider mb-2">Firebase Storage</p>
                    <p className="font-headline-1 text-3xl font-bold text-primary">{data.storage?.firebase?.formatted}</p>
                    <p className="font-metadata text-metadata text-secondary mt-1">{data.storage?.firebase?.fileCount} files</p>
                  </div>
                  <div>
                    <p className="font-metadata text-metadata text-secondary uppercase tracking-wider mb-2">Database Metadata</p>
                    <p className="font-headline-1 text-3xl font-bold text-on-surface">{data.storage?.databaseFormatted}</p>
                    <p className="font-metadata text-metadata text-secondary mt-1">Recorded asset sizes</p>
                  </div>
                </div>
                {Number(data.storage?.firebase?.bytes || 0) > 0 && (
                  <div className="px-6 pb-6 bg-surface-bg/50">
                    <div className="h-2 w-full bg-surface-container-high rounded-full overflow-hidden flex">
                      <div
                        className="h-full bg-primary"
                        style={{ width: `${Math.min(100, Math.round((Number(data.storage?.databaseBytes || 0) / Number(data.storage.firebase.bytes)) * 100))}%` }}
                        title="Metadata-tracked share of cloud bytes"
                      />
                    </div>
                    <p className="font-metadata text-metadata text-secondary mt-2">Metadata-tracked share of cloud bytes</p>
                    {Number(data.storage?.firebase?.oversizedCount || 0) > 0 && (
                      <p className="font-metadata text-metadata text-warning mt-2 flex items-center gap-1.5">
                        <span className="w-2 h-2 rounded-full bg-warning shrink-0" aria-hidden="true" />
                        {data.storage.firebase.oversizedCount} oversized file(s) &gt; 250 MB ({data.storage.firebase.oversizedFormatted})
                      </p>
                    )}
                  </div>
                )}
              </section>

              <section className="bg-surface-card border border-border-subtle rounded-2xl shadow-sm overflow-hidden h-max flex flex-col">
                <SectionHeader icon="history" title="Recent Activity" description="Latest recordings across stations." />
                <div className="divide-y divide-border-subtle">
                  {data.recentActivity.length === 0 && <div className="p-5 text-secondary">No activity yet.</div>}
                  {data.recentActivity.map((item: any, index: number) => (
                    <div key={`${item.tracking_id}-${index}`} className="p-4 flex items-start gap-3">
                      <span className={`mt-1.5 w-2 h-2 rounded-full shrink-0 ${(item.upload_status || item.status || '').toLowerCase() === 'failed' ? 'bg-critical' : 'bg-success'}`}></span>
                      <div className="flex-1 min-w-0">
                        <p className="font-technical text-body-sm text-on-surface truncate">{item.order_id || item.tracking_id || 'UNKNOWN'}</p>
                        <p className="font-metadata text-metadata text-secondary">{item.marketplace || 'Unassigned'}{item.order_id ? ` | Tracking ${item.tracking_id || 'UNKNOWN'}` : ''}</p>
                        <p className="font-metadata text-metadata text-secondary">{new Date(item.created_at).toLocaleString()}</p>
                      </div>
                      <span className="font-metadata text-metadata text-secondary shrink-0">{item.upload_status || item.status || 'pending'}</span>
                    </div>
                  ))}
                </div>
              </section>
            </div>

            <RetentionPolicies
              rows={retentionData?.policies || []}
              isLoading={retentionLoading}
              error={retentionError}
              canEdit={isAdminUI}
              purgePreview={purgePreview}
              onSaved={() => {
                mutateRetention();
                void mutatePurgePreview();
              }}
              onPurged={() => {
                void mutate();
                void mutateRetention();
                void mutatePurgePreview();
              }}
            />
            {isAdminUI && <OMSGuruSettings />}
            {isAdminUI && <AjioWfrSettings />}
          </>
        )}
        {/* Always visible: needed most when the backend/API is unreachable. */}
        <DiagnosticsLog />
        {data && (
          <section className="bg-error-container border border-error/20 rounded-lg shadow-sm overflow-hidden mb-6">
              <div className="p-5 border-b border-error/10 bg-error/5">
                <h3 className="font-headline-2 text-headline-2 text-on-error-container flex items-center gap-2">
                  <span className="material-symbols-outlined text-error">warning</span>
                  Danger Zone
                </h3>
              </div>
              <div className="p-5 flex flex-col sm:flex-row items-center justify-between gap-4">
                <div>
                  <p className="font-body-lg font-bold text-on-error-container">Wipe All System Data</p>
                  <p className="font-body-sm text-on-error-container/80 mt-1">Permanently delete all videos, scan records, order imports, and clear the local upload queue. This will give you a completely fresh start.</p>
                </div>
                <button
                  onClick={handleWipeData}
                  disabled={!isAdminUI}
                  title={isAdminUI ? undefined : 'Restricted to admins'}
                  className="px-4 py-2 bg-error text-white font-medium rounded-lg hover:bg-error/90 transition-colors shrink-0 flex items-center gap-2 shadow-sm disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <span className="material-symbols-outlined text-sm">delete_forever</span>
                  Wipe Data
                </button>
              </div>
            </section>
        )}
      </main>
    </div>
  );
}

function RecordingLimitSettings() {
  const { data, error, isLoading, mutate } = useSWR(`${API_URL}/api/packing-settings`, fetcher, {
    revalidateOnFocus: false,
  });
  const [seconds, setSeconds] = useState('30');
  const [saving, setSaving] = useState(false);
  const [edited, setEdited] = useState(false);

  useEffect(() => {
    if (data && !edited) setSeconds(String(data.recordingSecondsPerItem ?? 30));
  }, [data, edited]);

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    const value = Number(seconds);
    if (!Number.isInteger(value) || value < 5 || value > 600) {
      toast.error('Enter a whole number from 5 to 600 seconds per item.');
      return;
    }
    setSaving(true);
    try {
      const response = await authFetch(`${API_URL}/api/admin/packing-settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ recordingSecondsPerItem: value }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body?.error || `Save failed (${response.status})`);
      setEdited(false);
      await mutate(body);
      toast.success('Packing recording limit saved');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not save recording limit');
    } finally {
      setSaving(false);
    }
  };

  const perItem = Number(seconds) || 30;
  return (
    <section className="bg-surface-card border border-border-subtle rounded-2xl shadow-sm overflow-hidden">
      <SectionHeader
        icon="timer"
        title="Packing recording limit"
        description="Maximum capture time for each physical item in a parcel. The default is 30 seconds."
      />
      {error && <div role="alert" className="p-4 bg-error-container text-on-error-container">{error.message}</div>}
      <form onSubmit={save} className="p-5 grid grid-cols-1 md:grid-cols-[minmax(0,1fr)_auto] gap-5 items-end">
        <div>
          <label htmlFor="recording-seconds-per-item" className="block font-body-sm text-body-sm font-medium text-on-surface mb-1.5">
            Seconds per physical item
          </label>
          <input
            id="recording-seconds-per-item"
            type="number"
            inputMode="numeric"
            min={5}
            max={600}
            step={1}
            required
            value={seconds}
            disabled={isLoading || saving}
            onChange={(event) => { setSeconds(event.target.value); setEdited(true); }}
            className="w-full max-w-xs min-h-11 bg-surface-bg border border-border-heavy rounded-lg px-3 py-2 font-technical text-technical text-on-surface focus:outline-none focus:border-primary disabled:opacity-60"
          />
          <p className="font-body-sm text-body-sm text-secondary mt-2">
            Parcel time is calculated from total units across all SKU lines, starting when recording begins. Missing or invalid quantity counts as one item.
          </p>
          <p className="font-metadata text-metadata text-secondary mt-2">
            Examples: 1 item = {perItem}s · 2 = {perItem * 2}s · 3 = {perItem * 3}s · 5 = {perItem * 5}s · 10 = {perItem * 10}s.
          </p>
        </div>
        <button
          type="submit"
          disabled={saving || isLoading || !edited}
          className="min-h-11 px-5 py-2 bg-primary text-on-primary rounded-lg font-semibold hover:opacity-90 disabled:opacity-50 transition-transform hover:-translate-y-px active:translate-y-0"
        >
          {saving ? 'Saving…' : 'Save limit'}
        </button>
      </form>
    </section>
  );
}

function RetentionPolicies({
  rows,
  isLoading,
  error,
  canEdit,
  purgePreview,
  onSaved,
  onPurged,
}: {
  rows: any[];
  isLoading: boolean;
  error: any;
  canEdit: boolean;
  purgePreview?: any;
  onSaved: () => void;
  onPurged: () => void;
}) {
  const [purging, setPurging] = useState(false);
  const [scanningOversized, setScanningOversized] = useState(false);
  const [cleaningOversized, setCleaningOversized] = useState(false);
  const [oversizedReport, setOversizedReport] = useState<any | null>(null);
  const [showPurgeConfirm, setShowPurgeConfirm] = useState(false);
  const [showOversizedConfirm, setShowOversizedConfirm] = useState(false);

  const runRetentionPurgeNow = async () => {
    if (!canEdit || purging) return;
    setPurging(true);
    try {
      const res = await authFetch(`${API_URL}/api/admin/retention-purge`, { method: 'POST' });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body?.error || `Purge failed (${res.status})`);
      toast.success(
        `Auto-delete complete: ${body.videosDeleted ?? 0} video(s), ${body.sessionsDeleted ?? 0} session(s) deleted`
      );
      onPurged();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Auto-delete failed');
    } finally {
      setPurging(false);
    }
  };

  const scanOversizedVideos = async () => {
    if (!canEdit || scanningOversized) return;
    setScanningOversized(true);
    try {
      const res = await authFetch(`${API_URL}/api/admin/oversized-videos/preview`);
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body?.error || `Scan failed (${res.status})`);
      setOversizedReport(body);
      toast.success(`Scanned ${body.filesScanned ?? 0} file(s): found ${body.oversizedFound ?? 0} > 250 MB`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Oversized scan failed');
    } finally {
      setScanningOversized(false);
    }
  };

  const cleanupOversizedNow = async () => {
    if (!canEdit || cleaningOversized) return;
    setCleaningOversized(true);
    try {
      const res = await authFetch(`${API_URL}/api/admin/oversized-videos/cleanup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ thresholdMb: 250 }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body?.error || `Cleanup failed (${res.status})`);
      setOversizedReport(body);
      toast.success(`Deleted ${body.deletedCount ?? 0} oversized video(s); kept ${body.keptHeldCount ?? 0} held`);
      onPurged();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Oversized cleanup failed');
    } finally {
      setCleaningOversized(false);
    }
  };

  return (
    <section className="bg-surface-card border border-border-subtle rounded-lg shadow-sm overflow-hidden">
      <SectionHeader
        icon="schedule"
        title="Marketplace Retention & Storage Guard"
        description="Auto-expire videos and data per marketplace (blank = keep forever). Auto-delete runs daily; live recordings auto-stop at 150 MB."
        action={canEdit ? (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={scanOversizedVideos}
              disabled={scanningOversized || cleaningOversized}
              className="px-3 py-1.5 bg-surface-container-low hover:bg-surface-container-high rounded-lg text-body-sm text-on-surface-variant border border-outline-variant disabled:opacity-50"
            >
              {scanningOversized ? 'Scanning >250 MB…' : 'Scan >250 MB'}
            </button>
            <button
              type="button"
              onClick={() => setShowPurgeConfirm(true)}
              disabled={purging}
              className="px-3 py-1.5 bg-primary text-on-primary rounded-lg text-body-sm font-medium hover:opacity-90 disabled:opacity-50"
            >
              {purging ? 'Running…' : 'Run Auto-Delete Now'}
            </button>
          </div>
        ) : undefined}
      />
      {canEdit && purgePreview && (
        <div className="px-5 py-3 bg-surface-container-low border-b border-border-subtle flex flex-wrap items-center justify-between gap-3 text-body-sm">
          <div className="flex flex-wrap items-center gap-4 text-secondary">
            <span>
              Expired ready to delete: <strong className="text-on-surface">{purgePreview.videos ?? 0}</strong> video(s),{' '}
              <strong className="text-on-surface">{purgePreview.sessions ?? 0}</strong> session(s)
              {Number(purgePreview.pendingDeletions || 0) > 0 ? `, ${purgePreview.pendingDeletions} retry queued` : ''}
            </span>
            <span>
              Last run:{' '}
              <strong className="text-on-surface">
                {purgePreview.lastRun?.at ? new Date(purgePreview.lastRun.at).toLocaleString() : 'Not recorded yet'}
              </strong>
            </span>
          </div>
        </div>
      )}
      {oversizedReport && (
        <div className="px-5 py-3 bg-warning/5 border-b border-border-subtle flex flex-wrap items-center justify-between gap-3 text-body-sm">
          <span className="text-on-surface">
            Storage &gt;{oversizedReport.thresholdMb} MB scan: <strong>{oversizedReport.oversizedFound}</strong> oversized file(s) across{' '}
            {oversizedReport.filesScanned} file(s) ({oversizedReport.keptHeldCount} held, {oversizedReport.deletedCount} deleted).
          </span>
          {oversizedReport.oversizedFound > oversizedReport.keptHeldCount && oversizedReport.dryRun && (
            <button
              type="button"
              onClick={() => setShowOversizedConfirm(true)}
              disabled={cleaningOversized}
              className="px-3 py-1.5 bg-error text-on-error rounded-lg text-body-sm font-medium hover:bg-error/90 disabled:opacity-50"
            >
              {cleaningOversized ? 'Deleting…' : 'Delete Unheld >250 MB'}
            </button>
          )}
        </div>
      )}
      {isLoading && <div className="p-5 text-secondary">Loading retention policies...</div>}
      {error && (
        <div className="p-4 bg-error-container text-on-error-container flex flex-wrap items-center gap-2">
          <span>{error.message}</span>
          <button type="button" onClick={onSaved} className="ml-auto min-h-11 px-3 rounded-lg border border-critical/30 font-semibold text-sm shrink-0">Retry</button>
        </div>
      )}
      {!isLoading && !error && (
        <div className="overflow-x-auto">
          <table className="w-full text-left min-w-[860px]">
            <thead className="bg-surface-container-low border-b border-border-subtle">
              <tr>
                <th className="p-4 font-metadata text-metadata text-secondary">Marketplace</th>
                <th className="p-4 font-metadata text-metadata text-secondary">Videos</th>
                <th className="p-4 font-metadata text-metadata text-secondary">Video Days</th>
                <th className="p-4 font-metadata text-metadata text-secondary">Data Days</th>
                <th className="p-4 font-metadata text-metadata text-secondary">Updated</th>
                <th className="p-4"></th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <RetentionRow key={row.marketplace} row={row} canEdit={canEdit} onSaved={onSaved} />
              ))}
              {rows.length === 0 && (
                <tr><td colSpan={6} className="p-8 text-center text-secondary">No marketplaces found yet.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      )}
      <ConfirmDialog
        open={showPurgeConfirm}
        destructive
        title="Run auto-delete now?"
        message={`Expired videos and sessions will be deleted immediately${purgePreview ? `: ${purgePreview.videos ?? 0} video(s), ${purgePreview.sessions ?? 0} session(s)` : ''}. Held and disputed videos are kept.`}
        confirmLabel="Delete expired data"
        onConfirm={() => { setShowPurgeConfirm(false); void runRetentionPurgeNow(); }}
        onCancel={() => setShowPurgeConfirm(false)}
      />
      <ConfirmDialog
        open={showOversizedConfirm}
        destructive
        title="Delete unheld oversized videos?"
        message="All unheld videos larger than 250 MB will be deleted from Firebase Storage and the database. Held/disputed videos are kept."
        confirmLabel="Delete oversized videos"
        onConfirm={() => { setShowOversizedConfirm(false); void cleanupOversizedNow(); }}
        onCancel={() => setShowOversizedConfirm(false)}
      />
    </section>
  );
}

function RetentionRow({ row, canEdit, onSaved }: { row: any; canEdit: boolean; onSaved: () => void }) {
  const [videoDays, setVideoDays] = useState(row.video_retention_days ?? '');
  const [dataDays, setDataDays] = useState(row.data_retention_days ?? '');
  const [saving, setSaving] = useState(false);

  const savePolicy = async () => {
    if (!canEdit) {
      toast.error('Retention policies are restricted to admins.');
      return;
    }
    setSaving(true);
    try {
      const res = await authFetch(`${API_URL}/api/admin/retention-policies`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          marketplace: row.marketplace,
          videoRetentionDays: videoDays === '' ? null : Number(videoDays),
          dataRetentionDays: dataDays === '' ? null : Number(dataDays)
        })
      });
      const result = await res.json();
      if (!res.ok) throw new Error(result.error || `Save failed with status ${res.status}`);
      toast.success('Retention policy saved');
      onSaved();
    } catch (err) {
      console.error(err);
      toast.error(err instanceof Error ? err.message : 'Failed to save policy');
    } finally {
      setSaving(false);
    }
  };

  return (
    <tr className="border-b border-border-subtle hover:bg-surface-bg">
      <td className="p-4 text-on-surface">{row.marketplace}</td>
      <td className="p-4 font-technical text-secondary">{row.videos || row.recordings || 0}</td>
      <td className="p-4">
        <input
          aria-label={`Video retention days for ${row.marketplace}`}
          type="number"
          min="1"
          max="3650"
          value={videoDays}
          onChange={(event) => setVideoDays(event.target.value)}
          disabled={!canEdit}
          className="w-28 bg-surface-bg border border-border-heavy rounded px-3 py-2 font-technical text-technical focus:outline-none focus:border-primary"
          placeholder="blank"
        />
      </td>
      <td className="p-4">
        <input
          type="number"
          min="1"
          max="3650"
          aria-label={`Data retention days for ${row.marketplace}`}
          value={dataDays}
          onChange={(event) => setDataDays(event.target.value)}
          disabled={!canEdit}
          className="w-28 bg-surface-bg border border-border-heavy rounded px-3 py-2 font-technical text-technical focus:outline-none focus:border-primary"
          placeholder="blank"
        />
      </td>
      <td className="p-4 text-secondary">{row.updated_at ? new Date(row.updated_at).toLocaleString() : '-'}</td>
      <td className="p-4 text-right">
        <button
          type="button"
          onClick={savePolicy}
          disabled={saving || !canEdit}
          title={canEdit ? undefined : 'Restricted to admins'}
          className="px-4 py-2 bg-primary text-on-primary rounded-lg font-medium disabled:opacity-50"
        >
          Save
        </button>
      </td>
    </tr>
  );
}

const DIAG_LEVEL_CLASS: Record<DiagnosticLine['level'], string> = {
  info: 'text-secondary',
  ok: 'text-success',
  warn: 'text-warning',
  fail: 'text-critical',
};

function DiagnosticsLog() {
  const [lines, setLines] = React.useState<DiagnosticLine[]>([]);
  const [running, setRunning] = React.useState(false);
  const bottomRef = React.useRef<HTMLDivElement>(null);

  const run = React.useCallback(async () => {
    setRunning(true);
    try {
      setLines(await runDiagnostics());
    } catch (err) {
      setLines([{ time: new Date().toLocaleTimeString('en-GB', { hour12: false }), level: 'fail', message: `Diagnostics crashed: ${err instanceof Error ? err.message : String(err)}` }]);
    } finally {
      setRunning(false);
    }
  }, []);

  React.useEffect(() => {
    run();
  }, [run]);

  React.useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'nearest' });
  }, [lines]);

  const copyLog = async () => {
    const report = buildDiagnosticReport(lines);
    try {
      await navigator.clipboard.writeText(report);
      toast.success('Diagnostics copied to clipboard');
    } catch {
      toast.error('Clipboard unavailable; use Download instead');
    }
  };

  const downloadLog = () => {
    const blob = new Blob([buildDiagnosticReport(lines)], { type: 'text/plain' });
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `vms-diagnostics-${Date.now()}.log`;
    a.click();
    window.URL.revokeObjectURL(url);
    toast.success('Diagnostics downloaded');
  };

  return (
    <section className="bg-surface-card border border-border-subtle rounded-lg shadow-sm overflow-hidden">
      <div className="p-5 border-b border-border-subtle flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-full bg-primary/10 flex items-center justify-center text-primary">
            <span className="material-symbols-outlined">terminal</span>
          </div>
          <div>
            <h3 className="font-headline-2 text-headline-2 text-on-surface">Diagnostics Log</h3>
            <p className="font-body-sm text-body-sm text-secondary">Upload failures, API reachability and queue state on this PC.</p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={run}
            disabled={running}
            className="px-4 py-2 bg-surface-container-low hover:bg-surface-container-high rounded-lg text-body-sm text-primary transition-colors border border-primary/20 disabled:opacity-50"
          >
            {running ? 'Running...' : 'Re-run'}
          </button>
          <button
            type="button"
            onClick={copyLog}
            disabled={running || lines.length === 0}
            className="px-4 py-2 bg-surface-container-low hover:bg-surface-container-high rounded-lg text-body-sm text-on-surface-variant transition-colors border border-outline-variant disabled:opacity-50"
          >
            Copy
          </button>
          <button
            type="button"
            onClick={downloadLog}
            disabled={running || lines.length === 0}
            className="px-4 py-2 bg-surface-container-low hover:bg-surface-container-high rounded-lg text-body-sm text-on-surface-variant transition-colors border border-outline-variant disabled:opacity-50"
          >
            Download
          </button>
        </div>
      </div>
      <div className="bg-inverse-surface p-4 font-mono text-xs leading-5 overflow-y-auto max-h-96 whitespace-pre-wrap break-words">
        {lines.length === 0 && <div className="text-secondary">{running ? 'Running checks...' : 'No diagnostics yet.'}</div>}
        {lines.map((line, index) => (
          <div key={index} className={DIAG_LEVEL_CLASS[line.level]}>
            [{line.time}] {line.level.toUpperCase().padEnd(4)} {line.message}
          </div>
        ))}
        <div ref={bottomRef} />
      </div>
    </section>
  );
}

function OMSGuruSettings() {
  const { data, error, isLoading, mutate } = useSWR(`${API_URL}/api/admin/omsguru-settings`, fetcher, {
    revalidateOnFocus: false
  });
  const [token, setToken] = useState('');
  const [cid, setCid] = useState('');
  const [warehouseId, setWarehouseId] = useState('');
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [primed, setPrimed] = useState(false);
  const navigate = useNavigate();

  // Seed the form once from the server (never overwrite typing).
  if (data && !primed) {
    setPrimed(true);
    setCid(data.cid || '');
    setWarehouseId(data.warehouseId || '');
  }

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const res = await authFetch(`${API_URL}/api/admin/omsguru-settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(token.trim() ? { token: token.trim() } : {}),
          cid: cid.trim(),
          warehouseId: warehouseId.trim(),
        }),
      });
      const result = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(result.error || `Save failed with status ${res.status}`);
      setToken('');
      toast.success('OMSGuru connection saved');
      mutate();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save settings');
    } finally {
      setSaving(false);
    }
  };

  const testConnection = async () => {
    setTesting(true);
    try {
      const res = await authFetch(`${API_URL}/api/admin/omsguru-test`, { method: 'POST' });
      const result = await res.json().catch(() => ({}));
      if (!res.ok || !result.ok) throw new Error(result.error || `Test failed with status ${res.status}`);
      toast.success(`OMSGuru live — ${result.channels} active channels`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Connection test failed');
    } finally {
      setTesting(false);
    }
  };

  return (
    <section className="bg-surface-card border border-border-subtle rounded-lg shadow-sm overflow-hidden">
      <div className="p-5 border-b border-border-subtle flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-full bg-primary/10 flex items-center justify-center text-primary">
            <span className="material-symbols-outlined">sync_alt</span>
          </div>
          <div>
            <h3 className="font-headline-2 text-headline-2 text-on-surface">OMSGuru Connection</h3>
            <p className="font-body-sm text-body-sm text-secondary">
              {isLoading ? 'Loading…' : data?.configured
                ? `Connected via ${data.source === 'settings' ? 'these settings' : 'server environment'}${data.updatedAt ? ` • updated ${new Date(data.updatedAt).toLocaleString()}` : ''}`
                : 'Not connected.'}
              {' '}VMS no longer syncs from OMSGuru: orders, SKUs and photos are copied from Forward Scan (no API budget used).
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={testConnection}
            disabled={testing}
            className="px-4 py-2 bg-surface-container-low hover:bg-surface-container-high rounded-lg text-body-sm text-on-surface-variant transition-colors border border-outline-variant disabled:opacity-50"
          >
            {testing ? 'Testing…' : 'Test connection'}
          </button>
          <button
            type="button"
            onClick={() => navigate('/synced-orders')}
            className="px-4 py-2 bg-surface-container-low hover:bg-surface-container-high rounded-lg text-body-sm text-primary transition-colors border border-primary/20"
          >
            Synced orders
          </button>
        </div>
      </div>
      {error && <div className="p-4 bg-error-container text-on-error-container">{error.message}</div>}
      <form onSubmit={save} className="p-5 grid grid-cols-1 md:grid-cols-3 gap-4">
        <div>
          <label htmlFor="omg-token" className="block font-body-sm text-body-sm font-medium text-on-surface mb-1">
            API token {data?.tokenMasked && <span className="text-secondary font-normal">(stored: {data.tokenMasked})</span>}
          </label>
          <input
            id="omg-token"
            type="password"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            placeholder="Leave blank to keep stored token"
            autoComplete="off"
            className="w-full bg-surface-bg border border-border-heavy rounded-lg px-3 py-2 font-technical text-technical text-on-surface focus:outline-none focus:border-primary"
          />
        </div>
        <div>
          <label htmlFor="omg-cid" className="block font-body-sm text-body-sm font-medium text-on-surface mb-1">Client ID (Oms-Cid)</label>
          <input
            id="omg-cid"
            value={cid}
            onChange={(e) => setCid(e.target.value)}
            placeholder="e.g. 33299"
            inputMode="numeric"
            className="w-full bg-surface-bg border border-border-heavy rounded-lg px-3 py-2 font-technical text-technical text-on-surface focus:outline-none focus:border-primary"
          />
        </div>
        <div>
          <label htmlFor="omg-warehouse" className="block font-body-sm text-body-sm font-medium text-on-surface mb-1">Warehouse ID</label>
          <input
            id="omg-warehouse"
            value={warehouseId}
            onChange={(e) => setWarehouseId(e.target.value)}
            placeholder="e.g. 6688"
            inputMode="numeric"
            className="w-full bg-surface-bg border border-border-heavy rounded-lg px-3 py-2 font-technical text-technical text-on-surface focus:outline-none focus:border-primary"
          />
        </div>
        <div className="md:col-span-3 flex justify-end">
          <button
            type="submit"
            disabled={saving}
            className="px-4 py-2 bg-primary text-on-primary rounded-lg font-medium disabled:opacity-50"
          >
            {saving ? 'Saving…' : 'Save'}
          </button>
        </div>
      </form>
    </section>
  );
}


function AjioWfrSettings() {
  const { data, error, isLoading, mutate } = useSWR(`${API_URL}/api/admin/ajio-settings`, fetcher, {
    revalidateOnFocus: false,
  });
  const [alertEmails, setAlertEmails] = useState('');
  const [resendApiKey, setResendApiKey] = useState('');
  const [saving, setSaving] = useState(false);
  const [relinking, setRelinking] = useState(false);
  const [primed, setPrimed] = useState(false);
  const navigate = useNavigate();

  if (data && !primed) {
    setPrimed(true);
    setAlertEmails(data.alertEmails || 'returnorders@vbexports.co.in');
  }

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const res = await authFetch(`${API_URL}/api/admin/ajio-settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          alertEmails: alertEmails.trim(),
          ...(resendApiKey.trim() ? { resendApiKey: resendApiKey.trim() } : {}),
        }),
      });
      const result = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(result.error || `Save failed with status ${res.status}`);
      setResendApiKey('');
      toast.success('Ajio WFR & alert settings saved');
      mutate();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save settings');
    } finally {
      setSaving(false);
    }
  };

  const relink = async () => {
    setRelinking(true);
    try {
      const res = await authFetch(`${API_URL}/api/admin/ajio-wfr/relink`, { method: 'POST' });
      const result = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(result.error || 'Re-link failed');
      toast.success(`Re-link complete: checked ${result.checked}, matched ${result.linked} video(s)`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to re-link videos');
    } finally {
      setRelinking(false);
    }
  };

  return (
    <section className="bg-surface-card border border-border-subtle rounded-lg shadow-sm overflow-hidden">
      <div className="p-5 border-b border-border-subtle flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-full bg-primary/10 flex items-center justify-center text-primary">
            <span className="material-symbols-outlined">mark_email_unread</span>
          </div>
          <div>
            <h3 className="font-headline-2 text-headline-2 text-on-surface">Ajio WFR & CCTV Alerts</h3>
            <p className="font-body-sm text-body-sm text-secondary">
              {isLoading ? 'Loading…' : data?.resendApiKeyConfigured
                ? `Alert emails active • Resend key configured (${data.resendApiKeyMasked || 'stored'})${data.updatedAt ? ` • updated ${new Date(data.updatedAt).toLocaleString()}` : ''}`
                : 'Alert key not configured on server (using default/env recipient).'}
              {' '}Replies automatically CC and mention ajio-wfr@youthnic.shop for delivery tracking.
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={relink}
            disabled={relinking}
            className="px-4 py-2 bg-surface-container-low hover:bg-surface-container-high rounded-lg text-body-sm text-on-surface-variant transition-colors border border-outline-variant disabled:opacity-50"
          >
            {relinking ? 'Re-linking…' : 'Re-link videos'}
          </button>
          <button
            type="button"
            onClick={() => navigate('/ajio-wfr')}
            className="px-4 py-2 bg-surface-container-low hover:bg-surface-container-high rounded-lg text-body-sm text-primary transition-colors border border-primary/20"
          >
            View Ajio requests
          </button>
        </div>
      </div>
      {error && <div className="p-4 bg-error-container text-on-error-container">{error.message}</div>}
      <form onSubmit={save} className="p-5 grid grid-cols-1 md:grid-cols-2 gap-4">
        <div>
          <label htmlFor="ajio-alert-emails" className="block font-body-sm text-body-sm font-medium text-on-surface mb-1">
            Alert email recipients (comma-separated)
          </label>
          <input
            id="ajio-alert-emails"
            value={alertEmails}
            onChange={(e) => setAlertEmails(e.target.value)}
            placeholder="returnorders@vbexports.co.in"
            className="w-full bg-surface-bg border border-border-heavy rounded-lg px-3 py-2 font-technical text-technical text-on-surface focus:outline-none focus:border-primary"
          />
          <p className="font-metadata text-metadata text-secondary mt-1">
            Default: returnorders@vbexports.co.in. SLA breaches and job failures email here immediately.
          </p>
        </div>
        <div>
          <label htmlFor="ajio-resend-key" className="block font-body-sm text-body-sm font-medium text-on-surface mb-1">
            Resend API Key {data?.resendApiKeyMasked && <span className="text-secondary font-normal">(stored: {data.resendApiKeyMasked})</span>}
          </label>
          <input
            id="ajio-resend-key"
            type="password"
            value={resendApiKey}
            onChange={(e) => setResendApiKey(e.target.value)}
            placeholder="Leave blank to keep current key (re_...)"
            autoComplete="off"
            className="w-full bg-surface-bg border border-border-heavy rounded-lg px-3 py-2 font-technical text-technical text-on-surface focus:outline-none focus:border-primary"
          />
          <p className="font-metadata text-metadata text-secondary mt-1">
            Overrides or falls back to RESEND_API_KEY environment variable.
          </p>
        </div>
        <div className="md:col-span-2 flex justify-end">
          <button
            type="submit"
            disabled={saving}
            className="px-4 py-2 bg-primary text-on-primary rounded-lg font-medium disabled:opacity-50"
          >
            {saving ? 'Saving…' : 'Save'}
          </button>
        </div>
      </form>
    </section>
  );
}