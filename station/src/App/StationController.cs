// The packing workflow, the same steps in the same order as the web packing
// page. Every method is called on the UI thread; network, encoder and disk work
// is awaited on other threads so the scanner never waits for the screen.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Pvms.Station.Core;
using Pvms.Station.Media;

namespace Pvms.Station.App
{
    public enum Sound { Scan, Error, Saved, MultiItem }

    public sealed class Parcel
    {
        public string TrackingId;
        public string ScannedTrackingId;
        public OrderContext Order;
        public readonly HashSet<int> Verified = new HashSet<int>();
        public string RecordingId;   // photos and ticks are filed under this video
        public long RecordingStartedMs;
        public bool MultiItemShown;
        public int RefreshTries;
        public long NextRefreshAt;
    }

    public sealed class ActiveRecording
    {
        public Recording Record;
        public Recorder Recorder;
        public long StartedAtMs;
        public int SecondsPerItem;
        public int? Pieces;
        public int LimitSeconds;
    }

    public sealed class StationController
    {
        private readonly Store store;
        private readonly Api api;
        private readonly OrderCache cache;
        private readonly SyncEngine sync;
        private readonly Func<string, Camera> cameraFactory;
        private readonly SemaphoreSlim transitions = new SemaphoreSlim(1);
        private readonly List<Task> saving = new List<Task>();
        private readonly Action<Action> post;
        private int scanNumber;
        private Stopwatch scanClock;
        private volatile bool photoRequested;
        private bool refreshing;

        public Profile Profile { get; private set; }
        public Parcel Parcel { get; private set; }
        public ActiveRecording Active { get; private set; }
        public OrderContext Pending { get; private set; }  // shipment waiting for the packer's choice
        public Camera Camera { get; private set; }
        public string CameraError { get; private set; }
        public bool CameraStarting { get; private set; }
        public bool Resolving { get; private set; }
        public string PreferredCamera { get; set; }

        public event Action Changed;
        public event Action OrderChanged;
        public event Action<string, bool> Toast;            // message, is error
        public event Action<string, string> WrongScan;      // code, reason
        public event Action<OrderContext> ConfirmShipment;
        public event Action<ParcelSummary> MultiItem;
        public event Action<Sound> Play;
        public event Action DismissPrompts;
        public event Action<Frame> PreviewFrame;

        public StationController(Store store, Api api, OrderCache cache, SyncEngine sync, Func<string, Camera> cameraFactory, Action<Action> post)
        {
            this.store = store;
            this.api = api;
            this.cache = cache;
            this.sync = sync;
            this.cameraFactory = cameraFactory;
            this.post = post;
        }

        public bool CameraReady { get { return Camera != null && CameraError == null && !CameraStarting; } }

        public void SetProfile(Profile profile)
        {
            Profile = profile;
            sync.Profile = profile;
            if (profile == null) ClearParcel();
            else sync.Wake();
            Notify();
        }

        // ---------------------------------------------------------------- camera

        public async Task StartCamera()
        {
            if (CameraStarting || Camera != null && CameraError == null) return;
            CameraStarting = true;
            CameraError = null;
            Notify();
            CloseCamera();
            Camera camera = cameraFactory(PreferredCamera);
            camera.FrameReady += OnFrame;
            camera.Failed += message => post(() => OnCameraFailed(camera, message));
            try
            {
                await Task.Run(() => camera.Start());
                Camera = camera;
            }
            catch (Exception error)
            {
                camera.Dispose();
                CameraError = error.Message;
                Log.Warn("Camera not started: " + error.Message);
            }
            CameraStarting = false;
            Notify();
        }

        public void CloseCamera()
        {
            if (Camera == null) return;
            Camera.FrameReady -= OnFrame;
            Camera.Dispose();
            Camera = null;
            Notify();
        }

        public async Task RestartCamera()
        {
            if (Active != null) await StopRecording(null);
            CloseCamera();
            await StartCamera();
        }

