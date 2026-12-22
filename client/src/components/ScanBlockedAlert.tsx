import { SCAN_BLOCK_ALERT_MS, type ScanBlock } from '../utils/scanBlock';

// Red warning for a Flipkart / Myntra parcel: nothing is recorded for it.
// Closes itself; tap / Esc / the next scan close it sooner. Never takes focus
// away from the scan input.
export function ScanBlockedAlert({ code, block, recorded, onClose }: {
  code: string;
  block: ScanBlock;
  /** A video of this parcel was recorded before the refusal was known. */
  recorded?: boolean;
  onClose: () => void;
}) {
  return (
    <div
      role="alert"
      aria-labelledby="scan-blocked-title"
      aria-describedby="scan-blocked-reason"
      className="fixed inset-0 z-[76] flex items-center justify-center p-4 bg-black/60 overflow-y-auto"
      onMouseDown={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <div className="w-full max-w-lg rounded-2xl bg-surface-card border-4 border-critical shadow-2xl max-h-[calc(100dvh-2rem)] flex flex-col overflow-hidden my-auto">
        <div className="bg-critical text-white px-5 py-3 flex items-center gap-3">
          <span className="material-symbols-outlined text-[32px]" aria-hidden="true">block</span>
          <p id="scan-blocked-title" className="text-xl font-extrabold uppercase tracking-wide leading-tight">
            {block.account ? `${block.account} · ${block.marketplace}` : block.marketplace}
          </p>
        </div>
        <div className="p-5 space-y-3 overflow-y-auto min-h-0">
          <p id="scan-blocked-reason" className="text-lg font-bold text-on-surface">{block.message}</p>
          <p className="font-technical text-lg font-bold text-on-surface break-all bg-surface-container rounded-lg px-3 py-2">{code}</p>
          <p className="text-xs text-on-surface-variant">
            {recorded
              ? 'A video was recorded before this was known. Record this parcel again in the Flipkart VMS application.'
              : 'Nothing was recorded for this parcel. Scan the next one.'}
          </p>
        </div>
        <div className="h-1.5 bg-critical/20" aria-hidden="true">
          <div className="h-full bg-critical multi-item-countdown" style={{ animationDuration: `${SCAN_BLOCK_ALERT_MS}ms` }} />
        </div>
      </div>
    </div>
  );
}
