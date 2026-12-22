// The packing page "Desktop App" button: which Windows app to install, with its
// version, so nobody downloads the older one by accident.
import { useEffect, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import {
  desktopDownloadFileUrl,
  getDesktopDownloadInfo,
  requestDesktopDownloadTicket,
  stationDownloadFileUrl,
  type DesktopDownloadInfo,
} from '../utils/desktopDownload';

export default function DesktopAppMenu({ onDone }: { onDone: () => void }) {
  const [open, setOpen] = useState(false);
  const [info, setInfo] = useState<DesktopDownloadInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);

  // A scan moves focus back to the scan box: the menu gets out of the way.
  useEffect(() => {
    if (!open) return;
    const outside = (event: Event) => {
      if (!boxRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setOpen(false);
      onDone();
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [open, onDone]);

  const toggle = async () => {
    if (open) {
      setOpen(false);
      onDone();
      return;
    }
    setOpen(true);
    setInfo(null);
    try {
      setInfo(await getDesktopDownloadInfo());
    } catch (err) {
      setOpen(false);
      toast.error(err instanceof Error ? err.message : 'Download check failed');
    }
  };

  const downloadStation = (file: string) => {
    window.location.href = stationDownloadFileUrl(file);
    toast.success('Downloading PVMS Station');
    setOpen(false);
    onDone();
  };

  // The older app needs a single-use ticket: a plain navigation carries no login.
  const downloadClassic = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const { ticket } = await requestDesktopDownloadTicket();
      window.location.href = desktopDownloadFileUrl(ticket);
      toast.success('Downloading desktop installer');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Download failed');
    } finally {
      setBusy(false);
      setOpen(false);
      onDone();
    }
  };

  const item = 'w-full min-h-11 text-left rounded-lg px-3 py-2 hover:bg-surface-container-low transition-colors disabled:opacity-40 disabled:cursor-wait';

  return (
    <div ref={boxRef} className="relative">
      <button
        type="button"
        onClick={toggle}
        aria-expanded={open}
        aria-label="Desktop App"
        title="Install the PVMS packing app for Windows"
        className="flex items-center gap-1.5 min-h-11 px-2 rounded-lg font-body-sm text-body-sm text-primary hover:opacity-80 transition-opacity"
      >
        <span aria-hidden="true" className="material-symbols-outlined text-body-sm">download</span>
        <span className="hidden md:inline">Desktop App</span>
      </button>
      {open && (
        <div className="fixed left-20 right-3 z-30 mt-1 md:absolute md:left-auto md:right-0 md:top-full md:w-72 rounded-xl border border-border-subtle bg-surface-card p-1.5 shadow-lg">
          {!info && <p className="px-3 py-2 font-body-sm text-body-sm text-on-surface-variant">Checking versions…</p>}
          {info && !info.station && !info.available && (
            <p className="px-3 py-2 font-body-sm text-body-sm text-on-surface-variant">No installer is published yet.</p>
          )}
          {info?.station && (
            <button type="button" className={item} onClick={() => downloadStation(info.station!.file)}>
              <span className="block font-body-sm text-body-sm font-semibold text-on-surface">PVMS Station {info.station.version}</span>
              <span className="block font-metadata text-metadata text-on-surface-variant">
                The new packing app. Lighter on the PC. Windows or antivirus may ask before it runs.
              </span>
            </button>
          )}
          {info?.available && (
            <button type="button" className={item} onClick={downloadClassic} disabled={busy}>
              <span className="block font-body-sm text-body-sm font-semibold text-on-surface">
                {busy ? 'Preparing…' : `Older desktop app ${info.version ?? ''}`}
              </span>
              <span className="block font-metadata text-metadata text-on-surface-variant">
                This web page in its own window.
              </span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
