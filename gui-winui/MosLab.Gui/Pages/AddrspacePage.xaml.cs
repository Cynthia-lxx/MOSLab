using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using System.Threading.Tasks;

using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;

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

        RegisterInspectorHook();

        Loaded += async (_, _) =>
        {
            // handoff claim: a process sent from another feature preselects the target
            var item = Handoff.Claim("addressspace");
            if (item?.Type == "process" && item.Payload.TryGetProperty("pid", out var pv))
            {
                var pid = pv.GetInt32();
                var name = item.Payload.TryGetProperty("name", out var nv) ? nv.GetString() ?? "" : "";
                _current = new ProcessRow { Pid = pid, Name = name, Label = $"{pid}  {name}" };
                Picker.SetTargetExternal(pid, name);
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
            await LoadSummaryAsync();
            await LoadRegionsAsync();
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

            (string, string)[] DictToRows(string prop)
            {
                if (!s.TryGetProperty(prop, out var d) || d.ValueKind != JsonValueKind.Object)
                {
                    return System.Array.Empty<(string, string)>();
                }
                return d.EnumerateObject()
                    .Select(p => (p.Name,
                        p.Value.ValueKind == JsonValueKind.String ? p.Value.GetString() ?? "" : p.Value.GetRawText()))
                    .ToArray();
            }

            SummaryPanel.Children.Clear();

            var sysCard = new KvCard();
            sysCard.AddRows(new[]
            {
                (I18n.T("as.kv.memload"), $"{(s.TryGetProperty("memory_load", out var ml) ? ml.GetInt32() : 0)}%"),
                (I18n.T("as.kv.freephys"), $"{(s.TryGetProperty("avail_phys", out var ap) ? ap.GetString() ?? "" : "")} / " +
                                $"{(s.TryGetProperty("total_phys", out var tp) ? tp.GetString() ?? "" : "")}"),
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
            var ws = s.TryGetProperty("working_set_mb", out var wse) && wse.ValueKind == JsonValueKind.Number
                ? wse.GetDouble() : (double?)null;
            targetCard.AddRows(new[]
            {
                (I18n.T("as.kv.workingset"), ws is null ? "\u2014" : $"{ws:0.#} MB"),
                (I18n.T("as.kv.modules"), s.TryGetProperty("modules", out var mo) ? mo.GetInt32().ToString() : "0"),
                (I18n.T("as.kv.regions"), s.TryGetProperty("regions_total", out var rt) ? rt.GetInt32().ToString() : "0"),
            });
            targetCard.AddTwinRows(I18n.T("as.kv.bystate"), DictToRows("by_state"),
                I18n.T("as.kv.bytype"), DictToRows("by_type"));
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
                    SizeH = it.GetProperty("size_h").GetString() ?? "",
                    State = it.GetProperty("state").GetString() ?? "",
                    Protect = it.GetProperty("protect").GetString() ?? "",
                    Type = it.GetProperty("type").GetString() ?? "",
                    Module = it.TryGetProperty("module", out var m) ? m.GetString() ?? "" : "",
                    Readable = it.TryGetProperty("readable", out var rd) && rd.GetBoolean(),
                };
                _regions.Add(row);
                var tableRow = new TableRow(row.Base, row.SizeH, row.State, row.Protect, row.Type, row.Module);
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
            HexText.Opacity = 0.7;
            HexText.Text = "(region not readable)";
            return;
        }
        try
        {
            using var doc = await FetchAsync(
                $"api/addrspace/hex?pid={_current.Pid}&addr={Uri.EscapeDataString(region.Base)}&length=128");
            var root = doc.RootElement;
            HexText.Opacity = 1;
            HexText.Text = FormatHexDump(root);
            HexMeta.Text =
                $"{root.GetProperty("addr").GetString()}  ·  {root.GetProperty("len").GetInt32()} bytes  ·  " +
                $"printable {root.GetProperty("printable_ratio").GetDouble()}";
        }
        catch (Exception ex)
        {
            HexText.Text = I18n.T("ui.load.failed") + ": " + Kit.ErrText(ex);
        }
    }

    // Web as-hexline layout: 12-digit offset, 8 bytes per row, hex column
    // (23 chars) then ascii column, non-printables as dots.
    private static string FormatHexDump(JsonElement root)
    {
        var bytes = (root.GetProperty("hex").GetString() ?? "")
            .Split(' ', StringSplitOptions.RemoveEmptyEntries);
        var addr = root.GetProperty("addr").GetString() ?? "0";
        long.TryParse(addr.StartsWith("0x") ? addr[2..] : addr,
            System.Globalization.NumberStyles.HexNumber, null, out var baseAddr);

        var sb = new System.Text.StringBuilder();
        for (var i = 0; i < bytes.Length; i += 8)
        {
            var line = new string[Math.Min(8, bytes.Length - i)];
            Array.Copy(bytes, i, line, 0, line.Length);
            var asc = string.Concat(line.Select(h =>
            {
                var b = byte.Parse(h, System.Globalization.NumberStyles.HexNumber);
                return b >= 32 && b < 127 ? (char)b : '.';
            }));
            sb.AppendLine($"{baseAddr + i:x12}  {string.Join(" ", line),-23}  {asc}");
        }
        return sb.ToString();
    }

    private async void DisasmGo_Click(object sender, RoutedEventArgs e)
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
        DisasmGo.IsEnabled = false;
        DisasmCode.Rows.Clear();
        try
        {
            var bytes = (int)DisasmBytes.Value;
            using var doc = await FetchAsync(
                $"api/addrspace/disasm?pid={_current.Pid}&addr={Uri.EscapeDataString(source)}&max_bytes={bytes}");
            var root = doc.RootElement;
            DisasmCode.SetRows(root.GetProperty("instructions").EnumerateArray()
                .Select(it => new CodeRow(
                    Kit.HexAddr(it.GetProperty("address").GetInt64(), 12),
                    it.GetProperty("bytes").GetString() ?? "",
                    it.GetProperty("mnemonic").GetString() ?? "",
                    it.GetProperty("operators").GetString() ?? "")));
        }
        catch (Exception ex)
        {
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
            using var doc = await FetchAsync(q);
            var root = doc.RootElement;
            foreach (var it in root.GetProperty("items").EnumerateArray())
            {
                StringsTable.Rows.Add(new TableRow(
                    it.GetProperty("off").GetInt32().ToString(),
                    it.GetProperty("len").GetInt32().ToString(),
                    it.GetProperty("enc").GetString() ?? "",
                    it.GetProperty("text").GetString() ?? ""));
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
