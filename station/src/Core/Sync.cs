// Background upload engine: one thread, oldest recording first. It never
// touches the screen; the UI only reads the store.
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading;

namespace Pvms.Station.Core
{
    public sealed class Profile
    {
        public string Uid;
        public string Email;
        public string Role;
        public string OrganizationId;
        public string StationCode;
        public string StationName;
        public int SecondsPerItem = Limits.DefaultSecondsPerItem;
    }

    public sealed class SyncEngine : IDisposable
    {
        private const long OrphanAfterMs = 7L * 24 * 3600 * 1000;
        private readonly Store store;
        private readonly Api api;
        private readonly Auth auth;
        private readonly StorageUploader storage;
        private readonly string deviceId;
        private readonly AutoResetEvent wake = new AutoResetEvent(false);
        private readonly CancellationTokenSource stop = new CancellationTokenSource();
        private readonly Random random = new Random();
        private Thread thread;
        private long nextTelemetryAt;
        // An outage may have come and gone unseen (app closed): the first answer
        // from the server re-queues what it had blocked.
        private bool serverWasUnreachable = true;

        private bool reportedEmpty;

        public volatile Profile Profile;
        public volatile bool Uploading;

        public SyncEngine(Store store, Api api, Auth auth, StorageUploader storage, string dataDirectory)
        {
            this.store = store;
            this.api = api;
            this.auth = auth;
            this.storage = storage;
            deviceId = DeviceId(Path.Combine(dataDirectory, "device-id"));
        }

        private static string DeviceId(string path)
        {
            Guid id;
            if (File.Exists(path) && Guid.TryParse(File.ReadAllText(path).Trim(), out id)) return id.ToString();
            string created = Guid.NewGuid().ToString();
            AtomicFile.WriteText(path, created);
            return created;
        }

        public void Start()
        {
            // One process per PC: anything still "uploading" was cut off.
            foreach (var left in store.Recordings().Where(r => r.Status == "uploading"))
                Fail(left.Id, "Previous upload was interrupted");
            thread = new Thread(Run) { IsBackground = true, Name = "sync", Priority = ThreadPriority.BelowNormal };
            thread.Start();
        }

        public void Wake() { wake.Set(); }

        /// <summary>This installation's id, the same in uploads and monitoring.</summary>
        public string Device { get { return deviceId; } }

        public void Dispose()
        {
            stop.Cancel();
            wake.Set();
            if (thread != null) thread.Join(3000);
        }

        private void Run()
        {
            while (!stop.IsCancellationRequested)
            {
                try
                {
                    Profile profile = Profile;
                    if (profile != null && auth.Session != null && Http.NetworkAvailable())
                    {
                        Telemetry(profile);
                        Drain(profile);
                        FlushEvidence(profile);
                        store.Prune(Time.NowMs());
                    }
                }
                catch (Exception error) { Log.Error("Background sync error (will retry)", error); }
                WaitHandle.WaitAny(new WaitHandle[] { wake, stop.Token.WaitHandle }, 5000);
            }
        }

        private List<Recording> Owned(Profile profile)
        {
            return store.Recordings().Where(r => r.Status != "recording"
                && RetryPolicy.BelongsTo(r.PackerId, r.OrganizationId, profile.Email, profile.OrganizationId)).ToList();
        }

        private void Drain(Profile profile)
        {
            while (!stop.IsCancellationRequested && Http.NetworkAvailable() && SameAccount(profile))
            {
                long now = Time.NowMs();
                Recording next = Owned(profile).FirstOrDefault(r => RetryPolicy.IsEligible(r.Status, r.RetryCount, r.NextRetryAt, now));
                if (next == null) return;
                if (auth.Token() == null) return; // offline: not an attempt
                if (!File.Exists(store.VideoPath(next.Id)) || new FileInfo(store.VideoPath(next.Id)).Length == 0)
                {
                    store.Update(next.Id, r => { r.Status = "failed"; r.RetryCount = RetryPolicy.MaxAttempts; r.Error = "Local video file is missing or empty"; });
                    continue;
                }
                Uploading = true;
                try { Upload(next, profile); }
                catch (IOException error) { Fail(next.Id, "Could not read the video: " + error.Message); }
                // Anything else must count as an attempt too, or one bad video blocks the queue.
                catch (Exception error) { Log.Error("Upload crashed", error); Fail(next.Id, error.Message); }
                finally { Uploading = false; }
            }
        }

