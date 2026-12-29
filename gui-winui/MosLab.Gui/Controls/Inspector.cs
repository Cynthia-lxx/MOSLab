using System.Globalization;
using System.Text;
using System.Text.Json;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Input;
using MosLab.Gui.Helpers;
using MosLab.Gui.Services;

namespace MosLab.Gui.Controls;

/* Inspector popover cards, ported from web/inspector.js: tap a number / address /
 * size / character / timestamp / float / string on a page to pop a small card
 * with an interpretation. Pages call Inspector.Show(anchor, "n:0xA871633") —
 * one install works site-wide on the web; here pages call it explicitly.
 *
 * Spec kinds (web data-inspect attribute):
 *   n:number  a:address  s:byte-size  c:codepoint  t:ISO-timestamp
 *   d:float  r:per-second-rate  temp:celsius  dur:hours  b:string  x:hex-run
 *   p:filesystem-path (async /api/fs/meta stat card)
 * Kinds m (module) and f (image file) need per-process region context and stay
 * behind the AddressLocator hook, mirroring the web registerAddressLocator.
 * Esc/outside click closes; cards are transient. */

public static class Inspector
{
    public const string AsciiNames =
        "NUL SOH STX ETX EOT ENQ ACK BEL BS TAB LF VT FF CR SO SI DLE DC1 DC2 DC3 DC4 NAK SYN ETB CAN EM SUB ESC FS GS RS US";

    private static readonly (long Bytes, string Key)[] SizeAnchors =
    {
        (1, "1 个字符"), (512, "MBR 扇区"), (4096, "1 个内存页"), (65536, "区域分配粒度"),
        (1440 * 1024, "3.5\u2033 软盘"), (700L * 1024 * 1024, "CD-ROM"), (4700L * 1024 * 1024, "DVD-5"),
        (25L * 1024 * 1024 * 1024, "蓝光单层"), (128L * 1024 * 1024 * 1024 * 1024, "64 位用户地址空间"),
    };

    /// <summary>Address locator hook (web registerAddressLocator): pages can
    /// register fn(addr) -> rows appended to a: cards asynchronously
    /// (region/module location for the target process).</summary>
    public static Func<long, Task<IReadOnlyList<(string, string)>>>? AddressLocator { get; set; }

    private static Popup? _popup;

    /// <summary>Parse a data-inspect spec ("kind:value") and show the card near the anchor.</summary>
    public static void Show(FrameworkElement anchor, string spec)
    {
        int sep = spec.IndexOf(':');
        if (sep <= 0) return;
        ShowKind(anchor, spec[..sep], spec[(sep + 1)..]);
    }

    private static void ShowKind(FrameworkElement anchor, string kind, string value)
    {
        try
        {
            var rows = kind switch
            {
                "n" => NumberRows(value),
                "a" => AddressRows(value),
                "s" => SizeRows(value),
                "c" => CharRows(value),
                "t" => TimeRows(value),
                "d" => FloatRows(value),
                "r" => RateRows(value),
                "temp" => new List<(string, string)> { ("°F", (double.Parse(value) * 9 / 5 + 32).ToString("0.0#")), ("K", (double.Parse(value) + 273.15).ToString("0.0#")) },
                "dur" => DurationRows(value),
                "b" => StringRows(value),
                "x" => HexRunRows(value),
                _ => null,
            };
            if (rows is not null)
            {
                Open(anchor, rows);
                return;
            }
            if (kind == "p")
            {
                Open(anchor, new List<(string, string)> { ("path", value) });
                AppendPathStat(value);
                return;
            }
        }
        catch
        {
            // a malformed spec never crashes the page; show nothing
        }
    }

    /* ---- card shell ---- */

