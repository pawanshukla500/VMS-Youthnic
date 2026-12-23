// Camera capture: one background thread delivering NV12 frames.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;
using Pvms.Station.Core;

namespace Pvms.Station.Media
{
    /// <summary>NV12 picture. Valid only during the FrameReady call that hands it out.</summary>
    public sealed class Frame
    {
        public byte[] Data;
        public int Width;
        public int Height;
        public long Time; // 100 ns, monotonic
    }

    public abstract class Camera : IDisposable
    {
        public string Name { get; protected set; }
        public int Width { get; protected set; }
        public int Height { get; protected set; }
        public int Fps { get; protected set; }
        private int measuredFps, counted;
        private long countedFrom = -1, lookedAt = -1;
        private int blackLooks;
        private volatile bool pictureBlack;
        /// <summary>True after about two seconds of black pictures: the camera is switched off or covered.</summary>
        public bool PictureBlack { get { return pictureBlack; } }
        /// <summary>Frames per second the camera really delivers; 0 until measured.
        /// Many webcams advertise 30 and send fewer.</summary>
        public int MeasuredFps { get { return Volatile.Read(ref measuredFps); } }
        public event Action<Frame> FrameReady;
        public event Action<string> Failed;

        public abstract void Start();
        public abstract void Dispose();

        protected void Raise(Frame frame)
        {
            if (lookedAt < 0 || frame.Time - lookedAt >= TimeSpan.TicksPerSecond)
            {
                // Once a second, and three in a row: a camera that is still waking up is not black.
                lookedAt = frame.Time;
                blackLooks = PictureCheck.IsBlack(frame.Data, frame.Width, frame.Height) ? Math.Min(3, blackLooks + 1) : 0;
                pictureBlack = blackLooks >= 3;
            }
            if (countedFrom < 0) countedFrom = frame.Time;
            else if (++counted > 0 && frame.Time - countedFrom >= 3 * TimeSpan.TicksPerSecond)
            {
                Volatile.Write(ref measuredFps, (int)Math.Round(counted * (double)TimeSpan.TicksPerSecond / (frame.Time - countedFrom)));
                counted = 0;
                countedFrom = frame.Time;
            }
            var handler = FrameReady;
            if (handler != null) handler(frame);
        }

        protected void Fail(string message)
        {
            var handler = Failed;
            if (handler != null) handler(message);
        }
    }

    public sealed class MfCamera : Camera
    {
        private readonly string preferred;
        private readonly VideoProfile profile;
        private Thread thread;
        private volatile bool stopping;
        private readonly ManualResetEventSlim opened = new ManualResetEventSlim();
        private string openError;

        public MfCamera(string preferredName, VideoProfile wanted)
        {
            preferred = preferredName;
            profile = wanted;
        }

        public static List<string> Devices()
        {
            var names = new List<string>();
            foreach (var device in Enumerate())
            {
                names.Add(device.Item2);
                Mf.Release(device.Item1);
            }
            return names;
        }

        private static List<Tuple<IMFActivate, string>> Enumerate()
        {
            Mf.Startup();
            IMFAttributes attributes;
            Mf.MFCreateAttributes(out attributes, 1);
            Mf.Set(attributes, Mf.DevSourceType, Mf.DevSourceTypeVideo);
            IntPtr array;
            int count;
            Mf.MFEnumDeviceSources(attributes, out array, out count);
            var devices = new List<Tuple<IMFActivate, string>>();
            for (int i = 0; i < count; i++)
            {
                IntPtr pointer = Marshal.ReadIntPtr(array, i * IntPtr.Size);
                var activate = (IMFActivate)Marshal.GetObjectForIUnknown(pointer);
                Marshal.Release(pointer);
                Guid key = Mf.DevSourceFriendlyName;
                string name;
                int length;
                if (activate.GetAllocatedString(ref key, out name, out length) != 0) name = "Camera " + (i + 1);
                devices.Add(Tuple.Create(activate, name));
            }
            if (array != IntPtr.Zero) Marshal.FreeCoTaskMem(array);
            Mf.Release(attributes);
            return devices;
        }

        // Opens on the capture thread so COM objects live where they are used.
        public override void Start()
        {
            thread = new Thread(Run) { IsBackground = true, Name = "camera", Priority = ThreadPriority.AboveNormal };
            thread.SetApartmentState(ApartmentState.MTA);
            thread.Start();
            if (!opened.Wait(15000)) throw new InvalidOperationException("The camera did not respond.");
            if (openError != null) throw new InvalidOperationException(openError);
        }

