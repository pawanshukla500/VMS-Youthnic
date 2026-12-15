// Heads-up when a scan does not link to exactly one verified shipment:
// several plausible shipments share the fragment, or none matches yet.
// Nothing is recorded or linked until the operator picks a shipment,
// rescans, or explicitly records anyway (unmatched scans only). The first
// action is focused so the scanner's Enter confirms it.
export function ScanMatchAlert({
  scannedCode,
  candidates,
  notFound,
  onPick,
  onRecordAnyway,
  onRescan,
}: {
  scannedCode: string;
  candidates: string[];
  notFound: boolean;
  onPick: (canonicalTrackingId: string) => void;
  /** Only for unmatched scans: record under the scanned id, link later. */
  onRecordAnyway?: () => void;
  onRescan: () => void;
}) {
  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onRescan();
      return;
    }
    if (e.key !== 'Tab') return;
    // Keep Tab inside the dialog's actions while it is open.
    const focusables = Array.from(
      e.currentTarget.querySelectorAll<HTMLElement>('button:not([disabled])'),
    );
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };

  return (
    <div
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="scan-match-title"
      aria-describedby="scan-match-reason"
      onKeyDown={handleKeyDown}
      className="fixed inset-0 z-[76] flex items-center justify-center p-4 bg-black/60 overflow-y-auto"
    >
      <div className="w-full max-w-lg max-h-full flex flex-col rounded-2xl bg-surface-card border-2 border-warning shadow-2xl overflow-hidden">
        <div className="bg-warning text-black px-5 py-3 flex items-center gap-3">
          <span className="material-symbols-outlined text-[32px]" aria-hidden="true">help</span>
          <p id="scan-match-title" className="text-xl font-extrabold uppercase tracking-wide leading-tight">
            {notFound ? 'Shipment not found yet' : 'Confirm the shipment'}
          </p>
        </div>
        <div className="p-5 space-y-3 min-h-0 overflow-y-auto">
          <p className="font-technical text-lg font-bold text-on-surface break-all bg-surface-container rounded-lg px-3 py-2">
            {scannedCode || '(empty)'}
          </p>
          <p id="scan-match-reason" className="text-sm text-on-surface">
            {notFound
              ? 'No verified shipment matches this scan yet. Scan the full courier AWB on the shipping label, or record anyway and the video links when the shipment appears.'
              : 'More than one shipment matches this scan. Pick the right one — recording starts only for the shipment you confirm.'}
          </p>
          {candidates.length > 0 && (
            <div className="space-y-2">
              {candidates.map((candidate, index) => (
                <button
                  key={candidate}
                  type="button"
                  autoFocus={index === 0}
                  onClick={() => onPick(candidate)}
                  className="min-h-11 w-full text-left font-technical font-bold text-on-surface bg-surface-container hover:bg-primary/10 border border-border-subtle rounded-lg px-3 py-2.5 break-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary cursor-pointer"
                >
                  {candidate}
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="px-5 pb-5 flex flex-wrap gap-2 shrink-0">
          <button
            type="button"
            autoFocus={candidates.length === 0}
            onClick={onRescan}
            className="min-h-11 inline-flex items-center px-4 py-2.5 rounded-lg bg-primary text-white font-semibold text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary cursor-pointer"
          >
            Rescan parcel label
          </button>
          {onRecordAnyway && (
            <button
              type="button"
              onClick={onRecordAnyway}
              className="min-h-11 inline-flex items-center px-4 py-2.5 rounded-lg border border-border-subtle text-on-surface font-semibold text-sm hover:bg-surface-container-low focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary cursor-pointer"
            >
              Record with scanned ID anyway
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
