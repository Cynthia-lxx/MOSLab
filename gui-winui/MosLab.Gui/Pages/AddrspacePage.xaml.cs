using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using System.Threading.Tasks;

using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;

using MosLab.Gui.Controls;
using MosLab.Gui.Helpers;
using MosLab.Gui.Models;
using MosLab.Gui.Services;

namespace MosLab.Gui.Pages;

public sealed partial class AddrspacePage : Page
{
    private const int RegionLimit = 400;

    private readonly List<RegionRow> _regions = new();
    private readonly Dictionary<TableRow, RegionRow> _regionMap = new();

    private ProcessRow? _current;
    private RegionRow? _selectedRegion;
    private Microsoft.UI.Xaml.DispatcherTimer? _autoTimer;

    public AddrspacePage()
    {
        InitializeComponent();

        PageTitle.Text = I18n.T("as.title");
        RefreshBtn.Content = I18n.T("ui.refresh");
        AutoRefresh.Content = I18n.T("ui.auto.refresh");
        ToolTipService.SetToolTip(RefreshBtn, I18n.T("ui.refresh.tip"));
        ToolTipService.SetToolTip(AutoRefresh, I18n.T("ui.auto.tip"));
        RegionEmpty.Text = I18n.T("as.empty.regions");
        HexText.Text = I18n.T("as.hex.hint");
        DisasmBytesLabel.Text = I18n.T("as.sampling");
        StringsMinLenLabel.Text = I18n.T("as.minlen");
        DisasmGo.Content = I18n.T("ui.disassemble");
        StringsGo.Content = I18n.T("ui.scan");
        MarksEmpty.Text = I18n.T("as.marks.empty");
        // pane titles via the PageTabs attached property, read at Loaded adoption
        PageTabs.SetTitle(HexPane, I18n.T("as.tab.preview"));
        PageTabs.SetTitle(DisasmPane, I18n.T("as.tab.disasm"));
        PageTabs.SetTitle(StringsPane, I18n.T("as.tab.strings"));
        PageTabs.SetTitle(MarksPane, I18n.T("as.tab.marks"));

        RegionTable.SetColumns(new[]
        {
            new TableColumn { Header = I18n.T("as.col.base"), Width = "105", Mono = true },
            new TableColumn { Header = I18n.T("as.col.size"), Width = "62" },
            new TableColumn { Header = I18n.T("as.col.state"), Width = "62", Pill = true },
            new TableColumn { Header = I18n.T("as.col.protect"), Width = "92", Pill = true },
            new TableColumn { Header = I18n.T("as.col.type"), Width = "52" },
            new TableColumn { Header = I18n.T("as.col.mapping"), Width = "*", Mono = true },
        }, clickEnabled: true);
        RegionTable.RowClick += RegionRow_Click;

        StringsTable.SetColumns(new[]
        {
            new TableColumn { Header = I18n.T("as.col.offset"), Width = "70", Mono = true },
            new TableColumn { Header = I18n.T("as.col.length"), Width = "50", Mono = true },
            new TableColumn { Header = I18n.T("as.col.encoding"), Width = "70", Mono = true },
            new TableColumn { Header = I18n.T("as.col.content"), Width = "*", Mono = true },
        });

        Picker.Picked += async (pid, name) =>
        {
            _current = new ProcessRow { Pid = pid, Name = name, Label = $"{pid}  {name}" };
            await LoadTargetAsync();
        };
        Picker.Mount();

        // ui-code-jump: clicking a disasm row re-disassembles from that address
        DisasmCode.Jump += async addr => await RunDisasmAsync(addr);

        RegisterInspectorHook();

        Loaded += async (_, _) =>
        {
            // handoff claim: a process or module sent from another feature preselects
            // the owning target (same consumption as web addressspace.js claim)
            var item = Handoff.Claim("addressspace");
            int? pid = null;
            var name = "";
            if (item?.Type == "process" && item.Payload.TryGetProperty("pid", out var pv))
            {
                pid = pv.GetInt32();
                name = item.Payload.TryGetProperty("name", out var nv) ? nv.GetString() ?? "" : "";
            }
            else if (item?.Type == "module" && item.Payload.TryGetProperty("pid", out var mp))
            {
                pid = mp.GetInt32();
                name = item.Payload.TryGetProperty("name", out var mn) ? mn.GetString() ?? "" : "";
            }
            if (pid is not null)
            {
                _current = new ProcessRow { Pid = pid.Value, Name = name, Label = $"{pid}  {name}" };
                Picker.SetTargetExternal(pid.Value, name);
            }
            await LoadTargetAsync();
        };
    }