        public override void Dispose()
        {
            stopping = true;
            if (thread != null && !thread.Join(3000)) Log.Warn("Camera thread did not stop in time");
        }

        private void Run()
        {
            IMFSourceReader reader = null;
            IMFActivate chosen = null;
            try
            {
                var devices = Enumerate();
                if (devices.Count == 0) throw new InvalidOperationException("No camera found. Plug in a webcam and press Restart camera.");
                var device = devices.Find(d => d.Item2 == preferred) ?? devices[0];
                chosen = device.Item1;
                Name = device.Item2;
                foreach (var other in devices) if (!ReferenceEquals(other.Item1, chosen)) Mf.Release(other.Item1);
                reader = Open(chosen);
                opened.Set();
                ReadLoop(reader);
            }
            catch (Exception error)
            {
                Log.Warn("Camera failed: " + error.Message);
                if (!opened.IsSet) openError = Friendly(error);
                else if (!stopping) Fail(Friendly(error));
            }
            finally
            {
                opened.Set();
                Mf.Release(reader);
                if (chosen != null)
                {
                    chosen.ShutdownObject();
                    Mf.Release(chosen);
                }
            }
        }

        private static string Friendly(Exception error)
        {
            uint code = unchecked((uint)error.HResult);
            if (code == 0x80070005) return "Windows blocked camera access. Turn it on in Settings, Privacy, Camera.";
            if (code == 0xC00D3704 || code == 0x800703E3 || code == 0xC00D36D5) return "The camera is in use by another program. Close it and press Restart camera.";
            if (code == 0xC00D3EA2 || code == 0xC00D36B2) return "The camera was disconnected. Plug it back in and press Restart camera.";
            return error is InvalidOperationException ? error.Message : "Camera error 0x" + code.ToString("X8");
        }

        private IMFSourceReader Open(IMFActivate activate)
        {
            Guid iid = Mf.IidMediaSource;
            IntPtr source;
            Marshal.ThrowExceptionForHR(activate.ActivateObject(ref iid, out source));
            IMFAttributes options;
            Mf.MFCreateAttributes(out options, 2);
            Mf.Set(options, Mf.ReaderAdvancedVideoProcessing, 1);
            Mf.Set(options, Mf.EnableHardwareTransforms, 1);
            IMFSourceReader reader;
            try { Mf.MFCreateSourceReaderFromMediaSource(source, options, out reader); }
            finally { Marshal.Release(source); Mf.Release(options); }

            var modes = new List<CameraMode>();
            var rates = new Dictionary<int, long>();
            for (int index = 0; ; index++)
            {
                IMFAttributes type;
                if (reader.GetNativeMediaType(Mf.FirstVideoStream, index, out type) != 0) break;
                long size, rate;
                Guid sizeKey = Mf.FrameSize, rateKey = Mf.FrameRate;
                if (type.GetUINT64(ref sizeKey, out size) == 0 && type.GetUINT64(ref rateKey, out rate) == 0)
                {
                    int n = (int)(rate >> 32), d = Math.Max(1, (int)rate);
                    modes.Add(new CameraMode { Index = index, Width = (int)(size >> 32), Height = (int)size, Fps = (double)n / d });
                    rates[index] = rate;
                }
                Mf.Release(type);
            }
            CameraMode mode = VideoProfiles.PickMode(modes, profile);
            if (mode == null) throw new InvalidOperationException("The camera offers no usable video mode.");
            int bestIndex = mode.Index, width = mode.Width, height = mode.Height;
            int rateN = (int)(rates[bestIndex] >> 32), rateD = Math.Max(1, (int)rates[bestIndex]);

            IMFAttributes native;
            Marshal.ThrowExceptionForHR(reader.GetNativeMediaType(Mf.FirstVideoStream, bestIndex, out native));
            SetType(reader, native);
            IMFAttributes output;
            Mf.MFCreateMediaType(out output);
            Mf.Set(output, Mf.MajorType, Mf.Video);
            Mf.Set(output, Mf.Subtype, Mf.Nv12);
            Mf.SetPair(output, Mf.FrameSize, width, height);
            Mf.SetPair(output, Mf.FrameRate, rateN, rateD);
            SetType(reader, output);
            Width = width;
            Height = height;
            Fps = Math.Max(1, (int)Math.Round((double)rateN / rateD));
            Log.Info("Camera " + Name + " " + width + "x" + height + " @ " + Fps + " fps");
            return reader;
        }

