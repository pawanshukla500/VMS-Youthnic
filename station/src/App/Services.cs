// Sounds, product photo cache, sign-in profile and automatic updates.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Media;
using System.Net.Http;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Media.Imaging;
using Pvms.Station.Core;

namespace Pvms.Station.App
{
    public static class Sounds
    {
        private static readonly Dictionary<Sound, SoundPlayer> Players = new Dictionary<Sound, SoundPlayer>();

        public static void Play(Sound sound)
        {
            try
            {
                SoundPlayer player;
                if (!Players.TryGetValue(sound, out player))
                {
                    player = new SoundPlayer(new MemoryStream(Build(sound)));
                    player.Load();
                    Players[sound] = player;
                }
                player.Play();
            }
            catch (InvalidOperationException error) { Log.Warn("Sound failed: " + error.Message); }
            catch (TimeoutException error) { Log.Warn("Sound failed: " + error.Message); }
        }

        private static byte[] Build(Sound sound)
        {
            int[][] notes;
            if (sound == Sound.Scan) notes = new[] { new[] { 880, 90 } };
            else if (sound == Sound.Error) notes = new[] { new[] { 220, 180 }, new[] { 0, 60 }, new[] { 220, 220 } };
            else if (sound == Sound.Saved) notes = new[] { new[] { 1320, 60 } };
            else notes = new[] { new[] { 660, 140 }, new[] { 990, 200 } };

            const int rate = 22050;
            var samples = new List<short>();
            foreach (var note in notes)
            {
                int count = rate * note[1] / 1000;
                for (int i = 0; i < count; i++)
                {
                    double fade = Math.Min(1.0, Math.Min(i, count - i) / (rate * 0.006));
                    samples.Add((short)(note[0] == 0 ? 0 : Math.Sin(2 * Math.PI * note[0] * i / rate) * fade * 14000));
                }
            }
            var stream = new MemoryStream();
            var writer = new BinaryWriter(stream);
            writer.Write(Encoding.ASCII.GetBytes("RIFF"));
            writer.Write(36 + samples.Count * 2);
            writer.Write(Encoding.ASCII.GetBytes("WAVEfmt "));
            writer.Write(16);
            writer.Write((short)1);
            writer.Write((short)1);
            writer.Write(rate);
            writer.Write(rate * 2);
            writer.Write((short)2);
            writer.Write((short)16);
            writer.Write(Encoding.ASCII.GetBytes("data"));
            writer.Write(samples.Count * 2);
            foreach (short sample in samples) writer.Write(sample);
            return stream.ToArray();
        }
    }

    // Product photos: disk cache (200 MB, oldest out) plus a small memory cache,
    // decoded at thumbnail size so a long shift does not grow the process.
    public sealed class ImageCache
    {
        private const long MaxDiskBytes = 200L * 1024 * 1024;
        private const int MaxImageBytes = 5 * 1024 * 1024;
        private const int MaxInMemory = 80;

        private readonly string directory;
        private readonly Dictionary<string, BitmapImage> memory = new Dictionary<string, BitmapImage>();
        private readonly Queue<string> order = new Queue<string>();
        private readonly SemaphoreSlim downloads = new SemaphoreSlim(3);

        public ImageCache(string root)
        {
            directory = Directory.CreateDirectory(Path.Combine(root, "images")).FullName;
            ThreadPool.QueueUserWorkItem(ignored => Trim());
        }

        private void Trim()
        {
            try
            {
                var files = new DirectoryInfo(directory).GetFiles().OrderByDescending(f => f.LastWriteTimeUtc).ToList();
                long total = 0;
                foreach (var file in files)
                {
                    total += file.Length;
                    if (total > MaxDiskBytes || file.Extension == ".tmp") file.Delete();
                }
            }
            catch (IOException error) { Log.Warn("Photo cache trim failed: " + error.Message); }
        }

        /// <summary>Null when there is no usable photo. Call on the UI thread.</summary>
        public async Task<BitmapImage> Load(string url)
        {
            if (url == null || !AppConfig.IsSafeUrl(url)) return null;
            BitmapImage held;
            if (memory.TryGetValue(url, out held)) return held;
            BitmapImage image = await Task.Run(() => Fetch(url));
            if (image == null) return null;
            if (!memory.ContainsKey(url))
            {
                memory[url] = image;
                order.Enqueue(url);
                if (order.Count > MaxInMemory) memory.Remove(order.Dequeue());
            }
            return image;
        }

