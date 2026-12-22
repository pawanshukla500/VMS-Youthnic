// JSON, logging, configuration and atomic files.
using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;

namespace Pvms.Station.Core
{
    public static class Json
    {
        private static JavaScriptSerializer Serializer()
        {
            return new JavaScriptSerializer { MaxJsonLength = 32 * 1024 * 1024, RecursionLimit = 32 };
        }

        public static string Write(object value)
        {
            return Serializer().Serialize(value);
        }

        /// <summary>Parses an object; anything else (HTML error page, garbage) gives an empty one.</summary>
        public static IDictionary<string, object> Parse(string text)
        {
            if (string.IsNullOrWhiteSpace(text)) return new Dictionary<string, object>();
            try
            {
                return Serializer().DeserializeObject(text) as IDictionary<string, object> ?? new Dictionary<string, object>();
            }
            catch (ArgumentException) { return new Dictionary<string, object>(); }
            catch (InvalidOperationException) { return new Dictionary<string, object>(); }
        }

        public static T Read<T>(string text)
        {
            return Serializer().Deserialize<T>(text);
        }

        private static object Get(IDictionary<string, object> map, string key)
        {
            object value;
            return map != null && map.TryGetValue(key, out value) ? value : null;
        }

        public static IDictionary<string, object> Map(IDictionary<string, object> map, string key)
        {
            return Get(map, key) as IDictionary<string, object>;
        }

        public static IEnumerable<object> List(IDictionary<string, object> map, string key)
        {
            var list = Get(map, key) as IEnumerable;
            return list == null || Get(map, key) is string ? Enumerable.Empty<object>() : list.Cast<object>();
        }

        public static string Text(IDictionary<string, object> map, string key)
        {
            object value = Get(map, key);
            var text = value as string;
            if (text != null) return text.Trim().Length == 0 ? null : text;
            if (value is int || value is long || value is decimal || value is double) return Convert.ToString(value, CultureInfo.InvariantCulture);
            return null;
        }

        public static long? Long(IDictionary<string, object> map, string key)
        {
            double number;
            string text = Text(map, key);
            if (text == null || !double.TryParse(text, NumberStyles.Float, CultureInfo.InvariantCulture, out number)) return null;
            if (double.IsNaN(number) || number > long.MaxValue / 2 || number < long.MinValue / 2) return null;
            return (long)Math.Floor(number);
        }

        public static bool? Bool(IDictionary<string, object> map, string key)
        {
            object value = Get(map, key);
            return value is bool ? (bool?)value : null;
        }
    }

    public static class Log
    {
        private const long MaxBytes = 5 * 1024 * 1024;
        private static readonly object Gate = new object();
        private static string path;
        /// <summary>Each redacted line, for the admin's device log.</summary>
        public static event Action<string, string> Written;

        private static readonly Regex Secrets = new Regex(
            "(Bearer\\s+|Firebase\\s+)[A-Za-z0-9._~+/=-]{12,}|((?:token|key|password|signature|x-goog-signature|upload_id|idToken|refreshToken)[\"']?\\s*[=:]\\s*[\"']?)[^&\\s\"',}]+",
            RegexOptions.IgnoreCase);

        public static void Start(string directory)
        {
            Directory.CreateDirectory(directory);
            path = Path.Combine(directory, "station.log");
        }

        public static string Redact(string text)
        {
            return Secrets.Replace(text ?? "", m => (m.Groups[1].Success ? m.Groups[1].Value : m.Groups[2].Value) + "[redacted]");
        }

        public static void Info(string message) { Write("INFO ", message); }
        public static void Warn(string message) { Write("WARN ", message); }
        public static void Error(string message, Exception error = null)
        {
            Write("ERROR", error == null ? message : message + " — " + error);
        }

        private static void Write(string level, string message)
        {
            if (path == null) return;
            string text = Redact(message).Replace("\r", "").Replace("\n", " | ");
            var listener = Written;
            if (listener != null) listener(level.Trim(), text);
            string line = DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture) + " " + level + " " + text + Environment.NewLine;
            lock (Gate)
            {
                try
                {
                    var info = new FileInfo(path);
                    if (info.Exists && info.Length > MaxBytes)
                    {
                        if (File.Exists(path + ".2")) File.Delete(path + ".2");
                        if (File.Exists(path + ".1")) File.Move(path + ".1", path + ".2");
                        File.Move(path, path + ".1");
                    }
                    File.AppendAllText(path, line, Encoding.UTF8);
                }
                catch (IOException) { }
                catch (UnauthorizedAccessException) { }
            }
        }
    }

    public static class AtomicFile
    {
        /// <summary>A power cut leaves either the old file or the new one, never half.</summary>
        public static void Write(string path, byte[] data)
        {
            string temp = path + ".tmp";
            using (var stream = new FileStream(temp, FileMode.Create, FileAccess.Write, FileShare.None, 4096, FileOptions.WriteThrough))
            {
                stream.Write(data, 0, data.Length);
                stream.Flush(true);
            }
            if (File.Exists(path)) File.Replace(temp, path, null);
            else File.Move(temp, path);
        }

        public static void WriteText(string path, string text)
        {
            Write(path, Encoding.UTF8.GetBytes(text));
        }
    }

    // config.json, written by the build next to the program. Every value in it
    // is public (the web app ships the same ones in its JavaScript).
    public sealed class AppConfig
    {
        public string ApiUrl;
        public string FirebaseApiKey;
        public string StorageBucket;
        public string ProjectId;
        public string UpdateManifestUrl;
        public string AuthEmulator;    // loopback only, for local testing
        public string StorageEmulator; // loopback only, for local testing

        public static AppConfig Load(string path)
        {
            if (!File.Exists(path)) throw new InvalidOperationException("Configuration file not found: " + path);
            var map = Json.Parse(File.ReadAllText(path, Encoding.UTF8));
            var config = new AppConfig
            {
                ApiUrl = (Json.Text(map, "apiUrl") ?? "").TrimEnd('/'),
                FirebaseApiKey = Json.Text(map, "firebaseApiKey"),
                StorageBucket = Json.Text(map, "storageBucket"),
                ProjectId = Json.Text(map, "projectId"),
                UpdateManifestUrl = Json.Text(map, "updateManifestUrl"),
                AuthEmulator = Loopback(Json.Text(map, "authEmulator")),
                StorageEmulator = Loopback(Json.Text(map, "storageEmulator")),
            };
            if (!IsSafeUrl(config.ApiUrl)) throw new InvalidOperationException("apiUrl must be an https address (config.json).");
            if (config.FirebaseApiKey == null || config.StorageBucket == null || config.ProjectId == null)
                throw new InvalidOperationException("config.json is missing firebaseApiKey, storageBucket or projectId.");
            if (config.UpdateManifestUrl == null) config.UpdateManifestUrl = config.ApiUrl + "/api/downloads/files/station-latest.json";
            return config;
        }

        /// <summary>https anywhere; plain http only to this computer.</summary>
        public static bool IsSafeUrl(string url)
        {
            Uri uri;
            if (!Uri.TryCreate(url, UriKind.Absolute, out uri)) return false;
            return uri.Scheme == Uri.UriSchemeHttps || (uri.Scheme == Uri.UriSchemeHttp && uri.IsLoopback);
        }

        private static string Loopback(string url)
        {
            Uri uri;
            return url != null && Uri.TryCreate(url, UriKind.Absolute, out uri) && uri.IsLoopback ? url.TrimEnd('/') : null;
        }
    }
}