    /// <summary>Inspector a: hook — locate the address in the loaded region list
    /// (region bounds + owning module), mirroring the web registerAddressLocator.</summary>
    private void RegisterInspectorHook()
    {
        Inspector.AddressLocator = addr =>
        {
            var rows = new List<(string, string)>();
            foreach (var r in _regions)
            {
                if (!TryParseHex(r.Base, out var lo)) continue;
                if (!TryParseHex(r.SizeH, out var size)) continue;
                if (addr >= lo && addr < lo + size)
                {
                    rows.Add(("region", r.State + " " + r.Protect + " " + r.Type));
                    if (r.Module.Length > 0) rows.Add(("module", r.Module));
                    break;
                }
            }
            return Task.FromResult<IReadOnlyList<(string, string)>>(rows);
        };
    }

    private static bool TryParseHex(string s, out long v)
    {
        v = 0;
        if (string.IsNullOrEmpty(s)) return false;
        var body = s.StartsWith("0x") || s.StartsWith("0X") ? s[2..] : s;
        return long.TryParse(body, System.Globalization.NumberStyles.HexNumber,
            System.Globalization.CultureInfo.InvariantCulture, out v);
    }

    private static async Task<JsonDocument> FetchAsync(string path)
    {
        var body = await MosLabApi.Instance.GetStringAsync(path);
        return JsonDocument.Parse(body);
    }

    /// <summary>Loading sentinel (B/S parity): a visible indeterminate bar while an
    /// await is in flight; finish() fills, fades and removes itself.</summary>
    private async Task<T> WithLoaderAsync<T>(string label, Func<Task<T>> work)
    {
        var bar = new LoadBar(label);
        LoadHost.Children.Add(bar);
        bar.Indeterminate();
        try
        {
            return await work();
        }
        finally
        {
            bar.Finish();
        }
    }

    // ---------------- processes ----------------

    private async void Refresh_Click(object sender, RoutedEventArgs e)
    {
        await LoadTargetAsync();
    }

    private void ShowEmpty(string message)
    {
        _regions.Clear();
        _regionMap.Clear();
        RegionTable.Rows.Clear();
        SummaryPanel.Children.Clear();
        SummaryPanel.Children.Add(new TextBlock { Text = message, Opacity = 0.7 });
    }

    // ---------------- auto refresh ----------------

    private void AutoRefresh_Changed(object sender, RoutedEventArgs e)
    {
        if (AutoRefresh.IsChecked == true)
        {
            _autoTimer = new Microsoft.UI.Xaml.DispatcherTimer { Interval = TimeSpan.FromSeconds(3) };
            _autoTimer.Tick += async (_, _) =>
            {
                _autoTimer?.Stop();
                try
                {
                    await LoadSummaryAsync();
                    await LoadRegionsAsync();
                }
                finally
                {
                    _autoTimer?.Start();
                }
            };
            _autoTimer.Start();
        }
        else
        {
            _autoTimer?.Stop();
            _autoTimer = null;
        }
    }

    // ---------------- summary + regions ----------------

    private async Task LoadTargetAsync()
    {
        if (_current is null)
        {
            return;
        }
        Busy.IsActive = true;
        try
        {
            await WithLoaderAsync(I18n.T("ui.loading"), async () =>
            {
                await LoadSummaryAsync();
                await LoadRegionsAsync();
                return true;
            });
        }
        finally
        {
            Busy.IsActive = false;
        }
    }

