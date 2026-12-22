// Burned-in watermark, preview conversion and photo encoding.
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Drawing.Text;
using System.Globalization;
using System.IO;
using System.Linq;

namespace Pvms.Station.Media
{
    // Line 1: station code and tracking id. Line 2: station name and time.
    // Rendered once a second, then blended into each frame's luma.
    public sealed class Watermark
    {
        private readonly string stationCode;
        private readonly string stationName;
        private readonly string trackingId;
        private long second = -1;
        private byte[] alpha;
        private byte[] luma;
        private int width, height, left, top;

        public Watermark(string stationCode, string stationName, string trackingId)
        {
            this.stationCode = stationCode;
            this.stationName = string.IsNullOrWhiteSpace(stationName) ? stationCode : stationName.Trim();
            this.trackingId = string.IsNullOrEmpty(trackingId) ? "IDLE" : trackingId;
        }

        public unsafe void Apply(byte[] nv12, int frameWidth, int frameHeight)
        {
            DateTime now = DateTime.Now;
            long current = now.Ticks / TimeSpan.TicksPerSecond;
            if (current != second || alpha == null)
            {
                second = current;
                Render(frameWidth, frameHeight, now);
            }
            fixed (byte* picture = nv12)
            fixed (byte* a = alpha)
            fixed (byte* value = luma)
            {
                for (int y = 0; y < height; y++)
                {
                    byte* row = picture + (top + y) * frameWidth + left;
                    for (int x = 0; x < width; x++)
                    {
                        int k = a[y * width + x];
                        if (k != 0) row[x] = (byte)((row[x] * (255 - k) + value[y * width + x] * k + 127) / 255);
                    }
                }
                // Neutralise colour under the pill.
                byte* chroma = picture + frameWidth * frameHeight;
                for (int y = 0; y < height / 2; y++)
                {
                    byte* row = chroma + (top / 2 + y) * frameWidth + (left & ~1);
                    for (int x = 0; x < (width & ~1); x++)
                    {
                        int k = a[y * 2 * width + (x & ~1)];
                        if (k != 0) row[x] = (byte)((row[x] * (255 - k) + 128 * k + 127) / 255);
                    }
                }
            }
        }

        private unsafe void Render(int frameWidth, int frameHeight, DateTime now)
        {
            string time = now.ToString("dd MMM, HH:mm:ss", CultureInfo.InvariantCulture);
            var lines = new[] {
                "STATION  " + stationCode + "   •   TRACKING  " + trackingId,
                stationName + "   •   " + time };
            int pad = Math.Max(8, (int)Math.Round(frameWidth * 0.012));
            int size = Math.Min(22, Math.Max(13, (int)Math.Round(frameWidth / 80.0)));
            int lineHeight = (int)Math.Round(size * 1.4);
            using (var label = new Font("Segoe UI", size, FontStyle.Bold, GraphicsUnit.Pixel))
            using (var mono = new Font("Consolas", size, FontStyle.Regular, GraphicsUnit.Pixel))
            {
                int textWidth;
                using (var probe = new Bitmap(1, 1))
                using (var g = Graphics.FromImage(probe))
                {
                    textWidth = (int)Math.Ceiling(Math.Max(
                        g.MeasureString(lines[0], label).Width,
                        g.MeasureString(new string(lines[1].Select(c => char.IsDigit(c) ? '0' : c).ToArray()), mono).Width));
                }
                left = pad & ~1;
                top = pad & ~1;
                width = Math.Min(frameWidth - left - 2, textWidth + (int)(pad * 1.1)) & ~1;
                height = Math.Min(frameHeight - top - 2, lineHeight * lines.Length + (int)(pad * 0.8)) & ~1;
                using (var bitmap = new Bitmap(width, height, PixelFormat.Format32bppArgb))
                {
                    using (var g = Graphics.FromImage(bitmap))
                    {
                        g.SmoothingMode = SmoothingMode.AntiAlias;
                        g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
                        using (var background = new SolidBrush(Color.FromArgb(128, 8, 12, 24)))
                        using (var shadow = new SolidBrush(Color.FromArgb(150, 0, 0, 0)))
                        {
                            g.FillRectangle(background, 0, 0, width, height);
                            for (int i = 0; i < lines.Length; i++)
                            {
                                Font font = i == 0 ? label : mono;
                                float x = pad * 0.5f, y = pad * 0.4f + i * lineHeight;
                                g.DrawString(lines[i], font, shadow, x + 1, y + 1);
                                g.DrawString(lines[i], font, Brushes.White, x, y);
                            }
                        }
                    }
                    var data = bitmap.LockBits(new Rectangle(0, 0, width, height), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
                    alpha = new byte[width * height];
                    luma = new byte[width * height];
                    for (int y = 0; y < height; y++)
                    {
                        byte* row = (byte*)data.Scan0 + y * data.Stride;
                        for (int x = 0; x < width; x++)
                        {
                            byte* p = row + x * 4; // B G R A
                            alpha[y * width + x] = p[3];
                            luma[y * width + x] = (byte)(16 + (p[2] * 66 + p[1] * 129 + p[0] * 25) / 256);
                        }
                    }
                    bitmap.UnlockBits(data);
                }
            }
        }
    }

