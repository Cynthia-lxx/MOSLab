using System.Collections.Generic;
using System.Collections.ObjectModel;
using System.Linq;
using System.Text.Json;
using System.Threading.Tasks;

using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;

using MosLab.Gui.Controls;
using MosLab.Gui.Models;
using MosLab.Gui.Services;

namespace MosLab.Gui.Pages;

public sealed partial class AddrspacePage : Page
{
    private const int RegionLimit = 400;

    private readonly ObservableCollection<ProcessRow> _processes = new();
    private readonly List<RegionRow> _regions = new();
    private readonly Dictionary<TableRow, RegionRow> _regionMap = new();

    private ProcessRow? _current;
    private RegionRow? _selectedRegion;
    private Microsoft.UI.Xaml.DispatcherTimer? _autoTimer;

    public AddrspacePage()
    {
        InitializeComponent();

        RegionTable.SetColumns(new[]
        {
            new TableColumn { Header = "Base", Width = "105", Mono = true },
            new TableColumn { Header = "Size", Width = "62" },
            new TableColumn { Header = "State", Width = "62", Pill = true },
            new TableColumn { Header = "Protect", Width = "92", Pill = true },
            new TableColumn { Header = "Type", Width = "52" },
            new TableColumn { Header = "Mapping", Width = "*", Mono = true },
        }, clickEnabled: true);
        RegionTable.RowClick += RegionRow_Click;

        DisasmTable.SetColumns(new[]
        {
            new TableColumn { Header = "Address", Width = "110", Mono = true },
            new TableColumn { Header = "Bytes", Width = "110", Mono = true },
            new TableColumn { Header = "Mnemonic", Width = "90", Mono = true },
            new TableColumn { Header = "Operands", Width = "*", Mono = true },
        });

        StringsTable.SetColumns(new[]
        {
            new TableColumn { Header = "Offset", Width = "70", Mono = true },
            new TableColumn { Header = "Length", Width = "50", Mono = true },
            new TableColumn { Header = "Encoding", Width = "70", Mono = true },
            new TableColumn { Header = "Content", Width = "*", Mono = true },
        });

        Loaded += async (_, _) => await LoadProcessesAsync();
    }

    private static async Task<JsonDocument> FetchAsync(string path)
    {
        var body = await MosLabApi.Instance.GetStringAsync(path);
        return JsonDocument.Parse(body);
    }

    // ---------------- processes ----------------

    private async void Refresh_Click(object sender, RoutedEventArgs e)
    {
        await LoadProcessesAsync();
    }

    private async Task LoadProcessesAsync()
    {
        Busy.IsActive = true;
        try
        {
            using var doc = await FetchAsync("api/addrspace/processes");
            _processes.Clear();
            var root = doc.RootElement;
            var items = root.TryGetProperty("items", out var it) ? it : root;
            foreach (var p in items.EnumerateArray())
            {
                var pid = p.GetProperty("pid").GetInt32();
                var name = p.GetProperty("name").GetString() ?? "";
                var desc = p.TryGetProperty("desc", out var d) ? d.GetString() ?? "" : "";
                _processes.Add(new ProcessRow
                {
                    Pid = pid,
                    Name = name,
                    Label = $"{pid,6}  {name}" + (string.IsNullOrEmpty(desc) ? "" : $"  —  {desc}"),
                });
            }
            var selectedPid = _current?.Pid;
            ProcessCombo.ItemsSource = _processes;
            if (selectedPid is int wantPid)
            {
                _current = _processes.FirstOrDefault(x => x.Pid == wantPid);
                ProcessCombo.SelectedItem = _current;
            }
        }
        catch (Exception ex)
        {
            ShowEmpty("processes failed: " + ex.Message);
        }
        finally
        {
            Busy.IsActive = false;
        }
    }

    private void ShowEmpty(string message)
    {
        _regions.Clear();
        _regionMap.Clear();
        RegionTable.Rows.Clear();
        SummaryPanel.Children.Clear();
        SummaryPanel.Children.Add(new TextBlock { Text = message, Opacity = 0.7 });
    }

    private async void ProcessCombo_SelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (ProcessCombo.SelectedItem is ProcessRow proc)
        {
            _current = proc;
            await LoadTargetAsync();
        }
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
                ("Memory load", $"{(s.TryGetProperty("memory_load", out var ml) ? ml.GetInt32() : 0)}%"),
                ("Available physical", $"{(s.TryGetProperty("avail_phys", out var ap) ? ap.GetString() ?? "" : "")} / " +
                                $"{(s.TryGetProperty("total_phys", out var tp) ? tp.GetString() ?? "" : "")}"),
            });
            SummaryPanel.Children.Add(sysCard);

            var targetCard = new KvCard(
                s.GetProperty("name").GetString() ?? "",
                s.TryGetProperty("self", out var sf) && sf.GetBoolean() ? "self" : $"PID {s.GetProperty("pid").GetInt32()}");
            var ws = s.TryGetProperty("working_set_mb", out var wse) && wse.ValueKind == JsonValueKind.Number
                ? wse.GetDouble() : (double?)null;
            targetCard.AddRows(new[]
            {
                ("Working set", ws is null ? "—" : $"{ws:0.#} MB"),
                ("Modules", s.TryGetProperty("modules", out var mo) ? mo.GetInt32().ToString() : "0"),
                ("Regions", s.TryGetProperty("regions_total", out var rt) ? rt.GetInt32().ToString() : "0"),
            });
            targetCard.AddTwinRows("By state", DictToRows("by_state"), "By type", DictToRows("by_type"));
            SummaryPanel.Children.Add(targetCard);
        }
        catch (Exception ex)
        {
            SummaryPanel.Children.Clear();
            SummaryPanel.Children.Add(new TextBlock { Text = "summary failed: " + ex.Message, Opacity = 0.7 });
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
            HexText.Text = "regions failed: " + ex.Message;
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
            HexText.Text = "hex failed: " + ex.Message;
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
        DisasmTable.Rows.Clear();
        try
        {
            var bytes = (int)DisasmBytes.Value;
            using var doc = await FetchAsync(
                $"api/addrspace/disasm?pid={_current.Pid}&addr={Uri.EscapeDataString(source)}&max_bytes={bytes}");
            var root = doc.RootElement;
            foreach (var it in root.GetProperty("instructions").EnumerateArray())
            {
                DisasmTable.Rows.Add(new TableRow(
                    $"0x{it.GetProperty("address").GetInt64():X}",
                    it.GetProperty("bytes").GetString() ?? "",
                    it.GetProperty("mnemonic").GetString() ?? "",
                    it.GetProperty("operators").GetString() ?? ""));
            }
        }
        catch (Exception ex)
        {
            HexText.Text = "disasm failed: " + ex.Message;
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
            HexText.Text = "strings failed: " + ex.Message;
        }
        finally
        {
            StringsGo.IsEnabled = true;
        }
    }
}
