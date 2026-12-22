// One parcel's video: frames are watermarked on the camera thread and encoded
// (hardware H.264 where the PC has it) on a thread of their own into a
// fragmented MP4, so a power cut keeps everything up to the last fragment.
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using Pvms.Station.Core;

namespace Pvms.Station.Media
{
    public sealed class RecorderResult
    {
        public long Bytes;
        public int DurationSeconds;
        public Dictionary<string, object> Stats;
        public string Error;
    }

    public sealed class Recorder
    {
        private sealed class Pending
        {
            public byte[] Data;
            public long Time;
        }

        private static readonly Guid GopSize = new Guid("95f31b26-95a4-41aa-9303-246a7fc6eef1");

        private readonly string path;
        private readonly int width, height, fps;
        private readonly Watermark watermark;
        private readonly BlockingCollection<Pending> queue = new BlockingCollection<Pending>(24) /* rides out a busy PC */;
        private readonly ConcurrentBag<byte[]> pool = new ConcurrentBag<byte[]>();
        private readonly TaskCompletionSource<RecorderResult> done = new TaskCompletionSource<RecorderResult>();
        private readonly ManualResetEventSlim ready = new ManualResetEventSlim();
        private Exception startError;
        private long firstTime = -1, lastTime = -1;
        private int frames, dropped, gaps;
        private long maxGap, composeTicks;
        private readonly int[] composeMs = new int[201]; // frames per whole millisecond
        private volatile bool stopped;
        private bool sizeReported;

        public readonly int Bitrate;
        /// <summary>Frames later than this are not recorded. May be raised while recording.</summary>
        public volatile int MaxSeconds;
        public long MaxBytes = Limits.MaxRecordingBytes;
        public event Action DeadlineReached;
        public event Action SizeLimitReached;
        public event Action<string> Broke;
        private bool deadlineReported;

        public Recorder(string path, int width, int height, int fps, int maxSeconds, Watermark watermark)
        {
            this.path = path;
            this.width = width;
            this.height = height;
            this.fps = fps;
            this.watermark = watermark;
            MaxSeconds = maxSeconds;
            Bitrate = Limits.PickBitrate(width, height);
            var thread = new Thread(Run) { IsBackground = false, Name = "encoder", Priority = ThreadPriority.AboveNormal };
            thread.SetApartmentState(ApartmentState.MTA);
            thread.Start();
            if (!ready.Wait(15000)) { Abandon(); throw new InvalidOperationException("The video encoder did not start."); }
            if (startError != null) throw new InvalidOperationException("The video encoder could not start: " + startError.Message, startError);
        }

        /// <summary>Camera thread. Copies the frame, so the preview stays clean.</summary>
        public void Add(Frame frame)
        {
            if (stopped || frame.Width != width || frame.Height != height) return;
            if (firstTime < 0) firstTime = frame.Time;
            if (frame.Time - firstTime >= MaxSeconds * TimeSpan.TicksPerSecond)
            {
                if (!deadlineReported)
                {
                    deadlineReported = true;
                    var handler = DeadlineReached;
                    if (handler != null) handler();
                }
                return;
            }
            if (lastTime >= 0)
            {
                long gap = frame.Time - lastTime;
                if (gap > TimeSpan.TicksPerSecond * 5 / (fps * 2))
                {
                    gaps++;
                    maxGap = Math.Max(maxGap, gap);
                }
            }
            lastTime = frame.Time;
            byte[] copy;
            if (!pool.TryTake(out copy)) copy = new byte[frame.Data.Length];
            long started = Stopwatch.GetTimestamp();
            Buffer.BlockCopy(frame.Data, 0, copy, 0, copy.Length);
            watermark.Apply(copy, width, height);
            long spent = Stopwatch.GetTimestamp() - started;
            composeTicks += spent;
            composeMs[(int)Math.Min(200, spent * 1000 / Stopwatch.Frequency)]++;
            try
            {
                // An encoder that cannot keep up drops frames; the camera never waits.
                if (queue.TryAdd(new Pending { Data = copy, Time = frame.Time - firstTime })) frames++;
                else { dropped++; pool.Add(copy); }
            }
            catch (InvalidOperationException) { pool.Add(copy); } // stopping
        }

        /// <summary>Finishes the file in the background.</summary>
        public Task<RecorderResult> Stop()
        {
            if (!stopped)
            {
                stopped = true;
                queue.CompleteAdding();
            }
            return done.Task;
        }

        private void Abandon()
        {
            stopped = true;
            queue.CompleteAdding();
        }

