// The persistent local queue: one JSON file per recording and per photo / item
// tick, each replaced atomically, with the video and JPEG beside them. Nothing
// is deleted until the server has confirmed it.
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;

namespace Pvms.Station.Core
{
    public sealed class Recording
    {
        public string Id;
        public string TrackingId;
        public string ScannedTrackingId;
        public string StationId;
        public string PackerId;      // account email
        public string OwnerUid;
        public string OrganizationId;
        public string OrderId;
        public string Marketplace;
        public long Timestamp;       // capture start, ms
        public int Duration;         // seconds
        public int Width;
        public int Height;
        public int Fps;
        public int VideoBitrate;
        public Dictionary<string, object> Stats;
        public string Status = "recording"; // recording | pending | uploading | failed | completed
        public int RetryCount;
        public long NextRetryAt;
        public long FailedAt;
        public int AttemptGeneration;
        public string AttemptToken;
        public string StoragePath;
        public string UploadSession;
        public int Progress;
        public long SizeBytes;
        public string Error;
        public string LastRetryCommandId;
        public long EndedAt;          // ms, server time
        public string StationName;
        public bool TimeVerified;     // timestamp came from the server's clock
        public string Md5;            // base64, checked by the server after upload
        public List<Dictionary<string, object>> Items; // SKU lines in the parcel
    }

    public sealed class Evidence
    {
        public string Id;
        public string RecordingId;
        public string Kind;          // "item" | "image"
        public string PackerId;
        public string OrganizationId;
        public long At;
        public long OffsetMs;
        public int LineIndex;
        public string Sku;
        public string Title;
        public int Quantity;
        public bool Verified;
        public int Attempts;
        public long NextRetryAt;
        public string LastError;
    }

    public sealed class Store
    {
        private readonly object gate = new object();
        private readonly string queueDir;
        private readonly string videoDir;
        private readonly string evidenceDir;
        private readonly Dictionary<string, Recording> recordings = new Dictionary<string, Recording>(StringComparer.OrdinalIgnoreCase);
        private readonly Dictionary<string, Evidence> evidence = new Dictionary<string, Evidence>(StringComparer.OrdinalIgnoreCase);

        public event Action Changed;

        public Store(string root)
        {
            queueDir = Directory.CreateDirectory(Path.Combine(root, "queue")).FullName;
            videoDir = Directory.CreateDirectory(Path.Combine(root, "videos")).FullName;
            evidenceDir = Directory.CreateDirectory(Path.Combine(root, "evidence")).FullName;
            LoadAll(queueDir, recordings, (Recording r) => r.Id);
            LoadAll(evidenceDir, evidence, (Evidence e) => e.Id);
        }

        public string VideoPath(string id) { return Path.Combine(videoDir, id + ".mp4"); }
        public string PhotoPath(string id) { return Path.Combine(evidenceDir, id + ".jpg"); }

        private static void LoadAll<T>(string directory, IDictionary<string, T> into, Func<T, string> idOf) where T : class
        {
            // A write interrupted between temp file and rename: the temp is complete.
            foreach (string temp in Directory.GetFiles(directory, "*.json.tmp"))
            {
                string target = temp.Substring(0, temp.Length - 4);
                if (!File.Exists(target) && TryRead<T>(temp) != null) File.Move(temp, target);
                else File.Delete(temp);
            }
            foreach (string path in Directory.GetFiles(directory, "*.json"))
            {
                T item = TryRead<T>(path);
                if (item != null && idOf(item) != null) into[idOf(item)] = item;
                else
                {
                    // Kept for support, never silently lost.
                    Log.Error("Unreadable queue file set aside: " + path);
                    File.Copy(path, path + ".bad", true);
                    File.Delete(path);
                }
            }
        }

        private static T TryRead<T>(string path) where T : class
        {
            try { return Json.Read<T>(File.ReadAllText(path, Encoding.UTF8)); }
            catch (ArgumentException) { return null; }
            catch (InvalidOperationException) { return null; }
            catch (IOException) { return null; }
        }

        public void Save(Recording recording)
        {
            lock (gate)
            {
                recordings[recording.Id] = recording;
                AtomicFile.WriteText(Path.Combine(queueDir, recording.Id + ".json"), Json.Write(recording));
            }
            Notify();
        }

        public void Update(string id, Action<Recording> change)
        {
            lock (gate)
            {
                Recording recording;
                if (!recordings.TryGetValue(id, out recording)) return;
                change(recording);
                AtomicFile.WriteText(Path.Combine(queueDir, id + ".json"), Json.Write(recording));
            }
            Notify();
        }

        public Recording Get(string id)
        {
            lock (gate)
            {
                Recording recording;
                return recordings.TryGetValue(id, out recording) ? recording : null;
            }
        }

        public List<Recording> Recordings()
        {
            lock (gate) return recordings.Values.OrderBy(r => r.Timestamp).ToList();
        }

        public void Remove(string id)
        {
            lock (gate)
            {
                recordings.Remove(id);
                File.Delete(Path.Combine(queueDir, id + ".json"));
                File.Delete(VideoPath(id));
            }
            Notify();
        }

        public void AddEvidence(Evidence entry, byte[] photo = null)
        {
            lock (gate)
            {
                if (photo != null) AtomicFile.Write(PhotoPath(entry.Id), photo);
                evidence[entry.Id] = entry;
                AtomicFile.WriteText(Path.Combine(evidenceDir, entry.Id + ".json"), Json.Write(entry));
            }
        }

