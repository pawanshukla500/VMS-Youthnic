// Compiled only with /define:TESTHOOKS (build.ps1 -TestHooks), never into an
// installer: a loopback control port that drives the real window for
// end-to-end tests, the way a scanner and a packer would.
#if TESTHOOKS
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Text;
using System.Threading;
using System.Windows;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Threading;
using Pvms.Station.Core;

namespace Pvms.Station.App
{
    internal static class TestHooks
    {
        public static void Start(int port, MainWindow view, StationController controller, Store store, Dispatcher dispatcher, Action<bool> quit, LiveMonitor monitor)
        {
            var listener = new HttpListener();
            listener.Prefixes.Add("http://localhost:" + port + "/");
            listener.Start();
            new Thread(() =>
            {
                while (true)
                {
                    HttpListenerContext context;
                    try { context = listener.GetContext(); }
                    catch (HttpListenerException) { return; }
                    object reply;
                    bool exit = false;
                    try
                    {
                        var body = Json.Parse(new StreamReader(context.Request.InputStream, Encoding.UTF8).ReadToEnd());
                        string action = context.Request.Url.AbsolutePath.Trim('/');
                        exit = action == "quit";
                        reply = dispatcher.Invoke(new Func<object>(() =>
                        {
                            var state = (Dictionary<string, object>)Do(action, body, view, controller, store);
                            state["watched"] = monitor.Watched;
                            state["quality"] = controller.Quality.Current.Name;
                            state["pictureBlack"] = controller.PictureBlack;
                            state["cameraSize"] = controller.Camera == null ? null : controller.Camera.Width + "x" + controller.Camera.Height + "@" + controller.Camera.MeasuredFps;
                            return state;
                        }));
                    }
                    catch (Exception error) { reply = new Dictionary<string, object> { { "error", error.ToString() } }; }
                    byte[] bytes = Encoding.UTF8.GetBytes(Json.Write(reply));
                    context.Response.ContentType = "application/json; charset=utf-8";
                    context.Response.OutputStream.Write(bytes, 0, bytes.Length);
                    context.Response.Close();
                    if (exit) dispatcher.BeginInvoke(new Action(() => quit(false)));
                }
            }) { IsBackground = true }.Start();
        }

        private static void Press(UIElement target, Key key)
        {
            var source = PresentationSource.FromVisual(target);
            foreach (var routed in new[] { Keyboard.PreviewKeyDownEvent, Keyboard.KeyDownEvent })
            {
                var args = new KeyEventArgs(Keyboard.PrimaryDevice, source, 0, key) { RoutedEvent = routed };
                target.RaiseEvent(args);
                if (args.Handled) break;
            }
        }

