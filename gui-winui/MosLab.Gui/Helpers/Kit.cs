using System.Globalization;
using MosLab.Gui.Services;
using System.Text;
using System.Text.RegularExpressions;

namespace MosLab.Gui.Helpers;

/* kit — centralized formatting/filter helpers shared by every page.
 * Port of moslab/web/kit.js (behavior-preserving): one implementation per
 * helper family; pages import instead of redeclaring their own copy. */

public static class Kit
{
    /* ---- text ---- */

    /// <summary>MoslabError object -> display text. With a kind map, error codes
    /// resolve to their page wording; unknown codes and plain messages fall through.</summary>
    public static string ErrText(Exception e, IReadOnlyDictionary<string, string>? kindText = null)
    {
        var raw = e.Message;
        string? code = null;
        if (e is MoslabError me)
        {
            raw = me.Message;
            code = me.Code;
        }
        if (kindText is not null && code is not null && kindText.TryGetValue(code, out var kind))
        {
            return I18n.T(kind);
        }
        return raw;
    }

    /// <summary>Thousands-separated integer.</summary>
    public static string FmtInt(long n) => n.ToString("N0", CultureInfo.InvariantCulture);

    /// <summary>Bytes -> MiB with one decimal (raw number, no unit; pages add their own).</summary>
    public static string FmtMiB(double bytes) => (bytes / 1048576).ToString("0.0", CultureInfo.InvariantCulture);

    /// <summary>ISO timestamp -> short local form, seconds precision, dash when absent.</summary>
    public static string ShortTime(string? iso)
        => string.IsNullOrEmpty(iso) ? "\u2014" : Regex.Replace(iso.Replace("T", " "), @"\.\d+$", "");

    /// <summary>ISO timestamp -> inspect payload prefix (t:...), empty when absent.</summary>
    public static string TInspect(string? iso) => string.IsNullOrEmpty(iso) ? "" : $"t:{iso}";

    /* ---- numbers ---- */

    private static readonly string[] KiBLadder = { "B", "KiB", "MiB", "GiB", "TiB" };
    private static readonly string[] KBLadder = { "B", "KB", "MB", "GB", "TB" };

    /// <summary>Byte size, one decimal below 100 and rounded above. Options:
    /// na rendering for falsy input (default "0 B"; pass the dash for the
    /// drive style), units "KiB" (binary, default) or "KB" (decimal labels),
    /// max ladder cap index (1=B .. 4=TiB).</summary>
    public static string FmtBytes(double? n, string na = "0 B", string units = "KiB", int max = 4)
    {
        if (n is null || n == 0) return na;
        var ladder = units == "KB" ? KBLadder : KiBLadder;
        double v = n.Value;
        int u = 0;
        while (v >= 1024 && u < Math.Min(max, ladder.Length - 1)) { v /= 1024; u++; }
        return $"{(v >= 100 ? Math.Round(v).ToString("0", CultureInfo.InvariantCulture) : v.ToString("0.0", CultureInfo.InvariantCulture))} {ladder[u]}";
    }

    /// <summary>Byte size with the dash-for-absent rendering (drive/IO pages).</summary>
    public static string FmtBytesNA(double? n, string units = "KiB", int max = 4)
        => FmtBytes(n, "\u2014", units, max);

    /* ---- hex ---- */

    /// <summary>Address form, 0x-prefixed, uppercase, zero-padded to w digits (default 14).</summary>
    public static string HexAddr(long n, int w = 14)
        => "0x" + n.ToString("X", CultureInfo.InvariantCulture).PadLeft(w, '0');

    /// <summary>Short hex field, no prefix, uppercase, zero-padded (FAT entry rendering).</summary>
    public static string HexPad(long n, int w) => n.ToString("X", CultureInfo.InvariantCulture).PadLeft(w, '0');

    /* ---- randomness ---- */

    /// <summary>mulberry32 PRNG: deterministic per seed, shared by the simulation pages.</summary>
    public static Func<double> Mulberry32(int a)
    {
        uint s = unchecked((uint)a);
        return () =>
        {
            s += 0x6D2B79F5;
            uint t = s;
            t = unchecked((t ^ (t >> 15)) * (t | 1));
            t ^= unchecked(t * ((t ^ (t >> 7)) * (t | 61)));
            return (t ^ (t >> 14)) / 4294967296.0;
        };
    }

    /* ---- misc ---- */

    /// <summary>File name from a path with either separator.</summary>
    public static string ModBase(string? path)
        => string.IsNullOrEmpty(path) ? "" : path.Split('/', '\\').Last();
}

/// <summary>Structured backend error carrying the MoslabError code, for kind-map resolution.</summary>
public sealed class MoslabError : Exception
{
    public string Code { get; }
    public MoslabError(string code, string message) : base(message) => Code = code;
}

public static class TextFilter
{
    /// <summary>Shared predicate for the search/filter boxes: a term that compiles
    /// as a regular expression filters by it (case-insensitive); anything that does
    /// not compile falls back to a plain substring match. Null for an empty term.</summary>
    public static Func<string, bool>? MakeMatcher(string? term)
    {
        var q = (term ?? "").Trim();
        if (q.Length == 0) return null;
        try
        {
            var re = new Regex(q, RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
            return s => re.IsMatch(s ?? "");
        }
        catch (ArgumentException)
        {
            var lower = q.ToLowerInvariant();
            return s => (s ?? "").ToLowerInvariant().Contains(lower);
        }
    }
}
