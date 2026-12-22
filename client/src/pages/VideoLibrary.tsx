import React, { useState, useEffect, useRef } from 'react';
import useSWR from 'swr';
import { authFetch } from '../utils/authFetch';
import { getApiBaseUrl } from '../utils/apiBase';
import toast from 'react-hot-toast';
import { backdropClose, ConfirmDialog, useDialogBehavior } from '../components/ui';
import RecordingEvidence from '../components/RecordingEvidence';

const fetcher = async (url: string) => {
  const res = await authFetch(url);
  if (!res.ok) throw new Error(`Videos failed (HTTP ${res.status})`);
  return res.json();
};

export default function VideoLibrary() {
  const [selectedVideo, setSelectedVideo] = useState<any>(null);
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [playbackRate, setPlaybackRate] = useState<number>(1);
  // Public share link of the selected video (anyone with it can watch).
  const [shareInfo, setShareInfo] = useState<{ active: boolean; url?: string; viewCount?: number } | null>(null);
  const [shareBusy, setShareBusy] = useState(false);
  const videoRef = useRef<HTMLVideoElement>(null);
  
  const [search, setSearch] = useState('');
  const [station, setStation] = useState('All Stations');
  const [reviewStatus, setReviewStatus] = useState('All Statuses');
  const [marketplace, setMarketplace] = useState('All Marketplaces');
  const [page, setPage] = useState(1);
  const limit = 20;

  const defaultExportTo = () => {
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };
  const defaultExportFrom = () => {
    const d = new Date(Date.now() - 6 * 24 * 3600 * 1000);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };
  const [isExporting, setIsExporting] = useState(false);
  const [isExportBusy, setIsExportBusy] = useState(false);
  const [exportFrom, setExportFrom] = useState(defaultExportFrom);
  const [exportTo, setExportTo] = useState(defaultExportTo);
  const closeDrawer = () => { setSelectedVideo(null); setVideoUrl(null); };
  const exportPanelRef = useDialogBehavior(isExporting, () => setIsExporting(false));
  const drawerPanelRef = useDialogBehavior(Boolean(selectedVideo), closeDrawer);
  const [confirmAction, setConfirmAction] = useState<null | 'revoke' | 'delete'>(null);

  const API_URL = getApiBaseUrl();
  
  const query = new URLSearchParams();
  if (search) query.append('search', search);
  if (station && station !== 'All Stations') query.append('station', station);
  if (reviewStatus && reviewStatus !== 'All Statuses') query.append('reviewStatus', reviewStatus);
  if (marketplace && marketplace !== 'All Marketplaces') query.append('marketplace', marketplace);
  query.append('page', page.toString());
  query.append('limit', limit.toString());

  const { data, error, isLoading, mutate } = useSWR(`${API_URL}/api/videos?${query.toString()}`, fetcher, {
    keepPreviousData: true
  });

  const videos = data?.videos || data || [];
  const marketplaces = data?.marketplaces || [];
  const totalCount = data?.total || videos.length;
  const totalPages = Math.ceil(totalCount / limit) || 1;
  const isUploaded = (status?: string) => ['uploaded', 'completed'].includes((status || '').toLowerCase());

  useEffect(() => {
    let cancelled = false;
    setShareInfo(null);
    if (selectedVideo?.id) {
      authFetch(`${API_URL}/api/videos/${selectedVideo.id}/share`)
        .then((res) => (res.ok ? res.json() : null))
        .then((body) => {
          if (!cancelled && body) setShareInfo(body);
        })
        .catch(() => undefined);
    }
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedVideo?.id]);

  useEffect(() => {
    let cancelled = false;
    if (selectedVideo && selectedVideo.id && isUploaded(selectedVideo.status)) {
      authFetch(`${API_URL}/api/videos/${selectedVideo.id}/playback`)
        .then(async (res) => {
          if (!res.ok) throw new Error(`Playback failed (HTTP ${res.status})`);
          return res.json();
        })
        .then((body) => {
          if (!cancelled && typeof body?.url === 'string') setVideoUrl(body.url);
        })
        .catch((err) => {
          console.error('Error fetching playback URL:', err);
          if (!cancelled) setVideoUrl(selectedVideo.url || null);
        });
    } else if (selectedVideo && selectedVideo.url) {
      setVideoUrl(selectedVideo.url);
    } else {
      setVideoUrl(null);
    }
    return () => { cancelled = true; };
  }, [selectedVideo, API_URL]);

  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.playbackRate = playbackRate;
    }
  }, [playbackRate, videoUrl]);

  const handleUpdateReviewStatus = async (status: string) => {
    if (!selectedVideo) return;
    const API_URL = getApiBaseUrl();
    try {
      await authFetch(`${API_URL}/api/videos/${selectedVideo.id}/review`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status })
      });
      // Update local state optimistically
      setSelectedVideo({ ...selectedVideo, reviewStatus: status });
      mutate(); // Re-fetch the list
      toast.success(`Video marked as ${status}`);
    } catch (err) {
      console.error('Failed to update review status', err);
      toast.error('Failed to update status');
    }
  };

  const handleExport = async () => {
    setIsExporting(true);
  };

  const handleExportDownload = async () => {
    const query = new URLSearchParams();
    if (search) query.append('search', search);
    if (station && station !== 'All Stations') query.append('station', station);
    if (reviewStatus && reviewStatus !== 'All Statuses') query.append('reviewStatus', reviewStatus);
    if (marketplace && marketplace !== 'All Marketplaces') query.append('marketplace', marketplace);
    if (exportFrom) query.append('from', exportFrom);
    if (exportTo) query.append('to', exportTo);
    setIsExportBusy(true);
    try {
      const res = await authFetch(`${API_URL}/api/videos/report?${query.toString()}`);
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        throw new Error(data?.error || `Export failed with status ${res.status}`);
      }
      const disposition = res.headers.get('Content-Disposition') || '';
      const fileMatch = disposition.match(/filename="([^"]+)"/);
      const blob = await res.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileMatch ? fileMatch[1] : 'videos-report.xlsx';
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.URL.revokeObjectURL(url);
      toast.success('Report downloaded');
      setIsExporting(false);
    } catch (err: any) {
      console.error('Failed to export', err);
      toast.error(err instanceof Error ? err.message : 'Failed to export report');
    } finally {
      setIsExportBusy(false);
    }
  };

  // Public link: opens without a VMS login, shows only this video.
  const handleCopyLink = async () => {
    if (!selectedVideo?.id) {
      toast.error('Select a video first');
      return;
    }
    setShareBusy(true);
    try {
      const res = await authFetch(`${API_URL}/api/videos/${selectedVideo.id}/share`, { method: 'POST' });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || typeof body?.url !== 'string') throw new Error(body?.error || `Could not create link (HTTP ${res.status})`);
      setShareInfo((prev) => ({ ...(prev || {}), active: true, url: body.url }));
      try {
        await navigator.clipboard.writeText(body.url);
        toast.success('Public link copied — anyone with this link can watch this video (no login)');
      } catch {
        toast('Public link ready — copy it from the box below', { duration: 6000 });
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not create link');
    } finally {
      setShareBusy(false);
    }
  };

  const handleRevokeLink = async () => {
    if (!selectedVideo?.id) return;
    setShareBusy(true);
    try {
      const res = await authFetch(`${API_URL}/api/videos/${selectedVideo.id}/share`, { method: 'DELETE' });
      if (!res.ok) throw new Error(`Could not turn off link (HTTP ${res.status})`);
      setShareInfo({ active: false });
      toast.success('Public link turned off');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not turn off link');
    } finally {
      setShareBusy(false);
    }
  };

  const handleDownload = async () => {
    if (!selectedVideo) {
      toast.error('Select a video first');
      return;
    }

    if (!API_URL) {
      toast.error('API URL is not configured');
      return;
    }

    if (!isUploaded(selectedVideo.status)) {
      toast.error('Video URL is not ready yet');
      return;
    }

    try {
      const res = await authFetch(`${API_URL}/api/videos/${selectedVideo.id}/download`);
      if (!res.ok) throw new Error(`Download failed with status ${res.status}`);
      const blob = await res.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${selectedVideo.order_id || selectedVideo.tracking_id || selectedVideo.id || 'video'}.mp4`;
      a.click();
      window.URL.revokeObjectURL(url);
      toast.success('Download started');
    } catch(err) {
      console.error('Download failed', err);
      toast.error('Download failed');
    }
  };

  const handleDeleteVideo = async () => {
    if (!selectedVideo) return;

    try {
      const res = await authFetch(`${API_URL}/api/videos/${selectedVideo.id}`, {
        method: 'DELETE'
      });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        throw new Error(data?.error || 'Delete failed');
      }
      
      toast.success('Video deleted');
      mutate();
      setSelectedVideo(null);
      setVideoUrl(null);
    } catch (err) {
      console.error('Failed to delete', err);
      toast.error(err instanceof Error ? err.message : 'Failed to delete video');
    }
  };

  return (
    <div className="flex-1 flex flex-col min-h-screen relative bg-surface-bg overflow-hidden">
      {/* TopNavBar */}
      <header className="bg-surface-container-lowest flex flex-col sm:flex-row sm:justify-between sm:items-center gap-3 px-gutter py-3 min-h-[64px] border-b border-border-subtle shrink-0">
        <div className="flex items-center gap-6 min-w-0">
          <h2 className="font-headline-1 text-headline-1 text-on-background">Video Library</h2>
        </div>
        <div className="flex items-center gap-4">
          <button onClick={handleExport} className="flex items-center gap-2 bg-primary text-on-primary px-4 py-2 rounded-lg font-medium hover:bg-primary/90 transition-colors shadow-sm">
            <span className="material-symbols-outlined text-sm">download</span>
            Export Report
          </button>
        </div>
      </header>

      {isExporting && (
        <div ref={exportPanelRef} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="export-report-title" onMouseDown={backdropClose(() => setIsExporting(false))} className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 overflow-y-auto">
          <div className="bg-surface-card border border-border-subtle rounded-2xl shadow-lg w-full max-w-md my-auto">
            <div className="flex items-center gap-3 p-5 border-b border-border-subtle">
              <span className="material-symbols-outlined text-primary">download</span>
              <div>
                <h3 id="export-report-title" className="font-headline-2 text-headline-2 text-on-surface">Export Report</h3>
                <p className="font-body-sm text-body-sm text-secondary">Excel (.xlsx) — uses the current search and filters.</p>
              </div>
            </div>
            <div className="p-5 flex flex-col gap-4">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="export-from" className="block font-body-sm text-body-sm font-medium text-on-surface mb-1">From date</label>
                  <input
                    id="export-from"
                    type="date"
                    value={exportFrom}
                    max={exportTo}
                    onChange={(e) => setExportFrom(e.target.value)}
                    className="w-full bg-surface-container-lowest border border-border-subtle rounded-lg px-3 py-2 font-body-sm text-body-sm text-on-surface focus:ring-2 focus:ring-primary focus:outline-none"
                  />
                </div>
                <div>
                  <label htmlFor="export-to" className="block font-body-sm text-body-sm font-medium text-on-surface mb-1">To date</label>
                  <input
                    id="export-to"
                    type="date"
                    value={exportTo}
                    min={exportFrom}
                    onChange={(e) => setExportTo(e.target.value)}
                    className="w-full bg-surface-container-lowest border border-border-subtle rounded-lg px-3 py-2 font-body-sm text-body-sm text-on-surface focus:ring-2 focus:ring-primary focus:outline-none"
                  />
                </div>
              </div>
              <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setIsExporting(false)}
                  disabled={isExportBusy}
                  className="px-4 py-2 rounded-lg font-medium text-sm text-secondary hover:bg-surface-container-high transition-colors disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleExportDownload}
                  disabled={isExportBusy}
                  className="bg-primary text-on-primary px-4 py-2 rounded-lg font-medium text-sm hover:bg-primary/90 transition-colors disabled:opacity-50 flex items-center gap-2"
                >
                  <span className="material-symbols-outlined text-sm">download</span>
                  {isExportBusy ? 'Preparing…' : 'Download .xlsx'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Main Content Area */}
      <main className="flex-1 flex flex-col p-gutter gap-4 overflow-hidden relative">
        {/* Filters and Search Bar */}
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 bg-surface-card p-4 rounded-lg border border-border-subtle shadow-sm shrink-0">
          <div className="flex items-center gap-4 flex-1">
            <div className="relative w-full max-w-md">
              <span className="material-symbols-outlined absolute left-3 top-1/2 -translate-y-1/2 text-on-surface-variant">search</span>
              <input 
                type="text" 
                placeholder="Search by Tracking ID, Order ID, Marketplace..."
                aria-label="Search videos" 
                className="w-full bg-surface-bg border border-border-heavy rounded pl-10 pr-4 py-2 font-body-sm text-body-sm text-on-surface focus:outline-none focus:border-primary focus:ring-1 focus:ring-primary placeholder:text-on-surface-variant" 
                value={search}
                onChange={e => { setSearch(e.target.value); setPage(1); }}
              />
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <div className="relative">
              <select
                aria-label="Filter by marketplace"
                value={marketplace}
                onChange={e => { setMarketplace(e.target.value); setPage(1); }}
                className="appearance-none bg-surface-bg border border-border-heavy rounded pl-4 pr-10 py-2 font-body-sm text-body-sm text-on-surface focus:outline-none focus:border-primary cursor-pointer hover:bg-surface-variant transition-colors"
              >
                <option>All Marketplaces</option>
                {marketplaces.map((item: any) => (
                  <option key={item.marketplace}>{item.marketplace}</option>
                ))}
              </select>
              <span className="material-symbols-outlined absolute right-3 top-1/2 -translate-y-1/2 text-on-surface-variant pointer-events-none text-sm">expand_more</span>
            </div>
            <div className="relative">
              <select
                aria-label="Filter by station"
                value={station}
                onChange={e => { setStation(e.target.value); setPage(1); }}
                className="appearance-none bg-surface-bg border border-border-heavy rounded pl-4 pr-10 py-2 font-body-sm text-body-sm text-on-surface focus:outline-none focus:border-primary cursor-pointer hover:bg-surface-variant transition-colors"
              >
                <option>All Stations</option>
                <option>PACK-01</option>
                <option>PACK-02</option>
                <option>PACK-03</option>
              </select>
              <span className="material-symbols-outlined absolute right-3 top-1/2 -translate-y-1/2 text-on-surface-variant pointer-events-none text-sm">expand_more</span>
            </div>
            <div className="relative">
              <select
                aria-label="Filter by status"
                value={reviewStatus}
                onChange={e => { setReviewStatus(e.target.value); setPage(1); }}
                className="appearance-none bg-surface-bg border border-border-heavy rounded pl-4 pr-10 py-2 font-body-sm text-body-sm text-on-surface focus:outline-none focus:border-primary cursor-pointer hover:bg-surface-variant transition-colors"
              >
                <option>All Statuses</option>
                <option>Uploaded</option>
                <option>Uploading</option>
                <option>Failed</option>
                <option>Disputed</option>
                <option>Resolved</option>
              </select>
              <span className="material-symbols-outlined absolute right-3 top-1/2 -translate-y-1/2 text-on-surface-variant pointer-events-none text-sm">expand_more</span>
            </div>
          </div>
        </div>

        {/* Data Table */}
        {isLoading && (
          <div role="status" className="flex-1 flex items-center justify-center bg-surface-card/80 backdrop-blur-md rounded-xl border border-border-subtle shadow-sm">
            <span className="material-symbols-outlined animate-spin text-primary text-5xl">progress_activity</span>
          </div>
        )}

        {error && (
          <div className="bg-error-container text-on-error-container p-4 rounded-lg flex items-start gap-3">
            <span className="material-symbols-outlined text-error">error</span>
            <p className="font-body-sm text-body-sm">{error.message || 'Error loading videos'}</p>
            <button type="button" onClick={() => void mutate()} className="ml-auto min-h-11 px-3 rounded-lg border border-error/30 font-semibold text-sm shrink-0">Retry</button>
          </div>
        )}

        {!isLoading && !error && (
          <div className="flex-1 bg-surface-card/80 backdrop-blur-md rounded-xl border border-border-subtle shadow-sm flex flex-col overflow-hidden animate-fade-in-up">
            <div className="flex-1 overflow-auto">
              <table className="w-full text-left border-collapse min-w-[1040px]">
              <thead className="sticky top-0 bg-surface-container-low z-10 shadow-sm">
                <tr>
                  <th className="p-4 font-metadata text-metadata text-secondary font-semibold border-b border-border-subtle w-12"></th>
                  <th className="p-4 font-metadata text-metadata text-secondary font-semibold border-b border-border-subtle">Tracking ID</th>
                  <th className="p-4 font-metadata text-metadata text-secondary font-semibold border-b border-border-subtle">Order ID</th>
                  <th className="p-4 font-metadata text-metadata text-secondary font-semibold border-b border-border-subtle">Marketplace</th>
                  <th className="p-4 font-metadata text-metadata text-secondary font-semibold border-b border-border-subtle">Date & Time</th>
                  <th className="p-4 font-metadata text-metadata text-secondary font-semibold border-b border-border-subtle">Duration</th>
                  <th className="p-4 font-metadata text-metadata text-secondary font-semibold border-b border-border-subtle">Packer</th>
                  <th className="p-4 font-metadata text-metadata text-secondary font-semibold border-b border-border-subtle">Station</th>
                  <th className="p-4 font-metadata text-metadata text-secondary font-semibold border-b border-border-subtle">Status</th>
                  <th className="p-4 border-b border-border-subtle w-12"></th>
                </tr>
              </thead>
              <tbody>
                {videos.length === 0 ? (
                  <tr>
                    <td colSpan={10} className="py-20 text-center">
                      <div className="flex flex-col items-center justify-center text-secondary">
                        <span className="material-symbols-outlined text-6xl mb-4 opacity-50">videocam_off</span>
                        <h3 className="font-headline-2 text-headline-2 text-on-surface mb-1">No videos found</h3>
                        <p className="font-body-sm text-body-sm">Try adjusting your search or filters.</p>
                      </div>
                    </td>
                  </tr>
                ) : (
                  videos.map((video: any) => (
                    <tr
                      key={video.id}
                      tabIndex={0}
                      aria-label={`Open video ${video.tracking_id || video.id}`}
                      className="group border-b border-border-subtle/50 hover:bg-surface-container-low transition-colors cursor-pointer"
                      onClick={() => setSelectedVideo(video)}
                      onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); setSelectedVideo(video); } }}
                    >
                      <td className="p-4">
                        <div className="w-12 h-8 bg-surface-container-high rounded flex items-center justify-center overflow-hidden relative border border-border-heavy">
                          <span className="material-symbols-outlined text-secondary relative z-10 text-xl" style={{fontVariationSettings: "'FILL' 1"}}>play_circle</span>
                        </div>
                      </td>
                      <td className="p-4 font-technical text-technical text-on-surface group-hover:text-primary transition-colors">{video.tracking_id || video.id}</td>
                      <td className="p-4 font-technical text-technical text-on-surface">{video.order_id || '-'}</td>
                      <td className="p-4 text-on-surface">{video.marketplace || 'Unassigned'}</td>
                      <td className="p-4 text-on-surface">
                        {video.date}<br/><span className="text-secondary font-metadata text-metadata">{video.time}</span>
                      </td>
                      <td className="p-4 text-on-surface font-technical text-technical">{video.duration}</td>
                      <td className="p-4 text-on-surface">{video.packer}</td>
                      <td className="p-4 text-on-surface font-technical text-technical">{video.station}</td>
                      <td className="p-4">
                        {isUploaded(video.status) ? (
                          <div className="flex flex-col gap-1">
                            <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-success/10 text-success text-[11px] font-medium w-max border border-success/20">
                              <span className="material-symbols-outlined text-[14px]">check_circle</span> Uploaded
                            </span>
                            {video.reviewStatus === 'disputed' && (
                              <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-critical/10 text-critical text-[11px] font-medium w-max border border-critical/20">
                                <span className="material-symbols-outlined text-[14px]">report</span> Disputed
                              </span>
                            )}
                            {video.reviewStatus === 'resolved' && (
                              <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-surface-variant text-secondary text-[11px] font-medium w-max border border-border-heavy">
                                <span className="material-symbols-outlined text-[14px]">done_all</span> Resolved
                              </span>
                            )}
                          </div>
                        ) : (
                          <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-surface-container-high text-warning text-[11px] font-medium w-max">
                            <div className="w-1.5 h-1.5 rounded-full bg-warning animate-pulse"></div> Uploading...
                          </span>
                        )}
                      </td>
                      <td className="p-4 text-right">
                        <button
                          type="button"
                          title="Open details" aria-label="Open video details"
                          onClick={(event) => {
                            event.stopPropagation();
                            setSelectedVideo(video);
                          }}
                          className="min-h-11 min-w-11 inline-flex items-center justify-center p-2.5 text-secondary hover:text-primary hover:bg-surface-variant rounded-full transition-colors"
                        >
                          <span className="material-symbols-outlined">more_vert</span>
                        </button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
          {/* Pagination */}
          <div className="bg-surface border-t border-border-subtle p-4 flex items-center justify-between">
            <span className="font-metadata text-metadata text-secondary">
              Showing {videos.length > 0 ? (page - 1) * limit + 1 : 0} to {Math.min(page * limit, totalCount)} of {totalCount} entries
            </span>
            <div className="flex items-center gap-2">
              <button 
                aria-label="Previous page" onClick={() => setPage(p => Math.max(1, p - 1))}
                disabled={page === 1}
                className="min-h-11 min-w-11 inline-flex items-center justify-center p-2.5 rounded border border-border-subtle text-secondary hover:bg-surface-variant disabled:opacity-50"
              >
                <span className="material-symbols-outlined text-sm">chevron_left</span>
              </button>
              <span className="w-8 h-8 rounded bg-primary text-on-primary font-medium text-sm flex items-center justify-center" aria-current="page">{page}</span>
              <button 
                aria-label="Next page" onClick={() => setPage(p => Math.min(totalPages, p + 1))}
                disabled={page >= totalPages}
                className="min-h-11 min-w-11 inline-flex items-center justify-center p-2.5 rounded border border-border-subtle text-secondary hover:bg-surface-variant disabled:opacity-50"
              >
                <span className="material-symbols-outlined text-sm">chevron_right</span>
              </button>
            </div>
          </div>
          </div>
        )}
      </main>

      {/* Right Side In-Page Preview Drawer */}
      <aside
        ref={drawerPanelRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label="Video details"
        className={`fixed right-0 top-0 md:top-topbar-height h-screen md:h-[calc(100vh-64px)] w-[min(420px,calc(100vw-72px))] md:w-[420px] bg-surface-card border-l border-border-heavy shadow-2xl transition-transform duration-300 ease-in-out transform motion-reduce:transition-none ${selectedVideo ? 'translate-x-0' : 'translate-x-full'} z-30 flex flex-col`}
      >
        {/* Drawer Header */}
        <div className="p-4 border-b border-border-subtle flex justify-between items-center bg-surface shrink-0">
          <h3 className="font-headline-2 text-headline-2 text-on-surface">Video Details</h3>
          <button 
            className="min-h-11 min-w-11 inline-flex items-center justify-center p-2.5 rounded-full text-secondary hover:bg-surface-variant transition-colors"
            aria-label="Close video details"
            onClick={closeDrawer}
          >
            <span className="material-symbols-outlined">close</span>
          </button>
        </div>
        
        {/* Scrollable Content */}
        {selectedVideo && (
          <div className="flex-1 overflow-y-auto">
            {/* Video Player Area */}
            <div className="w-full aspect-video bg-black relative group">
              {videoUrl ? (
                <video ref={videoRef} src={videoUrl} controls className="w-full h-full object-contain" />
              ) : (
                <div className="absolute inset-0 flex items-center justify-center text-white flex-col gap-3">
                  <span role="status" aria-label="Loading video" className="inline-block w-8 h-8 rounded-full border-4 border-white/80 border-t-transparent animate-spin" />
                  <span>Loading Secure Video...</span>
                </div>
              )}
            </div>
              {/* Action Bar (below the player — it used to sit inside the
                  fixed-ratio box and spill over the controls under it). */}
              <div className="p-2 border-t border-border-subtle bg-surface flex flex-wrap justify-between gap-2">
                <button 
                  onClick={() => setConfirmAction('delete')}
                  disabled={!selectedVideo}
                  className="px-3 py-1.5 bg-critical/10 text-critical rounded flex items-center gap-2 hover:bg-critical/20 transition-colors disabled:opacity-50 font-medium"
                >
                  <span className="material-symbols-outlined text-sm">delete</span> Delete
                </button>
                <div className="flex flex-wrap gap-2">
                  <button
                    onClick={handleCopyLink}
                    disabled={!selectedVideo?.id || shareBusy}
                    title="Copy a public link: anyone with it can watch this one video without logging in"
                    className="px-3 py-1.5 bg-surface-variant text-on-surface-variant rounded flex items-center gap-2 hover:bg-surface-container-high transition-colors disabled:opacity-50 font-medium"
                  >
                    <span className="material-symbols-outlined text-sm">link</span> Copy public link
                  </button>
                  {shareInfo?.active && (
                    <button
                      onClick={() => setConfirmAction('revoke')}
                      disabled={shareBusy}
                      title={`Public link is on${typeof shareInfo.viewCount === 'number' ? ` · opened ${shareInfo.viewCount} time(s)` : ''}`}
                      className="px-3 py-1.5 bg-warning/10 text-warning rounded flex items-center gap-2 hover:bg-warning/20 transition-colors disabled:opacity-50 font-medium"
                    >
                      <span className="material-symbols-outlined text-sm">link_off</span> Turn off public link
                    </button>
                  )}
                  <button 
                    onClick={handleDownload}
                    disabled={!selectedVideo || !isUploaded(selectedVideo.status)}
                    className="px-3 py-1.5 bg-surface-variant text-on-surface-variant rounded flex items-center gap-2 hover:bg-surface-container-high transition-colors disabled:opacity-50 font-medium"
                  >
                    <span className="material-symbols-outlined text-sm">download</span> Download
                  </button>
                </div>
              </div>

            {/* Playback & Dispute Controls */}
            <div className="p-card-padding border-t border-border-subtle flex flex-col gap-4">
              <div>
                <p className="font-metadata text-metadata text-secondary mb-2">Playback Speed (Slow-Mo)</p>
                <div className="flex gap-2">
                  {[0.25, 0.5, 1, 2].map(rate => (
                    <button 
                      key={rate}
                      onClick={() => { if(videoRef.current) videoRef.current.playbackRate = rate; setPlaybackRate(rate); }}
                      className={`px-3 py-1.5 rounded border text-sm font-medium transition-colors ${playbackRate === rate ? 'bg-primary text-on-primary border-primary' : 'bg-surface border-border-subtle text-secondary hover:bg-surface-variant'}`}
                    >
                      {rate}x
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <p className="font-metadata text-metadata text-secondary mb-2">Review Status</p>
                <div className="flex gap-2">
                  <button 
                    onClick={() => handleUpdateReviewStatus('disputed')}
                    className={`flex-1 py-2 rounded text-sm font-medium border transition-colors flex items-center justify-center gap-2 ${selectedVideo.reviewStatus === 'disputed' ? 'bg-critical text-white border-critical' : 'bg-surface border-critical text-critical hover:bg-critical/10'}`}
                  >
                    <span className="material-symbols-outlined text-[18px]">report</span> Mark Disputed
                  </button>
                  <button 
                    onClick={() => handleUpdateReviewStatus('resolved')}
                    className={`flex-1 py-2 rounded text-sm font-medium border transition-colors flex items-center justify-center gap-2 ${selectedVideo.reviewStatus === 'resolved' ? 'bg-success text-white border-success' : 'bg-surface border-success text-success hover:bg-success/10'}`}
                  >
                    <span className="material-symbols-outlined text-[18px]">check_circle</span> Mark Resolved
                  </button>
                </div>
              </div>
            </div>
            
            {isUploaded(selectedVideo.status) && (
              <RecordingEvidence
                videoId={selectedVideo.id}
                onSeek={(seconds) => { if (videoRef.current) videoRef.current.currentTime = seconds; }}
              />
            )}

            {/* Metadata Section */}
            <div className="p-card-padding flex flex-col gap-6">
              <div className="flex justify-between items-start">
                <div>
                  <p className="font-metadata text-metadata text-secondary mb-1">Tracking ID</p>
                  <h4 className="font-headline-1 text-headline-1 text-primary tracking-tight">{selectedVideo.tracking_id || selectedVideo.id}</h4>
                </div>
                <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-surface-container-high border border-border-subtle text-on-surface font-metadata text-metadata">
                  <span className="material-symbols-outlined text-sm">hd</span> 2K Res
                </span>
              </div>
              <div className="grid grid-cols-2 gap-y-4 gap-x-4">
                <div>
                  <p className="font-metadata text-metadata text-secondary mb-0.5 flex items-center gap-1">
                    <span className="material-symbols-outlined text-[14px]">receipt_long</span> Order ID
                  </p>
                  <p className="font-body-sm text-body-sm text-on-surface font-medium font-technical text-technical">{selectedVideo.order_id || '-'}</p>
                </div>
                <div>
                  <p className="font-metadata text-metadata text-secondary mb-0.5 flex items-center gap-1">
                    <span className="material-symbols-outlined text-[14px]">storefront</span> Marketplace
                  </p>
                  <p className="font-body-sm text-body-sm text-on-surface font-medium">{selectedVideo.marketplace || 'Unassigned'}</p>
                </div>
                <div>
                  <p className="font-metadata text-metadata text-secondary mb-0.5 flex items-center gap-1">
                    <span className="material-symbols-outlined text-[14px]">calendar_month</span> Date
                  </p>
                  <p className="font-body-sm text-body-sm text-on-surface font-medium">{selectedVideo.date}</p>
                </div>
                <div>
                  <p className="font-metadata text-metadata text-secondary mb-0.5 flex items-center gap-1">
                    <span className="material-symbols-outlined text-[14px]">schedule</span> Time
                  </p>
                  <p className="font-body-sm text-body-sm text-on-surface font-medium font-technical text-technical">{selectedVideo.time}</p>
                </div>
                <div>
                  <p className="font-metadata text-metadata text-secondary mb-0.5 flex items-center gap-1">
                    <span className="material-symbols-outlined text-[14px]">person</span> Packer
                  </p>
                  <p className="font-body-sm text-body-sm text-on-surface font-medium">{selectedVideo.packer}</p>
                </div>
                <div>
                  <p className="font-metadata text-metadata text-secondary mb-0.5 flex items-center gap-1">
                    <span className="material-symbols-outlined text-[14px]">point_of_sale</span> Station
                  </p>
                  <p className="font-body-sm text-body-sm text-on-surface font-medium font-technical text-technical">{selectedVideo.station}</p>
                </div>
              </div>
            </div>
          </div>
        )}
      </aside>
      <ConfirmDialog
        open={confirmAction !== null}
        destructive
        title={confirmAction === 'delete' ? 'Delete this video permanently?' : 'Turn off the public link?'}
        message={confirmAction === 'delete' ? 'The video file and its record will be deleted. This cannot be undone.' : 'Anyone who has the link will no longer be able to watch this video.'}
        confirmLabel={confirmAction === 'delete' ? 'Delete video' : 'Turn off link'}
        onConfirm={() => { const action = confirmAction; setConfirmAction(null); if (action === 'delete') void handleDeleteVideo(); else void handleRevokeLink(); }}
        onCancel={() => setConfirmAction(null)}
      />
    </div>
  );
}
