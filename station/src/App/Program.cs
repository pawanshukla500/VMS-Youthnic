// Start-up, single instance, tray icon, idle updates and clean shutdown.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Threading;
using Pvms.Station.Core;
using Pvms.Station.Media;
using Forms = System.Windows.Forms;

namespace Pvms.Station.App
{
    internal static class Program
    {
        [DllImport("kernel32.dll")]
        private static extern uint SetThreadExecutionState(uint flags);
        private const uint Continuous = 0x80000000, SystemRequired = 0x1, DisplayRequired = 0x2;

        private static Application app;
        private static MainWindow view;
        private static StationController controller;
        private static Store store;
        private static SyncEngine sync;
        private static Updater updater;
        private static LiveMonitor monitor;
        private static Forms.NotifyIcon tray;
        private static bool quitting;
        private static bool restart;
        private const int RenderThreadFailure = unchecked((int)0x88980406);
        private const string SoftwareRender = "--software-render";
        private static DateTime lastActivity = DateTime.UtcNow;

        [STAThread]
        private static int Main(string[] args)
        {
            var options = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            for (int i = 0; i < args.Length; i++)
                if (args[i].StartsWith("--", StringComparison.Ordinal))
                    options[args[i].Substring(2)] = i + 1 < args.Length && !args[i + 1].StartsWith("--", StringComparison.Ordinal) ? args[++i] : "";

            string data = Path.GetFullPath(Option(options, "data-dir")
                ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "PVMS Station"));
            string key;
            using (var sha = SHA1.Create())
                key = BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(data.ToLowerInvariant()))).Replace("-", "").Substring(0, 16);
            bool first;
            using (var mutex = new Mutex(true, "Local\\PVMSStation-" + key, out first))
            using (var show = new EventWaitHandle(false, EventResetMode.AutoReset, "Local\\PVMSStation-show-" + key))
            {
                if (!first) { show.Set(); return 0; } // bring the running one forward
                Directory.CreateDirectory(data);
                Log.Start(Path.Combine(data, "logs"));
                Log.Info("PVMS Station " + Updater.Current + " starting");
                AppDomain.CurrentDomain.UnhandledException += (s, e) => Log.Error("Fatal error", e.ExceptionObject as Exception);
                TaskScheduler.UnobservedTaskException += (s, e) => { Log.Error("Background task failed", e.Exception); e.SetObserved(); };
                try
                {
                    Run(options, data, show);
                }
                catch (Exception error)
                {
                    Log.Error("Could not start", error);
                    MessageBox.Show("PVMS Station could not start.\n\n" + error.Message + "\n\nLogs: " + Path.Combine(data, "logs"), "PVMS Station",
                        MessageBoxButton.OK, MessageBoxImage.Error);
                    return 1;
                }
            }
            // Only after the single-instance lock is released, or the new one would just exit.
            if (restart) Process.Start(System.Reflection.Assembly.GetExecutingAssembly().Location, RestartArguments(args));
            return 0;
        }

        private static string RestartArguments(string[] args)
        {
            var kept = args.Where(a => a != "--hidden" && a != SoftwareRender).Select(a => a.StartsWith("--", StringComparison.Ordinal) ? a : "\"" + a + "\"");
            return string.Join(" ", kept.Concat(new[] { SoftwareRender }));
        }

        private static string Option(IDictionary<string, string> options, string name)
        {
            string value;
            return options.TryGetValue(name, out value) && value.Length > 0 ? value : null;
        }

        private static void Run(Dictionary<string, string> options, string data, EventWaitHandle show)
        {
            string folder = AppDomain.CurrentDomain.BaseDirectory;
            var config = AppConfig.Load(Option(options, "config") ?? Path.Combine(folder, "config.json"));
            var auth = new Auth(config, data);
            var api = new Api(config, auth);
            var clock = new TrustedClock(data);
            api.Clock = clock;
            store = new Store(data);
            int recovered = store.RecoverInterrupted(id => false);
            sync = new SyncEngine(store, api, auth, new StorageUploader(config), data);
            updater = new Updater(config, data);
            bool synthetic = string.Equals(Option(options, "camera"), "synthetic", StringComparison.OrdinalIgnoreCase);
            Func<string, VideoProfile, Camera> camera = (name, profile) =>
                synthetic ? (Camera)new SyntheticCamera(profile.Width, profile.Height) : new MfCamera(name, profile);
            bool hardware = Mf.HasHardwareH264();
            long totalMb, availableMb;
            SystemInfo.Memory(out totalMb, out availableMb);
            int processors = Environment.ProcessorCount;
#if TESTHOOKS
            // Stands in for a weak PC: no hardware encoder, two processors, 4 GB.
            if (options.ContainsKey("low-spec")) { hardware = false; processors = 2; totalMb = 4000; Recorder.ForceSoftware = true; }
#endif
            var quality = new QualityGovernor(data, Updater.Current.ToString(), hardware, processors, totalMb);
            Log.Info("PC: " + processors + " processors, " + totalMb + " MB, " + (hardware ? "hardware" : "software")
                + " H.264; records up to " + quality.Current.Name);

            // A packing PC records first: other programs on it must not cost frames.
            using (var self = Process.GetCurrentProcess()) self.PriorityClass = ProcessPriorityClass.AboveNormal;
            // The window is drawn by the graphics chip (Windows falls back to the CPU on
            // PCs without one). Drawing the live preview on the CPU took most of a core,
            // which a two-core packing PC needs for recording.
            // After a graphics failure the app restarts drawing on the CPU.
            bool softwareRender = options.ContainsKey("software-render");
            if (softwareRender) System.Windows.Media.RenderOptions.ProcessRenderMode = System.Windows.Interop.RenderMode.SoftwareOnly;
            app = new Application { ShutdownMode = ShutdownMode.OnExplicitShutdown };
            Dispatcher dispatcher = app.Dispatcher;
            // Work started before app.Run() must still resume on this thread after an await.
            SynchronizationContext.SetSynchronizationContext(new DispatcherSynchronizationContext(dispatcher));
            controller = new StationController(store, api, new OrderCache(data), sync, camera, clock, quality, action => dispatcher.BeginInvoke(action));
            string preferred = Path.Combine(data, "camera.txt");
            if (File.Exists(preferred)) controller.PreferredCamera = File.ReadAllText(preferred).Trim();
            view = new MainWindow(controller, store, api, auth, config, sync, new ImageCache(data), data);
            monitor = new LiveMonitor(controller, store, api, auth, config, clock, sync.Device, data, dispatcher);
            view.Clock = clock;
            view.Watched = () => monitor.Watched;
            controller.Changed += monitor.Changed;
            controller.Changed += () => lastActivity = DateTime.UtcNow;

            app.DispatcherUnhandledException += (s, e) =>
            {
                Log.Error("Unexpected error", e.Exception);
                e.Handled = true; // a packing shift goes on; the log has the detail
                // The thread that draws the window is gone (graphics driver reset, memory
                // run out): only a new process brings the screen back.
                var com = e.Exception as COMException;
                if (com != null && com.ErrorCode == RenderThreadFailure && !softwareRender && !restart && !quitting)
                {
                    restart = true;
                    Log.Warn("Restarting to recover the window");
                    dispatcher.BeginInvoke(new Action(() => Quit(false)));
                }
            };
            app.SessionEnding += (s, e) => Shutdown();
            view.Window.Closing += (s, e) =>
            {
                if (quitting) return;
                e.Cancel = true;
                Hide();
            };
            Tray(data);
            sync.Start();
            monitor.Start();
            if (recovered > 0) tray.ShowBalloonTip(5000, "PVMS Station", recovered + " interrupted recording(s) recovered and queued.", Forms.ToolTipIcon.Info);

            var listener = new Thread(() =>
            {
                while (show.WaitOne()) dispatcher.BeginInvoke(new Action(Show));
            }) { IsBackground = true };
            listener.Start();

            var housekeeping = new DispatcherTimer { Interval = TimeSpan.FromSeconds(2) };
            housekeeping.Tick += (s, e) => Housekeeping();
            housekeeping.Start();
            var updates = new DispatcherTimer { Interval = TimeSpan.FromHours(4) };
            updates.Tick += (s, e) => CheckForUpdate(false);
            updates.Start();
            CheckForUpdate(false);

            if (!options.ContainsKey("hidden")) view.Window.Show();
            view.Begin();
#if TESTHOOKS
            if (Option(options, "test-port") != null) TestHooks.Start(int.Parse(Option(options, "test-port")), view, controller, store, dispatcher, Quit, monitor);
#endif
            app.Run();
            GC.KeepAlive(housekeeping);
            GC.KeepAlive(updates);
        }

        private static void Tray(string data)
        {
            tray = new Forms.NotifyIcon { Text = "PVMS Station", Visible = true };
            try { tray.Icon = System.Drawing.Icon.ExtractAssociatedIcon(System.Reflection.Assembly.GetExecutingAssembly().Location); }
            catch (ArgumentException) { tray.Icon = System.Drawing.SystemIcons.Application; }
            var menu = new Forms.ContextMenu();
            menu.MenuItems.Add("Open", (s, e) => Show());
            menu.MenuItems.Add("Open logs folder", (s, e) => Process.Start("explorer.exe", "\"" + Path.Combine(data, "logs") + "\""));
            menu.MenuItems.Add("Check for updates", (s, e) => CheckForUpdate(true));
            menu.MenuItems.Add("-");
            menu.MenuItems.Add("Quit", (s, e) => Quit(true));
            tray.ContextMenu = menu;
            tray.DoubleClick += (s, e) => Show();
        }

        private static async void Show()
        {
            view.Window.Show();
            if (view.Window.WindowState == WindowState.Minimized) view.Window.WindowState = WindowState.Maximized;
            view.Window.Activate();
            await view.OpenCamera();
        }

        // Closing the window keeps uploading from the tray with the camera off.
        private static async void Hide()
        {
            if (controller.Active != null)
            {
                if (MessageBox.Show(view.Window, "A parcel is being recorded. Stop it, save the video and close the window?", "PVMS Station",
                    MessageBoxButton.OKCancel, MessageBoxImage.Warning) != MessageBoxResult.OK) return;
                await controller.FinishParcel();
            }
            controller.CloseCamera();
            view.Window.Hide();
        }

        private static int Unsent()
        {
            return store.Recordings().Count(r => r.Status != "completed");
        }

        private static void Quit(bool ask)
        {
            if (ask)
            {
                int unsent = Unsent();
                string question = controller.Active != null ? "A parcel is being recorded. Stop, save and quit?"
                    : unsent > 0 ? unsent + " video(s) are not uploaded yet. They stay on this PC and upload when the app runs again. Quit?" : null;
                if (question != null && MessageBox.Show(question, "PVMS Station", MessageBoxButton.OKCancel, MessageBoxImage.Warning) != MessageBoxResult.OK) return;
            }
            Shutdown();
            app.Shutdown();
        }

        private static void Shutdown()
        {
            if (quitting) return;
            quitting = true;
            controller.AbandonPendingRecording();
            controller.StopRecording(null);
            controller.WaitForSaves(8000);
            controller.CloseCamera();
            monitor.Dispose();
            sync.Dispose();
            tray.Visible = false;
            tray.Dispose();
            SetThreadExecutionState(Continuous);
            Log.Info("PVMS Station stopped");
        }

        private static void Housekeeping()
        {
            // The PC must not sleep in the middle of a recording or an upload.
            uint state = Continuous;
            if (controller.Active != null) state |= SystemRequired | DisplayRequired;
            else if (sync.Uploading) state |= SystemRequired;
            SetThreadExecutionState(state);
            if (controller.Active != null || controller.Parcel != null && view.Window.IsActive && view.ScanBox.Text.Length > 0) lastActivity = DateTime.UtcNow;
            tray.Text = Unsent() == 0 ? "PVMS Station" : "PVMS Station — " + Unsent() + " to upload";
            // Updates install only when nobody is packing.
            if (updater.ReadyInstaller != null && controller.Active == null && !controller.Saving && !sync.Uploading
                && (!view.Window.IsVisible || DateTime.UtcNow - lastActivity > TimeSpan.FromMinutes(10)))
            {
                if (updater.Install(!view.Window.IsVisible)) Quit(false);
            }
        }

        private static async void CheckForUpdate(bool report)
        {
            try
            {
                bool ready = await Task.Run(() => updater.Check());
                if (ready) tray.ShowBalloonTip(5000, "PVMS Station", "Version " + updater.ReadyVersion + " will install when the station is idle.", Forms.ToolTipIcon.Info);
                else if (report) tray.ShowBalloonTip(4000, "PVMS Station", "No newer version available (current " + Updater.Current + ").", Forms.ToolTipIcon.Info);
            }
            catch (Exception error) { Log.Warn("Update check failed: " + error.Message); }
        }
    }
}