        private static void SetType(IMFSourceReader reader, IMFAttributes type)
        {
            IntPtr pointer = Mf.AsMediaType(type);
            try { Marshal.ThrowExceptionForHR(reader.SetCurrentMediaType(Mf.FirstVideoStream, IntPtr.Zero, pointer)); }
            finally { Marshal.Release(pointer); Mf.Release(type); }
        }

        private void ReadLoop(IMFSourceReader reader)
        {
            int expected = Width * Height * 3 / 2;
            var frame = new Frame { Data = new byte[expected], Width = Width, Height = Height };
            int silent = 0;
            while (!stopping)
            {
                uint stream, flags;
                long time;
                IMFSample sample;
                Marshal.ThrowExceptionForHR(reader.ReadSample(Mf.FirstVideoStream, 0, out stream, out flags, out time, out sample));
                if ((flags & (Mf.FlagError | Mf.FlagEndOfStream)) != 0) throw new InvalidOperationException("The camera stopped sending video. Check the cable and press Restart camera.");
                if (sample == null)
                {
                    if (++silent > 300) throw new InvalidOperationException("The camera stopped sending video. Check the cable and press Restart camera.");
                    Thread.Sleep(5);
                    continue;
                }
                silent = 0;
                IMFMediaBuffer buffer = null;
                try
                {
                    sample.ConvertToContiguousBuffer(out buffer);
                    IntPtr data;
                    int max, length;
                    buffer.Lock(out data, out max, out length);
                    try
                    {
                        if (length == expected) Marshal.Copy(data, frame.Data, 0, expected);
                        else if (length > expected && length % (Width * 3 / 2) == 0)
                        {
                            // Decoder padded the height (1080 -> 1088): skip the padding.
                            int padded = length / (Width * 3 / 2);
                            Marshal.Copy(data, frame.Data, 0, Width * Height);
                            Marshal.Copy(IntPtr.Add(data, Width * padded), frame.Data, Width * Height, Width * Height / 2);
                        }
                        else throw new InvalidOperationException("Unexpected camera frame size.");
                    }
                    finally { buffer.Unlock(); }
                    frame.Time = time;
                    Raise(frame);
                }
                finally
                {
                    Mf.Release(buffer);
                    Mf.Release(sample);
                }
            }
        }
    }

    // A generated moving picture at 30 fps, for automated tests on PCs where the
    // real camera must not be used. It offers whatever size the profile asks for.
    public sealed class SyntheticCamera : Camera
    {
        private Thread thread;
        private volatile bool stopping;
        private volatile bool unplug;
        private volatile bool freeze;
        private volatile bool dark;

        public SyntheticCamera(int width = 1920, int height = 1080)
        {
            Name = "Test pattern";
            Width = width;
            Height = height;
            Fps = 30;
        }
        public void Unplug() { unplug = true; }
        /// <summary>Stops delivering frames without reporting anything, like a hung USB camera.</summary>
        public void Freeze() { freeze = true; }
        /// <summary>Black pictures, like a webcam with its privacy switch off.</summary>
        public void Darken(bool on) { dark = on; }

        public override void Start()
        {
            thread = new Thread(Run) { IsBackground = true, Name = "camera", Priority = ThreadPriority.AboveNormal };
            thread.Start();
        }

        public override void Dispose()
        {
            stopping = true;
            if (thread != null) thread.Join(2000);
        }

        private void Run()
        {
            var frame = new Frame { Data = new byte[Width * Height * 3 / 2], Width = Width, Height = Height };
            var background = new byte[Width];
            var clock = Stopwatch.StartNew();
            for (int x = 0; x < Width; x++) background[x] = (byte)(40 + x * 160 / Width);
            for (int i = Width * Height; i < frame.Data.Length; i++) frame.Data[i] = 128;
            for (long number = 0; !stopping; number++)
            {
                if (unplug) { Fail("The camera was disconnected. Plug it back in and press Restart camera."); return; }
                while (freeze && !stopping) Thread.Sleep(20);
                long due = number * 1000 / Fps;
                int wait = (int)(due - clock.ElapsedMilliseconds);
                if (wait > 0) Thread.Sleep(wait);
                for (int y = 0; y < Height; y++) Buffer.BlockCopy(background, 0, frame.Data, y * Width, Width);
                int left = (int)(number * 12 % (Width - 200));
                for (int y = Height / 2; y < Height / 2 + 200; y++)
                    for (int x = left; x < left + 200; x++) frame.Data[y * Width + x] = 235;
                if (dark) for (int i = 0; i < Width * Height; i++) frame.Data[i] = 16;
                frame.Time = clock.Elapsed.Ticks;
                Raise(frame);
            }
        }
    }
}