    private async Task LoadSummaryAsync()
    {
        if (_current is null)
        {
            return;
        }
        try
        {
            using var doc = await FetchAsync($"api/addrspace/summary?pid={_current.Pid}");
            var s = doc.RootElement;

            (string, string, string?)[] DictToRows(string prop, string rawProp)
            {
                var raw = s.TryGetProperty(rawProp, out var rd) && rd.ValueKind == JsonValueKind.Object
                    ? rd : default;
                if (!s.TryGetProperty(prop, out var d) || d.ValueKind != JsonValueKind.Object)
                {
                    return System.Array.Empty<(string, string, string?)>();
                }
                return d.EnumerateObject()
                    .Select(p =>
                    {
                        string? spec = null;
                        if (raw.ValueKind == JsonValueKind.Object
                            && raw.TryGetProperty(p.Name, out var rv)
                            && rv.ValueKind == JsonValueKind.Number)
                        {
                            spec = "s:" + rv.GetInt64();
                        }
                        return (p.Name,
                            p.Value.ValueKind == JsonValueKind.String ? p.Value.GetString() ?? "" : p.Value.GetRawText(),
                            spec);
                    })
                    .ToArray();
            }

            SummaryPanel.Children.Clear();

            var sysCard = new KvCard();
            var mlRaw = s.TryGetProperty("memory_load", out var ml) ? ml.GetInt32() : 0;
            var availRaw = s.TryGetProperty("avail_phys_raw", out var ar) && ar.ValueKind == JsonValueKind.Number
                ? ar.GetInt64() : 0;
            sysCard.AddRows(new (string, string, string?)[]
            {
                (I18n.T("as.kv.memload"), $"{mlRaw}%", "n:" + mlRaw),
                (I18n.T("as.kv.freephys"),
                    $"{(s.TryGetProperty("avail_phys", out var ap) ? ap.GetString() ?? "" : "")} / " +
                    $"{(s.TryGetProperty("total_phys", out var tp) ? tp.GetString() ?? "" : "")}",
                    availRaw > 0 ? "s:" + availRaw : null),
            });
            SummaryPanel.Children.Add(sysCard);

            var targetCard = new KvCard(
                s.GetProperty("name").GetString() ?? "",
                s.TryGetProperty("self", out var sf) && sf.GetBoolean()
                    ? I18n.T("as.badge.self")
                    : I18n.T("as.badge.pid", new Dictionary<string, string>
                    {
                        ["pid"] = s.GetProperty("pid").GetInt32().ToString(),
                    }));
            targetCard.AddTitleExtra(DataLink.SendButton("process",
                new { pid = _current.Pid, name = _current.Name }));
            var ws = s.TryGetProperty("working_set_mb", out var wse) && wse.ValueKind == JsonValueKind.Number
                ? wse.GetDouble() : (double?)null;
            var modulesRaw = s.TryGetProperty("modules", out var mo) ? mo.GetInt32() : 0;
            var regionsRaw = s.TryGetProperty("regions_total", out var rt) ? rt.GetInt32() : 0;
            targetCard.AddRows(new (string, string, string?)[]
            {
                (I18n.T("as.kv.workingset"),
                    ws is null ? "\u2014" : $"{ws:0.#} MB",
                    ws is null ? null : "s:" + (long)(ws * 1048576)),
                (I18n.T("as.kv.modules"), modulesRaw.ToString(), "n:" + modulesRaw),
                (I18n.T("as.kv.regions"), regionsRaw.ToString(), "n:" + regionsRaw),
            });
            targetCard.AddTwinRows(I18n.T("as.kv.bystate"), DictToRows("by_state", "by_state_raw"),
                I18n.T("as.kv.bytype"), DictToRows("by_type", "by_type_raw"));
            SummaryPanel.Children.Add(targetCard);
        }
        catch (Exception ex)
        {
            SummaryPanel.Children.Clear();
            SummaryPanel.Children.Add(new TextBlock
            {
                Text = I18n.T("ui.load.failed") + ": " + Kit.ErrText(ex),
                Opacity = 0.7,
            });
        }
    }

    private async Task LoadRegionsAsync()
    {
        if (_current is null)
        {
            return;
        }
        try
        {
            using var doc = await FetchAsync(
                $"api/addrspace/regions?pid={_current.Pid}&limit={RegionLimit}&offset=0&commit_only=false");
            _regions.Clear();
            _regionMap.Clear();
            RegionTable.Rows.Clear();
            var root = doc.RootElement;
            var rows = root.TryGetProperty("items", out var r) ? r : root;
            foreach (var it in rows.EnumerateArray())
            {
                var row = new RegionRow
                {
                    Base = it.GetProperty("base").GetString() ?? "",
                    SizeBytes = it.TryGetProperty("size", out var sz) && sz.ValueKind == JsonValueKind.Number
                        ? sz.GetInt64() : 0,
                    BaseNum = it.TryGetProperty("_base", out var bn) && bn.ValueKind == JsonValueKind.Number
                        ? bn.GetInt64() : 0,
                    SizeH = it.GetProperty("size_h").GetString() ?? "",
                    State = it.GetProperty("state").GetString() ?? "",
                    Protect = it.GetProperty("protect").GetString() ?? "",
                    Type = it.GetProperty("type").GetString() ?? "",
                    Module = it.TryGetProperty("module", out var m) ? m.GetString() ?? "" : "",
                    Readable = it.TryGetProperty("readable", out var rd) && rd.GetBoolean(),
                };
                _regions.Add(row);
                // every data cell is tappable (base → a:, size → s:); rows carry a
                // right-tap handoff object (module rows send the module, others the vaddr)
                var tableRow = new TableRow(row.Base, row.SizeH, row.State, row.Protect, row.Type, row.Module)
                {
                    Specs = new string?[]
                    {
                        "a:" + row.Base,
                        row.SizeBytes > 0 ? "s:" + row.SizeBytes : null,
                        null, null, null, null,
                    },
                    Handoff = new Handoff.Item(
                        row.Module.Length > 0 ? "module" : "vaddr",
                        row.Module.Length > 0
                            ? JsonSerializer.SerializeToElement(new
                            {
                                pid = _current.Pid,
                                name = ModuleBase(row.Module),
                                path = row.Module,
                            })
                            : JsonSerializer.SerializeToElement(new { addr = row.Base }),
                        0),
                };
                _regionMap[tableRow] = row;
                RegionTable.Rows.Add(tableRow);
            }
            RegionEmpty.Visibility = RegionTable.Rows.Count == 0 ? Visibility.Visible : Visibility.Collapsed;
        }
        catch (Exception ex)
        {
            _regions.Clear();
            _regionMap.Clear();
            RegionTable.Rows.Clear();
            RegionEmpty.Visibility = Visibility.Visible;
            HexText.Text = I18n.T("ui.load.failed") + ": " + Kit.ErrText(ex);
        }
    }