    public static class Pixels
    {
        /// <summary>NV12 to BGRA, taking every step-th pixel. BT.601 video range.</summary>
        public static unsafe void ToBgra(byte[] nv12, int width, int height, int step, byte[] bgra)
        {
            int outWidth = width / step, outHeight = height / step;
            fixed (byte* source = nv12)
            fixed (byte* target = bgra)
            {
                byte* chroma = source + width * height;
                for (int y = 0; y < outHeight; y++)
                {
                    byte* luma = source + y * step * width;
                    byte* uv = chroma + (y * step / 2) * width;
                    byte* to = target + y * outWidth * 4;
                    for (int x = 0; x < outWidth; x++, to += 4)
                    {
                        int sx = x * step;
                        int c = 298 * (luma[sx] - 16) + 128;
                        int d = uv[sx & ~1] - 128, e = uv[(sx & ~1) + 1] - 128;
                        to[0] = Clamp((c + 516 * d) >> 8);
                        to[1] = Clamp((c - 100 * d - 208 * e) >> 8);
                        to[2] = Clamp((c + 409 * e) >> 8);
                        to[3] = 255;
                    }
                }
            }
        }

        private static byte Clamp(int value)
        {
            return (byte)(value < 0 ? 0 : value > 255 ? 255 : value);
        }

        /// <summary>Full-resolution JPEG, lowered in quality until it fits the server limit.</summary>
        public static byte[] ToJpeg(byte[] nv12, int width, int height, int maxBytes)
        {
            var bgra = new byte[width * height * 4];
            ToBgra(nv12, width, height, 1, bgra);
            var codec = ImageCodecInfo.GetImageEncoders().First(c => c.FormatID == ImageFormat.Jpeg.Guid);
            using (var bitmap = new Bitmap(width, height, PixelFormat.Format32bppRgb))
            {
                var data = bitmap.LockBits(new Rectangle(0, 0, width, height), ImageLockMode.WriteOnly, PixelFormat.Format32bppRgb);
                System.Runtime.InteropServices.Marshal.Copy(bgra, 0, data.Scan0, bgra.Length);
                bitmap.UnlockBits(data);
                foreach (long quality in new[] { 85L, 70L, 55L, 40L })
                {
                    using (var stream = new MemoryStream())
                    using (var parameters = new EncoderParameters(1))
                    {
                        parameters.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, quality);
                        bitmap.Save(stream, codec, parameters);
                        if (stream.Length <= maxBytes) return stream.ToArray();
                    }
                }
            }
            throw new InvalidOperationException("The photo is too large to store.");
        }
    }
}