        private void Run()
        {
            IMFSinkWriter writer = null;
            int stream = 0;
            long written = 0, endTime = 0;
            string failure = null;
            try
            {
                Mf.Startup();
                try { writer = Open(true, out stream); }
                catch (COMException error)
                {
                    Log.Warn("Hardware video encoder unavailable, using software: " + error.Message);
                    if (File.Exists(path)) File.Delete(path);
                    writer = Open(false, out stream);
                }
            }
            catch (Exception error) { startError = error; }
            ready.Set();
            if (writer != null)
            {
                try
                {
                    long duration = TimeSpan.TicksPerSecond / fps;
                    foreach (Pending item in queue.GetConsumingEnumerable())
                    {
                        Write(writer, stream, item, duration);
                        pool.Add(item.Data);
                        endTime = item.Time + duration;
                        written++;
                        if (!sizeReported && written % (fps * 2) == 0 && new FileInfo(path).Length >= MaxBytes)
                        {
                            sizeReported = true;
                            var handler = SizeLimitReached;
                            if (handler != null) handler();
                        }
                    }
                }
                catch (Exception error)
                {
                    failure = error.Message;
                    Log.Error("Recording failed", error);
                    stopped = true;
                    var handler = Broke;
                    if (handler != null) handler("the video encoder stopped");
                }
                if (written > 0)
                {
                    try { writer.DoFinalize(); }
                    catch (COMException error) { failure = failure ?? error.Message; Log.Error("Finishing the video failed", error); }
                }
                Mf.Release(writer);
            }
            long bytes = File.Exists(path) ? new FileInfo(path).Length : 0;
            done.TrySetResult(new RecorderResult
            {
                Bytes = written > 0 ? bytes : 0,
                DurationSeconds = (int)Math.Round((double)endTime / TimeSpan.TicksPerSecond),
                Error = failure,
                Stats = written > 0 ? Stats(endTime) : null,
            });
        }

        private Dictionary<string, object> Stats(long endTime)
        {
            double seconds = (double)endTime / TimeSpan.TicksPerSecond;
            double toMs = 1000.0 / Stopwatch.Frequency;
            return new Dictionary<string, object> {
                { "mode", "native" }, { "frames", frames },
                { "cameraFps", seconds > 0 ? Math.Round((frames + dropped) / seconds, 1) : 0 },
                { "outputFps", seconds > 0 ? Math.Round(frames / seconds, 1) : 0 },
                { "gaps", gaps }, { "maxGapMs", (int)(maxGap / TimeSpan.TicksPerMillisecond) }, { "dropped", dropped },
                { "avgComposeMs", Math.Round(composeTicks * toMs / Math.Max(1, frames + dropped), 2) },
                { "p95ComposeMs", Percentile(composeMs, 0.95) },
                { "durationMs", (long)(seconds * 1000) }, { "width", width }, { "height", height } };
        }

        private static int Percentile(int[] histogram, double share)
        {
            long total = 0, seen = 0;
            foreach (int count in histogram) total += count;
            for (int value = 0; value < histogram.Length; value++)
            {
                seen += histogram[value];
                if (seen >= total * share) return value;
            }
            return histogram.Length - 1;
        }

        private IMFSinkWriter Open(bool hardware, out int stream)
        {
            IMFAttributes options;
            Mf.MFCreateAttributes(out options, 2);
            Mf.Set(options, Mf.TranscodeContainerType, Mf.ContainerFragmentedMp4);
            if (hardware) Mf.Set(options, Mf.EnableHardwareTransforms, 1);
            IMFSinkWriter writer;
            Mf.MFCreateSinkWriterFromURL(path, IntPtr.Zero, options, out writer);
            Mf.Release(options);

            IMFAttributes output = VideoType(Mf.H264);
            Mf.Set(output, Mf.AvgBitrate, Bitrate);
            Mf.Set(output, Mf.Mpeg2Profile, 77);
            IntPtr pointer = Mf.AsMediaType(output);
            writer.AddStream(pointer, out stream);
            Marshal.Release(pointer);
            Mf.Release(output);

            IMFAttributes input = VideoType(Mf.Nv12);
            Mf.Set(input, Mf.DefaultStride, width);
            IMFAttributes encoding;
            Mf.MFCreateAttributes(out encoding, 1);
            Mf.Set(encoding, GopSize, fps * 2); // a fragment every 2 s
            pointer = Mf.AsMediaType(input);
            writer.SetInputMediaType(stream, pointer, encoding);
            Marshal.Release(pointer);
            Mf.Release(input);
            Mf.Release(encoding);
            writer.BeginWriting();
            return writer;
        }

        private IMFAttributes VideoType(Guid subtype)
        {
            IMFAttributes type;
            Mf.MFCreateMediaType(out type);
            Mf.Set(type, Mf.MajorType, Mf.Video);
            Mf.Set(type, Mf.Subtype, subtype);
            Mf.Set(type, Mf.InterlaceMode, 2);
            Mf.SetPair(type, Mf.FrameSize, width, height);
            Mf.SetPair(type, Mf.FrameRate, fps, 1);
            Mf.SetPair(type, Mf.PixelAspect, 1, 1);
            return type;
        }

        private static void Write(IMFSinkWriter writer, int stream, Pending item, long duration)
        {
            IMFMediaBuffer buffer;
            Mf.MFCreateMemoryBuffer(item.Data.Length, out buffer);
            IMFSample sample = null;
            try
            {
                IntPtr data;
                int max, current;
                buffer.Lock(out data, out max, out current);
                Marshal.Copy(item.Data, 0, data, item.Data.Length);
                buffer.Unlock();
                buffer.SetCurrentLength(item.Data.Length);
                Mf.MFCreateSample(out sample);
                sample.AddBuffer(buffer);
                sample.SetSampleTime(item.Time);
                sample.SetSampleDuration(duration);
                writer.WriteSample(stream, sample);
            }
            finally
            {
                Mf.Release(sample);
                Mf.Release(buffer);
            }
        }
    }
}
