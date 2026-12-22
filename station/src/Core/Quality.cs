// What this PC can record smoothly, and the clock that is burned into videos.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text;

namespace Pvms.Station.Core
{
    public sealed class VideoProfile
    {
        public string Name;
        public int Width;
        public int Height;
    }

    public sealed class CameraMode
    {
        public int Width;
        public int Height;
        public double Fps;
        public int Index;
    }

    public static class VideoProfiles
    {
        public static readonly VideoProfile[] Ladder =
        {
            new VideoProfile { Name = "2K", Width = 2560, Height = 1440 },
            new VideoProfile { Name = "1080p", Width = 1920, Height = 1080 },
            new VideoProfile { Name = "720p", Width = 1280, Height = 720 },
        };

        /// <summary>
        /// The highest rung worth trying on this PC. 2K needs a hardware
        /// encoder and room to decode the camera; without one, software H.264
        /// keeps up with 1080p only on four threads.
        /// </summary>
        public static int BestLevel(bool hardwareEncoder, int processors, long ramMb)
        {
            if (hardwareEncoder && processors >= 4 && ramMb >= 5500) return 0;
            if (hardwareEncoder ? processors >= 2 : processors >= 4) return 1;
            return 2;
        }

        public static int IndexOf(string name)
        {
            for (int i = 0; i < Ladder.Length; i++)
                if (string.Equals(Ladder[i].Name, name, StringComparison.OrdinalIgnoreCase)) return i;
            return -1;
        }

        /// <summary>
        /// The camera mode to open: the largest picture inside the profile,
        /// preferring one that moves properly. 2K is only taken at full rate;
        /// a camera that offers 2K at 15 fps records 1080p instead.
        /// </summary>
        public static CameraMode PickMode(IEnumerable<CameraMode> modes, VideoProfile profile)
        {
            CameraMode best = null;
            long bestScore = long.MinValue;
            foreach (var mode in modes)
            {
                bool inside = mode.Width <= profile.Width && mode.Height <= profile.Height;
                if (mode.Height > 1080 && mode.Fps < 27) continue;
                long pixels = (long)mode.Width * mode.Height;
                long score = (inside ? 1000000000000L : 0) + (mode.Fps >= 23 ? 500000000000L : 0)
                    + (inside ? pixels : -pixels / 10) * 100 - (long)(Math.Abs(mode.Fps - 30) * 10);
                if (score > bestScore) { bestScore = score; best = mode; }
            }
            return best;
        }
    }

    public sealed class QualitySettings
    {
        public string Choice = "auto"; // auto | 2K | 1080p | 720p
        public int StepDown;           // rungs given up after laggy recordings
        public int BadInARow;
        public string Version;         // a new app version tries full quality again
    }

    // Steps down when recordings on this PC actually drop frames.
    public sealed class QualityGovernor
    {
        private readonly string file;
        private readonly object gate = new object();
        private readonly QualitySettings settings;
        private readonly int best;

        public QualityGovernor(string directory, string version, bool hardwareEncoder, int processors, long ramMb)
        {
            file = Path.Combine(directory, "quality.json");
            best = VideoProfiles.BestLevel(hardwareEncoder, processors, ramMb);
            HardwareEncoder = hardwareEncoder;
            QualitySettings saved = null;
            try { if (File.Exists(file)) saved = Json.Read<QualitySettings>(File.ReadAllText(file, Encoding.UTF8)); }
            catch (ArgumentException) { }
            catch (InvalidOperationException) { }
            settings = saved ?? new QualitySettings();
            if (settings.Version != version) { settings.StepDown = 0; settings.BadInARow = 0; settings.Version = version; }
        }

        public bool HardwareEncoder { get; private set; }

        public string Choice
        {
            get { lock (gate) return settings.Choice; }
            set
            {
                lock (gate)
                {
                    settings.Choice = VideoProfiles.IndexOf(value) >= 0 ? value : "auto";
                    settings.StepDown = 0;
                    settings.BadInARow = 0;
                    Save();
                }
            }
        }

        public VideoProfile Current
        {
            get
            {
                lock (gate)
                {
                    int chosen = VideoProfiles.IndexOf(settings.Choice);
                    if (chosen >= 0) return VideoProfiles.Ladder[chosen];
                    return VideoProfiles.Ladder[Math.Min(VideoProfiles.Ladder.Length - 1, best + Math.Max(0, settings.StepDown))];
                }
            }
        }

