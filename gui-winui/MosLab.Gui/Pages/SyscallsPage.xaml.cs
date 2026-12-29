using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using System.Threading.Tasks;

using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Media;

using MosLab.Gui.Controls;
using MosLab.Gui.Helpers;
using MosLab.Gui.Models;
using MosLab.Gui.Services;

namespace MosLab.Gui.Pages;

public sealed partial class SyscallsPage : Page
{
    private const int PageSize = 400;

    private static readonly (string Key, string Label)[] ChipOrder =
    {
        ("", "cat.all"), ("nt", "Nt*"), ("zw", "Zw*"), ("win32k", "NtUser/Gdi"),
        ("rtl", "Rtl*"), ("ldr", "Ldr*"), ("other", "cat.other"),
    };

    private static readonly MappingRow[] Mapping =
    {
        new() { Unix = "fork()", Win32 = "—", Native = "NtCreateUserProcess" },
        new() { Unix = "waitpid()", Win32 = "WaitForSingleObject / GetExitCodeProcess", Native = "NtWaitForSingleObject" },
        new() { Unix = "execve()", Win32 = "CreateProcess", Native = "NtCreateUserProcess" },
        new() { Unix = "exit(status)", Win32 = "ExitProcess", Native = "NtTerminateProcess" },
        new() { Unix = "open(file, how, ...)", Win32 = "CreateFile", Native = "NtCreateFile" },
        new() { Unix = "close(fd)", Win32 = "CloseHandle", Native = "NtClose" },
        new() { Unix = "read(fd, buffer, nbytes)", Win32 = "ReadFile", Native = "NtReadFile" },
        new() { Unix = "write(fd, buffer, nbytes)", Win32 = "WriteFile", Native = "NtWriteFile" },
        new() { Unix = "lseek(fd, offset, whence)", Win32 = "SetFilePointer", Native = "NtQueryInformationFile / NtSetInformationFile" },
        new() { Unix = "stat(name, &buf)", Win32 = "GetFileAttributesEx", Native = "NtQueryInformationFile" },
        new() { Unix = "mkdir(name, mode)", Win32 = "CreateDirectory", Native = "NtCreateFile" },
        new() { Unix = "rmdir(name)", Win32 = "RemoveDirectory", Native = "NtDeleteFile" },
        new() { Unix = "link(name1, name2)", Win32 = "CreateHardLink", Native = "NtSetInformationFile(FileLinkInformation)" },
        new() { Unix = "unlink(name)", Win32 = "DeleteFile", Native = "NtDeleteFile" },
        new() { Unix = "mount(special, name, flag)", Win32 = "—", Native = "NtFsControlFile" },
        new() { Unix = "umount(special)", Win32 = "—", Native = "—" },
        new() { Unix = "chdir(dirname)", Win32 = "SetCurrentDirectory", Native = "NtSetInformationFile(FileDirectoryInformation)" },
        new() { Unix = "chmod(name, mode)", Win32 = "SetFileAttributes", Native = "NtSetInformationFile" },
        new() { Unix = "kill(pid, signal)", Win32 = "TerminateProcess", Native = "NtTerminateProcess" },
        new() { Unix = "time(&seconds)", Win32 = "GetSystemTime", Native = "NtQuerySystemTime" },
    };

    private readonly Dictionary<string, NumberBox> _argBoxes = new();
    private StackPanel? _resultHost;

    private List<CatalogItem> _catalog = new();
    private CatalogItem? _selected;
    private Button? _selectedCatalogButton;

    private string? _search;
    private string _category = "";
    private Microsoft.UI.Xaml.DispatcherTimer? _searchTimer;