        // Camera thread.
        private void OnFrame(Frame frame)
        {
            ActiveRecording active = Active;
            if (active != null) active.Recorder.Add(frame);
            if (photoRequested)
            {
                photoRequested = false;
                var copy = new byte[frame.Data.Length];
                Buffer.BlockCopy(frame.Data, 0, copy, 0, copy.Length);
                SavePhoto(copy, frame.Width, frame.Height);
            }
            var preview = PreviewFrame;
            if (preview != null) preview(frame);
        }

        private async void OnCameraFailed(Camera camera, string message)
        {
            if (camera != Camera) return;
            CameraError = message;
            Raise(Sound.Error);
            if (Active != null) await StopRecording("The camera stopped. The video up to this point is saved.");
            else Say(message, true);
            CloseCamera();
            Notify();
        }

        // ---------------------------------------------------------------- scanning

        public async Task Scan(string raw)
        {
            if (Profile == null) return;
            ScanVerdict verdict = ScanRules.Classify(raw);
            if (!verdict.Valid)
            {
                // Changes nothing: a running recording keeps running.
                Raise(Sound.Error);
                if (WrongScan != null) WrongScan(verdict.Code, verdict.Reason);
                return;
            }
            Dismiss();
            Raise(Sound.Scan);
            int number = ++scanNumber;
            scanClock = Stopwatch.StartNew();
            await transitions.WaitAsync();
            try { await Open(verdict.Code, number); }
            catch (Exception error)
            {
                Log.Error("Scan failed for " + verdict.Code, error);
                Raise(Sound.Error);
                Say("Could not start this parcel: " + error.Message, true);
            }
            finally
            {
                Resolving = false;
                transitions.Release();
                Notify();
            }
        }

        private async Task Open(string code, int number)
        {
            if (Active != null)
            {
                if (ScanRules.IsDuplicate(Active.Record.TrackingId, code) || ScanRules.IsDuplicate(Active.Record.ScannedTrackingId, code))
                {
                    Say("Already recording this tracking ID.", false);
                    return;
                }
                await StopRecording(null);
            }
            ClearParcel();
            Resolving = true;
            Notify();
            OrderContext context = await Resolve(code);
            if (number != scanNumber) return; // a newer scan is waiting
            if (context.NeedsConfirmation)
            {
                Pending = context;
                if (context.MatchKind == "none") Raise(Sound.Error);
                if (ConfirmShipment != null) ConfirmShipment(context);
                return;
            }
            string canonical = context.IsVerifiedMatch ? context.CanonicalTrackingId : code;
            await Record(canonical, code, context);
        }

        private async Task<OrderContext> Resolve(string code)
        {
            string organization = Profile.OrganizationId;
            // With the server known to be down, scanning must not stall on it.
            int timeout = api.Reachable && Http.NetworkAvailable() ? 12000 : 2000;
            Task<OrderContext> asking = Task.Run(() => api.ResolveOrder(code, timeout));
            // Hard ceiling, whatever the network stack is doing.
            OrderContext context = await Task.WhenAny(asking, Task.Delay(timeout + 500)) == asking ? asking.Result : OrderContext.Unanswered(code);
            if (context.MatchKind != null || context.Items.Count > 0) cache.Put(organization, code, context);
            else context = cache.Get(organization, code) ?? context;
            return context;
        }

        /// <summary>The packer picked a shipment, or chose to record the scanned id.</summary>
        public async Task Choose(string trackingId)
        {
            OrderContext pending = Pending;
            if (pending == null) return;
            Pending = null;
            Dismiss();
            string scanned = pending.ScannedTrackingId ?? pending.TrackingId;
            await transitions.WaitAsync();
            try
            {
                OrderContext context = trackingId == null ? OrderContext.Unanswered(scanned) : await Resolve(trackingId);
                await Record(trackingId ?? scanned, scanned, context);
            }
            finally
            {
                transitions.Release();
                Notify();
            }
        }

        public void CancelChoice()
        {
            Pending = null;
            Dismiss();
            Notify();
        }