    private static void Open(FrameworkElement anchor, List<(string, string)> rows)
    {
        Close();
        var card = new KvCard();
        card.SetTitle("Inspector");
        card.AddRows(rows);

        _popup = new Popup
        {
            Child = new Border
            {
                Child = card,
                MaxWidth = 420,
                CornerRadius = new CornerRadius(8),
                Padding = new Thickness(4),
            },
            IsLightDismissEnabled = true,
        };
        // park near the anchor: to its bottom-right, clamped by the window size
        var xamlRoot = anchor.XamlRoot;
        _popup.XamlRoot = xamlRoot;
        anchor.KeyDown += (_, e) => { if (e.Key == Windows.System.VirtualKey.Escape) Close(); };
        double x = 24, y = 24;
        try
        {
            var tl = anchor.TransformToVisual(null).TransformPoint(new Windows.Foundation.Point(0, 0));
            x = Math.Min(tl.X + 12, Math.Max(8, xamlRoot.Size.Width - 440));
            y = Math.Min(tl.Y + anchor.ActualHeight + 6, Math.Max(8, xamlRoot.Size.Height - 200));
        }
        catch
        {
            // anchor not in the visual tree yet: default corner placement
        }
        _popup.HorizontalOffset = x;
        _popup.VerticalOffset = y;
        _popup.Closed += (_, _) => _popup = null;
        Motion.Enter(card, 140, 4);
        _popup.IsOpen = true;
    }

    public static void Close()
    {
        if (_popup is { IsOpen: true }) _popup.IsOpen = false;
        _popup = null;
    }

    private static async void AppendPathStat(string path)
    {
        try
        {
            var doc = await MosLabApi.Instance.GetJsonWithProgressAsync(
                $"api/fs/meta?path={Uri.EscapeDataString(path)}");
            var root = doc.RootElement;
            var rows = new List<(string, string)> { ("path", path) };
            foreach (var key in new[] { "size", "mode", "created", "modified", "attributes" })
            {
                if (root.TryGetProperty(key, out var v))
                {
                    rows.Add((key, v.ValueKind == JsonValueKind.Number ? v.GetInt64().ToString("N0") : v.ToString()));
                }
            }
            // replace the placeholder card with the stat card
            if (_popup is { IsOpen: true } p && p.Child is Border { Child: KvCard old })
            {
                var card = new KvCard();
                card.SetTitle("fs meta");
                card.AddRows(rows);
                p.Child = new Border { Child = card, MaxWidth = 420, CornerRadius = new CornerRadius(8), Padding = new Thickness(4) };
            }
        }
        catch
        {
            // stat failure keeps the placeholder row
        }
    }

    /* ---- row builders (pure computation, aligned with web/inspector.js) ---- */

    private static List<(string, string)>? NumberRows(string raw)
    {
        var big = ParseBig(raw);
        if (big is null) return null;
        var rows = new List<(string, string)>
        {
            ("dec", big.Value.ToString("N0", CultureInfo.InvariantCulture)),
            ("hex", "0x" + big.Value.ToString("X")),
        };
        var v = big.Value;
        rows.Add(("type", v > uint.MaxValue ? "int64/uint64" : v > ushort.MaxValue ? "int32/uint32" : v > byte.MaxValue ? "int16/uint16" : "int8/uint8"));
        rows.Add(("bits", "0b" + Bits(big.Value)));
        if (v > 946684800 && v < 4102444800)   // plausible unix seconds 2000..2100
        {
            var dt = DateTimeOffset.FromUnixTimeSeconds((long)v);
            rows.Add(("as unix s", dt.LocalDateTime.ToString("yyyy-MM-dd HH:mm:ss")));
        }
        return rows;
    }