    public SyscallsPage()
    {
        InitializeComponent();

        // no address context here: a: cards show pure conversions (the locator
        // belongs to whichever AddrspacePage instance is alive)
        Inspector.AddressLocator = null;

        ExportTable.SetColumns(new[]
        {
            new TableColumn { Header = I18n.T("sys.col.symbol"), Width = "3*", Mono = true },
            new TableColumn { Header = I18n.T("sys.col.category"), Width = "110" },
            new TableColumn { Header = I18n.T("sys.col.ordinal"), Width = "80" },
            new TableColumn { Header = I18n.T("sys.col.rva"), Width = "110", Mono = true },
            new TableColumn { Header = I18n.T("sys.col.forwarder"), Width = "3*", Mono = true },
        }, clickEnabled: true);
        ExportTable.RowClick += ExportRow_Click;

        MappingTable.SetColumns(new[]
        {
            new TableColumn { Header = I18n.T("sys.kv.unix"), Width = "*", Mono = true },
            new TableColumn { Header = I18n.T("sys.col.win32"), Width = "*", Mono = true },
            new TableColumn { Header = I18n.T("sys.col.native"), Width = "*", Mono = true },
        });
        foreach (var r in Mapping)
        {
            MappingTable.Rows.Add(new TableRow(r.Unix, r.Win32, r.Native));
        }

        Chips.SelectionChanged += async (_, key) =>
        {
            _category = key;
            await LoadExportsAsync();
        };
        SearchBox.TextChanged += SearchBox_TextChanged;
        SearchBox.PlaceholderText = I18n.T("sys.filter.ph");
        // tab titles via the PageTabs attached property, read at Loaded adoption
        PageTabs.SetTitle(InvokeView, I18n.T("sys.tab.invoke"));
        PageTabs.SetTitle(ExportsView, I18n.T("sys.tab.exports"));
        PageTabs.SetTitle(MappingView, I18n.T("sys.tab.mapping"));

        Loaded += async (_, _) => await Task.WhenAll(LoadCatalogAsync(), LoadExportsAsync());
    }

    private static async Task<JsonDocument> FetchAsync(string path)
    {
        var body = await MosLabApi.Instance.GetStringAsync(path);
        return JsonDocument.Parse(body);
    }

    /// <summary>Loading sentinel (B/S parity): a visible bar for every await.</summary>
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

    // ---------------- invoke console ----------------

    private async Task LoadCatalogAsync()
    {
        try
        {
            using var doc = await WithLoaderAsync(I18n.T("ui.loading"),
                () => FetchAsync("api/syscalls/catalog"));
            _catalog = doc.RootElement.GetProperty("items").EnumerateArray()
                .Select(i => new CatalogItem
                {
                    Name = i.GetProperty("name").GetString() ?? "",
                    Layer = i.GetProperty("layer").GetString() ?? "",
                    Category = i.GetProperty("category").GetString() ?? "",
                    InfoClass = i.TryGetProperty("info_class", out var ic) ? ic.GetString() ?? "" : "",
                    Desc = i.TryGetProperty("desc", out var d) ? d.GetString() ?? "" : "",
                    Equiv = i.TryGetProperty("equiv", out var e) ? e.GetString() ?? "" : "",
                    Unix = i.TryGetProperty("unix", out var u) ? u.GetString() ?? "" : "",
                    Risk = i.TryGetProperty("risk", out var r) ? r.GetString() ?? "" : "",
                    Args = i.TryGetProperty("args", out var a)
                        ? a.EnumerateArray().Select(x => new InvokeArg
                        {
                            Key = x.GetProperty("key").GetString() ?? "",
                            Label = x.GetProperty("label").GetString() ?? "",
                            Default = x.TryGetProperty("default", out var dv) ? dv.GetInt32() : 0,
                            Min = x.TryGetProperty("min", out var mv) ? mv.GetInt32() : 0,
                            Max = x.TryGetProperty("max", out var mv2) ? mv2.GetInt32() : 0,
                        }).ToArray()
                        : System.Array.Empty<InvokeArg>(),
                }).ToList();

            var groups = _catalog.GroupBy(c => c.Category).ToList();
            CatalogList.Children.Clear();
            foreach (var g in groups)
            {
                CatalogList.Children.Add(new TextBlock
                {
                    Text = I18n.T("cat." + g.Key) == "cat." + g.Key ? g.Key : I18n.T("cat." + g.Key),
                    FontWeight = Microsoft.UI.Text.FontWeights.SemiBold,
                    Opacity = 0.7,
                    Margin = new Thickness(4, 4, 0, 2),
                });
                foreach (var item in g)
                {
                    var btn = new Button
                    {
                        Content = BuildCatalogItemContent(item),
                        HorizontalAlignment = HorizontalAlignment.Stretch,
                        HorizontalContentAlignment = HorizontalAlignment.Left,
                        Padding = new Thickness(8, 5, 8, 5),
                        CornerRadius = new CornerRadius(6),
                        Tag = item.Name,
                    };
                    btn.Click += CatalogItem_Click;
                    CatalogList.Children.Add(btn);
                }
            }

            if (_catalog.Count > 0)
            {
                SelectCatalogItem(_catalog[0], null);
            }
        }
        catch (Exception ex)
        {
            CatalogList.Children.Add(new TextBlock { Text = I18n.T("ui.load.failed") + ": " + ex.Message });
        }
    }

