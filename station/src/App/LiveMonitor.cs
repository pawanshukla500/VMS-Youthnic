// Live monitoring: a small status report every 15 seconds (at once when
// something changes), a server stream that says when an admin is watching, and
// a low-resolution preview that is sent only while one is. Nothing here can
// hold up the camera or the recording.
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Threading;
using System.Windows.Threading;
using Pvms.Station.Core;
using Pvms.Station.Media;

namespace Pvms.Station.App
{
    internal sealed class LiveMonitor : IDisposable
    {
        private const int HeartbeatMs = 15000;
        private const int PreviewEveryMs = 500;
        private const int PreviewWidth = 480;
        private const int MaxPreviewBytes = 120 * 1024;
        private const int StreamSilenceMs = 60000;

        private readonly StationController controller;
        private readonly Store store;
        private readonly Api api;
        private readonly Auth auth;
        private readonly AppConfig config;
        private readonly TrustedClock clock;
        private readonly string deviceId;
        private readonly string dataDirectory;
        private readonly Dispatcher dispatcher;
        private readonly SystemInfo system = new SystemInfo();
        private readonly ManualResetEvent stop = new ManualResetEvent(false);
        private readonly AutoResetEvent wake = new AutoResetEvent(false);
        private readonly Queue<Dictionary<string, object>> events = new Queue<Dictionary<string, object>>();
        private Thread heartbeat, stream;
        private volatile bool watched;
        private long previewDue;
        private int previewBusy;
        private Watermark previewMark;
        private string previewKey;

        /// <summary>An admin is looking at the live preview right now.</summary>
        public bool Watched { get { return watched; } }

        public LiveMonitor(StationController controller, Store store, Api api, Auth auth, AppConfig config, TrustedClock clock,
            string deviceId, string dataDirectory, Dispatcher dispatcher)
        {
            this.controller = controller;
            this.store = store;
            this.api = api;
            this.auth = auth;
            this.config = config;
            this.clock = clock;
            this.deviceId = deviceId;
            this.dataDirectory = dataDirectory;
            this.dispatcher = dispatcher;
        }

        public void Start()
        {
            Log.Written += Remember;
            controller.PreviewFrame += OnFrame;
            heartbeat = new Thread(Heartbeats) { IsBackground = true, Name = "heartbeat", Priority = ThreadPriority.BelowNormal };
            heartbeat.Start();
            stream = new Thread(Commands) { IsBackground = true, Name = "commands", Priority = ThreadPriority.BelowNormal };
            stream.Start();
        }

        /// <summary>Report now: a recording started or ended, or the account changed.</summary>
        public void Changed()
        {
            wake.Set();
        }

        public void Dispose()
        {
            Log.Written -= Remember;
            controller.PreviewFrame -= OnFrame;
            stop.Set();
            if (heartbeat != null) heartbeat.Join(2000);
            // Tell the admin page at once rather than after the heartbeat times out.
            if (auth.Session != null && api.Reachable)
                api.Post("/api/station/heartbeat", new Dictionary<string, object> { { "deviceId", deviceId }, { "closing", true } }, 2000);
        }

        private void Remember(string level, string message)
        {
            lock (events)
            {
                events.Enqueue(new Dictionary<string, object> {
                    { "at", clock.NowMs() }, { "level", level }, { "message", Http.Truncate(message, 500) } });
                while (events.Count > 200) events.Dequeue();
            }
        }

        private bool Online { get { return controller.Profile != null && auth.Session != null && Http.NetworkAvailable(); } }

        private void Heartbeats()
        {
            int cpu, app;
            system.Cpu(out cpu, out app); // starts the measurement
            string lastSignature = null;
            long lastSent = 0;
            while (!stop.WaitOne(0))
            {
                WaitHandle.WaitAny(new WaitHandle[] { stop, wake }, 2000);
                if (stop.WaitOne(0)) return;
                try
                {
                    if (!Online) continue;
                    var state = (Dictionary<string, object>)dispatcher.Invoke(new Func<object>(State), DispatcherPriority.Background);
                    if (state == null) continue;
                    string signature = (string)state["signature"];
                    state.Remove("signature");
                    long now = clock.MonoMs;
                    if (signature == lastSignature && now - lastSent < HeartbeatMs) continue;
                    lastSignature = signature;
                    lastSent = now;
                    Send(state);
                }
                catch (System.Threading.Tasks.TaskCanceledException) { return; } // shutting down
                catch (Exception error) { Log.Warn("Status report failed: " + error.Message); }
            }
        }

