// Packing rules, ported one-to-one from the web packing page. Keep these in
// step with client/src/utils/{scanFlow,recordingDuration,multiItem,
// orderContext,uploadRetryPolicy,uploadOwnership}.ts.
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text.RegularExpressions;

namespace Pvms.Station.Core
{
    public sealed class ScanVerdict
    {
        public bool Valid;
        public string Code;
        public string Reason;
    }

    public static class ScanRules
    {
        public const int MinTrackingLength = 8;
        public const int MaxTrackingLength = 40;

        public static string Normalize(string raw)
        {
            return (raw ?? "").Trim().ToUpperInvariant();
        }

        public static bool IsDuplicate(string current, string next)
        {
            return !string.IsNullOrEmpty(current) && !string.IsNullOrEmpty(next) && current == next;
        }

        public static bool IsFlyerBarcode(string raw)
        {
            string value = Normalize(raw);
            if (value.Length < 6) return false;
            return Regex.IsMatch(value, "^TP[A-Z0-9]{4,}") || Regex.IsMatch(value, "^(PKT|FLY|BAG)[A-Z0-9]{4,}");
        }

        // Wrong-scan guard: garment tags, product stickers, ".01" and flyer bags
        // are never a parcel and must not start (or stop) a recording.
        public static ScanVerdict Classify(string raw)
        {
            string code = Normalize(raw);
            if (code.Length == 0) return Invalid(code, "Nothing was read — scan again.");
            Match bad = Regex.Match(code, "[^A-Z0-9-]");
            if (bad.Success)
            {
                string shown = bad.Value == " " ? "a space" : "\"" + bad.Value + "\"";
                return Invalid(code, "Contains " + shown + " — shipping labels never do. This looks like a product / tag code.");
            }
            if (IsFlyerBarcode(code)) return Invalid(code, "This is a flyer bag barcode — flyer scan is not used any more. Scan the parcel shipping label.");
            if (code.Length < MinTrackingLength) return Invalid(code, "Only " + code.Length + " characters — a courier AWB is longer.");
            if (code.Length > MaxTrackingLength) return Invalid(code, code.Length + " characters — too long for a courier AWB.");
            if (code.Count(c => c >= '0' && c <= '9') < 5) return Invalid(code, "Not a courier AWB (too few digits).");
            return new ScanVerdict { Valid = true, Code = code };
        }

        private static ScanVerdict Invalid(string code, string reason)
        {
            return new ScanVerdict { Valid = false, Code = code, Reason = reason };
        }
    }

    // Recording limit: (seconds per item) x (physical items), 30 s by default.
    public static class Limits
    {
        public const int DefaultSecondsPerItem = 30;
        public const int MinSecondsPerItem = 5;
        public const int MaxSecondsPerItem = 600;
        public const int MaxCountedItems = 200;
        public const int MaxLimitSeconds = 60 * 60;
        public const long MaxRecordingBytes = 150L * 1024 * 1024;
        public const long MinFreeDiskBytes = 500L * 1024 * 1024;
        public const int MinRecordingHeight = 720;
        public const int MaxPhotosPerRecording = 12;
        public const int MaxPhotoBytes = 2 * 1024 * 1024;

        public static int? NormalizeSecondsPerItem(object value)
        {
            double number;
            if (value == null) return null;
            string text = value as string;
            if (text != null)
            {
                if (!double.TryParse(text, NumberStyles.Float, CultureInfo.InvariantCulture, out number)) return null;
            }
            else
            {
                if (!(value is int || value is long || value is double || value is decimal || value is float)) return null;
                number = Convert.ToDouble(value, CultureInfo.InvariantCulture);
            }
            if (double.IsNaN(number) || double.IsInfinity(number)) return null;
            double whole = Math.Floor(number);
            if (whole < MinSecondsPerItem || whole > MaxSecondsPerItem) return null;
            return (int)whole;
        }

        /// <summary>Sum of line quantities; null when there are no lines (unknown).</summary>
        public static int? ShipmentPieceCount(IList<OrderLine> items)
        {
            if (items == null || items.Count == 0) return null;
            long total = items.Sum(item => (long)Math.Max(1, item.Quantity));
            return (int)Math.Min(Math.Max(total, 1), MaxCountedItems);
        }

        public static int EffectiveItemCount(int? pieces)
        {
            if (!pieces.HasValue || pieces.Value < 1) return 1;
            return Math.Min(pieces.Value, MaxCountedItems);
        }

