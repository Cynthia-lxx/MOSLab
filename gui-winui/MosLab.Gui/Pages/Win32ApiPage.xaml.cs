using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Documents;
using Microsoft.UI.Xaml.Media;

using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

using MosLab.Gui.Controls;
using MosLab.Gui.Helpers;
using MosLab.Gui.Models;
using MosLab.Gui.Services;

namespace MosLab.Gui.Pages;

/* Win32 API playground — ported from moslab/web/pages/win32api.js.
 *
 * Layout mirrors the web page: a left catalog column (unified search +
 * control-flow blocks / curated Windows API / full DLL export library) shared
 * by three right-hand views (invoke card / orchestration canvas / assembler).
 *
 * DLL library: GET /library?since=N streams modules incrementally while the
 * backend scan runs (first request auto-starts it, 800ms poll); module exports
 * load paged (100 per page, cached). Exports carry a trust level (generic /
 * caution / blocked — blocked ones are not callable); calling a non-whitelisted
 * export uses the generic pointer signature (dynSpec, isolated subprocess).
 */

public sealed partial class Win32ApiPage : Page
{
    private sealed record CfSpec(string Kind, string LabelKey, string DescKey);

    private static readonly CfSpec[] CfBlocks =
    {
        new("repeat", "win.cf.repeat", "win.cf.repeat.desc"),
        new("if", "win.cf.if", "win.cf.if.desc"),
        new("break", "win.cf.break", "win.cf.break.desc"),
        new("continue", "win.cf.continue", "win.cf.continue.desc"),
    };

    private const int ModuleCap = 250;   // max DLL rows shown before the "n more" hint
    private const int ExportPageSize = 100;

    private List<WinApiItem> _apis = new();
    private WinApiItem? _selected;

    // export library state (web libModules / libStatus / moduleCache parity)
    private readonly List<LibraryModule> _libModules = new();
    private string _libStatus = "idle";
    private (int Done, int Total) _libProgress;
    private bool _libLoopStarted;
    private readonly Dictionary<string, ModulePage> _moduleCache = new();
    private readonly HashSet<string> _expanded = new();
    private string _search = "";

    private StackPanel? _resultHost;

    // assembly two-way sync state (web asmText / asmDirty / asmErr parity)
    private bool _asmDirty;               // asm edited beyond the canonical subset (unhooked)
    private AsmSync.AsmErr? _asmErr;
    private bool _asmGuard;               // suppress TextChanged during programmatic writes
    private bool _asmFromParse;           // program replaced by an asm parse-back (keep user text)
    private readonly Microsoft.UI.Dispatching.DispatcherQueueTimer _asmDebounce;

