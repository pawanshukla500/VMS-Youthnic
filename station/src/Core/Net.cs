// HTTP, Firebase sign-in (REST), the VMS API and the Storage upload protocol.
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Net.NetworkInformation;
using System.Security.Cryptography;
using System.Text;
using System.Threading;

namespace Pvms.Station.Core
{
    public sealed class ApiResult
    {
        public int Status;               // 0 = no answer (offline, timeout)
        public IDictionary<string, object> Body = new Dictionary<string, object>();
        public string Error;
        public bool Ok { get { return Status >= 200 && Status < 300; } }
        public string Describe()
        {
            return Status == 0 ? "network error: " + Error : "HTTP " + Status + (Error == null ? "" : ": " + Error);
        }
    }

    public static class Http
    {
        public static readonly HttpClient Client = Create();

        private static HttpClient Create()
        {
            ServicePointManager.Expect100Continue = false;
            ServicePointManager.DefaultConnectionLimit = 8;
            var handler = new HttpClientHandler { AllowAutoRedirect = false, AutomaticDecompression = DecompressionMethods.GZip | DecompressionMethods.Deflate };
            var client = new HttpClient(handler) { Timeout = Timeout.InfiniteTimeSpan };
            client.DefaultRequestHeaders.UserAgent.ParseAdd("PVMS-Station/1.0");
            return client;
        }

        /// <summary>One request with its own deadline. Never throws for HTTP or network failures.</summary>
        public static ApiResult Send(HttpRequestMessage request, int timeoutMs, CancellationToken cancel = default(CancellationToken))
        {
            var result = new ApiResult();
            using (var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancel))
            {
                deadline.CancelAfter(timeoutMs);
                try
                {
                    using (request)
                    using (var response = Client.SendAsync(request, deadline.Token).GetAwaiter().GetResult())
                    {
                        result.Status = (int)response.StatusCode;
                        string text = response.Content.ReadAsStringAsync().GetAwaiter().GetResult();
                        result.Body = Json.Parse(text);
                        foreach (var header in response.Headers)
                            if (header.Key.StartsWith("X-Goog-Upload", StringComparison.OrdinalIgnoreCase))
                                result.Body[header.Key.ToLowerInvariant()] = header.Value.FirstOrDefault();
                        if (!result.Ok)
                            result.Error = Json.Text(result.Body, "details") ?? Json.Text(result.Body, "error")
                                ?? Json.Text(Json.Map(result.Body, "error"), "message") ?? Truncate(text, 200);
                    }
                }
                catch (OperationCanceledException) { result.Error = "request timed out"; }
                catch (HttpRequestException error) { result.Error = error.GetBaseException().Message; }
                catch (IOException error) { result.Error = "connection interrupted: " + error.Message; }
                catch (WebException error) { result.Error = "network: " + error.Message; }
            }
            return result;
        }

        public static string Truncate(string text, int max)
        {
            return text == null || text.Length <= max ? text : text.Substring(0, max);
        }

        // Asking Windows walks every network adapter, too slow for a screen that
        // redraws four times a second: ask once, then follow the change events.
        private static readonly object networkGate = new object();
        private static bool? network;