        // The profile object is replaced by every refresh; only the account matters.
        private bool SameAccount(Profile profile)
        {
            Profile current = Profile;
            return current != null && current.Uid == profile.Uid && current.OrganizationId == profile.OrganizationId;
        }

        private void Upload(Recording record, Profile profile)
        {
            string id = record.Id;
            string file = store.VideoPath(id);
            long size = new FileInfo(file).Length;
            string tracking = ScanRules.Normalize(record.TrackingId);
            if (tracking.Length == 0) tracking = "UNKNOWN";
            string organization = StoragePaths.SafeSegment(profile.OrganizationId);
            if (organization == "unknown" || organization.ToLowerInvariant() == "default")
            {
                Fail(id, "Organization is not resolved — sign in again before uploading");
                return;
            }

            string orderId = record.OrderId, marketplace = record.Marketplace;
            if (orderId == null || marketplace == null)
            {
                OrderContext context = api.ResolveOrder(tracking, 8000);
                orderId = orderId ?? context.OrderId;
                marketplace = marketplace ?? context.Marketplace;
            }
            string path = record.StoragePath ?? StoragePaths.Video(organization, record.Timestamp, orderId, tracking, id);
            // The server compares this with what Storage received before we delete.
            string md5 = record.Md5;
            if (md5 == null)
            {
                using (var hasher = System.Security.Cryptography.MD5.Create())
                using (var stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.Read))
                    md5 = Convert.ToBase64String(hasher.ComputeHash(stream));
                store.Update(id, r => r.Md5 = md5);
            }
            int generation = record.AttemptGeneration + 1;
            string token = Guid.NewGuid().ToString();
            store.Update(id, r =>
            {
                r.Status = "uploading"; r.Progress = 0; r.NextRetryAt = 0; r.SizeBytes = size;
                r.AttemptGeneration = generation; r.AttemptToken = token;
                r.StoragePath = path; r.OrderId = orderId; r.Marketplace = marketplace;
            });

            ApiResult registered = api.Post("/api/video-upload-queue/attempt", new Dictionary<string, object> {
                { "deviceId", deviceId }, { "uploadAttemptGeneration", generation }, { "uploadAttemptToken", token },
                { "recording", new Dictionary<string, object> {
                    { "id", id }, { "trackingId", tracking }, { "status", "uploading" }, { "retryCount", record.RetryCount },
                    { "uploadProgress", 0 }, { "sizeBytes", size }, { "timestamp", record.Timestamp },
                    { "orderId", orderId }, { "marketplace", marketplace }, { "error", null } } } }, 12000);
            if (!registered.Ok) { Fail(id, "Upload attempt registration " + registered.Describe()); return; }
            if (Json.Long(registered.Body, "uploadAttemptGeneration") != generation)
            {
                Fail(id, "Server did not confirm this upload attempt generation");
                return;
            }

            var metadata = new Dictionary<string, string> {
                { "organizationId", organization }, { "recordingSessionId", id }, { "trackingId", tracking },
                { "orderId", orderId ?? "" }, { "marketplace", marketplace ?? "Unassigned" },
                { "stationId", record.StationId ?? "UNKNOWN" }, { "operatorUid", record.PackerId ?? "UNKNOWN" },
                { "uploaderUid", auth.Session.Uid } };
            int lastSaved = -10;
            string error = storage.Upload(auth.Token(), path, file, metadata, record.UploadSession,
                session => store.Update(id, r => r.UploadSession = session),
                percent => { if (percent >= lastSaved + 10 || percent == 100) { lastSaved = percent; store.Update(id, r => r.Progress = percent); } Telemetry(profile); },
                () => !stop.IsCancellationRequested && SameAccount(profile));
            if (error != null)
            {
                // Stale token without the organization claim: refresh and retry later.
                if (error.Contains("permission")) auth.Token(true);
                Fail(id, error);
                return;
            }