        // ---------------------------------------------------------------- recording

        private async Task Record(string trackingId, string scanned, OrderContext context)
        {
            context.TrackingId = trackingId;
            var parcel = new Parcel { TrackingId = trackingId, ScannedTrackingId = scanned, Order = context };
            parcel.NextRefreshAt = Time.NowMs() + OrderContext.RefreshMs;
            Parcel = parcel;
            Resolving = false;
            ShowOrder();

            if (!CameraReady) { await StartCamera(); }
            if (!CameraReady) { Refuse("Camera is not ready, so nothing is being recorded. " + (CameraError ?? "Press Restart camera.")); return; }
            Camera camera = Camera;
            if (camera.Height < Limits.MinRecordingHeight)
            {
                Refuse("This camera gives " + camera.Height + "p. Recording needs at least " + Limits.MinRecordingHeight + "p.");
                return;
            }
            string id = Guid.NewGuid().ToString();
            if (FreeBytes(store.VideoPath(id)) < Limits.MinFreeDiskBytes)
            {
                Refuse("Less than 500 MB free on this PC. Free some space, or wait for uploads to finish.");
                return;
            }

            int perItem = Limits.NormalizeSecondsPerItem(Profile.SecondsPerItem) ?? Limits.DefaultSecondsPerItem;
            int? pieces = Limits.ShipmentPieceCount(context.Items);
            int limit = Limits.MaxSecondsFor(pieces, perItem);
            string station = Profile.StationCode ?? "UNKNOWN";
            var record = new Recording
            {
                Id = id,
                TrackingId = trackingId,
                ScannedTrackingId = scanned,
                StationId = station,
                PackerId = Profile.Email,
                OwnerUid = Profile.Uid,
                OrganizationId = Profile.OrganizationId,
                OrderId = context.OrderId,
                Marketplace = context.Marketplace,
                Width = camera.Width,
                Height = camera.Height,
                Fps = camera.Fps,
                Timestamp = Time.NowMs(),
            };
            var watermark = new Watermark(station, Profile.StationName, trackingId);
            Recorder recorder = await Task.Run(() => new Recorder(store.VideoPath(id), camera.Width, camera.Height, camera.Fps, limit, watermark));
            record.VideoBitrate = recorder.Bitrate;
            record.Timestamp = Time.NowMs();
            store.Save(record);
            var active = new ActiveRecording { Record = record, Recorder = recorder, StartedAtMs = record.Timestamp, SecondsPerItem = perItem, Pieces = pieces, LimitSeconds = limit };
            recorder.DeadlineReached += () => post(() => AutoStop(active, "Recording for " + trackingId + " reached its " + active.LimitSeconds + "s limit ("
                + Limits.EffectiveItemCount(active.Pieces) + " item" + (Limits.EffectiveItemCount(active.Pieces) == 1 ? "" : "s") + " × " + active.SecondsPerItem
                + "s) and stopped. The video is saved and queued for upload."));
            recorder.SizeLimitReached += () => post(() => AutoStop(active, "Recording for " + trackingId + " reached 150 MB and stopped. The video is saved and queued for upload."));
            recorder.Broke += message => post(() => AutoStop(active, "Recording stopped unexpectedly: " + message + ". The video up to this point is saved."));
            Active = active;
            parcel.RecordingId = id;
            parcel.RecordingStartedMs = record.Timestamp;
            Log.Info("Recording " + trackingId + " (limit " + limit + " s, " + camera.Width + "x" + camera.Height + ", started "
                + (scanClock == null ? 0 : scanClock.ElapsedMilliseconds) + " ms after the scan)");
            Notify();
            AnnounceMultiItem();
        }

        private void Refuse(string message)
        {
            Raise(Sound.Error);
            Say(message, true);
            Notify();
        }

        private static long FreeBytes(string path)
        {
            try { return new DriveInfo(Path.GetPathRoot(Path.GetFullPath(path))).AvailableFreeSpace; }
            catch (ArgumentException) { return long.MaxValue; } // network drive: let the write decide
            catch (IOException) { return long.MaxValue; }
        }