        /// <summary>
        /// After each recording of ten seconds or more. True when the profile
        /// was lowered. A slow camera only counts against 2K: at 1080p and
        /// below it is the camera's light or cable, not this PC.
        /// </summary>
        public bool Report(int height, long frames, long dropped, double cameraFps, double seconds)
        {
            lock (gate)
            {
                if (seconds < 10 || VideoProfiles.IndexOf(settings.Choice) >= 0) return false;
                bool lost = frames + dropped > 0 && (double)dropped / (frames + dropped) > 0.03;
                bool slow2K = height > 1080 && cameraFps > 0 && cameraFps < 26;
                if (!lost && !slow2K)
                {
                    if (settings.BadInARow == 0) return false;
                    settings.BadInARow = 0;
                    Save();
                    return false;
                }
                settings.BadInARow++;
                bool lower = settings.BadInARow >= 2 && best + settings.StepDown < VideoProfiles.Ladder.Length - 1;
                if (lower) { settings.StepDown++; settings.BadInARow = 0; }
                Save();
                return lower;
            }
        }

        private void Save()
        {
            try { AtomicFile.WriteText(file, Json.Write(settings)); }
            catch (IOException error) { Log.Warn("Quality setting not saved: " + error.Message); }
        }
    }

    // The evidence timestamp follows the server, measured on a monotonic
    // stopwatch: changing the PC's clock does not move it.
    public sealed class TrustedClock
    {
        private sealed class Saved
        {
            public long OffsetMs;
        }

        private static readonly TimeSpan Ist = new TimeSpan(5, 30, 0);
        private readonly Stopwatch mono = Stopwatch.StartNew();
        private readonly object gate = new object();
        private readonly string file;
        private readonly Func<long> local;
        private long anchorServer, anchorMono, offset;
        private bool synced;

        public TrustedClock(string directory, Func<long> localNowMs = null)
        {
            local = localNowMs ?? Time.NowMs;
            file = directory == null ? null : Path.Combine(directory, "clock.json");
            try
            {
                if (file != null && File.Exists(file)) offset = Json.Read<Saved>(File.ReadAllText(file, Encoding.UTF8)).OffsetMs;
            }
            catch (Exception error) { Log.Warn("Saved clock offset unreadable: " + error.Message); }
        }

        /// <summary>True once the server has set the time in this run.</summary>
        public bool Verified { get { lock (gate) return synced; } }

        /// <summary>How far the PC clock is from the server's, ms.</summary>
        public long OffsetMs { get { lock (gate) return offset; } }

        public long MonoMs { get { return mono.ElapsedMilliseconds; } }

        /// <summary>sentMono/receivedMono are MonoMs around the request.</summary>
        public void Sync(long serverMs, long sentMono, long receivedMono)
        {
            long roundTrip = receivedMono - sentMono;
            // A slow answer says little about the moment it was written.
            if (serverMs <= 0 || roundTrip < 0 || roundTrip > (Verified ? 2000 : 15000)) return;
            lock (gate)
            {
                anchorServer = serverMs + roundTrip / 2;
                anchorMono = receivedMono;
                synced = true;
                long next = anchorServer - local();
                bool moved = Math.Abs(next - offset) > 1000;
                offset = next;
                if (moved && file != null)
                {
                    try { AtomicFile.WriteText(file, Json.Write(new Saved { OffsetMs = offset })); }
                    catch (IOException) { }
                }
            }
        }

        public long NowMs()
        {
            lock (gate) return synced ? anchorServer + (mono.ElapsedMilliseconds - anchorMono) : local() + offset;
        }

        public DateTime NowIst()
        {
            return Time.FromMs(NowMs()) + Ist;
        }

        public static DateTime ToIst(long ms)
        {
            return Time.FromMs(ms) + Ist;
        }

        /// <summary>DD-MM-YYYY HH:mm:ss, 24-hour, IST.</summary>
        public static string Stamp(DateTime ist)
        {
            return ist.ToString("dd-MM-yyyy HH:mm:ss", CultureInfo.InvariantCulture) + " IST";
        }
    }
}