        public static int MaxSecondsFor(int? pieces, int secondsPerItem)
        {
            int perItem = NormalizeSecondsPerItem(secondsPerItem) ?? DefaultSecondsPerItem;
            return Math.Min(EffectiveItemCount(pieces) * perItem, MaxLimitSeconds);
        }

        public static int RemainingSeconds(long nowMs, long startedAtMs, int limitSeconds)
        {
            return (int)Math.Max(0, Math.Ceiling(limitSeconds - (nowMs - startedAtMs) / 1000.0));
        }

        public static int PickBitrate(int width, int height)
        {
            long pixels = (long)width * height;
            if (pixels >= 3500000) return 5000000; // 2K, High profile: 150 MB is about 4 minutes
            if (pixels >= 2000000) return 4000000;
            if (pixels >= 900000) return 2000000;
            return 1150000;
        }
    }

    public sealed class OrderLine
    {
        public string Sku = "UNKNOWN";
        public string MarketplaceSku;
        public string Title;
        public int Quantity = 1;
        public string ImageUrl;
        public string ChannelOrderId;
        public string SubOrderId;
        public string ImageMatch; // "exact" | "style" | null
    }

    // Flipkart and Myntra (Ethnic Junction and VB Export) parcels are packed in the
    // separate Flipkart VMS application. The server decides; the barcode's shape
    // covers the moment it cannot answer. Same rule as client/src/utils/scanBlock.ts.
    public sealed class ScanBlock
    {
        public const string Message = "Scanning Not Allowed: Flipkart and Myntra (EJ & VB) orders must be scanned using the Flipkart VMS application.";
        public string Marketplace;
        public string Account;
        public string Text = Message;
        public bool Guessed; // shape only: enough to refuse a scan, never to drop a recording

        private static readonly Regex Flipkart = new Regex("^(FMP[A-Z0-9]{6,}|OD[0-9]{18})$");
        private static readonly Regex Myntra = new Regex("^MY[SE][A-Z0-9]{6,}$");

        public static ScanBlock FromShape(string code)
        {
            string value = code ?? "";
            string marketplace = Flipkart.IsMatch(value) ? "Flipkart" : Myntra.IsMatch(value) ? "Myntra" : null;
            return marketplace == null ? null : new ScanBlock { Marketplace = marketplace, Guessed = true };
        }

        public static ScanBlock FromApi(IDictionary<string, object> raw)
        {
            string marketplace = raw == null ? null : Json.Text(raw, "marketplace");
            if (marketplace == null) return null;
            return new ScanBlock { Marketplace = marketplace, Account = Json.Text(raw, "account"), Text = Json.Text(raw, "message") ?? Message };
        }

        /// <summary>An upload the server refused for this rule: trying again cannot help.</summary>
        public static bool IsRefusedUpload(string error)
        {
            return error != null && (error.Contains("Scanning Not Allowed") || error.Contains("scan_blocked"));
        }
    }

    public sealed class OrderContext
    {
        public ScanBlock Block; // set when this parcel must not be recorded here
        public string TrackingId;
        public string OrderId;
        public string Marketplace;
        public string Channel;
        public bool IsMeesho;
        public string Status;
        public string StatusGroup;
        public List<OrderLine> Items = new List<OrderLine>();
        public string Source = "none";
        public string ScannedTrackingId;
        public string CanonicalTrackingId;
        public string MatchKind; // exact | prefix | suffix | ambiguous | none | null (no answer)
        public List<string> Candidates = new List<string>();
        public IDictionary<string, object> RawBody; // server answer, for the offline cache

        public static OrderContext Unanswered(string trackingId)
        {
            return new OrderContext { TrackingId = trackingId, ScannedTrackingId = trackingId, Block = ScanBlock.FromShape(trackingId) };
        }