    public Win32ApiPage()
    {
        InitializeComponent();

        AsmGo.Content = I18n.T("ui.assemble");
        AsmCheck.Content = I18n.T("win.asm.check");
        AsmInput.PlaceholderText = I18n.T("win.asm.ph");
        ToolTipService.SetToolTip(AsmInput, I18n.T("win.asm.hint"));
        _asmDebounce = DispatcherQueue.CreateTimer();
        _asmDebounce.Interval = TimeSpan.FromMilliseconds(400);
        _asmDebounce.IsRepeating = false;
        _asmDebounce.Tick += (_, _) => TryAsmNow();
        AsmInput.TextChanged += AsmInput_TextChanged;
        _asmGuard = true;
        AsmInput.Text = AsmSync.ProgramToAsm(_program, (_, _) => null, nd => nd.Api);
        _asmGuard = false;
        UpdateAsmStatus();
        CatSearch.PlaceholderText = I18n.T("win.search.ph");
        CatSearch.TextChanged += (_, _) =>
        {
            _search = CatSearch.Text;
            RenderCatalog();
        };

        PageTabs.SetTitle(InvokeView, I18n.T("win.tab.invoke"));
        PageTabs.SetTitle(ProgramView, I18n.T("win.tab.program"));
        PageTabs.SetTitle(AsmView, I18n.T("win.tab.asm"));

        // orchestration action row (web composeBtns: run / clear / history)
        var runPrgBtn = new Button { Content = I18n.T("ui.invoke") };
        runPrgBtn.Click += RunProgram_Click;
        var clrPrgBtn = new Button { Content = I18n.T("win.prg.clear") };
        clrPrgBtn.Click += (_, _) =>
        {
            _program.Clear();
            _programSessionHost.Children.Clear();
            RefreshProgram();
        };
        var histBtn = new Button { Content = I18n.T("win.hist") };
        histBtn.Click += HistToggle_Click;
        var nameBox = new TextBox
        {
            PlaceholderText = I18n.T("win.prg.name.ph"),
            Width = 180,
            FontFamily = new FontFamily("Cascadia Code, Consolas"),
        };
        nameBox.SetValue(AutomationProperties.AutomationIdProperty, "NameBox");
        var saveBtn = new Button { Content = I18n.T("ui.save") };
        saveBtn.SetValue(AutomationProperties.AutomationIdProperty, "SaveBtn");
        saveBtn.Click += SaveProgram_Click;
        var myBtn = new Button { Content = I18n.T("win.my") };
        myBtn.SetValue(AutomationProperties.AutomationIdProperty, "MyBtn");
        myBtn.Click += MyToggle_Click;
        ProgramActions.Children.Add(runPrgBtn);
        ProgramActions.Children.Add(clrPrgBtn);
        ProgramActions.Children.Add(histBtn);
        ProgramActions.Children.Add(nameBox);
        ProgramActions.Children.Add(saveBtn);
        ProgramActions.Children.Add(myBtn);
        _nameBox = nameBox;
        _saveBtn = saveBtn;

        Loaded += async (_, _) =>
        {
            await LoadCatalogAsync();
            StartLibraryLoop();
        };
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

    // ---------------------------------------------------------------- catalog data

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
                            Optional = p.TryGetProperty("optional", out var ov) && ov.ValueKind == JsonValueKind.True,
                            Hidden = p.TryGetProperty("hidden", out var hv) && hv.ValueKind == JsonValueKind.True,
                        }).ToArray()
                        : System.Array.Empty<WinApiParam>(),
                })
                .ToList();
            RenderCatalog();
            if (_selected is null && _apis.Count > 0)
            {
                SelectApi(_apis[0]);
            }
        }
        catch (Exception ex)
        {
            LoadHost.Children.Add(new TextBlock
            {
                Text = I18n.T("ui.load.failed") + ": " + Kit.ErrText(ex),
                TextWrapping = TextWrapping.Wrap,
                FontSize = 11,
                Foreground = new SolidColorBrush(Windows.UI.Color.FromArgb(220, 255, 120, 120)),
            });
        }
    }

    // ---------------------------------------------------------------- export library

    /// <summary>Poll the export library until the scan finishes; modules stream
    /// in incrementally and the catalog re-renders as they arrive.</summary>
    private async void StartLibraryLoop()
    {
        if (_libLoopStarted)
        {
            return;
        }
        _libLoopStarted = true;
        while (true)
        {
            var prev = _libStatus;
            try
            {
                using var doc = await FetchAsync($"api/winapi/library?since={_libModules.Count}");
                var root = doc.RootElement;
                _libStatus = root.GetProperty("status").GetString() ?? "idle";
                if (root.TryGetProperty("progress", out var pr) && pr.ValueKind == JsonValueKind.Object)
                {
                    _libProgress = (pr.GetProperty("done").GetInt32(), pr.GetProperty("total").GetInt32());
                }
                if (root.TryGetProperty("modules", out var mods) && mods.ValueKind == JsonValueKind.Array)
                {
                    foreach (var m in mods.EnumerateArray())
                    {
                        _libModules.Add(new LibraryModule
                        {
                            Name = m.GetProperty("name").GetString() ?? "",
                            Path = m.TryGetProperty("path", out var p) ? p.GetString() ?? "" : "",
                            Count = m.GetProperty("count").GetInt32(),
                        });
                    }
                }
                if (_libModules.Count > 0 || prev != _libStatus)
                {
                    RenderCatalog();
                }
            }
            catch
            {
                // keep the last known state; backend may be restarting
            }
            if (_libStatus != "scanning")
            {
                break;
            }
            await Task.Delay(800);
        }
    }

    private async Task<ModulePage> EnsureModulePageAsync(string name, ModulePage pg, int offset)
    {
        if (pg.Loading || (offset > 0 && pg.Done))
        {
            return pg;
        }
        pg.Loading = true;
        try
        {
            using var doc = await FetchAsync(
                $"api/winapi/library/module?name={Uri.EscapeDataString(name)}&offset={offset}&limit={ExportPageSize}");
            var root = doc.RootElement;
            if (root.TryGetProperty("exports", out var exs) && exs.ValueKind == JsonValueKind.Array)
            {
                foreach (var ex in exs.EnumerateArray())
                {
                    pg.Rows.Add(new ExportItem
                    {
                        Name = ex.GetProperty("name").GetString() ?? "",
                        Ordinal = ex.TryGetProperty("ordinal", out var od) && od.ValueKind == JsonValueKind.Number
                            ? od.GetInt64() : 0,
                        Trust = ex.TryGetProperty("trust", out var tr) ? tr.GetString() ?? "ok" : "ok",
                    });
                }
            }
            pg.Total = root.TryGetProperty("total", out var tt) && tt.ValueKind == JsonValueKind.Number
                ? tt.GetInt32() : pg.Rows.Count;
            pg.Done = pg.Rows.Count >= pg.Total;
        }
        catch
        {
            pg.Done = true;
        }
        finally
        {
            pg.Loading = false;
        }
        return pg;
    }

    // ---------------------------------------------------------------- left catalog

    private static bool Match(string q, string text)
        => q.Length == 0 || text.Contains(q, StringComparison.OrdinalIgnoreCase);

    private void RenderCatalog()
    {
        if (CatalogHost is null)
        {
            return;
        }
        CatalogHost.Children.Clear();
        var q = _search.Trim();

        // 1) control-flow blocks
        CatalogHost.Children.Add(GroupHead(
            I18n.T("win.group.cf"), I18n.T("win.group.cf.meta", N(CfBlocks.Length)), null));
        foreach (var cf in CfBlocks)
        {
            CatalogHost.Children.Add(CatItem(
                I18n.T(cf.LabelKey), I18n.T(cf.DescKey), I18n.T("win.cf.badge"), warn: false,
                disabled: false, tip: null,
                () => AddControlBlock(cf.Kind)));
        }

        // 2) curated Windows API
        CatalogHost.Children.Add(GroupHead(
            I18n.T("win.group.api"),
            I18n.T("win.group.api.meta", N(_apis.Count)), null));
        foreach (var a in _apis.Where(a => Match(q, a.Name) || Match(q, a.Module)))
        {
            CatalogHost.Children.Add(CatItem(
                a.Name, a.Module, I18n.T(a.Side == "safe" ? "sys.risk.readonly" : "sys.risk.effect"),
                warn: a.Side != "safe", disabled: false, tip: null,
                () => SelectApi(a)));
        }

        // 3) full DLL export library
        string meta = I18n.T("win.group.dlls.meta", N(_libModules.Count));
        string? progress = _libStatus == "scanning"
            ? I18n.T("win.lib.scanning", new Dictionary<string, string> { ["done"] = _libProgress.Done.ToString(), ["total"] = _libProgress.Total.ToString() })
            : null;
        CatalogHost.Children.Add(GroupHead(I18n.T("win.group.dlls"), meta, progress));

        var shown = _libModules.Where(m => Match(q, m.Name)).ToList();
        var room = Math.Max(0, ModuleCap - shown.Count);
        for (int i = 0; i < shown.Count; i++)
        {
            if (i >= room && q.Length == 0)
            {
                break;
            }
            CatalogHost.Children.Add(ModuleRow(shown[i]));
        }
        var overflow = _libModules.Count - shown.Count;
        if (overflow > 0 && q.Length == 0)
        {
            CatalogHost.Children.Add(new TextBlock
            {
                Text = I18n.T("win.more.hint", N(overflow)),
                Opacity = 0.6,
                FontSize = 12,
                TextWrapping = TextWrapping.Wrap,
            });
        }
    }

    private static Dictionary<string, string> N(int n) => new() { ["n"] = n.ToString() };

    private static StackPanel GroupHead(string title, string meta, string? progress)
    {
        var sp = new StackPanel { Spacing = 2 };
        var row = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        row.Children.Add(new TextBlock
        {
            Text = title,
            FontWeight = Microsoft.UI.Text.FontWeights.SemiBold,
            VerticalAlignment = VerticalAlignment.Center,
        });
        row.Children.Add(new TextBlock
        {
            Text = meta,
            Opacity = 0.6,
            FontSize = 12,
            VerticalAlignment = VerticalAlignment.Center,
        });
        sp.Children.Add(row);
        if (progress is not null)
        {
            sp.Children.Add(new TextBlock { Text = progress, Opacity = 0.7, FontSize = 12 });
        }
        return sp;
    }

    private FrameworkElement CatItem(string name, string meta, string badge, bool warn,
        bool disabled, string? tip, Action onClick)
    {
        var row = new Grid { ColumnSpacing = 8 };
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        row.Children.Add(new TextBlock
        {
            Text = name,
            FontFamily = new FontFamily("Cascadia Code, Consolas"),
            FontSize = 12,
            VerticalAlignment = VerticalAlignment.Center,
            TextTrimming = TextTrimming.CharacterEllipsis,
        });
        var metaTb = new TextBlock
        {
            Text = meta,
            Opacity = 0.55,
            FontSize = 11,
            FontFamily = new FontFamily("Cascadia Code, Consolas"),
            VerticalAlignment = VerticalAlignment.Center,
        };
        Grid.SetColumn(metaTb, 1);
        row.Children.Add(metaTb);
        var badgeEl = new TextBlock
        {
            Text = badge,
            FontSize = 11,
            Opacity = warn ? 1 : 0.7,
            Foreground = warn ? new SolidColorBrush(Windows.UI.Color.FromArgb(230, 255, 170, 90))
                              : new SolidColorBrush(Windows.UI.Color.FromArgb(160, 255, 255, 255)),
            VerticalAlignment = VerticalAlignment.Center,
        };
        Grid.SetColumn(badgeEl, 2);
        row.Children.Add(badgeEl);

        var btn = new Button
        {
            Content = row,
            HorizontalAlignment = HorizontalAlignment.Stretch,
            HorizontalContentAlignment = HorizontalAlignment.Stretch,
            Padding = new Thickness(8, 5, 8, 5),
            IsEnabled = !disabled,
        };
        if (tip is not null)
        {
            ToolTipService.SetToolTip(btn, tip);
        }
        btn.Click += (_, _) => onClick();
        return btn;
    }

    /// <summary>One DLL row: header (chevron + name + export count) with a body
    /// that fills paged exports on first expansion.</summary>
    private FrameworkElement ModuleRow(LibraryModule m)
    {
        var key = m.Name;
        var body = new StackPanel { Spacing = 2, Margin = new Thickness(10, 2, 0, 2) };
        var chevron = new TextBlock { Text = "▸", FontSize = 11, VerticalAlignment = VerticalAlignment.Center };

        var headRow = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        headRow.Children.Add(chevron);
        headRow.Children.Add(new TextBlock
        {
            Text = m.Name + ".dll",
            FontFamily = new FontFamily("Cascadia Code, Consolas"),
            FontSize = 12,
            VerticalAlignment = VerticalAlignment.Center,
        });
        headRow.Children.Add(new TextBlock
        {
            Text = I18n.T("win.lib.exports", N(m.Count)),
            Opacity = 0.55,
            FontSize = 11,
            VerticalAlignment = VerticalAlignment.Center,
        });

        var head = new Button
        {
            Content = headRow,
            HorizontalAlignment = HorizontalAlignment.Stretch,
            HorizontalContentAlignment = HorizontalAlignment.Stretch,
            Padding = new Thickness(8, 5, 8, 5),
        };
        ToolTipService.SetToolTip(head, m.Path);

        var wrap = new StackPanel { Spacing = 2 };
        wrap.Children.Add(head);
        wrap.Children.Add(body);

        head.Click += async (_, _) =>
        {
            if (_expanded.Contains(key))
            {
                _expanded.Remove(key);
                chevron.Text = "▸";
                body.Children.Clear();
                return;
            }
            _expanded.Add(key);
            chevron.Text = "▾";
            await FillModuleAsync(body, m);
        };

        if (_expanded.Contains(key))
        {
            chevron.Text = "▾";
            _ = FillModuleAsync(body, m);
        }
        return wrap;
    }

    private async Task FillModuleAsync(StackPanel body, LibraryModule m)
    {
        body.Children.Clear();
        body.Children.Add(new TextBlock { Text = I18n.T("win.reading"), Opacity = 0.6, FontSize = 12 });
        var pg = _moduleCache.TryGetValue(m.Name, out var cached) ? cached
            : _moduleCache[m.Name] = new ModulePage();
        if (pg.Rows.Count == 0)
        {
            await EnsureModulePageAsync(m.Name, pg, 0);
        }
        body.Children.Clear();

        var q = _search.Trim();
        foreach (var ex in pg.Rows)
        {
            if (q.Length > 0 && !Match(q, ex.Name) && !Match(q, m.Name))
            {
                continue;
            }
            body.Children.Add(ExportRow(ex, m.Name));
        }
        if (!pg.Done)
        {
            var more = new Button
            {
                Padding = new Thickness(8, 3, 8, 3),
                HorizontalAlignment = HorizontalAlignment.Left,
                Content = new TextBlock
                {
                    Text = I18n.T("win.load.more", new Dictionary<string, string>
                    {
                        ["a"] = pg.Rows.Count.ToString(),
                        ["b"] = pg.Total.ToString(),
                    }),
                    FontSize = 12,
                },
            };
            more.Click += async (_, _) =>
            {
                more.IsEnabled = false;
                await EnsureModulePageAsync(m.Name, pg, pg.Rows.Count);
                await FillModuleAsync(body, m);
            };
            body.Children.Add(more);
        }
    }

    private FrameworkElement ExportRow(ExportItem ex, string module)
    {
        var blocked = ex.Trust == "blocked";
        var restricted = ex.Trust == "restricted";
        var badgeText = blocked ? I18n.T("win.trust.blocked")
            : restricted ? I18n.T("win.trust.restricted") : I18n.T("win.trust.ok");
        var tip = blocked
            ? I18n.T("win.trust.blocked.tip", new Dictionary<string, string> { ["module"] = module, ["name"] = ex.Name })
            : I18n.T("win.dyn.tip", new Dictionary<string, string> { ["module"] = module, ["name"] = ex.Name })
                + (restricted ? " · " + I18n.T("win.trust.restricted") : "");
        return CatItem(ex.Name, "#" + ex.Ordinal, badgeText, warn: blocked || restricted,
            disabled: blocked, tip, () => SelectApi(DynSpec(ex.Name, module)));
    }

    /// <summary>Generic signature for auto-discovered exports: 4 pointer-width
    /// params, executed isolated in a subprocess (web dynSpec parity).</summary>
    private static WinApiItem DynSpec(string name, string module) => new()
    {
        Name = name,
        Module = module,
        IsDynamic = true,
        Desc = I18n.T("win.dyn.desc", new Dictionary<string, string> { ["module"] = module, ["name"] = name }),
        Side = "dynamic",
        Ret = "int",
        Params = Enumerable.Range(1, 4).Select(i => new WinApiParam
        {
            Name = "arg" + i,
            Type = "int",
            Desc = I18n.T("win.dyn.arg", new Dictionary<string, string> { ["i"] = i.ToString() }),
        }).ToArray(),
    };

    // ---------------------------------------------------------------- invoke card

    private void SelectApi(WinApiItem a)
    {
        _selected = a;
        _resultHost = null;
        InvokeDetail.Children.Clear();

        var head = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10 };
        head.Children.Add(new TextBlock
        {
            Text = a.Module + "!" + a.Name,
            FontSize = 18,
            FontWeight = Microsoft.UI.Text.FontWeights.SemiBold,
            FontFamily = new FontFamily("Cascadia Code, Consolas"),
            VerticalAlignment = VerticalAlignment.Center,
        });
        head.Children.Add(Badge(
            a.IsDynamic ? I18n.T("win.dyn.badge")
                : I18n.T(a.Side == "safe" ? "sys.risk.readonly" : "sys.risk.effect"),
            accent: a.IsDynamic || a.Side != "safe"));
        InvokeDetail.Children.Add(head);

        InvokeDetail.Children.Add(new TextBlock
        {
            Text = I18n.Tz(a.Desc),
            TextWrapping = TextWrapping.Wrap,
            Opacity = 0.85,
        });
        if (a.Note.Length > 0)
        {
            InvokeDetail.Children.Add(new TextBlock
            {
                Text = I18n.Tz(a.Note),
                TextWrapping = TextWrapping.Wrap,
                Opacity = 0.6,
                FontSize = 12,
            });
        }
        if (a.Ret.Length > 0)
        {
            InvokeDetail.Children.Add(KvRow(I18n.T("win.col.ret"), a.Ret));
        }

        var argBoxes = new Dictionary<string, TextBox>();
        var visible = a.Params.Where(p => !p.Hidden).ToList();
        if (visible.Count > 0)
        {
            InvokeDetail.Children.Add(new TextBlock
            {
                Text = I18n.T("win.kv.params"),
                FontWeight = Microsoft.UI.Text.FontWeights.SemiBold,
                Opacity = 0.8,
            });
            var argsPanel = new StackPanel { Spacing = 8 };
            foreach (var p in visible)
            {
                var row = new Grid { ColumnSpacing = 12 };
                row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(200) });
                row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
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
                var box = new TextBox
                {
                    PlaceholderText = p.Desc.Length > 0 ? I18n.Tz(p.Desc) : p.Type,
                    Text = p.Default != 0 ? FormattedDefault(p) : "",
                    FontFamily = new FontFamily("Cascadia Code, Consolas"),
                };
                Grid.SetColumn(box, 1);
                row.Children.Add(box);
                if (p.Desc.Length > 0)
                {
                    ToolTipService.SetToolTip(label, I18n.Tz(p.Desc));
                }
                argBoxes[p.Name] = box;
                argsPanel.Children.Add(row);
            }
            InvokeDetail.Children.Add(argsPanel);
        }
        else
        {
            InvokeDetail.Children.Add(new TextBlock
            {
                Text = I18n.T("win.no.args"),
                Opacity = 0.6,
                FontSize = 12,
            });
        }

        var actions = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10 };
        var runBtn = new Button { Content = I18n.T("ui.run.now") };
        runBtn.Click += Run_Click;
        actions.Children.Add(runBtn);
        var addBtn = new Button { Content = I18n.T("win.add.program") };
        addBtn.Click += (_, _) =>
        {
            if (_selected is null)
            {
                return;
            }
            AddCallTo(_program, _selected);
            Tabs.Select("program");
        };
        actions.Children.Add(addBtn);
        if (!a.IsDynamic && a.Side != "safe")
        {
            var confirm = new ConfirmButton { Mode = ConfirmButton.ConfirmMode.Arm };
            confirm.ConfirmText = I18n.T("ui.confirm");
            confirm.Confirmed += () => Run_Click(confirm, new RoutedEventArgs());
            actions.Children.Add(confirm);
        }
        InvokeDetail.Children.Add(actions);

        InvokeDetail.Children.Add(new TextBlock
        {
            Text = I18n.T("win.hint.refs"),
            Opacity = 0.6,
            FontSize = 12,
            TextWrapping = TextWrapping.Wrap,
        });

        InvokeDetail.Children.Add(new TextBlock
        {
            Text = I18n.T("sys.result.empty"),
            Opacity = 0.6,
            FontFamily = new FontFamily("Cascadia Code, Consolas"),
            FontSize = 12,
        });
        _resultHost = new StackPanel { Spacing = 2 };
        InvokeDetail.Children.Add(_resultHost);
        _argBoxes = argBoxes;
    }

    private Dictionary<string, TextBox> _argBoxes = new();

    /// <summary>Default text for the arg box: hex params read 0x…, others plain
    /// integers; string defaults come from the spec verbatim.</summary>
    private static string FormattedDefault(WinApiParam p)
    {
        return p.Type switch
        {
            "hex" => "0x" + ((long)p.Default).ToString("X"),
            "int" or "outint" => ((long)p.Default).ToString(),
            _ => "",
        };
    }

    private async void Run_Click(object sender, RoutedEventArgs e)
    {
        if (_selected is null || _resultHost is null)
        {
            return;
        }
        var args = new Dictionary<string, string>();
        foreach (var (key, box) in _argBoxes)
        {
            var v = box.Text.Trim();
            if (v.Length > 0)
            {
                args[key] = v;
            }
        }

        var resultHost = _resultHost;
        resultHost.Children.Clear();
        try
        {
            var a = _selected;
            var call = new Dictionary<string, object?> { ["api"] = a.Name, ["args"] = args };
            if (a.IsDynamic)
            {
                call["module"] = a.Module;
            }
            var body = await WithLoaderAsync(I18n.T("ui.loading"), async () =>
            {
                var json = JsonSerializer.Serialize(new { calls = new[] { call } });
                return await MosLabApi.Instance.PostJsonAsync("api/winapi/run", json);
            });
            using var doc = JsonDocument.Parse(body);
            RenderSession(doc.RootElement, resultHost);
        }
        catch (Exception ex)
        {
            resultHost.Children.Add(new TextBlock
            {
                Text = I18n.T("sys.invoke.failed") + ": " + Kit.ErrText(ex),
                FontFamily = new FontFamily("Cascadia Code, Consolas"),
                FontSize = 12,
                TextWrapping = TextWrapping.Wrap,
            });
        }
    }

    /// <summary>Session → step lines (shared by the invoke card and, later, the
    /// orchestration view). Error steps render their message; value lines stay
    /// tappable data (numeric → n:, hex → a:, text → b:).</summary>
    private static void RenderSession(JsonElement session, StackPanel host)
    {
        foreach (var step in session.GetProperty("steps").EnumerateArray())
        {
            var head = $"{(step.TryGetProperty("module", out var sm) ? sm.GetString() ?? "" : "")}!" +
                       (step.TryGetProperty("api", out var sa) ? sa.GetString() ?? "?" : "?");
            if (step.TryGetProperty("error", out var err))
            {
                host.Children.Add(new TextBlock
                {
                    Text = $"{head}  ERROR {err.GetString()}",
                    FontFamily = new FontFamily("Cascadia Code, Consolas"),
                    FontSize = 12,
                    Foreground = new SolidColorBrush(Windows.UI.Color.FromArgb(230, 255, 120, 120)),
                    TextWrapping = TextWrapping.Wrap,
                });
                continue;
            }

            var ret = step.GetProperty("ret");
            var value = ret.ValueKind == JsonValueKind.Object
                ? ret.TryGetProperty("value", out var rv) ? FormatNum(rv) : "null"
                : ret.ValueKind == JsonValueKind.String ? ret.GetString() ?? "" : ret.GetRawText();
            var hex = ret.ValueKind == JsonValueKind.Object && ret.TryGetProperty("hex", out var hx)
                ? hx.GetString() ?? "" : "";
            var dur = step.TryGetProperty("duration_ms", out var du) && du.ValueKind == JsonValueKind.Number
                ? $"  {du.GetDouble()} ms" : "";

            var line = new TextBlock
            {
                Text = $"{head,-30} ret {value}  {hex}{dur}",
                FontFamily = new FontFamily("Cascadia Code, Consolas"),
                FontSize = 12,
                TextWrapping = TextWrapping.Wrap,
            };
            var digits = value.Trim();
            if (digits.Length > 0 && digits.All(char.IsDigit))
            {
                DataLink.Inspect(line, "n:" + digits);
            }
            else if (hex.StartsWith("0x") && hex.Length > 2 && hex[2..].All(Uri.IsHexDigit))
            {
                DataLink.Inspect(line, "a:" + hex);
            }
            host.Children.Add(line);

            if (ret.ValueKind == JsonValueKind.Object && ret.TryGetProperty("last_error", out var le)
                && le.ValueKind == JsonValueKind.Number)
            {
                var errLine = new TextBlock
                {
                    Text = $"  last_error {le.GetInt32()}",
                    FontFamily = new FontFamily("Cascadia Code, Consolas"),
                    FontSize = 12,
                    Opacity = 0.75,
                };
                DataLink.Inspect(errLine, "n:" + le.GetInt32());
                host.Children.Add(errLine);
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
                            TextWrapping = TextWrapping.Wrap,
                        };
                        var t = sv.Trim();
                        if (t.Length > 0 && t.All(char.IsDigit))
                        {
                            DataLink.Inspect(outLine, "n:" + t);
                        }
                        else if (f.Value.ValueKind == JsonValueKind.String && t.Length > 0)
                        {
                            DataLink.Inspect(outLine, "b:" + t);
                        }
                        host.Children.Add(outLine);
                    }
                }
            }
        }
    }

    private static string FormatNum(JsonElement v)
        => v.ValueKind == JsonValueKind.Number ? v.GetRawText() : v.ToString() ?? "null";

    // ---------------------------------------------------------------- orchestration (scratch programming)

    /* Block program tree, web parity (win32api.js): kind = call / repeat{times,
     * body} / if{cond, then, else} / break / continue. Args are strings and may
     * reference earlier call slots via $N / $N.ret / $N.out.field (evaluated by
     * the backend). Block reordering uses up/down buttons instead of drag. */

    private readonly List<ProgNode> _program = new();
    private readonly StackPanel _programSessionHost = new() { Spacing = 4 };
    private int _uidSeq;
    private TextBox? _nameBox;
    private Button? _saveBtn;

    private ProgNode MakeCall(WinApiItem spec)
    {
        var node = new ProgNode
        {
            Kind = "call",
            Api = spec.Name,
            Module = spec.IsDynamic ? spec.Module : null,
            Uid = ++_uidSeq,
        };
        foreach (var p in spec.Params.Where(p => !p.Hidden && p.Default != 0))
        {
            node.Args[p.Name] = FormattedDefault(p);
        }
        return node;
    }

    private ProgNode MakeBlock(string kind)
    {
        var node = new ProgNode { Kind = kind, Uid = ++_uidSeq };
        if (kind == "if")
        {
            node.Cond = "$1.ret.value == 1";
        }
        return node;
    }

    private WinApiItem? SpecFor(ProgNode nd)
        => _apis.FirstOrDefault(a => a.Name == nd.Api)
           ?? (nd.Module is not null ? DynSpec(nd.Api, nd.Module) : null);

    /// <summary>Call-block signature shown on the header (whitelist param order).</summary>
    private string SigOf(ProgNode nd)
    {
        var spec = SpecFor(nd);
        var keys = spec is not null
            ? spec.Params.Where(p => !p.Hidden).Select(p => p.Name)
                .Concat(nd.Args.Keys.Where(k => !spec.Params.Any(p => p.Name == k)))
            : nd.Args.Keys.AsEnumerable();
        return nd.Api + "(" + string.Join(", ",
            keys.Where(nd.Args.ContainsKey).Select(k => k + "=" + nd.Args[k])) + ")";
    }

    private static void NumberCalls(List<ProgNode> nodes, ref int n)
    {
        foreach (var nd in nodes)
        {
            if (nd.Kind == "call")
            {
                nd.Slot = ++n;
            }
            NumberCalls(nd.Body, ref n);
            NumberCalls(nd.Else, ref n);
        }
    }

    private void AddControlBlock(string kind)
    {
        _program.Add(MakeBlock(kind));
        RefreshProgram();
    }

    private void AddCallTo(List<ProgNode> container, WinApiItem spec)
    {
        container.Add(MakeCall(spec));
        RefreshProgram();
    }

    private void RefreshProgram()
    {
        var n = 0;
        NumberCalls(_program, ref n);
        ProgramHost.Children.Clear();
        if (_program.Count == 0)
        {
            ProgramHost.Children.Add(new TextBlock
            {
                Text = I18n.T("win.prg.empty"),
                Opacity = 0.6,
                TextWrapping = TextWrapping.Wrap,
            });
            _programSessionHost.Children.Clear();
            ProgramChanged();
            return;
        }
        RenderNodes(_program, _program, 0, ProgramHost);
        ProgramHost.Children.Add(_programSessionHost);
        ProgramChanged();
    }

    private void RenderNodes(List<ProgNode> nodes, List<ProgNode> owner, int depth, StackPanel host)
    {
        for (int i = 0; i < nodes.Count; i++)
        {
            host.Children.Add(RenderBlock(nodes[i], owner, i, depth));
        }
    }

    private FrameworkElement RenderBlock(ProgNode nd, List<ProgNode> owner, int idx, int depth)
    {
        var stack = new StackPanel { Spacing = 6 };
        var border = new Border
        {
            Child = stack,
            BorderBrush = new SolidColorBrush(Windows.UI.Color.FromArgb(70, 150, 150, 150)),
            BorderThickness = new Thickness(1),
            CornerRadius = new CornerRadius(8),
            Padding = new Thickness(10, 6, 10, 8),
            Margin = new Thickness(depth * 18, 0, 0, 0),
        };

        // header: slot + title (+ inline expr field) | signature | move/del buttons
        var head = new Grid { ColumnSpacing = 8 };
        head.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        head.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        head.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

        FrameworkElement editor;
        TextBlock? sigTb = null;
        string title;
        if (nd.Kind == "call")
        {
            title = "#" + nd.Slot + " " + nd.Api;
            sigTb = new TextBlock
            {
                Text = SigOf(nd),
                FontFamily = new FontFamily("Cascadia Code, Consolas"),
                FontSize = 11,
                Opacity = 0.55,
                VerticalAlignment = VerticalAlignment.Center,
                TextTrimming = TextTrimming.CharacterEllipsis,
            };
            editor = CallEditor(nd, sigTb);
        }
        else if (nd.Kind == "repeat")
        {
            title = I18n.T("win.cf.repeat");
            editor = ExprEditor(nd, "times", I18n.T("win.prg.times"), v => nd.Times = v);
        }
        else if (nd.Kind == "if")
        {
            title = I18n.T("win.cf.if");
            editor = ExprEditor(nd, "cond", I18n.T("win.prg.cond"), v => nd.Cond = v);
        }
        else
        {
            title = I18n.T(nd.Kind == "break" ? "win.cf.break" : "win.cf.continue");
            editor = new StackPanel();
        }

        var headRow = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        if (nd.Kind == "call")
        {
            headRow.Children.Add(new TextBlock
            {
                Text = "#" + nd.Slot,
                FontFamily = new FontFamily("Cascadia Code, Consolas"),
                FontSize = 12,
                Opacity = 0.6,
                VerticalAlignment = VerticalAlignment.Center,
            });
        }
        var titleBtn = new Button
        {
            Content = new TextBlock
            {
                Text = title,
                FontFamily = new FontFamily("Cascadia Code, Consolas"),
                FontSize = 13,
                FontWeight = Microsoft.UI.Text.FontWeights.SemiBold,
            },
            Padding = new Thickness(4, 1, 4, 1),
            Background = null,
            BorderThickness = new Thickness(0),
        };
        headRow.Children.Add(titleBtn);
        Grid.SetColumn(headRow, 0);
        head.Children.Add(headRow);
        if (sigTb is not null)
        {
            Grid.SetColumn(sigTb, 1);
            head.Children.Add(sigTb);
        }

        var btns = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 2 };
        btns.Children.Add(IconBtn("▲", I18n.T("win.prg.up"), () => MoveBlock(owner, idx, -1)));
        btns.Children.Add(IconBtn("▼", I18n.T("win.prg.down"), () => MoveBlock(owner, idx, 1)));
        btns.Children.Add(IconBtn("✕", I18n.T("win.prg.delete"), () => { owner.RemoveAt(idx); RefreshProgram(); }));
        Grid.SetColumn(btns, 2);
        head.Children.Add(btns);
        stack.Children.Add(head);

        // nested containers
        if (nd.Kind == "repeat")
        {
            stack.Children.Add(BodySection(nd.Body, I18n.T("win.prg.body"), depth + 1));
        }
        else if (nd.Kind == "if")
        {
            stack.Children.Add(BodySection(nd.Body, I18n.T("win.prg.then"), depth + 1));
            stack.Children.Add(BodySection(nd.Else, I18n.T("win.prg.else"), depth + 1));
        }
        else if (nd.Kind == "call")
        {
            editor.Visibility = Visibility.Collapsed;
            titleBtn.Click += (_, _) =>
                editor.Visibility = editor.Visibility == Visibility.Visible ? Visibility.Collapsed : Visibility.Visible;
            stack.Children.Add(editor);
        }
        return border;
    }

    private FrameworkElement CallEditor(ProgNode nd, TextBlock sigTb)
    {
        var panel = new StackPanel { Spacing = 6, Margin = new Thickness(4, 0, 0, 0) };
        var spec = SpecFor(nd);
        var visible = spec?.Params.Where(p => !p.Hidden).ToList() ?? new List<WinApiParam>();
        foreach (var p in visible)
        {
            var row = new Grid { ColumnSpacing = 10 };
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(170) });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            var label = new TextBlock
            {
                Text = p.Name + "  " + p.Type,
                FontFamily = new FontFamily("Cascadia Code, Consolas"),
                FontSize = 11,
                Opacity = 0.7,
                VerticalAlignment = VerticalAlignment.Center,
            };
            ToolTipService.SetToolTip(label, p.Desc.Length > 0 ? I18n.Tz(p.Desc) : null);
            row.Children.Add(label);
            var box = new TextBox
            {
                PlaceholderText = p.Desc.Length > 0 ? I18n.Tz(p.Desc) : p.Type,
                Text = nd.Args.TryGetValue(p.Name, out var v) ? v : "",
                FontFamily = new FontFamily("Cascadia Code, Consolas"),
                FontSize = 12,
            };
            box.TextChanged += (_, _) =>
            {
                var t = box.Text.Trim();
                if (t.Length == 0)
                {
                    nd.Args.Remove(p.Name);
                }
                else
                {
                    nd.Args[p.Name] = t;
                }
                RefreshSigInline(nd, sigTb);
            };
            Grid.SetColumn(box, 1);
            row.Children.Add(box);
            panel.Children.Add(row);
        }
        if (visible.Count == 0)
        {
            panel.Children.Add(new TextBlock
            {
                Text = I18n.T("win.no.args"),
                Opacity = 0.6,
                FontSize = 12,
            });
        }
        return panel;
    }

    private FrameworkElement ExprEditor(ProgNode nd, string argName, string label, Action<string> set)
    {
        var row = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        row.Children.Add(new TextBlock
        {
            Text = label,
            FontSize = 11,
            Opacity = 0.7,
            VerticalAlignment = VerticalAlignment.Center,
        });
        var box = new TextBox
        {
            PlaceholderText = "$1.ret.value == 1",
            Text = argName == "times" ? nd.Times : nd.Cond,
            FontFamily = new FontFamily("Cascadia Code, Consolas"),
            FontSize = 12,
            MinWidth = 220,
        };
        box.TextChanged += (_, _) => set(box.Text.Trim());
        row.Children.Add(box);
        return row;
    }

    /// <summary>Update the signature text of a call block in place (a full
    /// canvas rebuild would drop focus from the edited TextBox).</summary>
    private void RefreshSigInline(ProgNode nd, TextBlock sigTb)
    {
        sigTb.Text = SigOf(nd);
    }

    private FrameworkElement BodySection(List<ProgNode> nodes, string label, int depth)
    {
        var sp = new StackPanel { Spacing = 4, Margin = new Thickness(0, 2, 0, 0) };
        sp.Children.Add(new TextBlock { Text = label, FontSize = 11, Opacity = 0.6 });
        var inner = new StackPanel { Spacing = 4 };
        RenderNodes(nodes, nodes, depth, inner);
        sp.Children.Add(inner);
        sp.Children.Add(AddCallRow(nodes));
        return sp;
    }

    private FrameworkElement AddCallRow(List<ProgNode> container)
    {
        var btn = new Button
        {
            Content = new TextBlock { Text = "+ " + I18n.T("win.prg.add"), FontSize = 12, Opacity = 0.8 },
            Padding = new Thickness(8, 2, 8, 2),
            HorizontalAlignment = HorizontalAlignment.Left,
            IsEnabled = _selected is not null,
        };
        btn.Click += (_, _) =>
        {
            if (_selected is not null)
            {
                AddCallTo(container, _selected);
            }
        };
        return btn;
    }

    private static Button IconBtn(string glyph, string tip, Action onClick)
    {
        var btn = new Button
        {
            Content = new TextBlock { Text = glyph, FontSize = 11 },
            Padding = new Thickness(6, 1, 6, 1),
        };
        ToolTipService.SetToolTip(btn, tip);
        btn.Click += (_, _) => onClick();
        return btn;
    }

    private void MoveBlock(List<ProgNode> owner, int idx, int delta)
    {
        int j = idx + delta;
        if (j < 0 || j >= owner.Count)
        {
            return;
        }
        (owner[idx], owner[j]) = (owner[j], owner[idx]);
        RefreshProgram();
    }

    // ---------------------------------------------------------------- orchestration ⇄ assembly sync

    /* Two forms of one program (web programChanged / tryAsm / updateAsmStatus parity).
     * Block-side edits regenerate the text and re-link; asm-side edits are parsed back
     * on a 400ms debounce — success replaces the blocks wholesale, failure unhooks
     * (chip + banner) until the text is parseable again. */

    private WinApiItem? SpecForName(string api, string? module)
        => _apis.FirstOrDefault(a => a.Name == api)
           ?? (module is not null ? DynSpec(api, module) : null);

    /// <summary>WinUI TextBox stores line breaks as lone \r — normalize to \n
    /// before any parsing.</summary>
    private static string AsmNorm(string s)
        => s.Replace("\r\n", "\n").Replace("\r", "\n");

    /// <summary>Block side changed: regenerate the assembly text and re-link.</summary>
    private void ProgramChanged()
    {
        if (!_asmFromParse)
        {
            _asmGuard = true;
            AsmInput.Text = AsmSync.ProgramToAsm(_program, SpecForName, SigOf);
            _asmGuard = false;
            _asmDirty = false;
            _asmErr = null;
        }
        _asmFromParse = false;
        UpdateAsmStatus();
        UpdateAsmHl();
    }

    private void AsmInput_TextChanged(object sender, TextChangedEventArgs e)
    {
        if (_asmGuard)
        {
            return;
        }
        UpdateAsmHl();
        _asmDebounce.Stop();
        _asmDebounce.Start();
    }

    /// <summary>Assembly side edited: parse back to blocks; success replaces the
    /// program wholesale and re-links, failure unhooks.</summary>
    private void TryAsmNow()
    {
        var r = AsmSync.AsmToProgram(AsmNorm(AsmInput.Text), SpecForName);
        if (r.Ok)
        {
            _asmDirty = false;
            _asmErr = null;
            _asmFromParse = true;
            _program.Clear();
            foreach (var nd in r.Program)
            {
                _program.Add(nd);
            }
            RefreshProgram();
        }
        else
        {
            _asmDirty = true;
            _asmErr = r.Err;
            UpdateAsmStatus();
        }
    }

    private void UpdateAsmStatus()
    {
        if (_asmDirty && _asmErr is not null)
        {
            AsmChip.Text = I18n.T("win.asm.unsync");
            ToolTipService.SetToolTip(AsmChip, I18n.T("win.asm.err.line", new Dictionary<string, string>
            {
                ["ln"] = _asmErr.Ln.ToString(),
                ["msg"] = _asmErr.Msg,
            }));
            var d = I18n.T("win.asm.desync.detail", new Dictionary<string, string>
            {
                ["ln"] = _asmErr.Ln.ToString(),
                ["msg"] = _asmErr.Msg,
            });
            AsmBanner.Text = I18n.T("win.asm.desync", new Dictionary<string, string> { ["detail"] = d });
            ToolTipService.SetToolTip(AsmBanner, I18n.T("win.asm.hint"));
            AsmBanner.Visibility = Visibility.Visible;
        }
        else
        {
            AsmChip.Text = I18n.T(_asmDirty ? "win.asm.unsync" : "win.asm.sync");
            ToolTipService.SetToolTip(AsmChip, I18n.T(_asmDirty ? "win.asm.hint" : "win.asm.sync.tip"));
            AsmBanner.Visibility = Visibility.Collapsed;
        }
    }

    // ---- syntax highlight preview (web highlightAsm parity, flat colored runs)

    private static readonly Regex AsmToken = new(
        "\"(?:[^\"\\\\]|\\\\.)*\""
        + "|\\b(BITS|default|section|global|align|db|dw|du|times)\\b"
        + "|\\b(mov|lea|call|xor|cmp|test|jmp|j[a-z]{1,3}|push|pop|sub|add|imul|neg|cqo|idiv|dec|ret|nop)\\b"
        + "|\\b(0x[0-9A-Fa-f]+|\\d+)\\b"
        + "|\\b((?:slot|buf|str|mod|modp)_\\d+\\w*)\\b"
        + "|\\b(r[a-z0-9]{1,3}|e[a-z]{2})\\b"
        + "|(\\.[\\w$]+:|[\\w$]+:)"
        + "|(\\.[\\w$]+)",
        RegexOptions.IgnoreCase | RegexOptions.Compiled);

    private static Windows.UI.Color Col(int r, int g, int b)
        => Windows.UI.Color.FromArgb(255, (byte)r, (byte)g, (byte)b);

    private static IEnumerable<(string Text, Windows.UI.Color? C)> AsmSpans(string src)
    {
        foreach (var line in AsmNorm(src).Split('\n'))
        {
            var ci = line.IndexOf(';');
            var code = ci >= 0 ? line[..ci] : line;
            var cmt = ci >= 0 ? line[ci..] : null;
            var last = 0;
            foreach (Match m in AsmToken.Matches(code))
            {
                if (m.Index > last)
                {
                    yield return (code[last..m.Index], null);
                }
                Windows.UI.Color? c = null;
                for (int gi = 1; gi < m.Groups.Count; gi++)
                {
                    if (!m.Groups[gi].Success)
                    {
                        continue;
                    }
                    c = gi switch
                    {
                        1 => Col(152, 195, 121),          // string literal
                        2 => Col(198, 120, 221),          // directive
                        3 => Col(97, 175, 239),           // mnemonic
                        4 => Col(86, 182, 194),           // immediate
                        5 or 8 => Col(229, 192, 123),     // slot/buf/str ref, jump target
                        6 => Col(209, 154, 102),          // register
                        7 => Col(103, 205, 190),          // label definition
                        _ => null,
                    };
                    break;
                }
                yield return (m.Value, c);
                last = m.Index + m.Length;
            }
            if (last < code.Length)
            {
                yield return (code[last..], null);
            }
            if (cmt is not null)
            {
                yield return (cmt, Col(120, 120, 120));
            }
            yield return ("\n", null);
        }
    }

    private void UpdateAsmHl()
    {
        var text = AsmInput.Text;
        AsmHlHost.Visibility = text.Length == 0 ? Visibility.Collapsed : Visibility.Visible;
        AsmHl.Inlines.Clear();
        foreach (var (t, c) in AsmSpans(text))
        {
            var run = new Run { Text = t };
            if (c is not null)
            {
                run.Foreground = new SolidColorBrush(c.Value);
            }
            AsmHl.Inlines.Add(run);
        }
    }

    /// <summary>Assemble check on placeholder addresses (web asmCheckBtn parity):
    /// data / labels / directives are skipped, calls and jump targets become 0,
    /// memory refs become [rip] — the backend then verifies every line.</summary>
    private async void AsmCheck_Click(object sender, RoutedEventArgs e)
    {
        var body = AsmNorm(AsmInput.Text).Split('\n')
            .Select(l => Regex.Replace(l, ";.*$", "").Trim())
            .Where(l => l.Length > 0 && !l.StartsWith(".L")
                && !Regex.IsMatch(l, "^(entry:|ret|BITS|default|section|align|global)")
                && !Regex.IsMatch(l, @"\b(dq|du|dw|times)\b"))
            .Select(l => Regex.Replace(
                Regex.Replace(l, @"^(j\w+|call)\s+\S+$", "$1 0"),
                @"\[(slot|buf|str)[^\]]*\]", "[rip]"))
            .ToList();
        if (body.Count == 0)
        {
            AsmChip.Text = I18n.T("win.asm.check.none");
            return;
        }
        AsmCheck.IsEnabled = false;
        try
        {
            var json = JsonSerializer.Serialize(new { text = string.Join("\n", body) });
            var resp = await WithLoaderAsync(I18n.T("ui.loading"), async () =>
                await MosLabApi.Instance.PostJsonAsync("api/winapi/asm", json));
            using var doc = JsonDocument.Parse(resp);
            var root = doc.RootElement;
            var n = root.GetProperty("roundtrip").GetArrayLength();
            var size = root.GetProperty("size").GetInt32();
            AsmChip.Text = I18n.T("win.asm.check.ok", new Dictionary<string, string>
            {
                ["n"] = n.ToString(),
                ["size"] = size.ToString(),
            });
            ToolTipService.SetToolTip(AsmChip, I18n.T("win.asm.check.tip"));
        }
        catch (Exception ex)
        {
            AsmChip.Text = I18n.T("sys.invoke.failed") + ": " + Kit.ErrText(ex);
        }
        finally
        {
            AsmCheck.IsEnabled = true;
        }
    }

    // program → backend JSON (kind contract in core/winapi.py run_program)
    private static JsonNode? NodeJson(ProgNode n)
    {
        switch (n.Kind)
        {
            case "call":
                var o = new JsonObject { ["kind"] = "call", ["api"] = n.Api };
                if (!string.IsNullOrEmpty(n.Module))
                {
                    o["module"] = n.Module;
                }
                var args = new JsonObject();
                foreach (var (k, v) in n.Args)
                {
                    args[k] = v;
                }
                o["args"] = args;
                return o;
            case "repeat":
                return new JsonObject { ["kind"] = "repeat", ["times"] = n.Times, ["body"] = NodesJson(n.Body) };
            case "if":
                return new JsonObject { ["kind"] = "if", ["cond"] = n.Cond, ["then"] = NodesJson(n.Body), ["else"] = NodesJson(n.Else) };
            default:
                return new JsonObject { ["kind"] = n.Kind };
        }
    }

    private static JsonArray NodesJson(List<ProgNode> nodes)
    {
        var arr = new JsonArray();
        foreach (var nd in nodes)
        {
            var j = NodeJson(nd);
            if (j is not null)
            {
                arr.Add(j);
            }
        }
        return arr;
    }

    private async void RunProgram_Click(object sender, RoutedEventArgs e)
    {
        if (_program.Count == 0)
        {
            return;
        }
        try
        {
            var json = new JsonObject { ["program"] = NodesJson(_program) }.ToJsonString();
            var body = await WithLoaderAsync(I18n.T("ui.loading"), async () =>
                await MosLabApi.Instance.PostJsonAsync("api/winapi/run", json));
            using var doc = JsonDocument.Parse(body);
            var root = doc.RootElement;
            _programSessionHost.Children.Clear();
            _programSessionHost.Children.Add(new TextBlock
            {
                Text = I18n.T("win.prg.session", new Dictionary<string, string>
                {
                    ["id"] = root.GetProperty("id").GetString() ?? "",
                    ["ok"] = root.GetProperty("ok").GetRawText(),
                    ["failed"] = root.GetProperty("failed").GetRawText(),
                }),
                FontWeight = Microsoft.UI.Text.FontWeights.SemiBold,
            });
            RenderSession(root, _programSessionHost);
        }
        catch (Exception ex)
        {
            _programSessionHost.Children.Clear();
            _programSessionHost.Children.Add(new TextBlock
            {
                Text = I18n.T("sys.invoke.failed") + ": " + Kit.ErrText(ex),
                FontFamily = new FontFamily("Cascadia Code, Consolas"),
                FontSize = 12,
                TextWrapping = TextWrapping.Wrap,
            });
        }
    }

    private async void HistToggle_Click(object sender, RoutedEventArgs e)
    {
        HistPanel.Visibility = HistPanel.Visibility == Visibility.Visible
            ? Visibility.Collapsed : Visibility.Visible;
        if (HistPanel.Visibility != Visibility.Visible)
        {
            return;
        }
        HistPanel.Children.Clear();
        HistPanel.Children.Add(new TextBlock { Text = I18n.T("ui.loading"), Opacity = 0.6, FontSize = 12 });
        try
        {
            using var doc = await FetchAsync("api/winapi/sessions");
            var list = doc.RootElement.GetProperty("sessions").EnumerateArray().ToList();
            HistPanel.Children.Clear();
            if (list.Count == 0)
            {
                HistPanel.Children.Add(new TextBlock
                {
                    Text = I18n.T("win.hist.empty"),
                    Opacity = 0.6,
                    FontSize = 12,
                });
                return;
            }
            HistPanel.Children.Add(new TextBlock
            {
                Text = I18n.T("win.hist.count", N(list.Count)),
                FontWeight = Microsoft.UI.Text.FontWeights.SemiBold,
            });
            foreach (var s in list)
            {
                HistPanel.Children.Add(new TextBlock
                {
                    Text = I18n.T("win.prg.session", new Dictionary<string, string>
                    {
                        ["id"] = s.GetProperty("id").GetString() ?? "",
                        ["ok"] = s.GetProperty("ok").GetRawText(),
                        ["failed"] = s.GetProperty("failed").GetRawText(),
                    }),
                    FontSize = 12,
                    Opacity = 0.8,
                });
                var sp = new StackPanel { Spacing = 2, Margin = new Thickness(10, 0, 0, 4) };
                RenderSession(s, sp);
                HistPanel.Children.Add(sp);
            }
        }
        catch (Exception ex)
        {
            HistPanel.Children.Clear();
            HistPanel.Children.Add(new TextBlock
            {
                Text = I18n.T("ui.load.failed") + ": " + Kit.ErrText(ex),
                FontSize = 12,
                TextWrapping = TextWrapping.Wrap,
            });
        }
    }

    // ---------------------------------------------------------------- my programs (SQLite persisted)

    private async void SaveProgram_Click(object sender, RoutedEventArgs e)
    {
        if (_program.Count == 0 || _saveBtn is null)
        {
            return;
        }
        var name = _nameBox?.Text.Trim() ?? "";
        if (name.Length == 0)
        {
            name = I18n.T("win.prg.auto.name", new Dictionary<string, string>
            {
                ["time"] = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss"),
            });
        }
        var btn = _saveBtn;
        try
        {
            var json = new JsonObject
            {
                ["name"] = name,
                ["program"] = NodesJson(_program),
                ["asm_text"] = AsmInput.Text,
            }.ToJsonString();
            await WithLoaderAsync(I18n.T("ui.loading"), async () =>
                await MosLabApi.Instance.PostJsonAsync("api/winapi/programs", json));
            if (_nameBox is not null)
            {
                _nameBox.Text = name;
            }
            btn.Content = I18n.T("ui.saved");
        }
        catch
        {
            btn.Content = I18n.T("ui.save.failed");
        }
        await Task.Delay(1600);
        btn.Content = I18n.T("ui.save");
    }

    private async void MyToggle_Click(object sender, RoutedEventArgs e)
    {
        MyPanel.Visibility = MyPanel.Visibility == Visibility.Visible
            ? Visibility.Collapsed : Visibility.Visible;
        if (MyPanel.Visibility != Visibility.Visible)
        {
            return;
        }
        await RenderMyPanelAsync();
    }

    private async Task RenderMyPanelAsync()
    {
        MyPanel.Children.Clear();
        MyPanel.Children.Add(new TextBlock
        {
            Text = I18n.T("win.my.loading"),
            Opacity = 0.6,
            FontSize = 12,
        });
        try
        {
            using var doc = await FetchAsync("api/winapi/programs");
            var list = doc.RootElement.GetProperty("programs").EnumerateArray().ToList();
            MyPanel.Children.Clear();
            if (list.Count == 0)
            {
                MyPanel.Children.Add(new TextBlock
                {
                    Text = I18n.T("win.my.empty"),
                    Opacity = 0.6,
                    FontSize = 12,
                });
                return;
            }
            MyPanel.Children.Add(new TextBlock
            {
                Text = I18n.T("win.my.count", N(list.Count)),
                FontWeight = Microsoft.UI.Text.FontWeights.SemiBold,
            });
            foreach (var p in list)
            {
                MyPanel.Children.Add(MyProgramRow(p));
            }
        }
        catch (Exception ex)
        {
            MyPanel.Children.Clear();
            MyPanel.Children.Add(new TextBlock
            {
                Text = I18n.T("ui.load.failed") + ": " + Kit.ErrText(ex),
                FontSize = 12,
                TextWrapping = TextWrapping.Wrap,
            });
        }
    }

    private FrameworkElement MyProgramRow(JsonElement p)
    {
        var id = p.TryGetProperty("id", out var iv) ? iv.GetInt64() : 0;
        var name = p.TryGetProperty("name", out var nv) ? nv.GetString() ?? "" : "";
        var blocks = p.TryGetProperty("program", out var pv) && pv.ValueKind == JsonValueKind.Array
            ? pv.GetArrayLength() : 0;
        // snapshot now: the source JsonDocument is disposed when the panel render ends
        var progJson = p.TryGetProperty("program", out var pj) && pj.ValueKind == JsonValueKind.Array
            ? pj.GetRawText() : "[]";
        var hasAsm = p.TryGetProperty("asm_text", out var av) && av.ValueKind == JsonValueKind.String
            && (av.GetString() ?? "").Length > 0;
        var updated = p.TryGetProperty("updated_at", out var uv) && uv.ValueKind == JsonValueKind.Number
            ? DateTimeOffset.FromUnixTimeMilliseconds((long)(uv.GetDouble() * 1000)).LocalDateTime
            : DateTimeOffset.MinValue;

        var row = new Grid { ColumnSpacing = 10, Padding = new Thickness(0, 2, 0, 2) };
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

        var nameCol = new StackPanel { Spacing = 1, VerticalAlignment = VerticalAlignment.Center };
        nameCol.Children.Add(new TextBlock
        {
            Text = name,
            FontFamily = new FontFamily("Cascadia Code, Consolas"),
            FontSize = 12,
        });
        nameCol.Children.Add(new TextBlock
        {
            Text = I18n.T("win.my.blocks", N(blocks)) + " · " + updated.ToString("yyyy-MM-dd HH:mm:ss"),
            FontSize = 11,
            Opacity = 0.55,
        });
        row.Children.Add(nameCol);

        async void DelClick(object s, RoutedEventArgs e)
        {
            try
            {
                await MosLabApi.Instance.DeleteAsync($"api/winapi/programs/{id}");
                await RenderMyPanelAsync();
            }
            catch (Exception ex)
            {
                MyPanel.Children.Add(new TextBlock
                {
                    Text = I18n.T("sys.invoke.failed") + ": " + Kit.ErrText(ex),
                    FontSize = 12,
                    TextWrapping = TextWrapping.Wrap,
                });
            }
        }

        var btns = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6 };
        var loadBtn = new Button { Content = new TextBlock { Text = I18n.T("win.my.load"), FontSize = 12 } };
        loadBtn.Click += (_, _) => LoadProgram(progJson);
        var delBtn = new Button
        {
            Content = new TextBlock { Text = I18n.T("win.prg.delete"), FontSize = 12 },
        };
        delBtn.Click += DelClick;
        btns.Children.Add(loadBtn);
        btns.Children.Add(delBtn);
        Grid.SetColumn(btns, 2);
        row.Children.Add(btns);
        return row;
    }

    /// <summary>Load a saved orchestration: deep-copy the block tree into the
    /// canvas and switch to the program view (web loadBtn parity).</summary>
    private void LoadProgram(string progJson)
    {
        _program.Clear();
        using var doc = JsonDocument.Parse(progJson);
        foreach (var nd in NodesFromJson(doc.RootElement))
        {
            _program.Add(nd);
        }
        MyPanel.Visibility = Visibility.Collapsed;
        RefreshProgram();
        Tabs.Select("program");
    }

    private ProgNode? NodeFromJson(JsonElement n)
    {
        var kind = n.TryGetProperty("kind", out var kv) ? kv.GetString() ?? "" : "";
        ProgNode nd;
        switch (kind)
        {
            case "call":
                nd = new ProgNode
                {
                    Kind = "call",
                    Api = n.TryGetProperty("api", out var av) ? av.GetString() ?? "" : "",
                    Module = n.TryGetProperty("module", out var mv) && mv.ValueKind == JsonValueKind.String
                        ? mv.GetString() : null,
                };
                if (n.TryGetProperty("args", out var args) && args.ValueKind == JsonValueKind.Object)
                {
                    foreach (var a in args.EnumerateObject())
                    {
                        nd.Args[a.Name] = a.Value.ValueKind == JsonValueKind.String
                            ? a.Value.GetString() ?? "" : a.Value.GetRawText();
                    }
                }
                break;
            case "repeat":
                nd = new ProgNode { Kind = "repeat" };
                nd.Times = n.TryGetProperty("times", out var tv)
                    ? (tv.ValueKind == JsonValueKind.String ? tv.GetString() ?? "" : tv.GetRawText()) : "3";
                nd.Body.AddRange(NodesFromJson(n.GetProperty("body")));
                break;
            case "if":
                nd = new ProgNode { Kind = "if" };
                nd.Cond = n.TryGetProperty("cond", out var cv)
                    ? (cv.ValueKind == JsonValueKind.String ? cv.GetString() ?? "" : cv.GetRawText()) : "";
                nd.Body.AddRange(NodesFromJson(n.GetProperty("then")));
                nd.Else.AddRange(NodesFromJson(n.GetProperty("else")));
                break;
            case "break":
            case "continue":
                nd = new ProgNode { Kind = kind };
                break;
            default:
                return null;
        }
        nd.Uid = ++_uidSeq;
        return nd;
    }

    private List<ProgNode> NodesFromJson(JsonElement arr)
    {
        var nodes = new List<ProgNode>();
        foreach (var n in arr.EnumerateArray())
        {
            var nd = NodeFromJson(n);
            if (nd is not null)
            {
                nodes.Add(nd);
            }
        }
        return nodes;
    }

    // ---------------------------------------------------------------- assembler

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
            AsmChip.Text = $"{I18n.T("win.asm.bytes")}  {bytesHex}  ({root.GetProperty("size").GetInt32()})";
            DataLink.Inspect(AsmChip, "x:" + bytesHex.Replace(" ", ""));

            AsmCode.SetRows(root.GetProperty("roundtrip").EnumerateArray()
                .Select(r => new CodeRow(
                    Kit.HexAddr(r.GetProperty("rva").GetInt64(), 8),
                    r.GetProperty("bytes").GetString() ?? "",
                    r.GetProperty("mnemonic").GetString() ?? "",
                    r.GetProperty("op").GetString() ?? "")));
        }
        catch (Exception ex)
        {
            AsmChip.Text = I18n.T("ui.load.failed") + ": " + Kit.ErrText(ex);
            AsmCode.Rows.Clear();
        }
        finally
        {
            AsmGo.IsEnabled = true;
        }
    }

    // ---------------------------------------------------------------- shared builders

    private static FrameworkElement Badge(string text, bool accent)
    {
        var border = new Border
        {
            Padding = new Thickness(8, 2, 8, 2),
            CornerRadius = new CornerRadius(10),
            VerticalAlignment = VerticalAlignment.Center,
            Background = accent
                ? (Brush)Application.Current.Resources["AccentFillColorDefaultBrush"]
                : new SolidColorBrush(Windows.UI.Color.FromArgb(40, 128, 128, 128)),
        };
        border.Child = new TextBlock
        {
            Text = text,
            FontSize = 11,
            Foreground = accent ? new SolidColorBrush(Microsoft.UI.Colors.Black)
                : new SolidColorBrush(Windows.UI.Color.FromArgb(200, 255, 255, 255)),
        };
        return border;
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
}