        private static object Do(string action, IDictionary<string, object> body, MainWindow view, StationController controller, Store store)
        {
            var window = view.Window;
            switch (action)
            {
                case "login":
                    ((System.Windows.Controls.TextBox)window.FindName("EmailBox")).Text = Json.Text(body, "email");
                    ((System.Windows.Controls.PasswordBox)window.FindName("PasswordBox")).Password = Json.Text(body, "password");
                    view.SignIn();
                    break;
                case "scan": // what a scanner does: types the code, then Enter
                    view.ScanBox.Text = Json.Text(body, "code") ?? "";
                    Press(view.ScanBox, Key.Enter);
                    break;
                case "key":
                    Press(view.ScanBox, (Key)Enum.Parse(typeof(Key), Json.Text(body, "key")));
                    break;
                case "quality":
                    controller.Quality.Choice = Json.Text(body, "choice");
                    var applying = controller.ApplyQuality();
                    break;
                case "tick": controller.ToggleItem((int)(Json.Long(body, "line") ?? 0)); break;
                case "photo": controller.TakePhoto(); break;
                case "stop": var stopping = controller.FinishParcel(); break;
                case "close": window.Close(); break;
                case "unplug": ((Pvms.Station.Media.SyntheticCamera)controller.Camera).Unplug(); break;
                case "freeze": ((Pvms.Station.Media.SyntheticCamera)controller.Camera).Freeze(); break;
                case "darken": ((Pvms.Station.Media.SyntheticCamera)controller.Camera).Darken(Json.Text(body, "on") != "false"); break;
                case "renderFailure":
                    window.Dispatcher.BeginInvoke(new Action(() => { throw new System.Runtime.InteropServices.COMException("test", unchecked((int)0x88980406)); }));
                    break;
                case "gc": GC.Collect(); GC.WaitForPendingFinalizers(); GC.Collect(); break;
                case "restartCamera": var restarting = controller.RestartCamera(); break;
                case "chooseCamera":
                    controller.PreferredCamera = Json.Text(body, "name");
                    controller.CloseCamera();
                    var reopening = view.OpenCamera();
                    break;
                case "click": // a button in the confirm dialog, by its label
                    var choices = (System.Windows.Controls.StackPanel)window.FindName("ConfirmChoices");
                    var button = choices.Children.OfType<System.Windows.Controls.Button>().First(b => (string)b.Content == Json.Text(body, "label"));
                    button.RaiseEvent(new RoutedEventArgs(System.Windows.Controls.Primitives.ButtonBase.ClickEvent));
                    break;
                case "screenshot":
                    var root = (FrameworkElement)window.Content;
                    var bitmap = new RenderTargetBitmap((int)root.ActualWidth, (int)root.ActualHeight, 96, 96, PixelFormats.Pbgra32);
                    bitmap.Render(root);
                    var png = new PngBitmapEncoder();
                    png.Frames.Add(BitmapFrame.Create(bitmap));
                    using (var file = File.Create(Json.Text(body, "path"))) png.Save(file);
                    break;
                case "size":
                    window.WindowState = WindowState.Normal;
                    window.Width = Json.Long(body, "width") ?? 1366;
                    window.Height = Json.Long(body, "height") ?? 768;
                    break;
            }
            return State(view, controller, store);
        }

        private static object State(MainWindow view, StationController controller, Store store)
        {
            var window = view.Window;
            Func<string, string> text = name => ((System.Windows.Controls.TextBlock)window.FindName(name)).Text;
            Func<string, bool> shown = name => ((UIElement)window.FindName(name)).Visibility == Visibility.Visible;
            var parcel = controller.Parcel;
            var active = controller.Active;
            return new Dictionary<string, object> {
                { "signedIn", controller.Profile != null }, { "login", shown("Login") }, { "loginError", text("LoginError") },
                { "station", text("StationText") }, { "network", text("NetworkText") }, { "camera", text("CameraText") }, { "uploads", text("UploadText") },
                { "session", text("SessionText") }, { "limit", text("LimitText") },
                { "wrongScan", shown("WrongScan") ? text("WrongReason") : null },
                { "blocked", shown("BlockedScan") ? text("BlockedTitle") + ": " + text("BlockedMessage") : null },
                { "managedMb", GC.GetTotalMemory(false) / 1048576 },
                { "confirm", shown("ConfirmOverlay") ? text("ConfirmTitle") : null },
                { "multi", shown("MultiOverlay") ? text("MultiTitle") : null },
                { "toast", shown("Toast") ? text("ToastText") : null },
                { "recording", active == null ? null : new Dictionary<string, object> {
                    { "tracking", active.Record.TrackingId }, { "limit", active.LimitSeconds }, { "perItem", active.SecondsPerItem }, { "pieces", active.Pieces } } },
                { "parcel", parcel == null ? null : new Dictionary<string, object> {
                    { "tracking", parcel.TrackingId }, { "scanned", parcel.ScannedTrackingId }, { "orderId", parcel.Order.OrderId },
                    { "marketplace", parcel.Order.Marketplace }, { "verified", parcel.Verified.ToArray() },
                    { "items", parcel.Order.Items.Select(i => new Dictionary<string, object> {
                        { "sku", i.Sku }, { "marketplaceSku", i.MarketplaceSku }, { "quantity", i.Quantity }, { "image", i.ImageUrl } }).ToList() } } },
                { "queue", store.Recordings().Select(r => new Dictionary<string, object> {
                    { "tracking", r.TrackingId }, { "status", r.Status }, { "attempts", r.RetryCount }, { "duration", r.Duration },
                    { "bytes", r.SizeBytes }, { "error", r.Error }, { "id", r.Id } }).ToList() },
                { "evidence", store.EvidenceEntries().Count } };
        }
    }
}
#endif
