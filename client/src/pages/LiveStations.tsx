// Live view of the packing stations running the Windows app. The server pushes
// every change (no polling); the camera preview is requested only while its
// window is open.
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { authFetch } from '../utils/authFetch';
import { getApiBaseUrl } from '../utils/apiBase';
import { openEventStream, StreamState } from '../utils/eventStream';
import { backdropClose, Card, EmptyState, PageHeader, useDialogBehavior } from '../components/ui';
import {
  DeviceView, applyMessage, formatClock, formatDisk, isOnline, recordingSeconds, sortDevices, summarize,
} from '../utils/liveStations';

const API_URL = getApiBaseUrl();

function Pill({ tone, children }: { tone: 'good' | 'bad' | 'warn' | 'quiet' | 'rec'; children: React.ReactNode }) {
  const tones = {
    good: 'bg-success/10 text-success border-success/20',
    bad: 'bg-critical/10 text-critical border-critical/20',
    warn: 'bg-warning/10 text-warning border-warning/20',
    quiet: 'bg-surface-container text-secondary border-border-subtle',
    rec: 'bg-critical text-white border-critical',
  };
  return <span className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md text-xs font-semibold border ${tones[tone]}`}>{children}</span>;
}

function Fact({ label, value, tone }: { label: string; value: React.ReactNode; tone?: 'bad' | 'warn' }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-secondary">{label}</dt>
      <dd className={`text-sm font-medium truncate ${tone === 'bad' ? 'text-critical' : tone === 'warn' ? 'text-warning' : 'text-on-surface'}`}>{value}</dd>
    </div>
  );
}

function DeviceCard({ device, now, onWatch, onLog }: {
  device: DeviceView; now: number; onWatch: () => void; onLog: () => void;
}) {
  const s = device.status;
  const online = isOnline(device, now);
  const recording = online ? s.recording : null;
  const parcel = online ? s.parcel : null;
  const system = s.system;
  const camera = s.camera;
  const uploads = s.uploads;
  const ramPercent = system?.ramTotalMb ? Math.round(((system.ramUsedMb ?? 0) / system.ramTotalMb) * 100) : null;
  const current = recording ?? parcel;

  return (
    <Card className={online ? '' : 'opacity-70'}>
      <div className="p-4 border-b border-border-subtle flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="font-headline-2 text-headline-2 text-on-surface truncate">{s.stationName || s.stationCode || 'Unassigned station'}</h3>
          <p className="text-xs text-secondary truncate">{[s.stationCode, s.deviceName, device.operatorEmail].filter(Boolean).join(' · ')}</p>
          <p className="text-xs text-secondary font-technical truncate" title={`Device ID ${device.deviceId}`}>Device {device.deviceId}</p>
        </div>
        <div className="flex items-center gap-1.5">
          {recording && <Pill tone="rec">REC {formatClock(recordingSeconds(recording, now))}</Pill>}
          <Pill tone={online ? 'good' : 'quiet'}>{online ? 'Online' : 'Offline'}</Pill>
        </div>
      </div>
      <div className="p-4 space-y-4">
        <div className="min-h-[72px]">
          {current ? (
            <>
              <p className="text-sm font-technical font-semibold text-on-surface truncate">{current.trackingId}</p>
              <p className="text-xs text-secondary truncate">{[current.marketplace, current.orderId].filter(Boolean).join(' · ') || 'No order details'}</p>
              {parcel?.items && parcel.items.length > 0 && (
                <p className="text-xs text-on-surface-variant mt-1 line-clamp-2">
                  {parcel.items.map((item) => `${item.sku} × ${item.quantity}`).join(', ')}
                </p>
              )}
            </>
          ) : (
            <p className="text-sm text-secondary">{online ? 'Waiting for the next parcel' : `Last seen ${new Date(device.lastHeartbeatAt).toLocaleString('en-GB')}`}</p>
          )}
        </div>
        <dl className="grid grid-cols-3 gap-3">
          <Fact label="Camera" tone={online && camera && !camera.connected ? 'bad' : undefined}
            value={!camera ? '–' : camera.connected ? `${camera.height || '?'}p ${Math.round(camera.fps || 0)} fps` : 'Not connected'} />
          <Fact label="Quality" value={s.quality ? `${s.quality.profile}${s.quality.hardwareEncoder ? '' : ' · software'}` : '–'} />
          <Fact label="Uploads" tone={uploads?.failed ? 'bad' : uploads?.pending ? 'warn' : undefined}
            value={!uploads ? '–' : uploads.uploadingTrackingId ? `${Math.round(uploads.progress ?? 0)}% · ${uploads.pending} left`
              : uploads.failed ? `${uploads.failed} failed` : `${uploads.pending ?? 0} pending`} />
          <Fact label="CPU" tone={(system?.cpuPercent ?? 0) > 90 ? 'warn' : undefined}
            value={system ? `${Math.round(system.cpuPercent ?? 0)}%` : '–'} />
          <Fact label="RAM" tone={(ramPercent ?? 0) > 90 ? 'warn' : undefined} value={ramPercent === null ? '–' : `${ramPercent}%`} />
          <Fact label="Free disk" tone={system && (system.diskFreeMb ?? -1) >= 0 && (system.diskFreeMb ?? 0) < 2048 ? 'bad' : undefined}
            value={formatDisk(system?.diskFreeMb)} />
        </dl>
        {online && camera?.error && <p className="text-xs text-critical">{camera.error}</p>}
        {online && s.timeVerified === false && <p className="text-xs text-warning">Recordings are stamped with this PC&apos;s clock: it has not reached the server yet.</p>}
        <div className="flex items-center justify-between gap-2 pt-1">
          <p className="text-xs text-secondary">App {s.version || '–'}</p>
          <div className="flex gap-2">
            <button type="button" onClick={onLog} className="min-h-11 px-3 rounded-lg border border-border-subtle text-sm font-semibold text-on-surface hover:bg-surface-container-low cursor-pointer">Activity log</button>
            <button type="button" onClick={onWatch} disabled={!online} className="min-h-11 px-3 rounded-lg bg-primary text-white text-sm font-semibold disabled:opacity-40 disabled:cursor-default cursor-pointer">Watch live</button>
          </div>
        </div>
      </div>
    </Card>
  );
}

function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  const panelRef = useDialogBehavior(true, onClose);
  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center p-4 bg-black/60 overflow-y-auto" onMouseDown={backdropClose(onClose)}>
      <div ref={panelRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label={title}
        className="w-full max-w-2xl rounded-2xl bg-surface-card border border-border-subtle shadow-2xl p-5 my-auto">
        <div className="flex items-center justify-between gap-3 mb-3">
          <h3 className="font-headline-2 text-headline-2 text-on-surface truncate">{title}</h3>
          <button type="button" onClick={onClose} className="min-h-11 px-3 rounded-lg border border-border-subtle text-sm font-semibold cursor-pointer">Close</button>
        </div>
        {children}
      </div>
    </div>
  );
}

function PreviewDialog({ device, onClose }: { device: DeviceView; onClose: () => void }) {
  const [frame, setFrame] = useState<{ jpeg: string; at: number } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [ended, setEnded] = useState(false);
  const [run, setRun] = useState(0);

  useEffect(() => openEventStream(
    `${API_URL}/api/admin/station-monitor/${device.deviceId}/preview`,
    (message) => {
      if (message.type === 'frame') {
        setProblem(null);
        setFrame({ jpeg: message.jpeg, at: Date.now() });
      } else if (message.type === 'error') setProblem(message.error);
      else if (message.type === 'ended') {
        setProblem(message.error);
        setEnded(true);
      }
    },
    (state, error) => {
      if (state === 'retrying' && error) setProblem(error);
    },
  ), [device.deviceId, run]);

  return (
    <Dialog title={`Live: ${device.status.stationName || device.status.stationCode || 'station'}`} onClose={onClose}>
      <div className="aspect-video w-full rounded-lg bg-black flex items-center justify-center overflow-hidden">
        {frame
          ? <img src={`data:image/jpeg;base64,${frame.jpeg}`} alt="Live camera of this packing station" className="w-full h-full object-contain" />
          : <p className="text-sm text-white/70" role="status">{problem || 'Waiting for the station to send its camera…'}</p>}
      </div>
      {frame && problem && <p className="text-xs text-warning mt-2">{problem}</p>}
      {ended && (
        <button type="button" onClick={() => { setEnded(false); setProblem(null); setFrame(null); setRun((n) => n + 1); }}
          className="mt-2 min-h-11 px-3 rounded-lg bg-primary text-white text-sm font-semibold cursor-pointer">Watch again</button>
      )}
      <p className="text-xs text-secondary mt-2">Low-resolution preview, about two pictures a second. It is not stored. The packer sees that someone is watching, and each viewing is written to the audit log.</p>
    </Dialog>
  );
}

interface LogEntry { id: number; level: string; message: string; at: string }

function LogDialog({ device, onClose }: { device: DeviceView; onClose: () => void }) {
  const [level, setLevel] = useState('');
  const [entries, setEntries] = useState<LogEntry[]>([]);
  const [cursor, setCursor] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (after: number | null) => {
    setLoading(true);
    setError(null);
    try {
      const query = new URLSearchParams({ limit: '50', ...(level ? { level } : {}), ...(after ? { cursor: String(after) } : {}) });
      const res = await authFetch(`${API_URL}/api/admin/station-monitor/${device.deviceId}/events?${query}`);
      if (!res.ok) throw new Error('The log could not be loaded');
      const data = await res.json();
      setEntries((previous) => (after ? [...previous, ...data.events] : data.events));
      setCursor(data.nextCursor);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The log could not be loaded');
    } finally {
      setLoading(false);
    }
  }, [device.deviceId, level]);

  useEffect(() => { void load(null); }, [load]);

  return (
    <Dialog title={`Activity: ${device.status.stationName || device.status.stationCode || 'station'}`} onClose={onClose}>
      <label className="flex items-center gap-2 text-sm text-secondary mb-3">
        Show
        <select value={level} onChange={(e) => setLevel(e.target.value)} className="min-h-11 rounded-lg border border-border-subtle bg-surface-card px-3 text-on-surface">
          <option value="">Everything</option>
          <option value="WARN">Warnings</option>
          <option value="ERROR">Errors</option>
        </select>
      </label>
      <div className="max-h-[55vh] overflow-y-auto divide-y divide-border-subtle">
        {entries.map((entry) => (
          <div key={entry.id} className="py-2 flex gap-3">
            <time className="text-xs text-secondary font-technical shrink-0 w-32">{new Date(entry.at).toLocaleString('en-GB')}</time>
            <p className={`text-sm break-words min-w-0 ${entry.level === 'ERROR' ? 'text-critical' : entry.level === 'WARN' ? 'text-warning' : 'text-on-surface'}`}>{entry.message}</p>
          </div>
        ))}
        {!loading && !error && entries.length === 0 && <p className="py-6 text-sm text-secondary text-center">Nothing logged.</p>}
      </div>
      {error && <p className="text-sm text-critical mt-2">{error}</p>}
      {(cursor || loading) && (
        <button type="button" disabled={loading} onClick={() => void load(cursor)} className="mt-3 min-h-11 px-4 rounded-lg border border-border-subtle text-sm font-semibold disabled:opacity-50 cursor-pointer">
          {loading ? 'Loading…' : 'Older entries'}
        </button>
      )}
    </Dialog>
  );
}

export default function LiveStations() {
  const [devices, setDevices] = useState<DeviceView[] | null>(null);
  const [connection, setConnection] = useState<StreamState>('connecting');
  const [error, setError] = useState<string | null>(null);
  const [clockOffset, setClockOffset] = useState(0);
  const [tick, setTick] = useState(() => Date.now());
  const [watching, setWatching] = useState<string | null>(null);
  const [logFor, setLogFor] = useState<string | null>(null);

  useEffect(() => openEventStream(
    `${API_URL}/api/admin/station-monitor/stream`,
    (message) => {
      if (message.type === 'error') { setError(message.error); return; }
      if (message.type === 'snapshot') setClockOffset(message.serverTimeMs - Date.now());
      setDevices((previous) => applyMessage(previous, message));
    },
    (state, problem) => {
      setConnection(state);
      if (state === 'open') setError(null);
      else if (problem) setError(problem);
    },
  ), []);

  const anyRecording = devices?.some((d) => d.online && d.status.recording);
  useEffect(() => {
    // Every second only while a recording timer is on screen.
    const timer = window.setInterval(() => setTick(Date.now()), anyRecording ? 1000 : 10_000);
    return () => window.clearInterval(timer);
  }, [anyRecording]);

  const now = Math.max(tick, Date.now()) + clockOffset;
  const sorted = useMemo(() => sortDevices(devices ?? []), [devices]);
  const totals = summarize(sorted, now);
  const byId = (id: string | null) => sorted.find((d) => d.deviceId === id) ?? null;
  const watched = byId(watching);
  const logged = byId(logFor);

  return (
    <div className="flex-1 flex flex-col min-h-screen bg-surface-bg">
      <PageHeader
        title="Live Stations"
        description={devices ? `${totals.online} online · ${totals.recording} recording · ${totals.pending} uploads waiting` : 'Packing stations running the Windows app'}
        actions={<Pill tone={connection === 'open' ? 'good' : 'warn'}>{connection === 'open' ? 'Live' : 'Reconnecting…'}</Pill>}
      />
      <main className="flex-1 overflow-y-auto p-gutter space-y-4">
        {error && <div className="p-4 bg-critical/10 text-critical border border-critical/20 rounded-lg text-sm" role="alert">{error}</div>}
        {!devices && !error && (
          <div className="grid gap-4 md:grid-cols-2 2xl:grid-cols-3" aria-busy="true">
            {[0, 1, 2].map((i) => <Card key={i}><div className="h-64 animate-pulse bg-surface-container/40" /></Card>)}
          </div>
        )}
        {devices && sorted.length === 0 && (
          <EmptyState icon="desktop_windows" title="No station has reported yet" hint="Install the Windows station app on a packing PC and sign in there. It appears here within a few seconds." />
        )}
        <div className="grid gap-4 md:grid-cols-2 2xl:grid-cols-3">
          {sorted.map((device) => (
            <DeviceCard key={device.deviceId} device={device} now={now}
              onWatch={() => setWatching(device.deviceId)} onLog={() => setLogFor(device.deviceId)} />
          ))}
        </div>
      </main>
      {watched && <PreviewDialog device={watched} onClose={() => setWatching(null)} />}
      {logged && <LogDialog device={logged} onClose={() => setLogFor(null)} />}
    </div>
  );
}