    private static List<(string, string)>? AddressRows(string raw)
    {
        var big = ParseBig(raw);
        if (big is null) return null;
        long addr = (long)big.Value;
        var rows = new List<(string, string)>
        {
            ("hex", Kit.HexAddr(addr)),
            ("dec", big.Value.ToString("N0", CultureInfo.InvariantCulture)),
            ("page", $"{addr / 4096} (offset {addr % 4096:#,0})"),
            ("granule", $"{addr / 65536} (offset {addr % 65536:#,0})"),
        };
        if (AddressLocator is not null)
        {
            _ = Task.Run(async () =>
            {
                try
                {
                    var extra = await AddressLocator(addr);
                    // a: cards append locator rows into the live card's tail
                    if (_popup is { IsOpen: true } p && p.Child is Border { Child: KvCard card })
                    {
                        card.AddRows(extra.Select(r => (r.Item1, r.Item2)));
                    }
                }
                catch
                {
                    // locator failure doesn't affect the main card
                }
            });
        }
        return rows;
    }

    private static List<(string, string)>? SizeRows(string raw)
    {
        if (!long.TryParse(raw, out long v)) return null;
        var rows = new List<(string, string)>
        {
            ("exact", $"{v:N0} B"),
            ("KiB", Kit.FmtBytes(v)),
            ("pages", $"{v / 4096:N0} × 4 KiB"),
        };
        foreach (var (bytes, key) in SizeAnchors)
        {
            if (v >= bytes) rows.Add(("≥ " + Services.I18n.Tz(key), $"{bytes:N0} B (×{v / (double)bytes:0.0##})"));
        }
        double log = Math.Floor(Math.Log2(Math.Max(1, v)));
        rows.Add(("powers of 2", $"2^{log} = {(long)Math.Pow(2, log):N0}"));
        return rows;
    }

    private static List<(string, string)>? CharRows(string raw)
    {
        if (!int.TryParse(raw, out int cp) || cp < 0 || cp > 0x10FFFF) return null;
        var ch = char.ConvertFromUtf32(cp);
        var rows = new List<(string, string)>
        {
            ("char", ch),
            ("codepoint", $"U+{cp:X4} ({cp:N0})"),
            ("category", char.GetUnicodeCategory(ch, 0).ToString()),
            ("utf8", string.Join(" ", Encoding.UTF8.GetBytes(ch).Select(b => b.ToString("X2")))),
            ("utf16", string.Join(" ", Encoding.Unicode.GetBytes(ch).Select(b => b.ToString("X2")))),
        };
        if (cp < AsciiNames.Split(' ').Length)
        {
            rows.Add(("ascii", AsciiNames.Split(' ')[cp]));
        }
        var esc = cp switch
        {
            0 => "\\0", 8 => "\\b", 9 => "\\t", 10 => "\\n", 13 => "\\r", 27 => "\\e",
            _ => "",
        };
        if (esc.Length > 0) rows.Add(("escape", esc));
        return rows;
    }

    private static List<(string, string)>? TimeRows(string raw)
    {
        if (!DateTimeOffset.TryParse(raw, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var dt)) return null;
        var now = DateTimeOffset.Now;
        var age = now - dt;
        return new List<(string, string)>
        {
            ("local", dt.LocalDateTime.ToString("yyyy-MM-dd HH:mm:ss.fff")),
            ("unix s", dt.ToUnixTimeSeconds().ToString("N0")),
            ("unix ms", dt.ToUnixTimeMilliseconds().ToString("N0")),
            ("filetime", dt.ToFileTime().ToString("N0")),
            ("age", age.TotalSeconds >= 1 ? $"{age.TotalSeconds:0.#} s" : $"{age.TotalMilliseconds:0} ms"),
        };
    }

    private static List<(string, string)>? FloatRows(string raw)
    {
        if (!double.TryParse(raw, NumberStyles.Float, CultureInfo.InvariantCulture, out var v)) return null;
        var d = BitConverter.DoubleToUInt64Bits(v);
        var f = BitConverter.SingleToUInt32Bits((float)v);
        return new List<(string, string)>
        {
            ("dec", v.ToString("R", CultureInfo.InvariantCulture)),
            ("sci", v.ToString("E6", CultureInfo.InvariantCulture)),
            ("binary64", $"0x{d:X16} (sign {d >> 63}, exp {(d >> 52) & 0x7FF}, mant {(d & ((1UL << 52) - 1))})"),
            ("binary32", $"0x{f:X8} (sign {f >> 31}, exp {(f >> 23) & 0xFF}, mant {f & 0x7FFFFF})"),
        };
    }