        private void Send(Dictionary<string, object> state)
        {
            int cpu, app;
            system.Cpu(out cpu, out app);
            long total, available;
            SystemInfo.Memory(out total, out available);
            long own;
            using (var self = System.Diagnostics.Process.GetCurrentProcess()) own = self.WorkingSet64 / (1024 * 1024);
            state["system"] = new Dictionary<string, object> {
                { "cpuPercent", cpu }, { "appCpuPercent", app }, { "ramTotalMb", total }, { "ramUsedMb", total - available },
                { "appRamMb", own }, { "diskFreeMb", SystemInfo.FreeDiskMb(dataDirectory) }, { "processors", Environment.ProcessorCount } };

            List<Dictionary<string, object>> batch;
            lock (events) batch = events.Take(50).ToList();
            state["events"] = batch;
            ApiResult result = api.Post("/api/station/heartbeat", state, 10000);
            if (!result.Ok) return;
            lock (events)
                while (events.Count > 0 && batch.Contains(events.Peek())) events.Dequeue();
            SetWatched(Json.Bool(result.Body, "preview") == true);
        }

        // UI thread.
        private object State()
        {
            Profile profile = controller.Profile;
            if (profile == null) return null;
            ActiveRecording active = controller.Active;
            Parcel parcel = controller.Parcel;
            Camera camera = controller.Camera;
            List<Recording> mine = store.Recordings()
                .Where(r => RetryPolicy.BelongsTo(r.PackerId, r.OrganizationId, profile.Email, profile.OrganizationId)).ToList();
            var waiting = mine.Where(r => r.Status != "completed" && r.Status != "recording").ToList();
            Recording uploading = waiting.FirstOrDefault(r => r.Status == "uploading");
            var items = parcel == null ? null : parcel.Order.Items.Take(20).Select(i => new Dictionary<string, object> {
                { "sku", i.Sku }, { "marketplaceSku", i.MarketplaceSku }, { "quantity", i.Quantity } }).ToList();

            var state = new Dictionary<string, object> {
                { "deviceId", deviceId },
                { "deviceName", Environment.MachineName },
                { "version", Updater.Current.ToString() },
                { "stationCode", profile.StationCode },
                { "stationName", profile.StationName },
                { "timeVerified", clock.Verified },
                { "recording", active == null ? null : new Dictionary<string, object> {
                    { "trackingId", active.Record.TrackingId }, { "orderId", active.Record.OrderId }, { "marketplace", active.Record.Marketplace },
                    { "startedAt", active.Record.Timestamp }, { "limitSeconds", active.LimitSeconds } } },
                { "parcel", parcel == null ? null : new Dictionary<string, object> {
                    { "trackingId", parcel.TrackingId }, { "orderId", parcel.Order.OrderId }, { "marketplace", parcel.Order.Marketplace }, { "items", items } } },
                { "uploads", new Dictionary<string, object> {
                    { "pending", waiting.Count },
                    { "failed", waiting.Count(r => r.Status == "failed" && r.RetryCount >= RetryPolicy.MaxAttempts) },
                    { "uploadingTrackingId", uploading == null ? null : uploading.TrackingId },
                    { "progress", uploading == null ? 0 : uploading.Progress } } },
                { "camera", new Dictionary<string, object> {
                    { "connected", controller.CameraReady }, { "name", camera == null ? null : camera.Name },
                    { "width", camera == null ? 0 : camera.Width }, { "height", camera == null ? 0 : camera.Height },
                    { "fps", camera == null ? 0 : camera.MeasuredFps }, { "error", controller.CameraError } } },
                { "quality", new Dictionary<string, object> {
                    { "choice", controller.Quality.Choice }, { "profile", controller.Quality.Current.Name },
                    { "hardwareEncoder", controller.Quality.HardwareEncoder } } },
            };
            // What makes a report worth sending before the next 15 seconds.
            state["signature"] = string.Join("|", active == null ? "" : active.Record.Id, parcel == null ? "" : parcel.TrackingId,
                parcel == null ? 0 : parcel.Order.Items.Count, waiting.Count, controller.CameraReady, controller.CameraError);
            return state;
        }