    // ---------------- inspector panes ----------------

    private async void RegionRow_Click(object sender, ItemClickEventArgs e)
    {
        if (e.ClickedItem is not TableRow row || _current is null)
        {
            return;
        }
        if (!_regionMap.TryGetValue(row, out var region))
        {
            return;
        }
        _selectedRegion = region;
        if (!region.Readable)
        {
            HexText.Visibility = Visibility.Visible;
            HexLines.Children.Clear();
            HexText.Opacity = 0.7;
            HexText.Text = "(region not readable)";
            return;
        }
        try
        {
            using var doc = await FetchAsync(
                $"api/addrspace/hex?pid={_current.Pid}&addr={Uri.EscapeDataString(region.Base)}&length=128");
            var root = doc.RootElement;
            RenderHexLines(root);
            var addr = root.GetProperty("addr").GetString() ?? region.Base;
            HexMetaAddr.Text = addr;
            DataLink.Inspect(HexMetaAddr, "a:" + addr);
            HexMetaInfo.Text = $"{root.GetProperty("len").GetInt32()} bytes · printable {root.GetProperty("printable_ratio").GetDouble()}";
        }
        catch (Exception ex)
        {
            HexText.Visibility = Visibility.Visible;
            HexLines.Children.Clear();
            HexText.Text = I18n.T("ui.load.failed") + ": " + Kit.ErrText(ex);
        }
    }

    /// <summary>Clickable hex dump (web as-hexline parity): per line the offset is an
    /// a: card, the hex run an x: card, and each ascii character a c: card.</summary>
    private void RenderHexLines(JsonElement root)
    {
        HexText.Visibility = Visibility.Collapsed;
        HexLines.Visibility = Visibility.Visible;
        HexLines.Children.Clear();

        var bytes = (root.GetProperty("hex").GetString() ?? "")
            .Split(' ', StringSplitOptions.RemoveEmptyEntries);
        var addrText = root.GetProperty("addr").GetString() ?? "0x0";
        TryParseHex(addrText, out var baseAddr);

        for (var i = 0; i < bytes.Length; i += 8)
        {
            var count = Math.Min(8, bytes.Length - i);
            var line = new string[count];
            Array.Copy(bytes, i, line, 0, count);
            var lineAddr = baseAddr + i;

            var grid = new Grid { ColumnSpacing = 10 };
            grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(96) });
            grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

            var off = new TextBlock
            {
                Text = $"{lineAddr:x12}",
                FontFamily = new FontFamily("Cascadia Code, Consolas"),
                FontSize = 12,
                VerticalAlignment = VerticalAlignment.Center,
            };
            DataLink.Inspect(off, "a:0x" + lineAddr.ToString("x12"));
            grid.Children.Add(off);

            var hx = new TextBlock
            {
                Text = string.Join(" ", line),
                FontFamily = new FontFamily("Cascadia Code, Consolas"),
                FontSize = 12,
            };
            DataLink.Inspect(hx, "x:" + string.Concat(line));
            grid.Children.Add(hx);
            Grid.SetColumn(hx, 1);