    private static List<(string, string)>? RateRows(string raw)
    {
        if (!double.TryParse(raw, NumberStyles.Float, CultureInfo.InvariantCulture, out var v)) return null;
        return new List<(string, string)>
        {
            ("per second", $"{v:0.###}"),
            ("per minute", $"{v * 60:N0}"),
            ("mean latency", v > 0 ? $"{1.0 / v * 1000:0.###} ms" : "—"),
        };
    }

    private static List<(string, string)>? DurationRows(string raw)
    {
        if (!double.TryParse(raw, NumberStyles.Float, CultureInfo.InvariantCulture, out var hours)) return null;
        return new List<(string, string)>
        {
            ("hours", $"{hours:0.###}"),
            ("minutes", $"{hours * 60:N0}"),
            ("days", $"{hours / 24:0.##}"),
            ("years", $"{hours / 8760:0.##}"),
        };
    }

    private static List<(string, string)>? StringRows(string raw)
    {
        if (raw.Length == 0) return null;
        var rows = new List<(string, string)>
        {
            ("codepoints", raw.Length.ToString("N0")),
            ("utf8", $"{Encoding.UTF8.GetByteCount(raw):N0} B"),
            ("utf16", $"{Encoding.Unicode.GetByteCount(raw):N0} B"),
            ("hex", string.Join(" ", Encoding.UTF8.GetBytes(raw).Take(24).Select(b => b.ToString("X2"))) + (raw.Length > 24 ? " …" : "")),
        };
        return rows;
    }

    private static List<(string, string)>? HexRunRows(string raw)
    {
        if (raw.Length % 2 != 0 || !raw.All(Uri.IsHexDigit)) return null;
        var bytes = new byte[raw.Length / 2];
        for (int i = 0; i < bytes.Length; i++)
        {
            bytes[i] = Convert.ToByte(raw.Substring(i * 2, 2), 16);
        }
        var grouped = string.Join(" ", bytes.Select(b => b.ToString("X2")));
        var ascii = new string(bytes.Select(b => b is >= 0x20 and < 0x7F ? (char)b : '.').ToArray());
        string utf8;
        try { utf8 = Encoding.UTF8.GetString(bytes); }
        catch { utf8 = "—"; }
        return new List<(string, string)>
        {
            ("bytes", $"{bytes.Length:N0}"),
            ("grouped", grouped),
            ("ascii", ascii),
            ("utf8", utf8.Length > 0 && utf8.All(c => !char.IsControl(c)) ? utf8 : "—"),
            ("dec", string.Join(" ", bytes)),
        };
    }

    private static string Bits(ulong v)
    {
        var sb = new StringBuilder(64);
        bool started = false;
        for (int i = 63; i >= 0; i--)
        {
            bool bit = (v >> i & 1) != 0;
            if (bit) started = true;
            if (started || i == 0) sb.Append(bit ? '1' : '0');
        }
        return sb.ToString();
    }

    private static ulong? ParseBig(string raw)
    {
        var t = raw.Replace("(", "").Replace(")", "").Replace(" ", "").Replace(",", "");
        if (t.StartsWith("0x", StringComparison.OrdinalIgnoreCase) && t.Length > 2 && t[2..].All(Uri.IsHexDigit))
        {
            return ulong.Parse(t[2..], NumberStyles.HexNumber, CultureInfo.InvariantCulture);
        }
        if (t.Length > 0 && t.All(char.IsDigit))
        {
            return ulong.Parse(t, CultureInfo.InvariantCulture);
        }
        return null;
    }
}