        // ---------------------------------------------------------------- commands

        private void Commands()
        {
            int delay = 2000;
            while (!stop.WaitOne(delay))
            {
                if (!Online) { delay = 3000; continue; }
                try
                {
                    Listen();
                    delay = 2000;
                }
                catch (Exception error)
                {
                    // The heartbeat still carries the preview flag while this is down.
                    delay = Math.Min(60000, delay * 2);
                    Log.Info("Command stream closed: " + error.GetBaseException().Message);
                }
            }
        }

        // Server-sent events: one long request, a line whenever something changes.
        private void Listen()
        {
            string token = auth.Token();
            if (token == null) return;
            var request = new HttpRequestMessage(HttpMethod.Get, config.ApiUrl + "/api/station/stream?deviceId=" + Uri.EscapeDataString(deviceId));
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
            using (var cancel = new CancellationTokenSource(15000))
            using (var response = Http.Client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancel.Token).GetAwaiter().GetResult())
            {
                if (!response.IsSuccessStatusCode) throw new IOException("HTTP " + (int)response.StatusCode);
                using (var reader = new StreamReader(response.Content.ReadAsStreamAsync().GetAwaiter().GetResult()))
                {
                    string account = controller.Profile == null ? null : controller.Profile.Uid;
                    while (true)
                    {
                        var line = reader.ReadLineAsync();
                        int done = WaitHandle.WaitAny(new WaitHandle[] { stop, ((IAsyncResult)line).AsyncWaitHandle }, StreamSilenceMs);
                        if (done == 0) return;
                        if (done == WaitHandle.WaitTimeout) throw new IOException("no data from the server");
                        if (line.Result == null) return; // the server ended it; reconnect
                        if (controller.Profile == null || controller.Profile.Uid != account) return;
                        if (!line.Result.StartsWith("data:", StringComparison.Ordinal)) continue;
                        var message = Json.Parse(line.Result.Substring(5));
                        if (Json.Text(message, "type") == "preview") SetWatched(Json.Bool(message, "on") == true);
                    }
                }
            }
        }

        private void SetWatched(bool value)
        {
            if (watched == value) return;
            watched = value;
            Log.Info(value ? "An admin started the live view" : "The live view ended");
        }

        // ---------------------------------------------------------------- preview

        // Camera thread: only a small copy; everything else happens elsewhere.
        private void OnFrame(Frame frame)
        {
            if (!watched) return;
            long now = clock.MonoMs;
            if (now < previewDue) return;
            if (Interlocked.CompareExchange(ref previewBusy, 1, 0) != 0) return;
            previewDue = now + PreviewEveryMs;
            int step = Math.Max(1, (frame.Width + PreviewWidth - 1) / PreviewWidth);
            int width = (frame.Width / step) & ~1, height = (frame.Height / step) & ~1;
            var small = new byte[width * height * 3 / 2];
            Pixels.Downscale(frame.Data, frame.Width, frame.Height, step, small, width, height);
            ActiveRecording active = controller.Active;
            Profile profile = controller.Profile;
            ThreadPool.QueueUserWorkItem(ignored =>
            {
                try { SendPreview(small, width, height, active, profile); }
                catch (Exception error) { Log.Warn("Preview failed: " + error.Message); }
                finally { Interlocked.Exchange(ref previewBusy, 0); }
            });
        }

        private void SendPreview(byte[] picture, int width, int height, ActiveRecording active, Profile profile)
        {
            if (profile == null) return;
            // The same station and time overlay the recording carries.
            string key = profile.StationCode + "|" + (active == null ? "" : active.Record.TrackingId);
            if (key != previewKey)
            {
                previewKey = key;
                previewMark = new Watermark(clock, profile.StationCode, profile.StationName, active == null ? null : active.Record.TrackingId);
            }
            previewMark.Apply(picture, width, height);
            byte[] jpeg = Pixels.ToJpeg(picture, width, height, MaxPreviewBytes, 55);
            ApiResult result = api.PostImage("/api/station/preview?deviceId=" + Uri.EscapeDataString(deviceId), jpeg, "preview.jpg");
            if (result.Ok && Json.Bool(result.Body, "watching") == false) SetWatched(false);
            else if (!result.Ok) previewDue = clock.MonoMs + 5000;
        }
    }
}