            var asc = new StackPanel { Orientation = Orientation.Horizontal };
            foreach (var h in line)
            {
                var b = byte.Parse(h, System.Globalization.NumberStyles.HexNumber);
                var ch = b >= 32 && b < 127 ? (char)b : '\u00b7';
                var c = new TextBlock
                {
                    Text = ch.ToString(),
                    FontFamily = new FontFamily("Cascadia Code, Consolas"),
                    FontSize = 12,
                    MinWidth = 9,
                };
                DataLink.Inspect(c, "c:" + b);
                asc.Children.Add(c);
            }
            grid.Children.Add(asc);
            Grid.SetColumn(asc, 2);
            HexLines.Children.Add(grid);
        }
    }

    /// <summary>Image base name of a module path (web modBase).</summary>
    private static string ModuleBase(string path)
    {
        var idx = path.Replace('/', '\\').LastIndexOf('\\');
        return idx >= 0 ? path[(idx + 1)..] : path;
    }

    private async void DisasmGo_Click(object sender, RoutedEventArgs e)
    {
        var source = _selectedRegion?.Base ?? _regions.FirstOrDefault(r => r.Readable)?.Base;
        if (source is not null)
        {
            await RunDisasmAsync(source);
        }
    }

    private async Task RunDisasmAsync(string source)
    {
        if (_current is null)
        {
            return;
        }
        DisasmGo.IsEnabled = false;
        DisasmCode.Rows.Clear();
        try
        {
            var bytes = (int)DisasmBytes.Value;
            var rows = await WithLoaderAsync(I18n.T("ui.loading"), async () =>
            {
                using var doc = await FetchAsync(
                    $"api/addrspace/disasm?pid={_current.Pid}&addr={Uri.EscapeDataString(source)}&max_bytes={bytes}");
                return doc.RootElement.GetProperty("instructions").EnumerateArray()
                    .Select(it => new CodeRow(
                        Kit.HexAddr(it.GetProperty("address").GetInt64(), 12),
                        it.GetProperty("bytes").GetString() ?? "",
                        it.GetProperty("mnemonic").GetString() ?? "",
                        it.GetProperty("operators").GetString() ?? ""))
                    .ToList();
            });
            DisasmCode.SetRows(rows);
        }
        catch (Exception ex)
        {
            HexText.Visibility = Visibility.Visible;
            HexText.Text = I18n.T("ui.load.failed") + ": " + Kit.ErrText(ex);
        }
        finally
        {
            DisasmGo.IsEnabled = true;
        }
    }

    private async void StringsGo_Click(object sender, RoutedEventArgs e)
    {
        if (_current is null)
        {
            return;
        }
        var source = _selectedRegion?.Base ?? _regions.FirstOrDefault(r => r.Readable)?.Base;
        if (source is null)
        {
            return;
        }
        StringsGo.IsEnabled = false;
        StringsTable.Rows.Clear();
        try
        {
            var minLen = (int)StringsMinLen.Value;
            var q = $"api/addrspace/strings?pid={_current.Pid}&addr={Uri.EscapeDataString(source)}&min_length={minLen}" +
                    $"&ascii={(EncAscii.IsChecked == true).ToString().ToLowerInvariant()}" +
                    $"&utf8={(EncUtf8.IsChecked == true).ToString().ToLowerInvariant()}" +
                    $"&utf16le={(EncUtf16Le.IsChecked == true).ToString().ToLowerInvariant()}" +
                    "&utf16be=false";
            TryParseHex(source, out var sourceNum);
            var items = await WithLoaderAsync(I18n.T("ui.loading"), async () =>
            {
                using var doc = await FetchAsync(q);
                return doc.RootElement.GetProperty("items").EnumerateArray()
                    .Select(it => new
                    {
                        Off = it.GetProperty("off").GetInt32(),
                        Len = it.GetProperty("len").GetInt32(),
                        Enc = it.GetProperty("enc").GetString() ?? "",
                        Text = it.GetProperty("text").GetString() ?? "",
                    })
                    .ToList();
            });
            foreach (var it in items)
            {
                var text = it.Text;
                StringsTable.Rows.Add(new TableRow(
                    it.Off.ToString(),
                    it.Len.ToString(),
                    it.Enc,
                    text)
                {
                    // offsets resolve against the sampled address; contents are b: cards
                    Specs = new string?[]
                    {
                        sourceNum > 0 ? "a:0x" + ((sourceNum + it.Off) & 0xFFFFFFFFFFFF).ToString("x12") : null,
                        null,
                        null,
                        text.Length > 0 ? "b:" + text : null,
                    },
                });
            }
        }
        catch (Exception ex)
        {
            HexText.Text = I18n.T("ui.load.failed") + ": " + Kit.ErrText(ex);
        }
        finally
        {
            StringsGo.IsEnabled = true;
        }
    }
}
