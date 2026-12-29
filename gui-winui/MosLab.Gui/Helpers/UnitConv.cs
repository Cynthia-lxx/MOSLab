namespace MosLab.Gui.Helpers;

/* Unit-conversion data ported from Windows Calculator
 * (same source table as moslab/web/unitconv.js, Data category; the KB/MB/GB
 * ladder is decimal (1000-based), the IEC binary ladder (KiB..YiB) separate).
 *
 * ConversionData = (ratio, offset, offsetFirst):
 *   convert(v, u) = u.offsetFirst ? (v + u.offset) * u.ratio : v * u.ratio + u.offset
 * Ratios are relative to the category base unit (megabyte). */

public static class UnitConv
{
    public const string DataBase = "MB";

    public sealed record DataUnit(string Id, string Name, string Zh, double Ratio, bool Ref = false);

    public static readonly DataUnit[] DataUnits =
    {
        new("bit", "bit", "\u4f4d", 0.000000125),
        new("nibble", "nibble", "\u534a\u5b57\u8282", 0.0000005),
        new("B", "B", "\u5b57\u8282", 0.000001),
        new("KB", "KB", "\u5343\u5b57\u8282", 0.001),
        new("MB", "MB", "\u5146\u5b57\u8282", 1),
        new("GB", "GB", "\u5409\u5b57\u8282", 1000),
        new("TB", "TB", "\u592a\u5b57\u8282", 1000000),
        new("PB", "PB", "\u62cd\u5b57\u8282", 1000000000),
        new("EB", "EB", "\u827e\u5b57\u8282", 1000000000000),
        new("ZB", "ZB", "\u6cfd\u5b57\u8282", 1000000000000000),
        new("YB", "YB", "\u5c27\u5b57\u8282", 1e18),
        new("Kib", "Kib", "\u5343\u6bd4\u7279", 0.000125),
        new("Mib", "Mib", "\u5146\u6bd4\u7279", 0.125),
        new("Gib", "Gib", "\u5409\u6bd4\u7279", 125),
        new("Tib", "Tib", "\u592a\u6bd4\u7279", 125000),
        new("Pib", "Pib", "\u62cd\u6bd4\u7279", 125000000),
        new("Eib", "Eib", "\u827e\u6bd4\u7279", 125000000000),
        new("Zib", "Zib", "\u6cfd\u6bd4\u7279", 125000000000000),
        new("Yib", "Yib", "\u5c27\u6bd4\u7279", 1.25e17),
        new("KiB", "KiB", "\u4e8c\u8fdb\u5236\u5343\u5b57\u8282", 0.001024),
        new("MiB", "MiB", "\u4e8c\u8fdb\u5236\u5146\u5b57\u8282", 1.048576),
        new("GiB", "GiB", "\u4e8c\u8fdb\u5236\u5409\u5b57\u8282", 1073.741824),
        new("TiB", "TiB", "\u4e8c\u8fdb\u5236\u592a\u5b57\u8282", 1099511.627776),
        new("PiB", "PiB", "\u4e8c\u8fdb\u5236\u62cd\u5b57\u8282", 1125899906.842624),
        new("EiB", "EiB", "\u4e8c\u8fdb\u5236\u827e\u5b57\u8282", 1152921504606.846976),
        new("ZiB", "ZiB", "\u4e8c\u8fdb\u5236\u6cfd\u5b57\u8282", 1.1805916207174113e15),
        new("YiB", "YiB", "\u4e8c\u8fdb\u5236\u5c27\u5b57\u8282", 1.2089258196146292e18),
        new("Kibit", "Kibit", "\u4e8c\u8fdb\u5236\u5343\u6bd4\u7279", 0.000128),
        new("Mibit", "Mibit", "\u4e8c\u8fdb\u5236\u5146\u6bd4\u7279", 0.131072),
        new("Gibit", "Gibit", "\u4e8c\u8fdb\u5236\u5409\u6bd4\u7279", 134.217728),
        new("Tibit", "Tibit", "\u4e8c\u8fdb\u5236\u592a\u6bd4\u7279", 137438.953472),
        new("Pibit", "Pibit", "\u4e8c\u8fdb\u5236\u62cd\u6bd4\u7279", 140737488.355328),
        new("Eibit", "Eibit", "\u4e8c\u8fdb\u5236\u827e\u6bd4\u7279", 144115188075.855872),
        new("Zibit", "Zibit", "\u4e8c\u8fdb\u5236\u6cfd\u6bd4\u7279", 1.4757395258967641e14),
        new("Yibit", "Yibit", "\u4e8c\u8fdb\u5236\u5c27\u6bd4\u7279", 1.5111572745182865e17),
        /* fun reference units (same table) */
        new("floppy", "floppy", "3.5 \u8f6f\u76d8", 1.47456, Ref: true),
        new("cd", "CD", "CD", 700, Ref: true),
        new("dvd", "DVD", "DVD", 4700, Ref: true),
    };

    private static readonly System.Collections.Generic.Dictionary<string, DataUnit> ById =
        DataUnits.ToDictionary(u => u.Id);

    /// <summary>Convert a value expressed in `from` units to megabytes (category base).</summary>
    public static double? ToBase(double value, string from)
        => ById.TryGetValue(from, out var u) ? value * u.Ratio : null;

    /// <summary>Convert a base (megabyte) value into `to` units.</summary>
    public static double? FromBase(double value, string to)
        => ById.TryGetValue(to, out var u) ? value / u.Ratio : null;

    /// <summary>Direct unit-to-unit conversion through the base unit.</summary>
    public static double? Convert(double value, string from, string to)
    {
        var b = ToBase(value, from);
        return b is null ? null : FromBase(b.Value, to);
    }
}