        private async void AutoStop(ActiveRecording active, string message)
        {
            if (Active != active) return;
            Raise(Sound.Error);
            await StopRecording(message);
        }

        // The encoder finishes in the background, so the next parcel starts at once.
        public Task StopRecording(string message)
        {
            ActiveRecording active = Active;
            if (active == null) return Task.FromResult(0);
            Active = null;
            Task<RecorderResult> finishing = active.Recorder.Stop();
            string id = active.Record.Id, tracking = active.Record.TrackingId;
            Task save = finishing.ContinueWith(task =>
            {
                RecorderResult result = task.Result;
                if (result.Bytes == 0)
                {
                    store.Remove(id);
                    post(() => { Raise(Sound.Error); Say("No video was captured for " + tracking + ". Scan it again.", true); });
                    return;
                }
                store.Update(id, r =>
                {
                    r.Status = "pending";
                    r.Duration = Math.Max(1, result.DurationSeconds);
                    r.SizeBytes = result.Bytes;
                    r.Stats = result.Stats;
                });
                sync.Wake();
                post(() => { if (message == null) Raise(Sound.Saved); Notify(); });
            }, TaskScheduler.Default);
            lock (saving)
            {
                saving.RemoveAll(t => t.IsCompleted);
                saving.Add(save);
            }
            if (message != null) Say(message, true);
            Notify();
            return Task.FromResult(0);
        }

        /// <summary>Stop button: save the video and clear the screen for the next parcel.</summary>
        public async Task FinishParcel()
        {
            await StopRecording(null);
            ClearParcel();
            Pending = null;
            Dismiss();
            Notify();
        }

        public bool Saving
        {
            get { lock (saving) return saving.Any(t => !t.IsCompleted); }
        }

        public void WaitForSaves(int milliseconds)
        {
            Task[] pending;
            lock (saving) pending = saving.ToArray();
            try { Task.WaitAll(pending, milliseconds); }
            catch (AggregateException error) { Log.Error("Saving a video failed", error); }
        }

        // ---------------------------------------------------------------- order

        private void ClearParcel()
        {
            if (Parcel == null) return;
            Parcel = null;
            ShowOrder();
        }

        /// <summary>Twice a second: re-check an order that had no lines yet.</summary>
        public async void Tick()
        {
            Parcel parcel = Parcel;
            if (parcel == null || refreshing || Time.NowMs() < parcel.NextRefreshAt || !parcel.Order.ShouldAutoRefresh(parcel.RefreshTries)) return;
            parcel.RefreshTries++;
            await Refresh(parcel);
        }

        public async Task Refresh(Parcel parcel)
        {
            if (parcel == null || refreshing) return;
            refreshing = true;
            try
            {
                string tracking = parcel.TrackingId;
                OrderContext next = await Task.Run(() => api.ResolveOrder(tracking, 12000));
                next.TrackingId = tracking;
                if (Parcel != parcel) return;
                OrderContext merged = OrderContext.MergeRefreshed(parcel.Order, next);
                bool arrived = merged.Items.Count > 0 && !ReferenceEquals(merged, parcel.Order);
                parcel.Order = merged;
                if (arrived)
                {
                    cache.Put(Profile.OrganizationId, parcel.ScannedTrackingId, next);
                    ApplyLines(parcel);
                }
                ShowOrder();
            }
            finally
            {
                refreshing = false;
                if (parcel != null) parcel.NextRefreshAt = Time.NowMs() + OrderContext.RefreshMs;
            }
        }

        // Lines arrived during the recording: the limit only ever grows.
        private void ApplyLines(Parcel parcel)
        {
            ActiveRecording active = Active;
            if (active != null && active.Record.Id == parcel.RecordingId)
            {
                int? pieces = Limits.ShipmentPieceCount(parcel.Order.Items);
                int limit = Limits.MaxSecondsFor(pieces, active.SecondsPerItem);
                if (limit >= active.LimitSeconds)
                {
                    active.Pieces = pieces;
                    active.LimitSeconds = limit;
                    active.Recorder.MaxSeconds = limit;
                }
                store.Update(active.Record.Id, r =>
                {
                    r.OrderId = r.OrderId ?? parcel.Order.OrderId;
                    r.Marketplace = r.Marketplace ?? parcel.Order.Marketplace;
                });
            }
            AnnounceMultiItem();
        }

