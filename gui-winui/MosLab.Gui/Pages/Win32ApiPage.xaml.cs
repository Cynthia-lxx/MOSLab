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

public sealed partial class Win32ApiPage : Page
{
    private List<WinApiItem> _apis = new();
    private WinApiItem? _selected;
    private string _module = "";
    private readonly Dictionary<string, NumberBox> _argBoxes = new();
    private StackPanel? _resultHost;

    public Win32ApiPage()
    {
        InitializeComponent();

        Inspector.AddressLocator = null;

        ApiTable.SetColumns(new[]
        {
            new TableColumn { Header = I18n.T("win.col.api"), Width = "2*", Mono = true },
            new TableColumn { Header = I18n.T("win.col.module"), Width = "90", Mono = true },
            new TableColumn { Header = I18n.T("win.col.ret"), Width = "60", Mono = true },
            new TableColumn { Header = I18n.T("win.col.side"), Width = "70" },
        }, clickEnabled: true);
        ApiTable.RowClick += ApiRow_Click;

        AsmGo.Content = I18n.T("ui.assemble");
        PageTabs.SetTitle(CatalogView, I18n.T("win.tab.catalog"));
        PageTabs.SetTitle(AsmView, I18n.T("win.tab.asm"));

        Chips.SelectionChanged += async (_, key) =>
        {
            _module = key;
            await LoadCatalogAsync();
        };

        Loaded += async (_, _) => await LoadCatalogAsync();
    }

    private static async Task<JsonDocument> FetchAsync(string path)
    {
        var body = await MosLabApi.Instance.GetStringAsync(path);
        return JsonDocument.Parse(body);
    }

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

    private async Task LoadCatalogAsync()
    {
        try
        {
            using var doc = await WithLoaderAsync(I18n.T("ui.loading"),
                () => FetchAsync("api/winapi/catalog"));
            _apis = doc.RootElement.GetProperty("apis").EnumerateArray()
                .Select(i => new WinApiItem
                {
                    Name = i.GetProperty("name").GetString() ?? "",
                    Module = i.GetProperty("module").GetString() ?? "",
                    Desc = i.TryGetProperty("desc", out var d) ? d.GetString() ?? "" : "",
                    Side = i.TryGetProperty("side", out var s) ? s.GetString() ?? "" : "",
                    Ret = i.TryGetProperty("ret", out var r) ? r.GetString() ?? "" : "",
                    Note = i.TryGetProperty("note", out var n) ? n.GetString() ?? "" : "",
                    Params = i.TryGetProperty("params", out var ps) && ps.ValueKind == JsonValueKind.Array
                        ? ps.EnumerateArray().Select(p => new WinApiParam
                        {
                            Name = p.GetProperty("name").GetString() ?? "",
                            Type = p.TryGetProperty("type", out var t) ? t.GetString() ?? "" : "",
                            Desc = p.TryGetProperty("desc", out var pd) ? pd.GetString() ?? "" : "",
                            Default = p.TryGetProperty("default", out var dv) && dv.ValueKind == JsonValueKind.Number
                                ? dv.GetDouble() : 0,
                        }).ToArray()
                        : System.Array.Empty<WinApiParam>(),
                })
                .ToList();

            var apis = _apis;
            var chips = new List<(string Key, string Label, int Count)>
            {
                ("", I18n.T("cat.all"), apis.Count),
            };
            chips.AddRange(apis.GroupBy(a => a.Module).OrderBy(g => g.Key)
                .Select(g => (g.Key, g.Key, g.Count())));
            Chips.SetChips(chips, selectedKey: _module);

            ApiTable.Rows.Clear();
            foreach (var a in apis.Where(a => _module.Length == 0 || a.Module == _module))
            {
                ApiTable.Rows.Add(new TableRow(
                    a.Name, a.Module, a.Ret,
                    I18n.T(a.Side == "safe" ? "sys.risk.readonly" : "sys.risk.effect")));
            }

            if (_selected is not null)
            {
                RenderDetail();
            }
            else if (apis.Count > 0)
            {
                SelectApi(apis[0]);
            }
        }
        catch (Exception ex)
        {
            ApiDetail.Children.Add(new TextBlock
            {
                Text = I18n.T("ui.load.failed") + ": " + Kit.ErrText(ex),
                Opacity = 0.7,
            });
        }
    }

    private void ApiRow_Click(object sender, ItemClickEventArgs e)
    {
        if (e.ClickedItem is TableRow row && row.Cells.Length > 0)
        {
            var item = _apis.FirstOrDefault(a => a.Name == row.Cells[0]);
            if (item is not null)
            {
                SelectApi(item);
            }
        }
    }

