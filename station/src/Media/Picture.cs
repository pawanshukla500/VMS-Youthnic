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
using Pvms.Station.Core;

namespace Pvms.Station.Media
{
    // Line 1: date and time (IST). Line 2: station and tracking id. Rendered
    // once a second, then blended into each frame's luma.
    public sealed class Watermark
    {
        private readonly string station;
        private readonly string trackingId;
        private readonly TrustedClock clock;
        private long second = -1;
        private byte[] alpha;
        private byte[] luma;
        private int width, height, left, top, renderedFor;

        public Watermark(TrustedClock clock, string stationCode, string stationName, string trackingId)
        {
            this.clock = clock;
            string code = string.IsNullOrWhiteSpace(stationCode) ? "UNKNOWN" : stationCode.Trim();
            string name = string.IsNullOrWhiteSpace(stationName) ? code : stationName.Trim();
            station = name == code ? code : name + " (" + code + ")";
            this.trackingId = string.IsNullOrEmpty(trackingId) ? "IDLE" : trackingId;
        }

        /// <summary>The two lines burned into a picture at this moment.</summary>
        public string[] Lines()
        {
            return new[] {
                TrustedClock.Stamp(clock.NowIst()) + (clock.Verified ? "" : "  (PC time)"),
                "STATION " + station + "   •   " + trackingId };
        }

        public unsafe void Apply(byte[] nv12, int frameWidth, int frameHeight)
        {
            long current = clock.NowMs() / 1000;
            if (current != second || alpha == null || renderedFor != frameWidth)
            {
                second = current;
                renderedFor = frameWidth;
                Render(frameWidth, frameHeight);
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

        private unsafe void Render(int frameWidth, int frameHeight)
        {
            var lines = Lines();
            int pad = Math.Max(4, (int)Math.Round(frameWidth * 0.012));
            int size = Math.Min(32, Math.Max(11, (int)Math.Round(frameWidth / 80.0)));
            int lineHeight = (int)Math.Round(size * 1.4);
            using (var label = new Font("Segoe UI", size, FontStyle.Bold, GraphicsUnit.Pixel))
            using (var mono = new Font("Consolas", size, FontStyle.Bold, GraphicsUnit.Pixel))
            {
                int textWidth;
                using (var probe = new Bitmap(1, 1))
                using (var g = Graphics.FromImage(probe))
                {
                    // Consolas digits share one width, so the box does not twitch.
                    textWidth = (int)Math.Ceiling(Math.Max(
                        g.MeasureString(lines[0], mono).Width,
                        g.MeasureString(lines[1], label).Width));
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
                                Font font = i == 0 ? mono : label;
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

        /// <summary>Every step-th pixel of an NV12 picture, still NV12.</summary>
        public static unsafe void Downscale(byte[] source, int width, int height, int step, byte[] target, int outWidth, int outHeight)
        {
            fixed (byte* from = source)
            fixed (byte* to = target)
            {
                for (int y = 0; y < outHeight; y++)
                {
                    byte* line = from + y * step * width;
                    for (int x = 0; x < outWidth; x++) to[y * outWidth + x] = line[x * step];
                }
                byte* chroma = from + width * height;
                byte* outChroma = to + outWidth * outHeight;
                for (int y = 0; y < outHeight / 2; y++)
                {
                    byte* line = chroma + y * step * width;
                    for (int x = 0; x < outWidth / 2; x++)
                    {
                        outChroma[y * outWidth + x * 2] = line[x * step * 2];
                        outChroma[y * outWidth + x * 2 + 1] = line[x * step * 2 + 1];
                    }
                }
            }
        }

        /// <summary>JPEG, lowered in quality until it fits the server limit.</summary>
        public static byte[] ToJpeg(byte[] nv12, int width, int height, int maxBytes, long best = 85)
        {
            var bgra = new byte[width * height * 4];
            ToBgra(nv12, width, height, 1, bgra);
            var codec = ImageCodecInfo.GetImageEncoders().First(c => c.FormatID == ImageFormat.Jpeg.Guid);
            using (var bitmap = new Bitmap(width, height, PixelFormat.Format32bppRgb))
            {
                var data = bitmap.LockBits(new Rectangle(0, 0, width, height), ImageLockMode.WriteOnly, PixelFormat.Format32bppRgb);
                System.Runtime.InteropServices.Marshal.Copy(bgra, 0, data.Scan0, bgra.Length);
                bitmap.UnlockBits(data);
                foreach (long quality in new[] { best, 70L, 55L, 40L })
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