        private void AnnounceMultiItem()
        {
            Parcel parcel = Parcel;
            if (parcel == null || parcel.MultiItemShown) return;
            ParcelSummary summary = ParcelSummary.Of(parcel.Order.Items);
            if (!summary.IsMulti) return;
            parcel.MultiItemShown = true;
            Raise(Sound.MultiItem);
            if (MultiItem != null) MultiItem(summary);
        }

        public void ToggleItem(int line)
        {
            Parcel parcel = Parcel;
            if (parcel == null || line < 0 || line >= parcel.Order.Items.Count) return;
            bool verified = parcel.Verified.Add(line);
            if (!verified) parcel.Verified.Remove(line);
            if (parcel.RecordingId != null)
            {
                OrderLine item = parcel.Order.Items[line];
                long now = Time.NowMs();
                store.AddEvidence(new Evidence
                {
                    Id = Guid.NewGuid().ToString(), RecordingId = parcel.RecordingId, Kind = "item",
                    PackerId = Profile.Email, OrganizationId = Profile.OrganizationId,
                    At = now, OffsetMs = Math.Max(0, now - parcel.RecordingStartedMs),
                    LineIndex = Math.Min(line, 999), Sku = Http.Truncate(item.Sku, 128), Title = Http.Truncate(item.Title, 300),
                    Quantity = Math.Min(Math.Max(1, item.Quantity), 10000), Verified = verified,
                });
                sync.Wake();
            }
            ShowOrder();
        }

        // ---------------------------------------------------------------- photos

        public void TakePhoto()
        {
            if (Active == null) { Say("Photos can only be taken while a parcel is being recorded.", true); return; }
            if (store.PhotoCount(Active.Record.Id) >= Limits.MaxPhotosPerRecording)
            {
                Say("This parcel already has " + Limits.MaxPhotosPerRecording + " photos.", true);
                return;
            }
            photoRequested = true;
        }

        private void SavePhoto(byte[] frame, int width, int height)
        {
            ActiveRecording active = Active;
            if (active == null) return;
            Profile profile = Profile;
            long now = Time.NowMs();
            ThreadPool.QueueUserWorkItem(ignored =>
            {
                try
                {
                    new Watermark(active.Record.StationId, profile.StationName, active.Record.TrackingId).Apply(frame, width, height);
                    byte[] jpeg = Pixels.ToJpeg(frame, width, height, Limits.MaxPhotoBytes);
                    store.AddEvidence(new Evidence
                    {
                        Id = Guid.NewGuid().ToString(), RecordingId = active.Record.Id, Kind = "image",
                        PackerId = profile.Email, OrganizationId = profile.OrganizationId,
                        At = now, OffsetMs = Math.Max(0, now - active.StartedAtMs),
                    }, jpeg);
                    sync.Wake();
                    post(() => { Raise(Sound.Saved); Say("Photo saved (" + store.PhotoCount(active.Record.Id) + " for this parcel).", false); Notify(); });
                }
                catch (Exception error)
                {
                    Log.Error("Photo failed", error);
                    post(() => Say("The photo could not be saved: " + error.Message, true));
                }
            });
        }

        // ----------------------------------------------------------------

        private void Notify() { if (Changed != null) Changed(); }
        private void ShowOrder() { if (OrderChanged != null) OrderChanged(); }
        private void Say(string message, bool error) { if (Toast != null) Toast(message, error); }
        private void Raise(Sound sound) { if (Play != null) Play(sound); }
        private void Dismiss() { Pending = null; if (DismissPrompts != null) DismissPrompts(); }
    }
}