        private BitmapImage Fetch(string url)
        {
            string file;
            using (var sha = SHA1.Create())
                file = Path.Combine(directory, BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(url))).Replace("-", ""));
            downloads.Wait();
            try
            {
                if (!File.Exists(file) && !Download(url, file)) return null;
                var image = new BitmapImage();
                using (var stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.Read))
                {
                    image.BeginInit();
                    image.CacheOption = BitmapCacheOption.OnLoad;
                    image.DecodePixelWidth = 200;
                    image.StreamSource = stream;
                    image.EndInit();
                }
                image.Freeze();
                return image;
            }
            catch (Exception error)
            {
                // Corrupt or unsupported format: drop it and show the placeholder.
                Log.Warn("Product photo unreadable: " + error.Message);
                try { File.Delete(file); }
                catch (IOException) { }
                return null;
            }
            finally { downloads.Release(); }
        }

        // Marketplace CDNs redirect: a few hops are followed. No sign-in is sent.
        private static readonly HttpClient Images = new HttpClient(new HttpClientHandler { AllowAutoRedirect = true, MaxAutomaticRedirections = 3 })
        {
            MaxResponseContentBufferSize = MaxImageBytes,
        };

        private static bool Download(string url, string file)
        {
            using (var deadline = new CancellationTokenSource(10000))
            using (var request = new HttpRequestMessage(HttpMethod.Get, url))
            {
                request.Headers.TryAddWithoutValidation("Accept", "image/jpeg,image/png,image/*;q=0.5");
                try
                {
                    using (var response = Images.SendAsync(request, deadline.Token).GetAwaiter().GetResult())
                    {
                        if (!response.IsSuccessStatusCode) return false;
                        AtomicFile.Write(file, response.Content.ReadAsByteArrayAsync().GetAwaiter().GetResult());
                        return true;
                    }
                }
                catch (OperationCanceledException) { return false; }
                catch (HttpRequestException) { return false; }
                catch (IOException) { return false; }
            }
        }
    }

    public static class Profiles
    {
        public sealed class Result
        {
            public Profile Profile;
            public string Error;
            public bool Denied;
            public bool Offline;
        }

        // Role, organization and station come from the server. With no answer the
        // last verified profile of the same account is used, so packing continues
        // through an outage.
        public static Result Load(Api api, Auth auth, AppConfig config, string directory)
        {
            string file = Path.Combine(directory, "profile.json");
            Session session = auth.Session;
            if (session == null) return new Result { Error = "Sign in to continue." };
            ApiResult response = api.Get("/api/me", 12000);
            if (response.Status == 401 || response.Status == 403)
            {
                if (File.Exists(file)) File.Delete(file);
                return new Result { Denied = true, Error = "This account has no access to the packing station. " + (response.Error ?? "") };
            }
            if (response.Ok)
            {
                string organization = Json.Text(response.Body, "organization_id");
                if (organization == null) return new Result { Denied = true, Error = "This account is not part of an organization yet." };
                var station = Json.Map(response.Body, "station");
                var profile = new Profile
                {
                    Uid = session.Uid,
                    Email = session.Email,
                    Role = (Json.Text(response.Body, "role") ?? "PACKER").ToUpperInvariant(),
                    OrganizationId = organization,
                    StationCode = Json.Text(station, "code"),
                    StationName = Json.Text(station, "name"),
                    SecondsPerItem = Limits.NormalizeSecondsPerItem((object)Json.Long(Json.Map(response.Body, "packing"), "recordingSecondsPerItem"))
                        ?? Limits.DefaultSecondsPerItem,
                };
                if (profile.StationCode == null) profile.StationCode = LegacyStation(auth, config, session.Uid);
                // Storage rules read the organization from the token.
                if (Json.Bool(response.Body, "claimsUpdated") == true) auth.Token(true);
                AtomicFile.WriteText(file, Json.Write(profile));
                return new Result { Profile = profile };
            }
            if (File.Exists(file))
            {
                try
                {
                    Profile cached = Json.Read<Profile>(File.ReadAllText(file, Encoding.UTF8));
                    if (cached != null && cached.Uid == session.Uid) return new Result { Profile = cached, Offline = true };
                }
                catch (ArgumentException) { }
                catch (InvalidOperationException) { }
            }
            return new Result { Offline = true, Error = "The server cannot be reached and this PC has no saved profile for this account. Check the network and try again." };
        }

        // Accounts linked before station linking moved to the server.
        private static string LegacyStation(Auth auth, AppConfig config, string uid)
        {
            if (config.AuthEmulator != null || uid == null) return null;
            string token = auth.Token();
            if (token == null) return null;
            var request = new HttpRequestMessage(HttpMethod.Get, "https://firestore.googleapis.com/v1/projects/" + Uri.EscapeDataString(config.ProjectId)
                + "/databases/(default)/documents/users/" + Uri.EscapeDataString(uid));
            request.Headers.Authorization = new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", token);
            ApiResult result = Http.Send(request, 5000);
            return result.Ok ? Json.Text(Json.Map(Json.Map(result.Body, "fields"), "stationId"), "stringValue") : null;
        }
    }

    // Reads station-latest.json next to the installers, downloads a newer one,
    // checks its SHA-256 and runs it silently when the station is idle.
    public sealed class Updater
    {
        private static readonly Regex InstallerName = new Regex("^PVMS-Station-Setup-(\\d+\\.\\d+\\.\\d+)\\.exe$");
        private readonly AppConfig config;
        private readonly string directory;
        private readonly string attemptFile;

        public string ReadyInstaller { get; private set; }
        public string ReadyVersion { get; private set; }

        public Updater(AppConfig config, string root)
        {
            this.config = config;
            directory = Directory.CreateDirectory(Path.Combine(root, "updates")).FullName;
            attemptFile = Path.Combine(root, "update-attempt.txt");
        }

        public static Version Current
        {
            get
            {
                Version version = Assembly.GetExecutingAssembly().GetName().Version;
                return new Version(version.Major, version.Minor, version.Build);
            }
        }

        /// <summary>Background thread. True when a newer installer is downloaded and verified.</summary>
        public bool Check()
        {
            if (!AppConfig.IsSafeUrl(config.UpdateManifestUrl)) return false;
            ApiResult manifest = Http.Send(new HttpRequestMessage(HttpMethod.Get, config.UpdateManifestUrl), 15000);
            if (!manifest.Ok) return false; // none published yet, or offline
            string version = Json.Text(manifest.Body, "version");
            string file = Json.Text(manifest.Body, "file");
            string hash = Json.Text(manifest.Body, "sha256");
            Match name = file == null ? Match.Empty : InstallerName.Match(file);
            Version offered;
            if (!name.Success || version != name.Groups[1].Value || hash == null || !Version.TryParse(version, out offered)) return false;
            if (offered <= Current) return false;
            // An install that did not take is retried once a day, not in a loop.
            if (File.Exists(attemptFile) && File.ReadAllText(attemptFile).Trim() == version
                && DateTime.UtcNow - File.GetLastWriteTimeUtc(attemptFile) < TimeSpan.FromHours(24)) return false;

            string target = Path.Combine(directory, file);
            if (!File.Exists(target) || Hash(target) != hash.ToLowerInvariant())
            {
                foreach (string old in Directory.GetFiles(directory)) File.Delete(old);
                var url = new Uri(new Uri(config.UpdateManifestUrl), file);
                using (var deadline = new CancellationTokenSource(10 * 60 * 1000))
                {
                    try
                    {
                        using (var response = Http.Client.GetAsync(url, HttpCompletionOption.ResponseHeadersRead, deadline.Token).GetAwaiter().GetResult())
                        {
                            if (!response.IsSuccessStatusCode) return false;
                            using (var input = response.Content.ReadAsStreamAsync().GetAwaiter().GetResult())
                            using (var output = File.Create(target + ".tmp"))
                                input.CopyToAsync(output, 81920, deadline.Token).GetAwaiter().GetResult();
                        }
                        File.Move(target + ".tmp", target);
                    }
                    catch (OperationCanceledException) { return false; }
                    catch (HttpRequestException error) { Log.Warn("Update download failed: " + error.Message); return false; }
                    catch (IOException error) { Log.Warn("Update download failed: " + error.Message); return false; }
                }
                if (Hash(target) != hash.ToLowerInvariant())
                {
                    Log.Error("Update " + version + " does not match its checksum; discarded");
                    File.Delete(target);
                    return false;
                }
            }
            ReadyInstaller = target;
            ReadyVersion = version;
            Log.Info("Update " + version + " ready to install");
            return true;
        }

        private static string Hash(string path)
        {
            using (var sha = SHA256.Create())
            using (var stream = File.OpenRead(path))
                return BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
        }

        /// <summary>The installer waits for this process to end, replaces it and starts the new one.</summary>
        public bool Install(bool hidden)
        {
            if (ReadyInstaller == null || !File.Exists(ReadyInstaller)) return false;
            try
            {
                File.WriteAllText(attemptFile, ReadyVersion);
                Process.Start(new ProcessStartInfo(ReadyInstaller, "/S /RESTART" + (hidden ? " /HIDDEN" : "")) { UseShellExecute = false });
                return true;
            }
            catch (System.ComponentModel.Win32Exception error)
            {
                Log.Error("Could not start the update", error);
                return false;
            }
        }
    }
}