        public static OrderContext FromApi(IDictionary<string, object> data, string trackingId)
        {
            var ctx = new OrderContext
            {
                TrackingId = Json.Text(data, "canonicalTrackingId") ?? Json.Text(data, "trackingId") ?? trackingId,
                ScannedTrackingId = Json.Text(data, "scannedTrackingId") ?? trackingId,
                CanonicalTrackingId = Json.Text(data, "canonicalTrackingId"),
                OrderId = Json.Text(data, "orderId"),
                Marketplace = Json.Text(data, "marketplace"),
                Channel = Json.Text(data, "channel"),
                Status = Json.Text(data, "status"),
                StatusGroup = Json.Text(data, "statusGroup"),
                Source = Json.Text(data, "source") ?? "none",
            };
            string kind = Json.Text(data, "matchKind");
            ctx.MatchKind = kind == "exact" || kind == "prefix" || kind == "suffix" || kind == "ambiguous" || kind == "none" ? kind : null;
            ctx.Candidates = Json.List(data, "candidates").OfType<string>().ToList();
            ctx.Block = data.ContainsKey("scanBlock") ? ScanBlock.FromApi(Json.Map(data, "scanBlock")) : ScanBlock.FromShape(trackingId);
            bool? meesho = Json.Bool(data, "isMeesho");
            ctx.IsMeesho = meesho ?? (IsMeeshoText(ctx.Marketplace) || IsMeeshoText(ctx.Channel));
            foreach (var raw in Json.List(data, "items").OfType<IDictionary<string, object>>())
            {
                long quantity = Json.Long(raw, "quantity") ?? 1;
                string match = Json.Text(raw, "imageMatch");
                ctx.Items.Add(new OrderLine
                {
                    Sku = Json.Text(raw, "sku") ?? "UNKNOWN",
                    MarketplaceSku = Json.Text(raw, "marketplaceSku"),
                    Title = Json.Text(raw, "title"),
                    Quantity = quantity > 0 ? (int)Math.Min(quantity, int.MaxValue) : 1,
                    ImageUrl = Json.Text(raw, "imageUrl"),
                    ChannelOrderId = Json.Text(raw, "channelOrderId"),
                    SubOrderId = Json.Text(raw, "subOrderId"),
                    ImageMatch = match == "style" || match == "exact" ? match : null,
                });
            }
            return ctx;
        }

        public static bool IsMeeshoText(string marketplace)
        {
            return marketplace != null && marketplace.ToLowerInvariant().Contains("meesho");
        }

        public bool IsVerifiedMatch
        {
            get { return CanonicalTrackingId != null && (MatchKind == "exact" || MatchKind == "prefix" || MatchKind == "suffix"); }
        }

        public bool NeedsConfirmation
        {
            get { return (MatchKind == "ambiguous" && Candidates.Count > 0) || MatchKind == "none"; }
        }

        public bool IsBlockedStatus
        {
            get { return StatusGroup == "CANCELLED" || StatusGroup == "RETURN" || StatusGroup == "PARTIAL_CANCEL"; }
        }

        public const int RefreshMs = 20000;
        public const int RefreshMaxTries = 15;

        public bool ShouldAutoRefresh(int tries)
        {
            return TrackingId != "UNKNOWN" && Items.Count == 0 && tries < RefreshMaxTries;
        }

        // A background re-check fills in missing lines or marketplace and never
        // replaces lines already on screen.
        public static OrderContext MergeRefreshed(OrderContext previous, OrderContext next)
        {
            if (previous == null || previous.TrackingId != next.TrackingId) return previous;
            if (next.Block != null && !next.Block.Guessed) return next; // the server says it is a refused marketplace after all
            if (previous.Items.Count > 0) return previous;
            if (next.Items.Count > 0) return next;
            if (previous.Marketplace == null && next.Marketplace != null)
            {
                previous.Marketplace = next.Marketplace;
                previous.Channel = next.Channel;
                previous.IsMeesho = next.IsMeesho;
            }
            return previous;
        }
    }

    public sealed class SkuGroup
    {
        public string Sku;
        public string MarketplaceSku;
        public string Title;
        public string ImageUrl;
        public int Quantity;
    }

    public sealed class ParcelSummary
    {
        public int Units;
        public int SkuCount;
        public bool IsMulti;
        public List<SkuGroup> Groups = new List<SkuGroup>();

        public const int AlertMs = 3000;

        public static ParcelSummary Of(IEnumerable<OrderLine> items)
        {
            var groups = new Dictionary<string, SkuGroup>();
            var order = new List<SkuGroup>();
            foreach (var item in items ?? Enumerable.Empty<OrderLine>())
            {
                string sku = string.IsNullOrWhiteSpace(item.Sku) ? "UNKNOWN" : item.Sku.Trim();
                string key = Regex.Replace(sku.ToUpperInvariant(), "\\s+", " ");
                int quantity = item.Quantity > 0 ? item.Quantity : 1;
                SkuGroup held;
                if (!groups.TryGetValue(key, out held))
                {
                    held = new SkuGroup { Sku = sku, MarketplaceSku = item.MarketplaceSku, Title = item.Title, ImageUrl = item.ImageUrl, Quantity = 0 };
                    groups[key] = held;
                    order.Add(held);
                }
                held.Quantity += quantity;
                held.Title = held.Title ?? item.Title;
                held.ImageUrl = held.ImageUrl ?? item.ImageUrl;
            }
            int units = order.Sum(g => g.Quantity);
            return new ParcelSummary { Units = units, SkuCount = order.Count, IsMulti = units > 1, Groups = order };
        }

