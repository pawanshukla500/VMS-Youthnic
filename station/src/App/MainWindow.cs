// Draws the controller's state and turns keys and clicks into calls on it.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Markup;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Shapes;
using System.Windows.Threading;
using Pvms.Station.Core;
using Pvms.Station.Media;

namespace Pvms.Station.App
{
    internal sealed class MainWindow
    {
        public readonly Window Window;
        private readonly StationController controller;
        private readonly Store store;
        private readonly Api api;
        private readonly Auth auth;
        private readonly AppConfig config;
        private readonly SyncEngine sync;
        private readonly ImageCache images;
        private readonly string dataDirectory;

        public readonly TextBox ScanBox;
        private readonly TextBox emailBox;
        private readonly PasswordBox passwordBox;
        private readonly DispatcherTimer timer;
        private readonly DispatcherTimer wrongTimer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(3) };
        private readonly DispatcherTimer blockedTimer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(6) };
        private readonly DispatcherTimer toastTimer = new DispatcherTimer();
        private readonly Stopwatch multiClock = new Stopwatch();
        private int multiDuration;
        private Point? pointer;
        private string defaultChoice;   // tracking id Enter confirms; null = cancel
        private bool hasDefaultChoice;
        private string recentSignature;
        private int orderVersion;
        private WriteableBitmap preview;
        private byte[] previewPixels;
        private int previewBusy;
        private long previewAt;
        private DateTime nextProfileRefresh = DateTime.UtcNow;
        private bool signingIn;
        public TrustedClock Clock;
        public Func<bool> Watched;

        public MainWindow(StationController controller, Store store, Api api, Auth auth, AppConfig config, SyncEngine sync, ImageCache images, string dataDirectory)
        {
            this.controller = controller;
            this.store = store;
            this.api = api;
            this.auth = auth;
            this.config = config;
            this.sync = sync;
            this.images = images;
            this.dataDirectory = dataDirectory;
            using (Stream stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("MainWindow.xaml"))
                Window = (Window)XamlReader.Load(stream);
            Window.WindowState = WindowState.Maximized;

            ScanBox = Find<TextBox>("ScanBox");
            emailBox = Find<TextBox>("EmailBox");
            passwordBox = Find<PasswordBox>("PasswordBox");
            Find<TextBlock>("VersionText").Text = "Version " + Updater.Current;

            ScanBox.KeyDown += OnScanKey;
            Window.PreviewKeyDown += OnWindowKey;
            Window.Activated += (s, e) => FocusScan();
            Click("LoginButton", () => SignIn());
            passwordBox.KeyDown += (s, e) => { if (e.Key == Key.Enter) SignIn(); };
            emailBox.KeyDown += (s, e) => { if (e.Key == Key.Enter) passwordBox.Focus(); };
            Click("SignOutButton", SignOut);
            Click("StopButton", async () => await controller.FinishParcel());
            Click("PhotoButton", controller.TakePhoto);
            Click("RestartButton", RestartCamera);
            Click("ReportButton", ReportIssue);
            var cameraList = Find<ComboBox>("CameraList");
            cameraList.DropDownClosed += (s, e) => CameraChosen(cameraList.SelectedItem as string);
            var qualityList = Find<ComboBox>("QualityList");
            qualityList.ItemsSource = new[] { "Auto" }.Concat(VideoProfiles.Ladder.Select(p => p.Name)).ToList();
            qualityList.DropDownClosed += (s, e) => QualityChosen(qualityList.SelectedItem as string);
            var multi = Find<Grid>("MultiOverlay");
            multi.MouseLeftButtonUp += (s, e) => CloseMulti();
            // Pause while the packer points at it — a mouse left resting there does not count.
            multi.MouseMove += (s, e) =>
            {
                Point at = e.GetPosition(multi);
                if (!pointer.HasValue) pointer = at;
                else if ((at - pointer.Value).Length > 8) multiClock.Stop();
            };
            multi.MouseLeave += (s, e) => multiClock.Start();

            controller.Changed += Render;
            controller.OrderChanged += RenderOrder;
            controller.Toast += ShowToast;
            controller.WrongScan += ShowWrongScan;
            controller.Blocked += ShowBlocked;
            controller.ConfirmShipment += ShowConfirm;
            controller.MultiItem += ShowMulti;
            controller.DismissPrompts += HidePrompts;
            controller.Play += Sounds.Play;
            controller.PreviewFrame += OnPreviewFrame;
            auth.SignedOut += message => Window.Dispatcher.BeginInvoke(new Action(() => ShowLogin(message)));

            wrongTimer.Tick += (s, e) => { wrongTimer.Stop(); Find<Border>("WrongScan").Visibility = Visibility.Collapsed; };
            blockedTimer.Tick += (s, e) => HideBlocked();
            toastTimer.Tick += (s, e) => { toastTimer.Stop(); Find<Border>("Toast").Visibility = Visibility.Collapsed; };
            timer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(250) };
            timer.Tick += (s, e) => OnTimer();
            timer.Start();
            RenderOrder();
        }

        private T Find<T>(string name) where T : class
        {
            var found = Window.FindName(name) as T;
            if (found == null) throw new InvalidOperationException("Missing element " + name);
            return found;
        }

        private void Click(string name, Action action)
        {
            Find<Button>(name).Click += (s, e) => { action(); FocusScan(); };
        }

        // ---------------------------------------------------------------- session

        public async void Begin()
        {
            if (auth.Session == null) { ShowLogin(null); return; }
            await LoadProfile(true);
        }

        private void ShowLogin(string message)
        {
            controller.SetProfile(null);
            if (controller.Active != null) { var ignored = controller.StopRecording(null); }
            controller.CloseCamera();
            Find<Grid>("Login").Visibility = Visibility.Visible;
            Find<Grid>("Main").Visibility = Visibility.Hidden;
            ShowLoginError(message);
            if (auth.Session != null) emailBox.Text = auth.Session.Email;
            (emailBox.Text.Length == 0 ? (UIElement)emailBox : passwordBox).Focus();
        }

        private void ShowLoginError(string message)
        {
            var label = Find<TextBlock>("LoginError");
            label.Text = message ?? "";
            label.Visibility = message == null ? Visibility.Collapsed : Visibility.Visible;
        }

        public async void SignIn()
        {
            if (signingIn) return;
            string email = emailBox.Text.Trim(), password = passwordBox.Password;
            if (email.Length == 0 || password.Length == 0) { ShowLoginError("Enter your email and password."); return; }
            signingIn = true;
            var button = Find<Button>("LoginButton");
            button.IsEnabled = false;
            button.Content = "Signing in…";
            ShowLoginError(null);
            try
            {
                string error = await Task.Run(() => auth.SignIn(email, password));
                passwordBox.Clear();
                if (error != null) { ShowLoginError(error); return; }
                await LoadProfile(true);
            }
            catch (Exception failure)
            {
                Log.Error("Sign-in failed", failure);
                ShowLoginError("Sign-in failed: " + failure.Message);
            }
            finally
            {
                signingIn = false;
                button.IsEnabled = true;
                button.Content = "Sign in";
            }
        }

        private async Task LoadProfile(bool first)
        {
            nextProfileRefresh = DateTime.UtcNow.AddMinutes(10);
            Profiles.Result result = await Task.Run(() => Profiles.Load(api, auth, config, dataDirectory));
            if (auth.Session == null) return;
            if (result.Denied) { auth.SignOut(); ShowLogin(result.Error); return; }
            if (result.Profile == null)
            {
                if (first) ShowLogin(result.Error);
                return;
            }
            bool entering = controller.Profile == null;
            controller.SetProfile(result.Profile);
            if (entering)
            {
                Find<Grid>("Login").Visibility = Visibility.Collapsed;
                Find<Grid>("Main").Visibility = Visibility.Visible;
                FocusScan();
                Log.Info("Signed in as " + result.Profile.Role + (result.Offline ? " (offline, saved profile)" : ""));
                if (result.Offline) ShowToast("No connection: packing continues and videos upload when the network returns.", false);
                if (Window.IsVisible) await OpenCamera();
            }
        }

        private void SignOut()
        {
            if (controller.Active != null) { ShowToast("Press Stop before signing out.", true); return; }
            if (MessageBox.Show(Window, "Sign out of this station? Videos still waiting stay on this PC and upload when this account signs in again.",
                "PVMS Station", MessageBoxButton.OKCancel, MessageBoxImage.Question) != MessageBoxResult.OK) return;
            auth.SignOut();
            emailBox.Text = "";
            ShowLogin(null);
        }

        // ---------------------------------------------------------------- camera

        public async Task OpenCamera()
        {
            if (controller.Profile == null) return;
            await controller.StartCamera();
            var list = Find<ComboBox>("CameraList");
            var names = await Task.Run(() => SafeDevices());
            if (controller.Camera != null && !names.Contains(controller.Camera.Name)) names.Insert(0, controller.Camera.Name);
            list.ItemsSource = names;
            list.SelectedItem = controller.Camera == null ? null : controller.Camera.Name;
            FocusScan();
        }

        private static List<string> SafeDevices()
        {
            try { return MfCamera.Devices(); }
            catch (Exception error)
            {
                Log.Warn("Camera list failed: " + error.Message);
                return new List<string>();
            }
        }

        private async void RestartCamera()
        {
            if (controller.Active != null && MessageBox.Show(Window, "A parcel is being recorded. Stop it, save the video and restart the camera?",
                "PVMS Station", MessageBoxButton.OKCancel, MessageBoxImage.Warning) != MessageBoxResult.OK) return;
            await controller.RestartCamera();
            await OpenCamera();
        }

        private async void CameraChosen(string name)
        {
            FocusScan();
            if (name == null || controller.Camera != null && controller.Camera.Name == name) return;
            if (controller.Active != null) { ShowToast("Press Stop before changing the camera.", true); return; }
            controller.PreferredCamera = name;
            AtomicFile.WriteText(System.IO.Path.Combine(dataDirectory, "camera.txt"), name);
            controller.CloseCamera();
            await OpenCamera();
        }

        private async void QualityChosen(string name)
        {
            FocusScan();
            string choice = name == null || name == "Auto" ? "auto" : name;
            if (controller.Quality.Choice == choice) return;
            if (controller.Active != null) { ShowToast("Press Stop before changing the video quality.", true); ShowQuality(); return; }
            controller.Quality.Choice = choice;
            await controller.ApplyQuality();
            FocusScan();
        }

        private void ShowQuality()
        {
            var list = Find<ComboBox>("QualityList");
            if (!list.IsDropDownOpen) list.SelectedItem = controller.Quality.Choice == "auto" ? "Auto" : controller.Quality.Choice;
        }

        // Camera thread: a small copy, 15 times a second, dropped when the screen is busy.
        private void OnPreviewFrame(Media.Frame frame)
        {
            // At most about 25 pictures a second: a 30 fps camera shows every other
            // frame, a slower one shows all of them. Recording is never touched.
            if (frame.Time - previewAt < 400000 && frame.Time >= previewAt) return;
            if (Interlocked.CompareExchange(ref previewBusy, 1, 0) != 0) return; // still drawing the last one
            previewAt = frame.Time;
            int step = Math.Max(1, (frame.Width + 639) / 640);
            int width = frame.Width / step, height = frame.Height / step;
            if (previewPixels == null || previewPixels.Length != width * height * 4) previewPixels = new byte[width * height * 4];
            Pixels.ToBgra(frame.Data, frame.Width, frame.Height, step, previewPixels);
            Window.Dispatcher.BeginInvoke(DispatcherPriority.Render, new Action(() =>
            {
                if (preview == null || preview.PixelWidth != width || preview.PixelHeight != height)
                {
                    preview = new WriteableBitmap(width, height, 96, 96, PixelFormats.Bgr32, null);
                    Find<Image>("Preview").Source = preview;
                }
                if (Window.IsVisible && Window.WindowState != WindowState.Minimized)
                    preview.WritePixels(new Int32Rect(0, 0, width, height), previewPixels, width * 4, 0);
                Interlocked.Exchange(ref previewBusy, 0);
            }));
        }

        // ---------------------------------------------------------------- keys

        private void FocusScan()
        {
            if (Find<Grid>("Main").IsVisible && controller.Profile != null) Keyboard.Focus(ScanBox);
        }

        private void OnWindowKey(object sender, KeyEventArgs e)
        {
            if (controller.Profile == null) return;
            if (e.Key == Key.F8) { controller.TakePhoto(); e.Handled = true; return; }
            if (e.Key == Key.Escape)
            {
                if (controller.Pending != null) controller.CancelChoice();
                else if (Find<Border>("BlockedScan").IsVisible) HideBlocked();
                else if (Find<Grid>("MultiOverlay").IsVisible) CloseMulti();
                else ScanBox.Clear();
                e.Handled = true;
            }
            if (!ScanBox.IsKeyboardFocused) FocusScan();
        }

        private async void OnScanKey(object sender, KeyEventArgs e)
        {
            if (e.Key != Key.Enter) return;
            e.Handled = true;
            string raw = ScanBox.Text;
            ScanBox.Clear();
            if (raw.Trim().Length == 0)
            {
                if (controller.Pending != null) await ConfirmDefault();
                return;
            }
            CloseMulti();
            await controller.Scan(raw);
        }

        // ---------------------------------------------------------------- prompts

        private void ShowToast(string message, bool error)
        {
            Find<TextBlock>("ToastText").Text = message;
            var toast = Find<Border>("Toast");
            toast.Background = Brush(error ? "#BA1A1A" : "#213145");
            toast.Visibility = Visibility.Visible;
            toastTimer.Stop();
            toastTimer.Interval = TimeSpan.FromSeconds(error ? 7 : 4);
            toastTimer.Start();
        }

        private void ShowWrongScan(string code, string reason)
        {
            Find<TextBlock>("WrongCode").Text = code;
            Find<TextBlock>("WrongReason").Text = reason;
            Find<Border>("WrongScan").Visibility = Visibility.Visible;
            CloseMulti();
            wrongTimer.Stop();
            wrongTimer.Start();
        }

        private void ShowBlocked(string code, ScanBlock block, bool recorded)
        {
            Find<TextBlock>("BlockedTitle").Text = block.Account == null ? block.Marketplace : block.Account + " · " + block.Marketplace;
            Find<TextBlock>("BlockedMessage").Text = block.Text;
            Find<TextBlock>("BlockedCode").Text = code;
            Find<TextBlock>("BlockedNote").Text = recorded
                ? "A video was recorded before this was known. Record this parcel again in the Flipkart VMS application."
                : "Nothing was recorded for this parcel. Scan the next one.";
            Find<Border>("WrongScan").Visibility = Visibility.Collapsed;
            Find<Border>("BlockedScan").Visibility = Visibility.Visible;
            CloseMulti();
            blockedTimer.Stop();
            blockedTimer.Start();
            FocusScan(); // the next parcel can be scanned at once
        }

        private void HideBlocked()
        {
            blockedTimer.Stop();
            Find<Border>("BlockedScan").Visibility = Visibility.Collapsed;
        }

        private void ShowConfirm(OrderContext context)
        {
            CloseMulti();
            bool unknown = context.MatchKind == "none";
            string scanned = context.ScannedTrackingId ?? context.TrackingId;
            Find<TextBlock>("ConfirmTitle").Text = unknown ? "Shipment not found yet" : "Confirm the shipment";
            Find<TextBlock>("ConfirmCode").Text = scanned;
            Find<TextBlock>("ConfirmMessage").Text = unknown
                ? "No verified shipment matches this scan yet. Scan the full courier AWB on the shipping label, or record anyway and the video links when the shipment appears."
                : "More than one shipment matches this scan. Pick the right one — recording starts only for the shipment you confirm.";
            var choices = Find<StackPanel>("ConfirmChoices");
            choices.Children.Clear();
            var candidates = unknown ? new List<string>() : context.Candidates;
            hasDefaultChoice = true;
            defaultChoice = candidates.Count > 0 ? candidates[0] : null;
            foreach (string candidate in candidates.Take(8))
            {
                string id = candidate;
                AddChoice(choices, id, id == defaultChoice, async () => await controller.Choose(id));
            }
            AddChoice(choices, "Rescan", defaultChoice == null, controller.CancelChoice);
            AddChoice(choices, "Record with scanned ID anyway", false, async () => await controller.Choose(null));
            Find<Grid>("ConfirmOverlay").Visibility = Visibility.Visible;
            FocusScan();
        }

        private void AddChoice(Panel panel, string label, bool highlighted, Action action)
        {
            var button = new Button { Content = label, Margin = new Thickness(0, 0, 0, 8), Height = 42 };
            if (highlighted) button.Style = (Style)Window.FindResource("PrimaryButton");
            button.Click += (s, e) => { action(); FocusScan(); };
            panel.Children.Add(button);
        }

        private async Task ConfirmDefault()
        {
            if (!hasDefaultChoice) return;
            if (defaultChoice != null) await controller.Choose(defaultChoice);
            else controller.CancelChoice();
        }

        private void HidePrompts()
        {
            hasDefaultChoice = false;
            Find<Grid>("ConfirmOverlay").Visibility = Visibility.Collapsed;
            Find<Border>("WrongScan").Visibility = Visibility.Collapsed;
            HideBlocked();
            CloseMulti();
        }

        private void ShowMulti(ParcelSummary summary)
        {
            Find<TextBlock>("MultiTitle").Text = summary.Headline();
            var panel = Find<WrapPanel>("MultiItems");
            panel.Children.Clear();
            foreach (SkuGroup group in summary.Groups.Take(24))
            {
                var card = new StackPanel { Width = 170, Margin = new Thickness(8) };
                card.Children.Add(Photo(group.ImageUrl, 170));
                card.Children.Add(Text("× " + group.Quantity, 30, FontWeights.Bold, "#003D9B", HorizontalAlignment.Center));
                card.Children.Add(Text(group.Sku, 13, FontWeights.SemiBold, "#0B1C30", HorizontalAlignment.Center));
                panel.Children.Add(card);
            }
            multiDuration = summary.DurationMs;
            pointer = null;
            multiClock.Restart();
            Find<Grid>("MultiOverlay").Visibility = Visibility.Visible;
        }

        private void CloseMulti()
        {
            Find<Grid>("MultiOverlay").Visibility = Visibility.Collapsed;
            multiClock.Reset();
        }

        // ---------------------------------------------------------------- render

        private void OnTimer()
        {
            controller.Tick();
            if (Window.IsVisible) Render(); // nothing to draw while in the tray
            if (Find<Grid>("MultiOverlay").Visibility == Visibility.Visible)
            {
                double left = 1.0 - (double)multiClock.ElapsedMilliseconds / Math.Max(1, multiDuration);
                Find<ProgressBar>("MultiBar").Value = Math.Max(0, left);
                if (left <= 0) CloseMulti();
            }
            if (controller.Profile != null && !signingIn && DateTime.UtcNow >= nextProfileRefresh)
            {
                var ignored = LoadProfile(false); // picks up a changed per-item limit or station
            }
        }

        private void Render()
        {
            Profile profile = controller.Profile;
            if (profile == null) return;
            Find<TextBlock>("StationText").Text = profile.StationCode == null ? "No station assigned"
                : (profile.StationName == null ? profile.StationCode : profile.StationName + " · " + profile.StationCode);
            Find<TextBlock>("UserText").Text = profile.Email;

            bool online = Http.NetworkAvailable() && api.Reachable;
            Status("Network", online ? "#10B981" : "#F59E0B", online ? "Online" : "Offline — uploads wait");
            Camera camera = controller.Camera;
            if (controller.CameraStarting) Status("Camera", "#F59E0B", "Camera starting…");
            else if (controller.PictureBlack) Status("Camera", "#EF4444", "Camera picture is black");
            else if (controller.CameraReady)
            {
                int fps = camera.MeasuredFps;
                bool slow = fps > 0 && fps < 27;
                Status("Camera", slow ? "#F59E0B" : "#10B981", "Camera " + camera.Height + "p"
                    + (fps == 0 ? "" : " " + fps + " fps") + (slow ? " (slow camera)" : ""));
            }
            else Status("Camera", "#EF4444", "Camera not ready");
            ShowQuality();
            Find<Border>("LiveBadge").Visibility = Watched != null && Watched() ? Visibility.Visible : Visibility.Collapsed;
            Find<TextBlock>("ClockText").Text = Clock == null ? "" : TrustedClock.Stamp(Clock.NowIst()) + (Clock.Verified ? "" : " · PC time");
            var cameraMessage = Find<StackPanel>("CameraMessage");
            cameraMessage.Visibility = controller.CameraReady ? Visibility.Collapsed : Visibility.Visible;
            Find<TextBlock>("CameraMessageText").Text = controller.CameraStarting ? "Starting the camera…" : controller.CameraError ?? "The camera is off.";
            Find<Image>("Preview").Visibility = controller.CameraReady ? Visibility.Visible : Visibility.Hidden;
            Find<Border>("BlackPicture").Visibility = controller.PictureBlack ? Visibility.Visible : Visibility.Collapsed;

            List<Recording> mine = store.Recordings().Where(r => RetryPolicy.BelongsTo(r.PackerId, r.OrganizationId, profile.Email, profile.OrganizationId)).ToList();
            var waiting = mine.Where(r => r.Status != "completed" && r.Status != "recording").ToList();
            int failed = waiting.Count(r => r.Status == "failed" && r.RetryCount >= RetryPolicy.MaxAttempts);
            Recording current = waiting.FirstOrDefault(r => r.Status == "uploading");
            Status("Upload", failed > 0 ? "#EF4444" : waiting.Count > 0 ? "#F59E0B" : "#10B981",
                waiting.Count == 0 ? "All uploaded" : waiting.Count + " to upload" + (current != null ? " · " + current.Progress + "%" : "") + (failed > 0 ? " · " + failed + " failed" : ""));

            RenderSession();
            RenderRecent(mine);
        }

        private void RenderSession()
        {
            ActiveRecording active = controller.Active;
            // While packing, the order gets the whole column so every item is in view.
            Find<Border>("RecentCard").Visibility = active == null ? Visibility.Visible : Visibility.Collapsed;
            var bar = Find<ProgressBar>("LimitBar");
            var badge = Find<Border>("RecBadge");
            Find<Button>("StopButton").IsEnabled = controller.Parcel != null;
            Find<Button>("PhotoButton").IsEnabled = active != null;
            if (active == null)
            {
                badge.Visibility = Visibility.Collapsed;
                bar.Value = 0;
                Find<TextBlock>("SessionText").Text = controller.Resolving ? "Looking up the shipment…"
                    : controller.Parcel != null ? "Saved: " + controller.Parcel.TrackingId : "Not recording";
                Find<TextBlock>("SessionDetail").Text = controller.Saving ? "Saving video…" : "";
                Find<TextBlock>("LimitText").Text = "Scan a shipping label to start recording.";
                return;
            }
            long now = Time.NowMs();
            int elapsed = (int)Math.Max(0, (now - active.StartedAtMs) / 1000);
            int left = Limits.RemainingSeconds(now, active.StartedAtMs, active.LimitSeconds);
            badge.Visibility = Visibility.Visible;
            Find<TextBlock>("RecText").Text = "● REC " + Time.ShortClock(elapsed);
            Find<TextBlock>("SessionText").Text = active.Record.TrackingId;
            Find<TextBlock>("SessionDetail").Text = "Started " + TrustedClock.ToIst(active.Record.Timestamp).ToString("HH:mm:ss")
                + " · " + active.Record.Width + "×" + active.Record.Height + " @ " + active.Record.Fps;
            bar.Value = Math.Min(1, (now - active.StartedAtMs) / 1000.0 / Math.Max(1, active.LimitSeconds));
            bar.Foreground = Brush(left <= 10 ? "#EF4444" : "#003D9B");
            int items = Limits.EffectiveItemCount(active.Pieces);
            Find<TextBlock>("LimitText").Text = "Limit " + Time.ShortClock(active.LimitSeconds) + " · " + items + " item" + (items == 1 ? "" : "s")
                + (active.Pieces.HasValue ? "" : " (count unknown)") + " × " + active.SecondsPerItem + "s  —  " + Time.ShortClock(left) + " left";
        }

        private void RenderRecent(List<Recording> mine)
        {
            long now = Time.NowMs();
            var rows = mine.Where(r => r.Status != "recording").OrderByDescending(r => r.Timestamp).Take(8).Select(r => new
            {
                r.Id,
                r.TrackingId,
                Time = Time.FromMs(r.Timestamp).ToLocalTime().ToString("HH:mm") + " · " + r.Duration + "s",
                Status = Describe(r, now),
                CanRetry = r.Status == "failed",
                Failed = r.Status == "failed",
                Done = r.Status == "completed",
                r.Error,
            }).ToList();
            string signature = string.Join("|", rows.Select(r => r.Id + r.Status));
            if (signature == recentSignature) return;
            recentSignature = signature;
            var panel = Find<StackPanel>("RecentPanel");
            panel.Children.Clear();
            if (rows.Count == 0) panel.Children.Add(Text("Nothing recorded yet.", 13, FontWeights.Normal, "#515F74", HorizontalAlignment.Left));
            foreach (var row in rows)
            {
                var line = new DockPanel { Margin = new Thickness(0, 2, 0, 2) };
                if (row.CanRetry)
                {
                    var retry = new Button { Content = "Retry", Padding = new Thickness(10, 1, 10, 1), Margin = new Thickness(8, 0, 0, 0) };
                    string id = row.Id;
                    retry.Click += (s, e) =>
                    {
                        store.Update(id, r => { r.Status = "pending"; r.RetryCount = 0; r.NextRetryAt = 0; r.Error = null; r.Progress = 0; });
                        sync.Wake();
                        FocusScan();
                    };
                    DockPanel.SetDock(retry, Dock.Right);
                    line.Children.Add(retry);
                }
                var status = Text(row.Status, 12, FontWeights.SemiBold, row.Done ? "#0B7A55" : row.Failed ? "#BA1A1A" : "#515F74", HorizontalAlignment.Right);
                status.ToolTip = row.Error;
                DockPanel.SetDock(status, Dock.Right);
                line.Children.Add(status);
                var time = Text(row.Time, 12, FontWeights.Normal, "#515F74", HorizontalAlignment.Right);
                time.Margin = new Thickness(0, 0, 10, 0);
                DockPanel.SetDock(time, Dock.Right);
                line.Children.Add(time);
                line.Children.Add(Text(row.TrackingId, 13, FontWeights.Normal, "#0B1C30", HorizontalAlignment.Left));
                panel.Children.Add(line);
            }
        }

        private static string Describe(Recording r, long now)
        {
            if (r.Status == "completed") return "Uploaded";
            if (r.Status == "uploading") return "Uploading " + r.Progress + "%";
            if (r.Status == "pending") return "Waiting";
            if (r.RetryCount >= RetryPolicy.MaxAttempts) return RetryPolicy.IsConnectivityFailure(r.Error) ? "Waiting for server" : "Failed";
            return "Retrying in " + Math.Max(1, (r.NextRetryAt - now + 999) / 1000) + "s";
        }

        private void Status(string name, string color, string text)
        {
            Find<Ellipse>(name + "Dot").Fill = Brush(color);
            Find<TextBlock>(name + "Text").Text = text;
        }

        private void RenderOrder()
        {
            orderVersion++;
            var panel = Find<StackPanel>("OrderPanel");
            panel.Children.Clear();
            Parcel parcel = controller.Parcel;
            if (parcel == null)
            {
                panel.Children.Add(Text("Order details", 18, FontWeights.Bold, "#0B1C30", HorizontalAlignment.Left));
                panel.Children.Add(Wrapped("Scan a shipping label to see the items that go in the parcel.", "#515F74"));
                return;
            }
            OrderContext order = parcel.Order;
            var header = new WrapPanel();
            header.Children.Add(Badge(order.Marketplace ?? "Marketplace unknown", order.IsMeesho ? "#FDE7B8" : "#D5E3FD", "#0B1C30"));
            if (order.Status != null) header.Children.Add(Badge(order.Status, order.IsBlockedStatus ? "#FFDAD6" : "#E5EEFF", order.IsBlockedStatus ? "#93000A" : "#0B1C30"));
            panel.Children.Add(header);
            var tracking = Text(parcel.TrackingId, 22, FontWeights.Bold, "#0B1C30", HorizontalAlignment.Left);
            tracking.FontFamily = new FontFamily("Consolas");
            tracking.Margin = new Thickness(0, 8, 0, 0);
            panel.Children.Add(tracking);
            if (parcel.ScannedTrackingId != parcel.TrackingId) panel.Children.Add(Wrapped("Scanned as " + parcel.ScannedTrackingId, "#515F74"));
            panel.Children.Add(Wrapped("Order ID: " + (order.OrderId ?? "Not mapped yet"), "#0B1C30"));
            if (order.Channel != null) panel.Children.Add(Wrapped(order.Channel, "#515F74"));
            if (order.IsBlockedStatus)
                panel.Children.Add(Banner(order.StatusGroup == "PARTIAL_CANCEL" ? "Part of this order is cancelled in OMS — check the items before sealing."
                    : "This order is " + (order.StatusGroup == "RETURN" ? "a return" : "cancelled") + " in OMS — set the parcel aside.", "#FFDAD6", "#93000A"));
            if (order.Marketplace != null && order.Marketplace.ToLowerInvariant().Contains("ajio"))
                panel.Children.Add(Wrapped("Ajio: the video is renamed only by the Order Imports upload (FN…/EX… order number).", "#515F74"));

            ParcelSummary summary = ParcelSummary.Of(order.Items);
            if (summary.IsMulti)
            {
                bool all = parcel.Verified.Count == order.Items.Count;
                panel.Children.Add(Banner(all ? "All " + summary.Units + " items verified — ready to seal." : "MULTI-ITEM: " + summary.Headline() + " — tap each item as you pack it.",
                    all ? "#D1FAE5" : "#FDE7B8", "#0B1C30"));
            }
            if (order.Items.Count == 0)
            {
                panel.Children.Add(Wrapped("Item details are not available yet. They are checked again every 20 seconds.", "#515F74"));
                var retry = new Button { Content = "Retry now", HorizontalAlignment = HorizontalAlignment.Left, Margin = new Thickness(0, 10, 0, 0) };
                retry.Click += async (s, e) => { FocusScan(); await controller.Refresh(parcel); };
                panel.Children.Add(retry);
                return;
            }
            for (int index = 0; index < order.Items.Count; index++) panel.Children.Add(ItemCard(order.Items[index], index, parcel.Verified.Contains(index)));
        }

        private UIElement ItemCard(OrderLine item, int index, bool verified)
        {
            var photo = Photo(item.ImageUrl, 96);
            var details = new StackPanel { Margin = new Thickness(12, 0, 8, 0) };
            details.Children.Add(Field("Master SKU", item.Sku, 16));
            details.Children.Add(Field("Marketplace SKU", item.MarketplaceSku ?? "—", 14));
            if (item.Title != null)
            {
                var title = Wrapped(item.Title, "#434654");
                title.MaxHeight = 20; // one line: every item should fit a 768-high screen
                title.TextTrimming = TextTrimming.CharacterEllipsis;
                details.Children.Add(title);
            }
            string reference = item.SubOrderId ?? item.ChannelOrderId;
            if (reference != null) details.Children.Add(Text(reference, 12, FontWeights.Normal, "#515F74", HorizontalAlignment.Left));
            if (item.ImageMatch == "style") details.Children.Add(Text("Photo shows another size", 12, FontWeights.SemiBold, "#92400E", HorizontalAlignment.Left));

            var count = new StackPanel { VerticalAlignment = VerticalAlignment.Center };
            count.Children.Add(Text("×" + item.Quantity, 34, FontWeights.Bold, item.Quantity > 1 ? "#A33500" : "#0B1C30", HorizontalAlignment.Right));
            if (verified) count.Children.Add(Text("✓ Packed", 13, FontWeights.Bold, "#0B7A55", HorizontalAlignment.Right));

            var row = new DockPanel();
            DockPanel.SetDock(photo, Dock.Left);
            DockPanel.SetDock(count, Dock.Right);
            row.Children.Add(photo);
            row.Children.Add(count);
            row.Children.Add(details);
            var card = new Border
            {
                Child = row, Padding = new Thickness(8), Margin = new Thickness(0, 8, 0, 0), CornerRadius = new CornerRadius(10),
                BorderThickness = new Thickness(2), BorderBrush = Brush(verified ? "#10B981" : "#E2E8F0"),
                Background = Brush(verified ? "#ECFDF5" : "#FFFFFF"), Cursor = Cursors.Hand, Tag = index,
            };
            card.MouseLeftButtonUp += (s, e) => { controller.ToggleItem(index); FocusScan(); };
            return card;
        }

        private FrameworkElement Photo(string url, double size)
        {
            var label = Text(url == null ? "No photo" : "Loading…", 12, FontWeights.Normal, "#515F74", HorizontalAlignment.Center);
            label.VerticalAlignment = VerticalAlignment.Center;
            var picture = new Image { Stretch = Stretch.Uniform };
            var holder = new Grid();
            holder.Children.Add(label);
            holder.Children.Add(picture);
            var frame = new Border { Width = size, Height = size, Background = Brush("#EFF4FF"), CornerRadius = new CornerRadius(8), Child = holder, VerticalAlignment = VerticalAlignment.Top };
            if (url != null) LoadPhoto(url, picture, label);
            return frame;
        }

        private async void LoadPhoto(string url, Image picture, TextBlock label)
        {
            BitmapImage image = await images.Load(url);
            if (image == null) label.Text = "Photo unavailable";
            else
            {
                picture.Source = image;
                label.Text = "";
            }
        }

        private static UIElement Field(string name, string value, double size)
        {
            var panel = new StackPanel { Margin = new Thickness(0, 0, 0, 3) };
            panel.Children.Add(Text(name, 11, FontWeights.SemiBold, "#515F74", HorizontalAlignment.Left));
            var text = Text(value, size, FontWeights.SemiBold, "#0B1C30", HorizontalAlignment.Left);
            text.TextWrapping = TextWrapping.Wrap;
            panel.Children.Add(text);
            return panel;
        }

        private static TextBlock Text(string value, double size, FontWeight weight, string color, HorizontalAlignment alignment)
        {
            return new TextBlock { Text = value, FontSize = size, FontWeight = weight, Foreground = Brush(color), HorizontalAlignment = alignment, TextTrimming = TextTrimming.CharacterEllipsis };
        }

        private static TextBlock Wrapped(string value, string color)
        {
            return new TextBlock { Text = value, Foreground = Brush(color), TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 4, 0, 0) };
        }

        private static Border Badge(string value, string background, string color)
        {
            return new Border { Background = Brush(background), CornerRadius = new CornerRadius(6), Padding = new Thickness(10, 3, 10, 3),
                Margin = new Thickness(0, 0, 8, 0), Child = Text(value, 13, FontWeights.Bold, color, HorizontalAlignment.Left) };
        }

        private static Border Banner(string value, string background, string color)
        {
            var text = Wrapped(value, color);
            text.FontWeight = FontWeights.Bold;
            text.Margin = new Thickness(0);
            return new Border { Background = Brush(background), CornerRadius = new CornerRadius(8), Padding = new Thickness(12, 9, 12, 9), Margin = new Thickness(0, 10, 0, 0), Child = text };
        }

        private static readonly Dictionary<string, SolidColorBrush> Brushes = new Dictionary<string, SolidColorBrush>();

        private static SolidColorBrush Brush(string color)
        {
            SolidColorBrush brush;
            if (!Brushes.TryGetValue(color, out brush))
            {
                brush = new SolidColorBrush((Color)ColorConverter.ConvertFromString(color));
                brush.Freeze();
                Brushes[color] = brush;
            }
            return brush;
        }

        // ---------------------------------------------------------------- support

        private void ReportIssue()
        {
            var profile = controller.Profile;
            var report = new Dictionary<string, object> {
                { "at", DateTime.UtcNow.ToString("o") }, { "version", Updater.Current.ToString() }, { "windows", Environment.OSVersion.VersionString },
                { "online", Http.NetworkAvailable() && api.Reachable },
                { "camera", controller.Camera == null ? controller.CameraError : controller.Camera.Name + " " + controller.Camera.Width + "x" + controller.Camera.Height + "@" + controller.Camera.Fps },
                { "freeDiskMb", new DriveInfo(System.IO.Path.GetPathRoot(System.IO.Path.GetFullPath(dataDirectory))).AvailableFreeSpace / (1024 * 1024) },
                { "station", profile == null ? null : profile.StationCode },
                { "queue", store.Recordings().Where(r => r.Status != "completed").Select(r => new Dictionary<string, object> {
                    { "trackingId", r.TrackingId }, { "status", r.Status }, { "attempts", r.RetryCount }, { "sizeBytes", r.SizeBytes }, { "error", r.Error } }).ToList() } };
            string folder = Directory.CreateDirectory(System.IO.Path.Combine(dataDirectory, "diagnostics")).FullName;
            string file = System.IO.Path.Combine(folder, "report-" + DateTime.Now.ToString("yyyyMMdd-HHmmss") + ".json");
            File.WriteAllText(file, Log.Redact(Json.Write(report)), Encoding.UTF8);
            Process.Start("explorer.exe", "/select,\"" + file + "\"");
            ShowToast("Report saved. Send this file to support.", false);
        }
    }
}