        public static bool NetworkAvailable()
        {
            lock (networkGate)
            {
                if (network == null)
                {
                    try
                    {
                        NetworkChange.NetworkAvailabilityChanged += (s, e) => { lock (networkGate) network = e.IsAvailable; };
                        network = NetworkInterface.GetIsNetworkAvailable();
                    }
                    catch (NetworkInformationException) { network = true; }
                }
                return network.Value;
            }
        }
    }

    public sealed class Session
    {
        public string Uid;
        public string Email;
        public string RefreshToken;
    }

    // Email + password sign-in against Firebase Auth. Only the refresh token is
    // kept, encrypted for this Windows user (DPAPI); the password never is.
    public sealed class Auth
    {
        private readonly AppConfig config;
        private readonly string file;
        private readonly object gate = new object();
        private string idToken;
        private long expiresAtMs;
        private long offlineUntilMs;

        public Session Session { get; private set; }
        public event Action<string> SignedOut;

        public Auth(AppConfig config, string directory)
        {
            this.config = config;
            file = Path.Combine(directory, "session.bin");
            Load();
        }

        private string IdentityBase()
        {
            return config.AuthEmulator != null ? config.AuthEmulator + "/identitytoolkit.googleapis.com" : "https://identitytoolkit.googleapis.com";
        }

        private string TokenBase()
        {
            return config.AuthEmulator != null ? config.AuthEmulator + "/securetoken.googleapis.com" : "https://securetoken.googleapis.com";
        }

        /// <summary>Returns null on success, otherwise a message for the sign-in screen.</summary>
        public string SignIn(string email, string password)
        {
            var request = new HttpRequestMessage(HttpMethod.Post, IdentityBase() + "/v1/accounts:signInWithPassword?key=" + Uri.EscapeDataString(config.FirebaseApiKey));
            request.Content = new StringContent(Json.Write(new Dictionary<string, object> {
                { "email", email }, { "password", password }, { "returnSecureToken", true } }), Encoding.UTF8, "application/json");
            ApiResult result = Http.Send(request, 20000);
            if (result.Status == 0) return "No connection to the sign-in service. Check the network and try again.";
            if (!result.Ok) return Explain(result.Error);
            lock (gate)
            {
                Session = new Session
                {
                    Uid = Json.Text(result.Body, "localId"),
                    Email = Json.Text(result.Body, "email") ?? email,
                    RefreshToken = Json.Text(result.Body, "refreshToken"),
                };
                idToken = Json.Text(result.Body, "idToken");
                expiresAtMs = Time.NowMs() + (Json.Long(result.Body, "expiresIn") ?? 3600) * 1000;
                Save();
            }
            return null;
        }

        private static string Explain(string code)
        {
            string value = code ?? "";
            if (value.Contains("INVALID_LOGIN_CREDENTIALS") || value.Contains("EMAIL_NOT_FOUND") || value.Contains("INVALID_PASSWORD"))
                return "Incorrect email or password.";
            if (value.Contains("USER_DISABLED")) return "This account is disabled. Ask an administrator.";
            if (value.Contains("TOO_MANY_ATTEMPTS")) return "Too many attempts. Wait a few minutes and try again.";
            if (value.Contains("INVALID_EMAIL")) return "Enter a valid email address.";
            return "Sign-in failed: " + Http.Truncate(value, 120);
        }

        /// <summary>A current ID token, or null while offline or signed out.</summary>
        public string Token(bool forceRefresh = false)
        {
            string ended = null;
            string token;
            lock (gate)
            {
                if (Session == null) return null;
                if (!forceRefresh && idToken != null && Time.NowMs() < expiresAtMs - 5 * 60 * 1000) return idToken;
                // No answer a moment ago: a scan must not wait for another try.
                if (Time.NowMs() < offlineUntilMs) return idToken != null && Time.NowMs() < expiresAtMs ? idToken : null;
                var request = new HttpRequestMessage(HttpMethod.Post, TokenBase() + "/v1/token?key=" + Uri.EscapeDataString(config.FirebaseApiKey));
                request.Content = new FormUrlEncodedContent(new Dictionary<string, string> {
                    { "grant_type", "refresh_token" }, { "refresh_token", Session.RefreshToken } });
                ApiResult result = Http.Send(request, 15000);
                if (result.Ok)
                {
                    idToken = Json.Text(result.Body, "id_token");
                    expiresAtMs = Time.NowMs() + (Json.Long(result.Body, "expires_in") ?? 3600) * 1000;
                    string refreshed = Json.Text(result.Body, "refresh_token");
                    if (refreshed != null && refreshed != Session.RefreshToken) { Session.RefreshToken = refreshed; Save(); }
                }
                else if (result.Status == 400 && result.Error != null
                    && (result.Error.Contains("TOKEN_EXPIRED") || result.Error.Contains("USER_DISABLED")
                        || result.Error.Contains("USER_NOT_FOUND") || result.Error.Contains("INVALID_REFRESH_TOKEN")))
                {
                    ended = "Your session ended. Sign in again.";
                    Clear();
                }
                else
                {
                    if (result.Status == 0) offlineUntilMs = Time.NowMs() + 20000;
                    Log.Warn("Token refresh failed: " + result.Describe());
                }
                token = idToken != null && Time.NowMs() < expiresAtMs ? idToken : null;
            }
            if (ended != null && SignedOut != null) SignedOut(ended);
            return token;
        }

        public void SignOut()
        {
            lock (gate) Clear();
        }

        private void Clear()
        {
            Session = null;
            idToken = null;
            expiresAtMs = 0;
            if (File.Exists(file)) File.Delete(file);
        }

        private void Save()
        {
            byte[] plain = Encoding.UTF8.GetBytes(Json.Write(Session));
            AtomicFile.Write(file, ProtectedData.Protect(plain, null, DataProtectionScope.CurrentUser));
        }

        private void Load()
        {
            if (!File.Exists(file)) return;
            try
            {
                byte[] plain = ProtectedData.Unprotect(File.ReadAllBytes(file), null, DataProtectionScope.CurrentUser);
                Session session = Json.Read<Session>(Encoding.UTF8.GetString(plain));
                if (session != null && session.RefreshToken != null && session.Email != null) Session = session;
            }
            catch (CryptographicException error) { Log.Warn("Saved session unreadable: " + error.Message); }
            catch (ArgumentException error) { Log.Warn("Saved session unreadable: " + error.Message); }
        }
    }

    // Every call carries the signed-in user's token; the server derives the
    // tenant and role from it.
    public sealed class Api
    {
        private readonly AppConfig config;
        private readonly Auth auth;

        /// <summary>False after a call got no answer; true again after any answer.</summary>
        public volatile bool Reachable = true;
        /// <summary>Set from any answer that carries the server's time.</summary>
        public TrustedClock Clock;

        public Api(AppConfig config, Auth auth)
        {
            this.config = config;
            this.auth = auth;
        }

        public ApiResult Get(string path, int timeoutMs)
        {
            return Send(() => new HttpRequestMessage(HttpMethod.Get, config.ApiUrl + path), timeoutMs);
        }

        public ApiResult Post(string path, object body, int timeoutMs)
        {
            return Send(() =>
            {
                var request = new HttpRequestMessage(HttpMethod.Post, config.ApiUrl + path);
                request.Content = new StringContent(Json.Write(body), Encoding.UTF8, "application/json");
                return request;
            }, timeoutMs);
        }

        public ApiResult PostImage(string path, byte[] jpeg, string name)
        {
            return Send(() =>
            {
                var form = new MultipartFormDataContent();
                var part = new ByteArrayContent(jpeg);
                part.Headers.ContentType = new MediaTypeHeaderValue("image/jpeg");
                form.Add(part, "file", name);
                return new HttpRequestMessage(HttpMethod.Post, config.ApiUrl + path) { Content = form };
            }, 30000);
        }

        // 401 once: the token is refreshed and the call repeated.
        private ApiResult Send(Func<HttpRequestMessage> build, int timeoutMs)
        {
            for (int attempt = 0; ; attempt++)
            {
                string token = auth.Token(attempt > 0);
                if (token == null)
                {
                    if (auth.Session != null) Reachable = false;
                    return new ApiResult { Status = 0, Error = "offline: no sign-in token" };
                }
                HttpRequestMessage request = build();
                request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
                TrustedClock clock = Clock;
                long sent = clock == null ? 0 : clock.MonoMs;
                ApiResult result = Http.Send(request, timeoutMs);
                if (clock != null && result.Ok)
                {
                    long? serverTime = Json.Long(result.Body, "serverTimeMs");
                    if (serverTime.HasValue) clock.Sync(serverTime.Value, sent, clock.MonoMs);
                }
                Reachable = result.Status != 0 && result.Status != 502 && result.Status != 503 && result.Status != 504;
                if (result.Status != 401 || attempt > 0) return result;
            }
        }

        /// <summary>Marketplace, order, SKU lines, photos and the scan match for one AWB.</summary>
        public OrderContext ResolveOrder(string trackingId, int timeoutMs)
        {
            OrderContext fallback = OrderContext.Unanswered(trackingId);
            if (string.IsNullOrEmpty(trackingId) || trackingId == "UNKNOWN") return fallback;
            string query = "?trackingId=" + Uri.EscapeDataString(trackingId);
            ApiResult result = Get("/api/order-context/resolve" + query, timeoutMs);
            if (result.Ok)
            {
                OrderContext context = OrderContext.FromApi(result.Body, trackingId);
                context.RawBody = result.Body;
                return context;
            }
            if (result.Status == 0) return fallback;

            result = Get("/api/order-mappings/resolve" + query, 3000);
            var mapping = result.Ok ? Json.Map(result.Body, "mapping") : null;
            if (result.Ok && result.Body.ContainsKey("scanBlock")) fallback.Block = ScanBlock.FromApi(Json.Map(result.Body, "scanBlock"));
            if (mapping == null) return fallback;
            fallback.OrderId = Json.Text(mapping, "order_id");
            fallback.Marketplace = Json.Text(mapping, "marketplace");
            fallback.IsMeesho = OrderContext.IsMeeshoText(fallback.Marketplace);
            fallback.Source = "mapping";
            fallback.CanonicalTrackingId = Json.Text(mapping, "tracking_id") ?? trackingId;
            fallback.MatchKind = Json.Text(result.Body, "matchKind") ?? (fallback.CanonicalTrackingId == trackingId ? "exact" : null);
            fallback.Candidates = Json.List(result.Body, "candidates").OfType<string>().ToList();
            return fallback;
        }
    }

    // Firebase Storage resumable upload (the protocol the web SDK speaks), so
    // the deployed Storage rules apply exactly as they do to the web app.
    public sealed class StorageUploader
    {
        private const int ChunkBytes = 2 * 1024 * 1024;
        private readonly AppConfig config;

        public StorageUploader(AppConfig config)
        {
            this.config = config;
        }

        private string BaseUrl()
        {
            return (config.StorageEmulator ?? "https://firebasestorage.googleapis.com") + "/v0/b/" + Uri.EscapeDataString(config.StorageBucket) + "/o";
        }

        /// <summary>
        /// Uploads the file, continuing an earlier session when one is still open.
        /// Returns null on success, otherwise the error text.
        /// </summary>
        public string Upload(string token, string objectName, string file, IDictionary<string, string> metadata,
            string sessionUrl, Action<string> saveSession, Action<int> progress, Func<bool> keepGoing)
        {
            long size = new FileInfo(file).Length;
            long offset = -1;
            if (sessionUrl != null)
            {
                var query = Command(sessionUrl, token, "query");
                ApiResult state = Http.Send(query, 20000);
                if (state.Ok && Json.Text(state.Body, "x-goog-upload-status") == "active")
                    offset = Json.Long(state.Body, "x-goog-upload-size-received") ?? -1;
                else if (state.Ok && Json.Text(state.Body, "x-goog-upload-status") == "final"
                    && Json.Long(state.Body, "x-goog-upload-size-received") == size)
                    return null;
                else if (state.Status == 0) return "Firebase storage upload failed: " + state.Describe();
            }
            if (offset < 0 || offset > size)
            {
                var start = new HttpRequestMessage(HttpMethod.Post, BaseUrl() + "?name=" + Uri.EscapeDataString(objectName));
                start.Headers.Authorization = new AuthenticationHeaderValue("Firebase", token);
                start.Headers.Add("X-Goog-Upload-Protocol", "resumable");
                start.Headers.Add("X-Goog-Upload-Command", "start");
                start.Headers.Add("X-Goog-Upload-Header-Content-Length", size.ToString());
                start.Headers.Add("X-Goog-Upload-Header-Content-Type", "video/mp4");
                start.Content = new StringContent(Json.Write(new Dictionary<string, object> {
                    { "name", objectName }, { "contentType", "video/mp4" }, { "metadata", metadata } }), Encoding.UTF8, "application/json");
                ApiResult started = Http.Send(start, 30000);
                sessionUrl = Json.Text(started.Body, "x-goog-upload-url");
                if (!started.Ok || sessionUrl == null) return Failure(started);
                if (!IsOwnUploadUrl(sessionUrl)) return "Firebase storage upload failed: unexpected upload address";
                saveSession(sessionUrl);
                offset = 0;
            }

            var buffer = new byte[ChunkBytes];
            using (var stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.Read))
            {
                while (true)
                {
                    if (!keepGoing()) return "Upload interrupted";
                    stream.Position = offset;
                    int length = 0;
                    while (length < buffer.Length)
                    {
                        int read = stream.Read(buffer, length, buffer.Length - length);
                        if (read == 0) break;
                        length += read;
                    }
                    bool last = offset + length >= size;
                    var chunk = Command(sessionUrl, token, last ? "upload, finalize" : "upload");
                    chunk.Headers.Add("X-Goog-Upload-Offset", offset.ToString());
                    chunk.Content = new ByteArrayContent(buffer, 0, length);
                    // Slow warehouse lines: 2 MB may take minutes, but not forever.
                    ApiResult sent = Http.Send(chunk, 3 * 60 * 1000);
                    if (!sent.Ok) return Failure(sent);
                    offset += length;
                    progress(size == 0 ? 100 : (int)(offset * 100 / size));
                    if (last) return null;
                }
            }
        }

        // The token is only ever sent back to the Storage host itself.
        private bool IsOwnUploadUrl(string url)
        {
            Uri session, storage;
            return Uri.TryCreate(url, UriKind.Absolute, out session) && Uri.TryCreate(BaseUrl(), UriKind.Absolute, out storage)
                && session.Scheme == storage.Scheme && session.Host == storage.Host && session.Port == storage.Port;
        }

        private static HttpRequestMessage Command(string url, string token, string command)
        {
            var request = new HttpRequestMessage(HttpMethod.Post, url);
            request.Headers.Authorization = new AuthenticationHeaderValue("Firebase", token);
            request.Headers.Add("X-Goog-Upload-Protocol", "resumable");
            request.Headers.Add("X-Goog-Upload-Command", command);
            return request;
        }

        private static string Failure(ApiResult result)
        {
            string prefix = "Firebase storage upload failed: ";
            if (result.Status == 403) return prefix + "permission denied (storage/unauthorized)";
            return prefix + result.Describe();
        }
    }
}