    private static StackPanel BuildCatalogItemContent(CatalogItem item)
    {
        var panel = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        panel.Children.Add(new Border
        {
            Padding = new Thickness(5, 1, 5, 1),
            CornerRadius = new CornerRadius(4),
            Child = new TextBlock
            {
                Text = item.Layer == "nt" ? "NT" : "W32",
                FontSize = 10,
                FontWeight = Microsoft.UI.Text.FontWeights.Bold,
                Foreground = new SolidColorBrush(Microsoft.UI.Colors.White),
            },
            Background = item.Layer == "nt"
                ? (Brush)Application.Current.Resources["AccentFillColorDefaultBrush"]
                : (Brush)Application.Current.Resources["ControlFillColorSecondaryBrush"],
            VerticalAlignment = VerticalAlignment.Center,
        });
        panel.Children.Add(new TextBlock
        {
            Text = item.Name,
            FontFamily = new FontFamily("Cascadia Code, Consolas"),
            MaxWidth = 190,
            TextTrimming = TextTrimming.CharacterEllipsis,
            VerticalAlignment = VerticalAlignment.Center,
        });
        return panel;
    }

    private void CatalogItem_Click(object sender, RoutedEventArgs e)
    {
        if (sender is Button btn && btn.Tag is string name)
        {
            var item = _catalog.FirstOrDefault(c => c.Name == name);
            SelectCatalogItem(item, btn);
        }
    }

    private void SelectCatalogItem(CatalogItem? item, Button? btn)
    {
        _selected = item;
        if (_selectedCatalogButton is not null)
        {
            _selectedCatalogButton.FontWeight = Microsoft.UI.Text.FontWeights.Normal;
        }
        _selectedCatalogButton = btn;
        if (btn is not null)
        {
            btn.FontWeight = Microsoft.UI.Text.FontWeights.Bold;
        }
        RenderDetail();
    }

    private static Border Badge(string text, bool accent)
    {
        return new Border
        {
            Padding = new Thickness(7, 2, 7, 2),
            CornerRadius = new CornerRadius(4),
            Background = accent
                ? (Brush)Application.Current.Resources["AccentFillColorDefaultBrush"]
                : (Brush)Application.Current.Resources["ControlFillColorSecondaryBrush"],
            VerticalAlignment = VerticalAlignment.Center,
            Child = new TextBlock
            {
                Text = text,
                FontSize = 11,
                Foreground = accent
                    ? new SolidColorBrush(Microsoft.UI.Colors.White)
                    : (Brush)Application.Current.Resources["TextFillColorPrimaryBrush"],
            },
        };
    }