    private void SelectApi(WinApiItem item)
    {
        _selected = item;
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

    private void RenderDetail()
    {
        ApiDetail.Children.Clear();
        _argBoxes.Clear();
        _resultHost = null;
        if (_selected is null)
        {
            ApiDetail.Children.Add(new TextBlock { Text = I18n.T("sys.pick.call"), Opacity = 0.6 });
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
        head.Children.Add(Badge(c.Module, accent: false));
        head.Children.Add(Badge(
            I18n.T(c.Side == "safe" ? "sys.risk.readonly" : "sys.risk.effect"),
            accent: c.Side != "safe"));
        ApiDetail.Children.Add(head);

        ApiDetail.Children.Add(new TextBlock
        {
            Text = I18n.Tz(c.Desc),
            TextWrapping = TextWrapping.Wrap,
            Opacity = 0.85,
        });
        if (c.Note.Length > 0)
        {
            ApiDetail.Children.Add(new TextBlock
            {
                Text = I18n.Tz(c.Note),
                TextWrapping = TextWrapping.Wrap,
                Opacity = 0.6,
                FontSize = 12,
            });
        }
        if (c.Ret.Length > 0)
        {
            ApiDetail.Children.Add(KvRow(I18n.T("win.col.ret"), c.Ret));
        }

        if (c.Params.Length > 0)
        {
            ApiDetail.Children.Add(new TextBlock
            {
                Text = I18n.T("win.kv.params"),
                FontWeight = Microsoft.UI.Text.FontWeights.SemiBold,
                Opacity = 0.8,
            });
            var argsPanel = new StackPanel { Spacing = 8 };
            foreach (var p in c.Params)
            {
                var row = new Grid { ColumnSpacing = 12 };
                row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(200) });
                row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(130) });
                var label = new StackPanel { VerticalAlignment = VerticalAlignment.Center };
                label.Children.Add(new TextBlock { Text = p.Name });
                label.Children.Add(new TextBlock
                {
                    Text = p.Type,
                    FontSize = 11,
                    Opacity = 0.6,
                    FontFamily = new FontFamily("Cascadia Code, Consolas"),
                });
                row.Children.Add(label);
                var box = new NumberBox
                {
                    Value = p.Default,
                    SpinButtonPlacementMode = NumberBoxSpinButtonPlacementMode.Compact,
                };
                Grid.SetColumn(box, 1);
                row.Children.Add(box);
                if (p.Desc.Length > 0)
                {
                    ToolTipService.SetToolTip(label, I18n.Tz(p.Desc));
                }
                _argBoxes[p.Name] = box;
                argsPanel.Children.Add(row);
            }
            ApiDetail.Children.Add(argsPanel);
        }

        var actions = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10 };
        if (c.Side == "safe")
        {
            var runBtn = new Button { Content = I18n.T("ui.invoke") };
            runBtn.Click += Run_Click;
            actions.Children.Add(runBtn);
        }
        else
        {
            // side-effect APIs get the arm-confirm two-step (misfire protection)
            var confirm = new ConfirmButton
            {
                Content = I18n.T("ui.invoke"),
                ConfirmText = I18n.T("ui.confirm"),
                Mode = ConfirmButton.ConfirmMode.Arm,
            };
            confirm.Confirmed += () => Run_Click(confirm, new RoutedEventArgs());
            actions.Children.Add(confirm);
        }
        ApiDetail.Children.Add(actions);

        ApiDetail.Children.Add(new TextBlock
        {
            Text = I18n.T("sys.result.empty"),
            Opacity = 0.6,
            FontFamily = new FontFamily("Cascadia Code, Consolas"),
            FontSize = 12,
        });
        _resultHost = new StackPanel { Spacing = 2 };
        ApiDetail.Children.Add(_resultHost);
    }

    private static FrameworkElement KvRow(string key, string value)
    {
        var grid = new Grid { ColumnSpacing = 12 };
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(90) });
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        grid.Children.Add(new TextBlock { Text = key, Opacity = 0.6, VerticalAlignment = VerticalAlignment.Top });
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
        if (resultHost is null)
        {
            return;
        }
        resultHost.Children.Clear();
        try
        {
            var body = await WithLoaderAsync(I18n.T("ui.loading"), async () =>
            {
                var json = JsonSerializer.Serialize(new { api = _selected.Name, args });
                return await MosLabApi.Instance.PostJsonAsync("api/winapi/run", json);
            });
            using var doc = JsonDocument.Parse(body);
            var steps = doc.RootElement.GetProperty("steps").EnumerateArray().ToList();
            foreach (var step in steps)
            {
                var ret = step.GetProperty("ret");
                var value = ret.TryGetProperty("value", out var rv) ? rv.GetRawText() : "null";
                var hex = ret.TryGetProperty("hex", out var hx) ? hx.GetString() ?? "" : "";

                var line = new TextBlock
                {
                    Text = $"{step.GetProperty("api").GetString(),-28} ret {value}  {hex}",
                    FontFamily = new FontFamily("Cascadia Code, Consolas"),
                    FontSize = 12,
                };
                // return values are tappable data: numeric → n:, hex form → a:
                if (value.Length > 0 && value.All(char.IsDigit))
                {
                    DataLink.Inspect(line, "n:" + value);
                }
                else if (hex.StartsWith("0x") && hex.Length > 2 && hex[2..].All(Uri.IsHexDigit))
                {
                    DataLink.Inspect(line, "a:" + hex);
                }
                resultHost.Children.Add(line);

                if (ret.TryGetProperty("last_error", out var le) && le.ValueKind == JsonValueKind.Number)
                {
                    var errLine = new TextBlock
                    {
                        Text = $"  last_error {le.GetInt32()}",
                        FontFamily = new FontFamily("Cascadia Code, Consolas"),
                        FontSize = 12,
                        Opacity = 0.75,
                    };
                    DataLink.Inspect(errLine, "n:" + le.GetInt32());
                    resultHost.Children.Add(errLine);
                }

                if (step.TryGetProperty("out", out var outs) && outs.ValueKind == JsonValueKind.Object)
                {
                    foreach (var o in outs.EnumerateObject())
                    {
                        foreach (var f in o.Value.EnumerateObject())
                        {
                            var sv = f.Value.ValueKind == JsonValueKind.String
                                ? f.Value.GetString() ?? "" : f.Value.GetRawText();
                            var outLine = new TextBlock
                            {
                                Text = $"  {o.Name}.{f.Name} = {sv}",
                                FontFamily = new FontFamily("Cascadia Code, Consolas"),
                                FontSize = 12,
                                Opacity = 0.85,
                            };
                            if (sv.Length > 0 && sv.All(char.IsDigit))
                            {
                                DataLink.Inspect(outLine, "n:" + sv);
                            }
                            else if (f.Value.ValueKind == JsonValueKind.String && sv.Length > 0)
                            {
                                DataLink.Inspect(outLine, "b:" + sv);
                            }
                            resultHost.Children.Add(outLine);
                        }
                    }
                }
            }
        }
        catch (Exception ex)
        {
            resultHost.Children.Add(new TextBlock
            {
                Text = I18n.T("sys.invoke.failed") + ": " + Kit.ErrText(ex),
                FontFamily = new FontFamily("Cascadia Code, Consolas"),
                FontSize = 12,
            });
        }
    }

    private async void AsmGo_Click(object sender, RoutedEventArgs e)
    {
        var text = AsmInput.Text;
        if (string.IsNullOrWhiteSpace(text))
        {
            return;
        }
        AsmGo.IsEnabled = false;
        try
        {
            var body = await WithLoaderAsync(I18n.T("ui.loading"), async () =>
            {
                var json = JsonSerializer.Serialize(new { text });
                return await MosLabApi.Instance.PostJsonAsync("api/winapi/asm", json);
            });
            using var doc = JsonDocument.Parse(body);
            var root = doc.RootElement;

            var bytesHex = root.GetProperty("bytes_hex").GetString() ?? "";
            AsmBytes.Text = $"{I18n.T("win.asm.bytes")}  {bytesHex}  ({root.GetProperty("size").GetInt32()})";
            DataLink.Inspect(AsmBytes, "x:" + bytesHex.Replace(" ", ""));

            AsmCode.SetRows(root.GetProperty("roundtrip").EnumerateArray()
                .Select(r => new CodeRow(
                    Kit.HexAddr(r.GetProperty("rva").GetInt64(), 8),
                    r.GetProperty("bytes").GetString() ?? "",
                    r.GetProperty("mnemonic").GetString() ?? "",
                    r.GetProperty("op").GetString() ?? "")));
        }
        catch (Exception ex)
        {
            AsmBytes.Text = I18n.T("ui.load.failed") + ": " + Kit.ErrText(ex);
            AsmCode.Rows.Clear();
        }
        finally
        {
            AsmGo.IsEnabled = true;
        }
    }
}
