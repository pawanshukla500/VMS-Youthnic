// CPU, memory and disk figures for the quality choice and the admin monitor.
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;

namespace Pvms.Station.Core
{
    public sealed class SystemInfo
    {
        [StructLayout(LayoutKind.Sequential)]
        private struct MemoryStatus
        {
            public uint Length;
            public uint Load;
            public ulong TotalPhys, AvailPhys, TotalPageFile, AvailPageFile, TotalVirtual, AvailVirtual, AvailExtendedVirtual;
        }

        [DllImport("kernel32.dll")]
        private static extern bool GlobalMemoryStatusEx(ref MemoryStatus status);

        [DllImport("kernel32.dll")]
        private static extern bool GetSystemTimes(out long idle, out long kernel, out long user);

        private long idle, total, own;
        private readonly Stopwatch since = Stopwatch.StartNew();

        public static void Memory(out long totalMb, out long availableMb)
        {
            var status = new MemoryStatus { Length = (uint)Marshal.SizeOf(typeof(MemoryStatus)) };
            if (!GlobalMemoryStatusEx(ref status)) { totalMb = 0; availableMb = 0; return; }
            totalMb = (long)(status.TotalPhys / (1024 * 1024));
            availableMb = (long)(status.AvailPhys / (1024 * 1024));
        }

        public static long FreeDiskMb(string path)
        {
            try { return new DriveInfo(Path.GetPathRoot(Path.GetFullPath(path))).AvailableFreeSpace / (1024 * 1024); }
            catch (ArgumentException) { return -1; }
            catch (IOException) { return -1; }
        }

        /// <summary>
        /// Whole-PC and this-app CPU use since the last call, 0..100. The first
        /// call only starts the measurement.
        /// </summary>
        public void Cpu(out int system, out int app)
        {
            system = 0;
            app = 0;
            long nowIdle, kernel, user;
            if (!GetSystemTimes(out nowIdle, out kernel, out user)) return;
            long nowTotal = kernel + user; // kernel time includes idle
            long nowOwn;
            using (var self = Process.GetCurrentProcess()) nowOwn = self.TotalProcessorTime.Ticks;
            double elapsed = since.Elapsed.Ticks;
            if (total > 0 && nowTotal > total)
            {
                system = Clamp(100.0 * (1 - (double)(nowIdle - idle) / (nowTotal - total)));
                app = Clamp(100.0 * (nowOwn - own) / Math.Max(1, elapsed) / Environment.ProcessorCount);
            }
            idle = nowIdle;
            total = nowTotal;
            own = nowOwn;
            since.Restart();
        }

        private static int Clamp(double value)
        {
            return (int)Math.Round(Math.Min(100, Math.Max(0, value)));
        }
    }
}