    private static FrameworkElement KvRow(string key, string value)
    {
        var grid = new Grid { ColumnSpacing = 12 };
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(90) });
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        grid.Children.Add(new TextBlock
        {
            Text = key,
            Opacity = 0.6,
            VerticalAlignment = VerticalAlignment.Top,
        });
        var valueBlock = new TextBlock
        {
            Text = value,
            FontFamily = new FontFamily("Cascadia Code, Consolas"),
            TextWrapping = TextWrapping.Wrap,
            IsTextSelectionEnabled = true,
        };
        Grid.SetColumn(valueBlock, 1);
        grid.Children.Add(valueBlock);
        return grid;
    }

    private void RenderDetail()
    {
        InvokeDetail.Children.Clear();
        _argBoxes.Clear();
        if (_selected is null)
        {
            InvokeDetail.Children.Add(new TextBlock { Text = I18n.T("sys.pick.call"), Opacity = 0.6 });
            return;
        }
        var c = _selected;

        var head = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10 };
        head.Children.Add(new TextBlock
        {
            Text = c.Name,
            FontSize = 18,
            FontWeight = Microsoft.UI.Text.FontWeights.SemiBold,
            FontFamily = new FontFamily("Cascadia Code, Consolas"),
            VerticalAlignment = VerticalAlignment.Center,
        });
        head.Children.Add(Badge(
            c.Layer == "nt" ? I18n.T("sys.layer.native") : I18n.T("sys.layer.win32"),
            accent: false));
        head.Children.Add(Badge(
            c.Risk == "effect" ? I18n.T("sys.risk.effect") : I18n.T("sys.risk.readonly"),
            accent: c.Risk == "effect"));
        InvokeDetail.Children.Add(head);

        InvokeDetail.Children.Add(new TextBlock
        {
            Text = I18n.Tz(c.Desc),
            TextWrapping = TextWrapping.Wrap,
            Opacity = 0.85,
        });

        if (!string.IsNullOrEmpty(c.InfoClass) && c.InfoClass != "-")
        {
            InvokeDetail.Children.Add(KvRow(I18n.T("sys.kv.infoclass"), c.InfoClass));
        }
        InvokeDetail.Children.Add(KvRow(I18n.T("sys.kv.equiv"), c.Equiv));
        InvokeDetail.Children.Add(KvRow(I18n.T("sys.kv.unix"), c.Unix));

        if (c.Args.Length > 0)
        {
            var argsPanel = new StackPanel { Spacing = 8 };
            foreach (var a in c.Args)
            {
                var row = new Grid { ColumnSpacing = 12 };
                row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(220) });
                row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(140) });
                row.Children.Add(new TextBlock { Text = I18n.Tz(a.Label), VerticalAlignment = VerticalAlignment.Center });
                var box = new NumberBox
                {
                    Value = a.Default,
                    Minimum = a.Min,
                    Maximum = a.Max,
                    SpinButtonPlacementMode = NumberBoxSpinButtonPlacementMode.Compact,
                };
                Grid.SetColumn(box, 1);
                row.Children.Add(box);
                _argBoxes[a.Key] = box;
                argsPanel.Children.Add(row);
            }
            InvokeDetail.Children.Add(argsPanel);
        }

        var actions = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10 };
        var runBtn = new Button { Content = I18n.T("ui.invoke") };
        runBtn.Click += Run_Click;
        actions.Children.Add(runBtn);
        actions.Children.Add(new TextBlock
        {
            Text = "",
            VerticalAlignment = VerticalAlignment.Center,
            Opacity = 0.7,
            FontFamily = new FontFamily("Cascadia Code, Consolas"),
            FontSize = 12,
        });
        InvokeDetail.Children.Add(actions);

        InvokeDetail.Children.Add(new TextBlock
        {
            Text = I18n.T("sys.result.empty"),
            Opacity = 0.6,
            FontFamily = new FontFamily("Cascadia Code, Consolas"),
            FontSize = 12,
        });

        // invoke results land here, one tappable line per value
        _resultHost = new StackPanel { Spacing = 2 };
        InvokeDetail.Children.Add(_resultHost);
    }

    private async void Run_Click(object sender, RoutedEventArgs e)
    {
        if (_selected is null)
        {
            return;
        }
        var args = new Dictionary<string, int>();
        foreach (var (key, box) in _argBoxes)
        {
            args[key] = (int)box.Value;
        }

        var resultHost = _resultHost;
        try
        {
            var body = await MosLabApi.Instance.PostJsonAsync(
                "api/syscalls/invoke",
                JsonSerializer.Serialize(new { name = _selected.Name, args }));
            using var doc = JsonDocument.Parse(body);
            var root = doc.RootElement;

            if (resultHost is not null)
            {
                resultHost.Children.Clear();
                var entries = root.GetProperty("result").EnumerateObject().ToList();
                var simple = entries.Count > 0 && entries.All(p =>
                    p.Value.ValueKind is JsonValueKind.String
                        or JsonValueKind.Number
                        or JsonValueKind.True
                        or JsonValueKind.False
                        or JsonValueKind.Null);
                if (simple)
                {
                    foreach (var p in entries)
                    {
                        var v = p.Value.ValueKind switch
                        {
                            JsonValueKind.String => p.Value.GetString() ?? "",
                            JsonValueKind.Null => "null",
                            _ => p.Value.GetRawText(),
                        };
                        // every result value is tappable data: numbers → n:, hex → a:
                        string? spec = v.Length > 0 && v.All(char.IsDigit) ? "n:" + v
                            : v.StartsWith("0x") && v.Length > 2 && v[2..].All(Uri.IsHexDigit) ? "a:" + v
                            : null;
                        var line = new TextBlock
                        {
                            Text = $"{p.Name,-30} {v}",
                            FontFamily = new FontFamily("Cascadia Code, Consolas"),
                            FontSize = 12,
                        };
                        if (spec is not null)
                        {
                            DataLink.Inspect(line, spec);
                        }
                        resultHost.Children.Add(line);
                    }
                }
                else
                {
                    resultHost.Children.Add(new TextBlock
                    {
                        Text = root.GetProperty("result").GetRawText(),
                        FontFamily = new FontFamily("Cascadia Code, Consolas"),
                        FontSize = 12,
                        TextWrapping = TextWrapping.Wrap,
                        IsTextSelectionEnabled = true,
                    });
                }
            }
        }
        catch (Exception ex)
        {
            if (resultHost is not null)
            {
                resultHost.Children.Clear();
                resultHost.Children.Add(new TextBlock
                {
                    Text = I18n.T("sys.invoke.failed") + ": " + ex.Message,
                    FontFamily = new FontFamily("Cascadia Code, Consolas"),
                    FontSize = 12,
                });
            }
        }
    }

    // ---------------- export census ----------------

    private async Task LoadExportsAsync()
    {
        ExportTable.Rows.Clear();
        var q = $"api/syscalls/exports?offset=0&limit={PageSize}" +
                (string.IsNullOrWhiteSpace(_search) ? "" : $"&search={Uri.EscapeDataString(_search!)}") +
                (string.IsNullOrEmpty(_category) ? "" : $"&category={Uri.EscapeDataString(_category)}");
        try
        {
            using var doc = await WithLoaderAsync(I18n.T("ui.loading"), () => FetchAsync(q));
            var root = doc.RootElement;
            foreach (var it in root.GetProperty("items").EnumerateArray())
            {
                var category = it.GetProperty("category").GetString() ?? "";
                var ordinal = it.GetProperty("ordinal").GetInt32();
                var rva = it.GetProperty("rva").GetString() ?? "";
                ExportTable.Rows.Add(new TableRow(
                    it.GetProperty("name").GetString() ?? "",
                    ChipOrder.Where(c => c.Key == category).Select(c => c.Label)
                        .Select(I18n.T).FirstOrDefault() ?? I18n.T("cat.other"),
                    ordinal.ToString(),
                    rva,
                    it.TryGetProperty("forwarder", out var f) && f.ValueKind == JsonValueKind.String
                        ? f.GetString() ?? "" : "")
                {
                    // ordinals and RVAs are tappable data (n: / a: cards)
                    Specs = new string?[] { null, null, "n:" + ordinal, rva.Length > 0 ? "a:" + rva : null, null },
                });
            }

            var total = root.GetProperty("total_exports").GetInt32();
            var matched = root.GetProperty("matched").GetInt32();
            Chips.SetChips(
                ChipOrder.Select(c => (c.Key, I18n.T(c.Label),
                    c.Key == "" ? total : root.GetProperty("counts").EnumerateObject()
                        .Where(p => p.Name == c.Key).Select(p => p.Value.GetInt32()).FirstOrDefault()))
                    .ToList(),
                selectedKey: _category);
            CensusMeta.Text = I18n.T("sys.census", new Dictionary<string, string>
            {
                ["total"] = Kit.FmtInt(total),
                ["matched"] = Kit.FmtInt(matched),
                ["shown"] = Kit.FmtInt(ExportTable.Rows.Count),
            });
        }
        catch (Exception ex)
        {
            CensusMeta.Text = I18n.T("ui.load.failed") + ": " + ex.Message;
        }
    }

    private void ExportRow_Click(object sender, ItemClickEventArgs e)
    {
        if (e.ClickedItem is TableRow row && row.Cells.Length > 0)
        {
            var dp = new Windows.ApplicationModel.DataTransfer.DataPackage();
            dp.SetText(row.Cells[0]);
            Windows.ApplicationModel.DataTransfer.Clipboard.SetContent(dp);
        }
    }

    private void SearchBox_TextChanged(object sender, TextChangedEventArgs e)
    {
        _searchTimer?.Stop();
        _searchTimer = new Microsoft.UI.Xaml.DispatcherTimer
        {
            Interval = TimeSpan.FromMilliseconds(200),
        };
        _searchTimer.Tick += async (_, _) =>
        {
            _searchTimer?.Stop();
            _search = string.IsNullOrWhiteSpace(SearchBox.Text) ? null : SearchBox.Text.Trim();
            await LoadExportsAsync();
        };
        _searchTimer.Start();
    }
}
