import useSWR from 'swr';
import { authFetch } from '../utils/authFetch';
import { getApiBaseUrl } from '../utils/apiBase';

interface Evidence {
  startedAt: string | null;
  endedAt: string | null;
  itemEvents: { lineIndex: number; sku: string; title: string | null; quantity: number; verified: boolean; at: string; offsetMs: number | null }[];
  images: { id: string; capturedAt: string; offsetMs: number | null; url: string }[];
}

const fetcher = async (url: string): Promise<Evidence> => {
  const res = await authFetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
};

const time = (value: string | null) => (value ? new Date(value).toLocaleTimeString('en-GB', { hour12: false }) : '—');
const offset = (ms: number | null) =>
  ms === null ? '' : `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;

// Recording times, the packer's item ticks and the photos of one video.
export default function RecordingEvidence({ videoId, onSeek }: { videoId: string; onSeek: (seconds: number) => void }) {
  const { data, error, isLoading } = useSWR(`${getApiBaseUrl()}/api/recordings/${videoId}/evidence`, fetcher, {
    revalidateOnFocus: false,
  });

  return (
    <div className="p-card-padding border-t border-border-subtle flex flex-col gap-3">
      <p className="font-metadata text-metadata text-secondary">Packing record</p>
      {isLoading && <p className="text-sm text-secondary" role="status">Loading…</p>}
      {error && <p className="text-sm text-critical">Could not load the packing record ({error.message}).</p>}
      {data && (
        <>
          <p className="font-technical text-body-sm text-on-surface">
            Started {time(data.startedAt)} · Ended {time(data.endedAt)}
          </p>
          {data.itemEvents.length === 0 ? (
            <p className="text-sm text-secondary">No item ticks were recorded.</p>
          ) : (
            <ul className="flex flex-col divide-y divide-border-subtle border border-border-subtle rounded">
              {data.itemEvents.map((event, index) => (
                <li key={`${event.at}-${index}`}>
                  <button
                    type="button"
                    onClick={() => event.offsetMs !== null && onSeek(event.offsetMs / 1000)}
                    title="Jump to this moment in the video"
                    className="w-full flex items-center gap-2 px-2 py-1.5 text-left text-sm hover:bg-surface-variant transition-colors"
                  >
                    <span className={`material-symbols-outlined text-[16px] ${event.verified ? 'text-success' : 'text-warning'}`}>
                      {event.verified ? 'check_circle' : 'remove_circle'}
                    </span>
                    <span className="flex-1 truncate text-on-surface">
                      {event.title || event.sku} × {event.quantity}
                      {event.verified ? '' : ' (unmarked)'}
                    </span>
                    <span className="font-technical text-secondary shrink-0">{time(event.at)} · {offset(event.offsetMs)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {data.images.length > 0 && (
            <div className="grid grid-cols-3 gap-2">
              {data.images.map((image) => (
                <a key={image.id} href={image.url} target="_blank" rel="noreferrer" className="block rounded border border-border-subtle overflow-hidden bg-surface-container">
                  <img src={image.url} alt={`Parcel photo taken at ${time(image.capturedAt)}`} className="w-full aspect-video object-cover" />
                </a>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}