            ApiResult saved = api.Post("/api/videos/upload", new Dictionary<string, object> {
                { "id", id }, { "deviceId", deviceId }, { "uploadAttemptGeneration", generation }, { "uploadAttemptToken", token },
                { "trackingId", tracking }, { "orderId", orderId }, { "marketplace", marketplace },
                { "timestamp", record.Timestamp }, { "duration", record.Duration }, { "stationId", record.StationId },
                { "packerId", record.PackerId }, { "organizationId", organization }, { "storagePath", path },
                { "mimeType", "video/mp4" }, { "sizeBytes", size }, { "width", record.Width }, { "height", record.Height },
                { "fps", record.Fps }, { "videoBitrate", record.VideoBitrate }, { "recordingStats", record.Stats },
                { "md5", md5 }, { "endedAt", record.EndedAt > 0 ? (object)record.EndedAt : null }, { "stationName", record.StationName },
                { "timeSource", record.TimeVerified ? "server" : "device" }, { "items", record.Items } }, 60000);
            if (!saved.Ok)
            {
                // 409: the stored object is not this file any more — send it again.
                if (saved.Status == 409) store.Update(id, r => r.UploadSession = null);
                Fail(id, "Backend metadata " + (saved.Status == 0 ? saved.Describe() : "status " + saved.Status + ": " + saved.Error));
                return;
            }
            // The server has verified the bytes: only now drop the local copy.
            store.Update(id, r => { r.Status = "completed"; r.Progress = 100; r.Error = null; r.UploadSession = null; });
            // Still held by another program (antivirus): the queue clean-up removes it later.
            try { File.Delete(file); }
            catch (IOException held) { Log.Warn("Uploaded copy not removed yet: " + held.Message); }
            catch (UnauthorizedAccessException held) { Log.Warn("Uploaded copy not removed yet: " + held.Message); }
            Log.Info("Uploaded " + tracking + " (" + size + " bytes)");
        }

        private void Fail(string id, string error)
        {
            long now = Time.NowMs();
            store.Update(id, r =>
            {
                r.RetryCount = r.RetryCount + 1;
                // A refusal is final: the video stays on this computer for review.
                if (ScanBlock.IsRefusedUpload(error)) r.RetryCount = Math.Max(r.RetryCount, RetryPolicy.MaxAttempts);
                r.Status = "failed";
                r.FailedAt = now;
                r.Error = Http.Truncate(error, 500);
                r.NextRetryAt = r.RetryCount < RetryPolicy.MaxAttempts ? now + RetryPolicy.DelayMs(r.RetryCount, random.NextDouble()) : 0;
                if (error.Contains("HTTP 404") && r.UploadSession != null) r.UploadSession = null;
            });
            Log.Warn("Upload failed for recording " + id + ": " + error);
        }

        // Reports the queue so admins see it, re-queues what an outage blocked and
        // carries out "retry" commands.
        private void Telemetry(Profile profile)
        {
            long now = Time.NowMs();
            if (now < nextTelemetryAt) return;
            nextTelemetryAt = now + 15000;
            var queue = Owned(profile).Where(r => r.Status != "completed").Take(200).ToList();
            // Nothing waiting and the server already knows: no call.
            if (queue.Count == 0 && reportedEmpty && !serverWasUnreachable) return;
            ApiResult result = api.Post("/api/video-upload-queue/sync", new Dictionary<string, object> {
                { "deviceId", deviceId },
                { "recordings", queue.Select(r =>
                    {
                        var row = new Dictionary<string, object> {
                            { "id", r.Id }, { "trackingId", r.TrackingId }, { "status", r.Status }, { "retryCount", r.RetryCount },
                            { "uploadProgress", r.Progress }, { "sizeBytes", r.SizeBytes }, { "timestamp", r.Timestamp },
                            { "orderId", r.OrderId }, { "marketplace", r.Marketplace }, { "error", r.Error } };
                        if (r.AttemptToken != null) { row["uploadAttemptGeneration"] = r.AttemptGeneration; row["uploadAttemptToken"] = r.AttemptToken; }
                        return row;
                    }).ToList() } }, 12000);
            if (!result.Ok)
            {
                serverWasUnreachable = serverWasUnreachable || result.Status == 0 || result.Status >= 500;
                return;
            }

            foreach (var blocked in Owned(profile).Where(r => r.Status == "failed" && r.RetryCount >= RetryPolicy.MaxAttempts
                && RetryPolicy.IsConnectivityFailure(r.Error) && (serverWasUnreachable || now - r.FailedAt >= RetryPolicy.ConnectivityReviveAfterMs)))
            {
                store.Update(blocked.Id, r => { r.Status = "pending"; r.RetryCount = 0; r.NextRetryAt = 0; r.Error = null; r.Progress = 0; });
                Log.Info("Server reachable again: re-queued " + blocked.TrackingId);
            }
            serverWasUnreachable = false;
            reportedEmpty = queue.Count == 0;

            foreach (var command in Json.List(result.Body, "commands").OfType<IDictionary<string, object>>())
            {
                string commandId = Json.Text(command, "commandId"), recordingId = Json.Text(command, "recordingId");
                if (commandId == null || recordingId == null) continue;
                Recording target = store.Get(recordingId);
                bool available = target != null && target.Status != "completed" && File.Exists(store.VideoPath(target.Id));
                if (available && target.LastRetryCommandId != commandId && target.Status != "uploading")
                    store.Update(target.Id, r => { r.Status = "pending"; r.RetryCount = 0; r.NextRetryAt = 0; r.Error = null; r.Progress = 0; r.LastRetryCommandId = commandId; });
                api.Post("/api/video-upload-queue/commands/ack", new Dictionary<string, object> {
                    { "commandId", commandId }, { "deviceId", deviceId }, { "result", available ? "accepted" : "unavailable" },
                    { "error", available ? null : "Recording bytes are not on this packing PC." } }, 12000);
            }
        }

