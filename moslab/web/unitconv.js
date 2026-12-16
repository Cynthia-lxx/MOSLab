/* Unit-conversion data ported from Windows Calculator
 * (src/Calculator.ViewModels/DataLoaders/UnitConverterDataLoader.cs:496-536,
 * Data category; model per UnitConverter.h:126-141).
 *
 * ConversionData = { ratio, offset, offsetFirst }:
 *   convert(v, u) = u.offsetFirst ? (v + u.offset) * u.ratio : v * u.ratio + u.offset
 * Ratios are relative to the category base unit; the Data category's base is
 * the megabyte and its KB/MB/GB ladder is decimal (1000-based) — the IEC
 * binary ladder (KiB..YiB) is listed separately, faithful to the source.
 */
export const DATA_BASE = "MB";

const cd = (ratio) => ({ ratio, offset: 0, offsetFirst: false });

export const DATA_UNITS = [
  { id: "bit", name: "bit", zh: "位", d: cd(0.000000125) },
  { id: "nibble", name: "nibble", zh: "半字节", d: cd(0.0000005) },
  { id: "B", name: "B", zh: "字节", d: cd(0.000001) },
  { id: "KB", name: "KB", zh: "千字节", d: cd(0.001) },
  { id: "MB", name: "MB", zh: "兆字节", d: cd(1) },
  { id: "GB", name: "GB", zh: "吉字节", d: cd(1000) },
  { id: "TB", name: "TB", zh: "太字节", d: cd(1000000) },
  { id: "PB", name: "PB", zh: "拍字节", d: cd(1000000000) },
  { id: "EB", name: "EB", zh: "艾字节", d: cd(1000000000000) },
  { id: "ZB", name: "ZB", zh: "泽字节", d: cd(1000000000000000) },
  { id: "YB", name: "YB", zh: "尧字节", d: cd(1000000000000000000) },
  { id: "Kib", name: "Kib", zh: "千比特", d: cd(0.000125) },
  { id: "Mib", name: "Mib", zh: "兆比特", d: cd(0.125) },
  { id: "Gib", name: "Gib", zh: "吉比特", d: cd(125) },
  { id: "Tib", name: "Tib", zh: "太比特", d: cd(125000) },
  { id: "Pib", name: "Pib", zh: "拍比特", d: cd(125000000) },
  { id: "Eib", name: "Eib", zh: "艾比特", d: cd(125000000000) },
  { id: "Zib", name: "Zib", zh: "泽比特", d: cd(125000000000000) },
  { id: "Yib", name: "Yib", zh: "尧比特", d: cd(125000000000000000) },
  { id: "KiB", name: "KiB", zh: "二进制千字节", d: cd(0.001024) },
  { id: "MiB", name: "MiB", zh: "二进制兆字节", d: cd(1.048576) },
  { id: "GiB", name: "GiB", zh: "二进制吉字节", d: cd(1073.741824) },
  { id: "TiB", name: "TiB", zh: "二进制太字节", d: cd(1099511.627776) },
  { id: "PiB", name: "PiB", zh: "二进制拍字节", d: cd(1125899906.842624) },
  { id: "EiB", name: "EiB", zh: "二进制艾字节", d: cd(1152921504606.846976) },
  { id: "ZiB", name: "ZiB", zh: "二进制泽字节", d: cd(1180591620717411.303424) },
  { id: "YiB", name: "YiB", zh: "二进制尧字节", d: cd(1208925819614629174.706176) },
  { id: "Kibit", name: "Kibit", zh: "二进制千比特", d: cd(0.000128) },
  { id: "Mibit", name: "Mibit", zh: "二进制兆比特", d: cd(0.131072) },
  { id: "Gibit", name: "Gibit", zh: "二进制吉比特", d: cd(134.217728) },
  { id: "Tibit", name: "Tibit", zh: "二进制太比特", d: cd(137438.953472) },
  { id: "Pibit", name: "Pibit", zh: "二进制拍比特", d: cd(140737488.355328) },
  { id: "Eibit", name: "Eibit", zh: "二进制艾比特", d: cd(144115188075.855872) },
  { id: "Zibit", name: "Zibit", zh: "二进制泽比特", d: cd(147573952589676.412928) },
  { id: "Yibit", name: "Yibit", zh: "二进制尧比特", d: cd(151115727451828646.838272) },
  /* fun reference units (same table) */
  { id: "floppy", name: "floppy", zh: "3.5 软盘", d: cd(1.47456), ref: true },
  { id: "cd", name: "CD", zh: "CD", d: cd(700), ref: true },
  { id: "dvd", name: "DVD", zh: "DVD", d: cd(4700), ref: true },
];

/* ConversionData evaluation (offsetFirst branch kept for parity with the
   model; the Data category has no offset entries) */
export function convertData(value, unit) {
  const u = typeof unit === "string" ? DATA_UNITS.find((x) => x.id === unit) : unit;
  if (!u) return null;
  return u.d.offsetFirst ? (value + u.d.offset) * u.d.ratio : value * u.d.ratio + u.d.offset;
}