        public string Headline()
        {
            string units = Units + " item" + (Units == 1 ? "" : "s");
            return SkuCount <= 1 ? units + " of the same SKU" : units + " · " + SkuCount + " different SKUs";
        }

        public int DurationMs
        {
            get { return Math.Min(AlertMs + Math.Max(0, Groups.Count - 1) * 1500, 9000); }
        }
    }

    public static class RetryPolicy
    {
        public const int MaxAttempts = 3;
        public const long ConnectivityReviveAfterMs = 10 * 60 * 1000;
        private const long InitialDelayMs = 10000;
        private const long MaxBaseDelayMs = 5 * 60 * 1000;
        private const long MaxDelayMs = 6 * 60 * 1000;

        // Failures that say nothing about the recording: server or line was down.
        private static readonly Regex Connectivity = new Regex(
            "failed to fetch|network|timed? ?out|stalled|offline|disconnected|interrupted|ECONN|retry-limit-exceeded|HTTP (502|503|504)|status (502|503|504)",
            RegexOptions.IgnoreCase);

        public static bool IsConnectivityFailure(string error)
        {
            return error != null && Connectivity.IsMatch(error);
        }

        public static long DelayMs(int retryCount, double random)
        {
            int index = Math.Max(0, retryCount - 1);
            long baseDelay = Math.Min(InitialDelayMs * (1L << Math.Min(index, 10)), MaxBaseDelayMs);
            double unit = double.IsNaN(random) ? 0.5 : Math.Min(1, Math.Max(0, random));
            return Math.Min(MaxDelayMs, (long)Math.Round(baseDelay * (0.8 + 0.4 * unit)));
        }

        public static bool IsEligible(string status, int retryCount, long nextRetryAt, long now)
        {
            if (status == "completed" || status == "recording") return false;
            if (status == "uploading") return true; // single process: an upload left over was interrupted
            if (retryCount >= MaxAttempts) return false;
            if (status == "pending") return true;
            return nextRetryAt <= now;
        }

        /// <summary>Recordings are only uploaded by the account and organization that made them.</summary>
        public static bool BelongsTo(string packerId, string organizationId, string email, string currentOrganizationId)
        {
            string owner = (packerId ?? "").Trim().ToLowerInvariant();
            string current = (email ?? "").Trim().ToLowerInvariant();
            if (owner.Length == 0 || owner == "unknown_packer" || current.Length == 0 || owner != current) return false;
            string organization = (organizationId ?? "").Trim().ToLowerInvariant();
            return organization.Length > 0 && organization == (currentOrganizationId ?? "").Trim().ToLowerInvariant();
        }
    }

    public static class StoragePaths
    {
        public static string SafeSegment(string value, string fallback = "unknown")
        {
            string segment = string.IsNullOrWhiteSpace(value) ? fallback : value.Trim();
            return Regex.Replace(segment, "[^a-zA-Z0-9._-]", "_");
        }

        // packing-videos/{org}/{y}/{m}/{d}/{order or tracking}/{recording}.mp4
        public static string Video(string organizationId, long timestampMs, string orderId, string trackingId, string recordingId)
        {
            DateTime date = Time.FromMs(timestampMs).ToLocalTime();
            return "packing-videos/" + SafeSegment(organizationId) + "/" + date.Year + "/" + date.Month + "/" + date.Day + "/"
                + SafeSegment(string.IsNullOrEmpty(orderId) ? trackingId : orderId) + "/" + recordingId + ".mp4";
        }
    }

    public static class Time
    {
        private static readonly DateTime Epoch = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);

        public static long NowMs()
        {
            return (long)(DateTime.UtcNow - Epoch).TotalMilliseconds;
        }

        public static DateTime FromMs(long ms)
        {
            return Epoch.AddMilliseconds(ms);
        }

        public static string Clock(int seconds)
        {
            return (seconds / 3600).ToString("00") + ":" + (seconds % 3600 / 60).ToString("00") + ":" + (seconds % 60).ToString("00");
        }

        public static string ShortClock(int seconds)
        {
            string full = Clock(seconds);
            return full.StartsWith("00:", StringComparison.Ordinal) ? full.Substring(3) : full;
        }
    }
}