        public List<Evidence> EvidenceEntries()
        {
            lock (gate) return evidence.Values.OrderBy(e => e.At).ToList();
        }

        public void RemoveEvidence(string id)
        {
            lock (gate)
            {
                evidence.Remove(id);
                File.Delete(Path.Combine(evidenceDir, id + ".json"));
                File.Delete(PhotoPath(id));
            }
        }

        public int PhotoCount(string recordingId)
        {
            lock (gate) return evidence.Values.Count(e => e.RecordingId == recordingId && e.Kind == "image");
        }

        /// <summary>Uploaded recordings stay in the list for three days (200 at most).</summary>
        public void Prune(long now)
        {
            var done = Recordings().Where(r => r.Status == "completed").OrderByDescending(r => r.Timestamp).ToList();
            foreach (var old in done.Where((r, index) => index >= 200 || now - r.Timestamp > 3L * 24 * 3600 * 1000))
                Remove(old.Id);
        }

        // A crash or power cut mid-recording leaves a fragmented MP4 that plays up
        // to its last fragment: queue it. Returns how many were recovered.
        public int RecoverInterrupted(Func<string, bool> isActive)
        {
            int recovered = 0;
            foreach (var recording in Recordings().Where(r => r.Status == "recording" && !isActive(r.Id)))
            {
                string path = VideoPath(recording.Id);
                var file = new FileInfo(path);
                if (file.Exists && Mp4.HasFragment(path))
                {
                    // A crash can leave half a fragment at the end: cut it off.
                    Mp4.Trim(path);
                    file.Refresh();
                    long seconds = (long)(file.LastWriteTimeUtc - file.CreationTimeUtc).TotalSeconds;
                    recording.Duration = (int)Math.Max(1, Math.Min(seconds, Limits.MaxLimitSeconds));
                    recording.SizeBytes = file.Length;
                    recording.Status = "pending";
                    Save(recording);
                    recovered++;
                    Log.Warn("Recovered interrupted recording " + recording.TrackingId + " (" + recording.Duration + " s)");
                }
                else
                {
                    Log.Warn("Interrupted recording " + recording.TrackingId + " held no video yet; removed");
                    Remove(recording.Id);
                }
            }
            return recovered;
        }

        private void Notify()
        {
            var handler = Changed;
            if (handler != null) handler();
        }
    }

    // Order details of recent scans, so a parcel rescanned during an outage
    // still shows its items. The server answer holds no buyer details.
    public sealed class OrderCache
    {
        private readonly string directory;

        public OrderCache(string root)
        {
            directory = Directory.CreateDirectory(Path.Combine(root, "orders")).FullName;
            foreach (string path in Directory.GetFiles(directory))
                if (DateTime.UtcNow - File.GetLastWriteTimeUtc(path) > TimeSpan.FromDays(3)) File.Delete(path);
        }

        private string FileFor(string organizationId, string trackingId)
        {
            return Path.Combine(directory, StoragePaths.SafeSegment(organizationId) + "_" + StoragePaths.SafeSegment(trackingId) + ".json");
        }

        public void Put(string organizationId, string scannedId, OrderContext context)
        {
            if (context.RawBody == null || context.Items.Count == 0) return;
            try { AtomicFile.WriteText(FileFor(organizationId, scannedId), Json.Write(context.RawBody)); }
            catch (IOException error) { Log.Warn("Order cache write failed: " + error.Message); }
        }

        public OrderContext Get(string organizationId, string scannedId)
        {
            string path = FileFor(organizationId, scannedId);
            if (!File.Exists(path)) return null;
            try
            {
                OrderContext context = OrderContext.FromApi(Json.Parse(File.ReadAllText(path, Encoding.UTF8)), scannedId);
                return context.Items.Count > 0 ? context : null;
            }
            catch (IOException) { return null; }
        }
    }

    public static class Mp4
    {
        /// <summary>True when the file holds at least one complete movie fragment.</summary>
        public static bool HasFragment(string path)
        {
            return CompleteLength(path) > 0;
        }

        /// <summary>Cuts off whatever follows the last complete fragment.</summary>
        public static void Trim(string path)
        {
            long length = CompleteLength(path);
            if (length <= 0) return;
            DateTime written = File.GetLastWriteTimeUtc(path);
            using (var stream = new FileStream(path, FileMode.Open, FileAccess.Write))
            {
                if (stream.Length == length) return;
                stream.SetLength(length);
            }
            File.SetLastWriteTimeUtc(path, written);
        }

        // End of the last movie fragment (moof + mdat) that is wholly in the file.
        private static long CompleteLength(string path)
        {
            using (var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
            {
                var header = new byte[16];
                bool moof = false;
                long position = 0, complete = 0;
                while (position + 8 <= stream.Length)
                {
                    stream.Position = position;
                    if (stream.Read(header, 0, 16) < 8) break;
                    long size = ((long)header[0] << 24) | ((long)header[1] << 16) | ((long)header[2] << 8) | header[3];
                    string type = Encoding.ASCII.GetString(header, 4, 4);
                    if (size == 1)
                    {
                        size = 0;
                        for (int i = 8; i < 16; i++) size = (size << 8) | header[i];
                    }
                    if (size < 8 || position + size > stream.Length) break;
                    position += size;
                    if (type == "moof") moof = true;
                    else if (type == "mdat" && moof) { complete = position; moof = false; }
                }
                return complete;
            }
        }
    }
}
