// Console test runner (no test framework on the build PC). Rule cases mirror
// client/src/tests so the native station and the web app cannot drift apart.
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading;
using Pvms.Station.Core;
using Pvms.Station.Media;

internal static class Tests
{
    private static int passed, failed;
    private static string root;

    private static int Main(string[] args)
    {
        root = Path.Combine(args.Length > 0 ? args[0] : Path.GetTempPath(), "pvms-tests-" + Guid.NewGuid().ToString("N").Substring(0, 8));
        Directory.CreateDirectory(root);
        Log.Start(Path.Combine(root, "logs"));

        Run("scan: capitals and trimming", () =>
        {
            Equal("TRACK-123", ScanRules.Normalize("  track-123\r\n"));
            Equal("", ScanRules.Normalize("   "));
            Equal("SF4158705460FPL", ScanRules.Normalize("sf4158705460fpl"));
        });
        Run("scan: tag and product codes are refused", () =>
        {
            foreach (string junk in new[] { "STGNrPmlYc_001_v", ".01", "SKD238-TRIPTI-BEIGE_S", "https://meesho.com/x",
                "ABC 12345678", "", "12345", "ABCDEFGHIJ", new string('X', 30) + "1234567890123" })
                Check(!ScanRules.Classify(junk).Valid, "accepted " + junk);
        });
        Run("scan: every courier AWB format is accepted", () =>
        {
            foreach (string awb in new[] { "sf4158705460fpl", "SF4178840390MFO", "vl0085597228896", "VL0085617258688", "FMPP1234567890",
                "MYSP1234567890", "TBA123456789000", "1490842015571145", "14234567890123", "EE123456789IN", "D12345678" })
            {
                var verdict = ScanRules.Classify(awb);
                Check(verdict.Valid, awb + ": " + verdict.Reason);
                Equal(awb.ToUpperInvariant(), verdict.Code);
            }
        });
        Run("scan: a flyer bag never starts or stops a recording", () =>
        {
            Check(ScanRules.Classify("tp4ooeu1234").Reason.Contains("flyer bag"), "reason");
            Check(!ScanRules.Classify("PKT99887766").Valid, "PKT");
            Check(ScanRules.Classify("STGNrPmlYc_001_v").Reason.Contains("\"_\""), "names the character");
        });
        Run("scan: duplicate detection", () =>
        {
            Check(ScanRules.IsDuplicate("T1", "T1"), "same");
            Check(!ScanRules.IsDuplicate("T1", "T2"), "different");
            Check(!ScanRules.IsDuplicate(null, "T2"), "none");
        });

        Run("limit: 30 seconds per physical item", () =>
        {
            Equal(30, Limits.DefaultSecondsPerItem);
            Equal(30, Limits.MaxSecondsFor(1, 30));
            Equal(90, Limits.MaxSecondsFor(3, 30));
            Equal(300, Limits.MaxSecondsFor(10, 30));
            Equal(180, Limits.MaxSecondsFor(4, 45));
            Equal(60, Limits.MaxSecondsFor(2, 0));
            Equal(60, Limits.MaxSecondsFor(2, 100000));
            Equal(30, Limits.MaxSecondsFor(null, 30));
            Equal(30, Limits.MaxSecondsFor(-2, 30));
            Equal(Limits.MaxLimitSeconds, Limits.MaxSecondsFor(1000000000, 600));
        });
        Run("limit: admin setting range", () =>
        {
            Equal(45, Limits.NormalizeSecondsPerItem("45"));
            Equal(12, Limits.NormalizeSecondsPerItem(12.9));
            Equal(null, Limits.NormalizeSecondsPerItem(4));
            Equal(null, Limits.NormalizeSecondsPerItem(601));
            Equal(null, Limits.NormalizeSecondsPerItem("abc"));
            Equal(null, Limits.NormalizeSecondsPerItem(null));
        });
        Run("limit: pieces are summed across SKU lines", () =>
        {
            Equal(6, Limits.ShipmentPieceCount(Lines(2, 1, 3)));
            Equal(3, Limits.ShipmentPieceCount(Lines(0, 2)));
            Equal(null, Limits.ShipmentPieceCount(new List<OrderLine>()));
            Equal(null, Limits.ShipmentPieceCount(null));
        });
        Run("limit: remaining time and bitrate ladder", () =>
        {
            Equal(30, Limits.RemainingSeconds(1000, 1000, 30));
            Equal(1, Limits.RemainingSeconds(30500, 1000, 30));
            Equal(0, Limits.RemainingSeconds(999999, 1000, 30));
            Equal(4000000, Limits.PickBitrate(1920, 1080));
            Equal(2000000, Limits.PickBitrate(1280, 720));
        });

        Run("multi-item: grouped by SKU", () =>
        {
            var summary = ParcelSummary.Of(new[] { Line("sku-1", 1), Line("SKU-1 ", 1), Line("SKU-2", 1) });
            Equal(3, summary.Units);
            Equal(2, summary.SkuCount);
            Check(summary.IsMulti, "multi");
            Equal("3 items · 2 different SKUs", summary.Headline());
            Equal(4500, summary.DurationMs);
            Equal("2 items of the same SKU", ParcelSummary.Of(new[] { Line("A", 2) }).Headline());
            Check(!ParcelSummary.Of(new[] { Line("A", 1) }).IsMulti, "single");
        });

        Run("order: API answer, verified and blocked states", () =>
        {
            var ctx = OrderContext.FromApi(Json.Parse("{\"trackingId\":\"SF1\",\"canonicalTrackingId\":\"SF1FPL\",\"matchKind\":\"suffix\","
                + "\"orderId\":\"123\",\"marketplace\":\"Meesho\",\"statusGroup\":\"CANCELLED\",\"items\":["
                + "{\"sku\":\"A\",\"marketplaceSku\":\"A-AI\",\"quantity\":2,\"imageUrl\":\"https://x/i.jpg\",\"imageMatch\":\"style\"},{\"quantity\":0}]}"), "SF1");
            Equal("SF1FPL", ctx.TrackingId);
            Check(ctx.IsVerifiedMatch && !ctx.NeedsConfirmation, "verified");
            Check(ctx.IsMeesho && ctx.IsBlockedStatus, "flags");
            Equal("A-AI", ctx.Items[0].MarketplaceSku);
            Equal("UNKNOWN", ctx.Items[1].Sku);
            Equal(1, ctx.Items[1].Quantity);
        });
        Run("marketplace: Flipkart and both Myntra accounts are refused", () =>
        {
            foreach (string account in new[] { "ETHNIC JUNCTION|Flipkart", "ETHNIC JUNCTION|Myntra", "VB EXPORT|Myntra" })
            {
                string[] part = account.Split('|');
                var ctx = OrderContext.FromApi(Json.Parse("{\"matchKind\":\"exact\",\"scanBlock\":{\"marketplace\":\"" + part[1]
                    + "\",\"account\":\"" + part[0] + "\",\"message\":\"" + ScanBlock.Message + "\"}}"), "SF1234567890");
                Equal(part[1], ctx.Block.Marketplace);
                Equal(part[0], ctx.Block.Account);
                Equal("Scanning Not Allowed: Flipkart and Myntra (EJ & VB) orders must be scanned using the Flipkart VMS application.", ctx.Block.Text);
            }
        });
        Run("marketplace: barcode shape decides only without a server answer", () =>
        {
            Equal("Flipkart", OrderContext.Unanswered("FMPP1234567890").Block.Marketplace);
            Equal("Flipkart", ScanBlock.FromShape("OD123456789012345678").Marketplace);
            Equal("Myntra", ScanBlock.FromShape("MYSP1234567890").Marketplace);
            Check(OrderContext.Unanswered("SF1234567890").Block == null, "other courier");
            Check(OrderContext.FromApi(Json.Parse("{\"scanBlock\":null,\"marketplace\":\"Amazon\"}"), "FMPP1234567890").Block == null, "server cleared it");
        });
        Run("marketplace: a late refusal replaces the order, and its upload is not retried", () =>
        {
            var before = OrderContext.FromApi(Json.Parse("{\"scanBlock\":null,\"items\":[{\"sku\":\"A\"}]}"), "SF1234567890");
            var after = OrderContext.FromApi(Json.Parse("{\"scanBlock\":{\"marketplace\":\"Flipkart\"}}"), "SF1234567890");
            Check(ReferenceEquals(after, OrderContext.MergeRefreshed(before, after)), "refusal kept");
            var offline = OrderContext.Unanswered("FMPP1234567890");
            var allowed = OrderContext.FromApi(Json.Parse("{\"scanBlock\":null,\"marketplace\":\"Amazon\"}"), "FMPP1234567890");
            Check(ReferenceEquals(allowed, OrderContext.MergeRefreshed(allowed, offline)), "a failed re-check must not refuse a running parcel");
            string error = "Backend metadata status 422: " + ScanBlock.Message;
            Check(ScanBlock.IsRefusedUpload(error), "refused");
            Check(!RetryPolicy.IsConnectivityFailure(error), "not a connection problem");
            Check(!ScanBlock.IsRefusedUpload("Backend metadata status 409: File missing"), "other errors retry");
        });
        Run("order: ambiguous and unknown shipments ask first", () =>
        {
            Check(OrderContext.FromApi(Json.Parse("{\"matchKind\":\"none\"}"), "X").NeedsConfirmation, "none");
            Check(OrderContext.FromApi(Json.Parse("{\"matchKind\":\"ambiguous\",\"candidates\":[\"A\",\"B\"]}"), "X").NeedsConfirmation, "ambiguous");
            Check(!OrderContext.Unanswered("X").NeedsConfirmation, "offline records at once");
            Check(!OrderContext.FromApi(Json.Parse("<html>502</html>"), "X").NeedsConfirmation, "garbage");
        });
        Run("order: background re-check never replaces lines", () =>
        {
            var empty = OrderContext.Unanswered("T");
            var full = OrderContext.Unanswered("T");
            full.Items.Add(Line("A", 1));
            Check(empty.ShouldAutoRefresh(0) && !empty.ShouldAutoRefresh(15) && !full.ShouldAutoRefresh(0), "window");
            Check(ReferenceEquals(full, OrderContext.MergeRefreshed(empty, full)), "fills");
            Check(ReferenceEquals(full, OrderContext.MergeRefreshed(full, empty)), "keeps");
        });

        Run("retry: backoff, attempts and connectivity", () =>
        {
            Equal(10000L, RetryPolicy.DelayMs(1, 0.5));
            Equal(20000L, RetryPolicy.DelayMs(2, 0.5));
            Equal(300000L, RetryPolicy.DelayMs(20, 0.5));
            Check(RetryPolicy.IsEligible("pending", 0, 0, 100), "pending");
            Check(!RetryPolicy.IsEligible("failed", 1, 200, 100), "backoff");
            Check(RetryPolicy.IsEligible("failed", 1, 50, 100), "due");
            Check(!RetryPolicy.IsEligible("failed", 3, 0, 100), "used up");
            Check(!RetryPolicy.IsEligible("completed", 0, 0, 100), "done");
            Check(RetryPolicy.IsConnectivityFailure("Upload attempt registration network error: request timed out"), "timeout");
            Check(RetryPolicy.IsConnectivityFailure("Backend metadata status 503: down"), "503");
            Check(RetryPolicy.IsConnectivityFailure("Firebase storage upload failed: network error: No such host"), "offline");
            Check(!RetryPolicy.IsConnectivityFailure("Firebase storage upload failed: permission denied (storage/unauthorized)"), "rules");
        });
        Run("ownership: only the account that recorded may upload", () =>
        {
            Check(RetryPolicy.BelongsTo("A@x.in", "ORG", "a@x.in", "org"), "same");
            Check(!RetryPolicy.BelongsTo("a@x.in", "org", "b@x.in", "org"), "other user");
            Check(!RetryPolicy.BelongsTo("a@x.in", "org", "a@x.in", "org2"), "other org");
            Check(!RetryPolicy.BelongsTo("UNKNOWN_PACKER", "org", "unknown_packer", "org"), "unknown");
        });
        Run("storage path matches the web app", () =>
        {
            long at = 1760000000000L;
            DateTime local = Time.FromMs(at).ToLocalTime();
            Equal("packing-videos/org-1/" + local.Year + "/" + local.Month + "/" + local.Day + "/OD_1_2/abc.mp4",
                StoragePaths.Video("org-1", at, "OD/1 2", "SF1", "abc"));
        });

        Run("log: tokens and signed URLs are removed", () =>
        {
            string text = Log.Redact("Bearer eyJhbGciOiJSUzI1NiJ9.abc.def url https://x/o?upload_id=ABCDEF123456&token=zzz123 \"refreshToken\":\"r-123456789\"");
            Check(!text.Contains("eyJ") && !text.Contains("ABCDEF123456") && !text.Contains("zzz123") && !text.Contains("r-123456789"), text);
        });
        Run("config: https only, except this computer", () =>
        {
            Check(AppConfig.IsSafeUrl("https://vms.example.com"), "https");
            Check(AppConfig.IsSafeUrl("http://127.0.0.1:8080"), "loopback");
            Check(!AppConfig.IsSafeUrl("http://vms.example.com"), "plain http");
            Check(!AppConfig.IsSafeUrl("file:///c:/x"), "file");
        });

        Run("queue: survives restart, damaged files are set aside", () =>
        {
            string dir = Path.Combine(root, "q1");
            var store = new Store(dir);
            store.Save(new Recording { Id = "r1", TrackingId = "T1", Timestamp = 5, Status = "pending" });
            store.Update("r1", r => r.RetryCount = 2);
            File.WriteAllText(Path.Combine(dir, "queue", "broken.json"), "{not json");
            File.WriteAllText(Path.Combine(dir, "queue", "r2.json.tmp"), Json.Write(new Recording { Id = "r2", Timestamp = 9, Status = "pending" }));
            var again = new Store(dir);
            Equal(2, again.Get("r1").RetryCount);
            Check(again.Get("r2") != null, "completed temp write is kept");
            Check(File.Exists(Path.Combine(dir, "queue", "broken.json.bad")), "set aside");
            Equal(2, again.Recordings().Count);
        });
        Run("queue: photos and ticks persist", () =>
        {
            string dir = Path.Combine(root, "q2");
            var store = new Store(dir);
            store.AddEvidence(new Evidence { Id = "e1", RecordingId = "r1", Kind = "image", At = 1 }, new byte[] { 1, 2, 3 });
            var again = new Store(dir);
            Equal(1, again.PhotoCount("r1"));
            Check(File.Exists(again.PhotoPath("e1")), "jpeg kept");
            again.RemoveEvidence("e1");
            Check(!File.Exists(again.PhotoPath("e1")), "jpeg removed with its entry");
        });

        Run("quality: the rung follows the PC", () =>
        {
            Equal(0, VideoProfiles.BestLevel(true, 8, 16000));
            Equal(1, VideoProfiles.BestLevel(true, 4, 4000));
            Equal(1, VideoProfiles.BestLevel(true, 2, 8000));
            Equal(1, VideoProfiles.BestLevel(false, 4, 8000));
            Equal(2, VideoProfiles.BestLevel(false, 2, 4000));
        });
        Run("quality: 2K only from a camera that moves at 2K", () =>
        {
            var k2 = VideoProfiles.Ladder[0];
            var hd = VideoProfiles.Ladder[1];
            var good = new[] { Mode(1280, 720, 30), Mode(1920, 1080, 30), Mode(2560, 1440, 30) };
            Equal(1440, VideoProfiles.PickMode(good, k2).Height);
            Equal(1080, VideoProfiles.PickMode(good, hd).Height);
            var slow = new[] { Mode(1280, 720, 30), Mode(1920, 1080, 30), Mode(2560, 1440, 15) };
            Equal(1080, VideoProfiles.PickMode(slow, k2).Height);
            var usb = new[] { Mode(640, 480, 30), Mode(1280, 720, 10), Mode(1920, 1080, 30), Mode(2592, 1944, 30) };
            Equal(1080, VideoProfiles.PickMode(usb, k2).Height);
            var onlyBig = new[] { Mode(3840, 2160, 30) };
            Equal(2160, VideoProfiles.PickMode(onlyBig, hd).Height);
        });
        Run("quality: steps down only after two laggy recordings, and remembers", () =>
        {
            string dir = Path.Combine(root, "quality");
            Directory.CreateDirectory(dir);
            var governor = new QualityGovernor(dir, "1.0.0", true, 8, 16000);
            Equal("2K", governor.Current.Name);
            Equal(QualityChange.None, Video(governor, 1440, 100, 30));
            Equal(QualityChange.None, Video(governor, 1440, 0, 30)); // a good one resets
            Equal(QualityChange.None, Video(governor, 1440, 100, 30));
            Equal(QualityChange.DroppedFrames, Video(governor, 1440, 100, 30));
            Equal("1080p", governor.Current.Name);
            Equal(QualityChange.None, Video(governor, 1080, 0, 23));
            Equal(QualityChange.None, Video(governor, 1080, 0, 23)); // a slow camera does not lower 1080p
            Equal("1080p", new QualityGovernor(dir, "1.0.0", true, 8, 16000).Current.Name);
            Equal("2K", new QualityGovernor(dir, "1.0.1", true, 8, 16000).Current.Name);
            governor.Choice = "720p";
            Equal("720p", governor.Current.Name);
            Equal(QualityChange.None, governor.Report("720p", 720, 1, 900, 5, 60)); // a fixed choice is left alone
        });
        Run("quality: a camera slow at 2K keeps 1080p only if it is faster there", () =>
        {
            string dir = Path.Combine(root, "quality-slow");
            Directory.CreateDirectory(dir);
            var governor = new QualityGovernor(dir, "1.0.0", true, 8, 16000);
            governor.UseCamera("A");
            Video(governor, 1440, 0, 18);
            Equal(QualityChange.SlowCamera, Video(governor, 1440, 0, 18));
            Equal(QualityChange.None, Video(governor, 1080, 0, 30));
            Equal("1080p", governor.Current.Name);

            governor.Choice = "auto";
            Video(governor, 1440, 0, 23.7);
            Equal(QualityChange.SlowCamera, Video(governor, 1440, 0, 23.7));
            Equal(QualityChange.Restored, Video(governor, 1080, 0, 23.7));
            Equal("2K", governor.Current.Name);
            Equal(QualityChange.None, Video(governor, 1440, 0, 23.7));
            Equal(QualityChange.None, Video(governor, 1440, 0, 23.7)); // not stepped down again
            Video(governor, 1440, 100, 23.7);
            Equal(QualityChange.DroppedFrames, Video(governor, 1440, 100, 23.7)); // dropped frames still count
            Equal("1080p", new QualityGovernor(dir, "1.0.0", true, 8, 16000).Current.Name);
        });
        Run("quality: videos made before a step took effect do not count again", () =>
        {
            string dir = Path.Combine(root, "quality-late");
            Directory.CreateDirectory(dir);
            var governor = new QualityGovernor(dir, "1.0.0", true, 8, 16000);
            governor.UseCamera("A");
            Video(governor, 1440, 0, 18);
            Equal(QualityChange.SlowCamera, Video(governor, 1440, 0, 18));
            // Packing without a pause: the camera is still open at 2K.
            for (int i = 0; i < 4; i++) Equal(QualityChange.None, governor.Report("2K", 1440, 500, 0, 18, 30));
            Equal("1080p", governor.Current.Name);
        });
        Run("quality: another camera is judged afresh", () =>
        {
            string dir = Path.Combine(root, "quality-camera");
            Directory.CreateDirectory(dir);
            var governor = new QualityGovernor(dir, "1.0.0", true, 8, 16000);
            Check(!governor.UseCamera("A"), "the first camera changes nothing");
            Video(governor, 1440, 0, 18);
            Video(governor, 1440, 0, 18);
            Check(!governor.UseCamera("A"), "same camera");
            Check(governor.UseCamera("B"), "B gets 2K back");
            Equal("2K", governor.Current.Name);

            // B is no faster at 1080p, which says nothing about C.
            Video(governor, 1440, 0, 20);
            Video(governor, 1440, 0, 20);
            Equal(QualityChange.Restored, Video(governor, 1080, 0, 20));
            governor.UseCamera("C");
            Video(governor, 1440, 0, 18);
            Equal(QualityChange.SlowCamera, Video(governor, 1440, 0, 18));
        });
        Run("camera: a switched-off or covered camera is told from a dim room", () =>
        {
            var picture = new byte[1280 * 720];
            for (int i = 0; i < picture.Length; i++) picture[i] = 16;
            Check(PictureCheck.IsBlack(picture, 1280, 720), "black");
            for (int y = 320; y < 400; y++)
                for (int x = 600; x < 690; x++) picture[y * 1280 + x] = 235; // the camera's "off" icon
            Check(PictureCheck.IsBlack(picture, 1280, 720), "icon on black");
            for (int i = 0; i < picture.Length; i++) picture[i] = (byte)(i % 1280 < 320 ? 90 : 30);
            Check(!PictureCheck.IsBlack(picture, 1280, 720), "a dim room with one lit part");
        });
        Run("clock: follows the server, not the PC's clock", () =>
        {
            string dir = Path.Combine(root, "clock");
            Directory.CreateDirectory(dir);
            long pc = 1000000;
            var clock = new TrustedClock(dir, () => pc);
            Check(!clock.Verified, "nothing heard yet");
            long sent = clock.MonoMs;
            clock.Sync(5000000, sent, sent + 100);
            Check(clock.Verified, "verified");
            pc += 3600000; // someone moves the PC clock
            Check(Math.Abs(clock.NowMs() - 5000050) < 1000, "kept server time, got " + clock.NowMs());
            clock.Sync(9000000, sent, sent + 60000);
            Check(clock.NowMs() < 6000000, "a very slow answer is ignored");
            var reopened = new TrustedClock(dir, () => 1000000);
            Check(!reopened.Verified && Math.Abs(reopened.NowMs() - 5000000) < 2000, "offline start uses the last offset");
        });
        Run("overlay: DD-MM-YYYY, 24-hour IST, station and tracking id", () =>
        {
            // 2026-12-21 20:00:05 UTC is 22-12-2026 01:30:05 in India.
            long ms = (long)(new DateTime(2026, 12, 21, 20, 0, 5, DateTimeKind.Utc) - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
            Equal("22-12-2026 01:30:05 IST", TrustedClock.Stamp(TrustedClock.ToIst(ms)));
            var clock = new TrustedClock(null, () => ms);
            var lines = new Watermark(clock, "PACK-01", "Table 1", "SF123").Lines();
            Equal("22-12-2026 01:30:05 IST  (PC time)", lines[0]);
            Check(lines[1].Contains("Table 1 (PACK-01)") && lines[1].Contains("SF123"), lines[1]);
            clock.Sync(ms, clock.MonoMs, clock.MonoMs);
            Equal("22-12-2026 01:30:05 IST", new Watermark(clock, "PACK-01", null, null).Lines()[0]);
            Check(new Watermark(clock, "PACK-01", null, null).Lines()[1].EndsWith("IDLE"), "idle");
        });
        Run("preview: downscaled picture keeps its colour planes", () =>
        {
            var source = new byte[8 * 4 * 3 / 2];
            for (int i = 0; i < source.Length; i++) source[i] = (byte)i;
            var small = new byte[4 * 2 * 3 / 2];
            Pixels.Downscale(source, 8, 4, 2, small, 4, 2);
            Equal("0,2,4,6,16,18,20,22,32,33,36,37", string.Join(",", small.Select(b => b.ToString())));
        });
        Run("log: the admin's device log gets redacted lines", () =>
        {
            var seen = new List<string>();
            Action<string, string> listener = (level, text) => seen.Add(level + " " + text);
            Log.Written += listener;
            Log.Warn("Bearer abcdefghijklmnopqrstuvwxyz\nsecond");
            Log.Written -= listener;
            Equal("WARN Bearer [redacted] | second", seen[0]);
        });

        RecordingTests();

        Console.WriteLine();
        Console.WriteLine(passed + " passed, " + failed + " failed");
        if (args.Length < 2) try { Directory.Delete(root, true); }
        catch (IOException) { }
        return failed == 0 ? 0 : 1;
    }

    private static void RecordingTests()
    {
        string dir = Path.Combine(root, "media");
        var store = new Store(dir);

        Run("record: 1080p30 synthetic source to a fragmented MP4", () =>
        {
            var result = Record(store.VideoPath("v1"), 6, 600, null);
            Check(result.Error == null, result.Error);
            Check(result.Bytes > 100000, "bytes " + result.Bytes);
            Check(Mp4.HasFragment(store.VideoPath("v1")), "no fragment");
            Check(result.DurationSeconds >= 5 && result.DurationSeconds <= 6, "duration " + result.DurationSeconds);
            double fps = Convert.ToDouble(result.Stats["outputFps"]);
            Console.Write(" [" + result.Stats["frames"] + " frames, " + fps + " fps, " + result.Stats["dropped"] + " dropped, watermark "
                + result.Stats["avgComposeMs"] + " ms, " + result.Bytes / 1024 + " KB]");
            Check(fps > 28.5, "frame rate " + fps);
        });
        Run("record: 2K synthetic source, smooth", () =>
        {
            var result = Record(store.VideoPath("v2k"), 8, 600, null, 2560, 1440);
            Check(result.Error == null, result.Error);
            double fps = Convert.ToDouble(result.Stats["outputFps"]);
            Console.Write(" [" + result.Stats["encoder"] + ", " + fps + " fps, " + result.Stats["dropped"] + " dropped, " + result.Bytes / 1024 + " KB]");
            Equal(2560, (int)result.Stats["width"]);
            // A build machine without a hardware encoder cannot be held to 2K30.
            if ((string)result.Stats["encoder"] == "hardware") Check(fps > 28.5, "frame rate " + fps);
        });
        Run("record: stops by itself at the item limit", () =>
        {
            bool reached = false;
            var result = Record(store.VideoPath("v2"), 5, 2, () => reached = true);
            Check(reached, "deadline event");
            Check(result.DurationSeconds <= 2, "duration " + result.DurationSeconds);
        });
        Run("record: a file cut off mid-recording is recovered", () =>
        {
            byte[] whole = File.ReadAllBytes(store.VideoPath("v1"));
            File.WriteAllBytes(store.VideoPath("cut"), whole.Take(whole.Length - whole.Length / 4).ToArray());
            store.Save(new Recording { Id = "cut", TrackingId = "T", Timestamp = Time.NowMs() - 6000, Status = "recording" });
            store.Save(new Recording { Id = "empty", TrackingId = "T", Timestamp = Time.NowMs(), Status = "recording" });
            File.WriteAllBytes(store.VideoPath("empty"), new byte[0]);
            Equal(1, store.RecoverInterrupted(id => false));
            Equal("pending", store.Get("cut").Status);
            Check(store.Get("empty") == null, "empty removed");
            long trimmed = new FileInfo(store.VideoPath("cut")).Length;
            Check(trimmed < whole.Length - whole.Length / 4 || trimmed == whole.Length - whole.Length / 4, "never grows");
            Mp4.Trim(store.VideoPath("cut"));
            Equal(trimmed, new FileInfo(store.VideoPath("cut")).Length);
        });
        Run("photo: JPEG fits the server limit", () =>
        {
            var nv12 = new byte[1920 * 1080 * 3 / 2];
            new Random(1).NextBytes(nv12);
            byte[] jpeg = Pixels.ToJpeg(nv12, 1920, 1080, Limits.MaxPhotoBytes);
            Check(jpeg.Length <= Limits.MaxPhotoBytes && jpeg[0] == 0xFF && jpeg[1] == 0xD8, "jpeg " + jpeg.Length);
        });
    }

    private static RecorderResult Record(string path, int seconds, int limit, Action deadline)
    {
        return Record(path, seconds, limit, deadline, 1920, 1080);
    }

    private static RecorderResult Record(string path, int seconds, int limit, Action deadline, int width, int height)
    {
        using (var camera = new SyntheticCamera(width, height))
        {
            var recorder = new Recorder(path, camera.Width, camera.Height, camera.Fps, limit, new Watermark(new TrustedClock(null), "ST-1", "Station one", "SF123456789FPL"));
            if (deadline != null) recorder.DeadlineReached += deadline;
            camera.FrameReady += recorder.Add;
            camera.Start();
            Thread.Sleep(seconds * 1000);
            var task = recorder.Stop();
            Check(task.Wait(30000), "encoder did not finish");
            return task.Result;
        }
    }

    // A 30-second recording from a camera opened at the quality now in use.
    private static QualityChange Video(QualityGovernor governor, int height, long dropped, double cameraFps)
    {
        return governor.Report(governor.Current.Name, height, 900, dropped, cameraFps, 30);
    }

    private static CameraMode Mode(int width, int height, double fps)
    {
        return new CameraMode { Width = width, Height = height, Fps = fps };
    }

    private static List<OrderLine> Lines(params int[] quantities)
    {
        return quantities.Select((q, i) => Line("S" + i, q)).ToList();
    }

    private static OrderLine Line(string sku, int quantity)
    {
        return new OrderLine { Sku = sku, Quantity = quantity };
    }

    private static void Run(string name, Action test)
    {
        try
        {
            Console.Write(name);
            test();
            passed++;
            Console.WriteLine("  ok");
        }
        catch (Exception error)
        {
            failed++;
            Console.WriteLine("  FAILED: " + error.GetBaseException().Message);
        }
    }

    private static void Check(bool condition, string message)
    {
        if (!condition) throw new InvalidOperationException(message);
    }

    private static void Equal(object expected, object actual)
    {
        if (!object.Equals(expected, actual)) throw new InvalidOperationException("expected " + (expected ?? "null") + ", got " + (actual ?? "null"));
    }
}