        // Item ticks and photos follow their video once it is saved on the server.
        private void FlushEvidence(Profile profile)
        {
            long now = Time.NowMs();
            var waiting = new HashSet<string>(store.Recordings().Where(r => r.Status != "completed").Select(r => r.Id));
            var due = store.EvidenceEntries().Where(e => RetryPolicy.BelongsTo(e.PackerId, e.OrganizationId, profile.Email, profile.OrganizationId)
                && !waiting.Contains(e.RecordingId) && e.NextRetryAt <= now).ToList();
            foreach (var batch in due.GroupBy(e => e.Kind == "item" ? "item:" + e.RecordingId : e.Id).Select(g => g.Take(100).ToList()))
            {
                if (stop.IsCancellationRequested) return;
                Evidence first = batch[0];
                string baseUrl = "/api/recordings/" + Uri.EscapeDataString(first.RecordingId);
                ApiResult result;
                if (first.Kind == "item")
                {
                    result = api.Post(baseUrl + "/item-events", new Dictionary<string, object> {
                        { "events", batch.Select(e => new Dictionary<string, object> {
                            { "id", e.Id }, { "at", e.At }, { "offsetMs", e.OffsetMs }, { "lineIndex", e.LineIndex }, { "sku", e.Sku },
                            { "title", e.Title }, { "quantity", e.Quantity }, { "verified", e.Verified } }).ToList() } }, 30000);
                }
                else
                {
                    string photo = store.PhotoPath(first.Id);
                    if (!File.Exists(photo)) { store.RemoveEvidence(first.Id); continue; }
                    result = api.PostImage(baseUrl + "/images?imageId=" + first.Id + "&capturedAt=" + first.At + "&offsetMs=" + first.OffsetMs,
                        File.ReadAllBytes(photo), first.Id + ".jpg");
                }
                if (result.Status == 401 || result.Status == 403) return;
                bool rejected = result.Status == 400 || result.Status == 409 || result.Status == 413 || result.Status == 415;
                bool orphaned = Json.Text(result.Body, "code") == "recording_not_found" && now - first.At > OrphanAfterMs;
                foreach (var entry in batch)
                {
                    if (result.Ok || rejected || orphaned) store.RemoveEvidence(entry.Id);
                    else
                    {
                        entry.Attempts++;
                        entry.NextRetryAt = now + Math.Min(10 * 60 * 1000, 5000L << Math.Min(entry.Attempts, 10));
                        entry.LastError = result.Describe();
                        store.AddEvidence(entry);
                    }
                }
                if (rejected || orphaned) Log.Warn("Dropped " + batch.Count + " " + first.Kind + " entries: " + result.Describe());
                else if (!result.Ok) Log.Warn(first.Kind + " upload will retry: " + result.Describe());
                if (result.Status == 0) return;
            }
        }
    }
}
