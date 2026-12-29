using System.Text.Json;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Controls.Primitives;
using MosLab.Gui.Helpers;
using MosLab.Gui.Services;

namespace MosLab.Gui.Controls;

/* taskmgr-style process picker, ported from web/procPicker.js (shared by
 * Address Space / Scheduling). Searchable (PID / image name / process name),
 * three-key sorting, friendly names (FileDescription) loaded progressively in
 * the background. The process list is fetched on demand: in lazy mode the
 * full system enumeration is requested only when the popup first expands
 * (zero mount cost, honoring the compute-scheduling discipline); in non-lazy
 * mode it is fetched immediately at mount (deep links need a target).
 *
 * API contract: GET /api/addrspace/processes -> { items:[{pid,name,desc}], self, desc_ready } */

public sealed class ProcPicker : Grid
{
    private sealed record ProcRow(int Pid, string Name, string Desc);

    private readonly Button _pickBtn = new();
    private readonly TextBox _search = new();
    private readonly ListView _list = new();
    private readonly TextBlock _footer = new() { FontSize = 11, Opacity = 0.55 };
    private readonly ToggleButton _sortPid = new();
    private readonly ToggleButton _sortImage = new();
    private readonly ToggleButton _sortDesc = new();

    private List<ProcRow>? _procs;
    private bool _descReady;
    private bool _loaded;
    private bool _loading;
    private int _selfPid;
    private int _descTries;
    private string _sortKey = "image";
    private int? _targetPid;
    private string _targetName = "";

    /// <summary>Fetch the process list only when the popup first expands.</summary>
    public bool Lazy { get; set; }

    /// <summary>Initial target (falls back to the service's own process).</summary>
    public int? DefaultPid { get; set; }

    /// <summary>(pid, name) callback on explicit user selection.</summary>
    public event Action<int, string>? Picked;

    /// <summary>Callback when the process list is first ready (default target included).</summary>
    public event Action? ListLoaded;

    private static MosLabApi Api => MosLabApi.Instance;

    public ProcPicker()
    {
        Children.Add(_pickBtn);
        var flyout = new Flyout { Placement = FlyoutPlacementMode.Bottom };

        _pickBtn.MinWidth = 200;
        _pickBtn.Content = new TextBlock { Text = "\u2026" };
        _pickBtn.Flyout = flyout;
        flyout.Opening += (_, _) =>
        {
            if (flyout.Content is null)
            {
                flyout.Content = BuildPopup();
            }
            _search.Text = "";
            RenderSortBtns();
            RenderList("");
            EnsureLoaded();
        };
    }

    private FrameworkElement BuildPopup()
    {
        var root = new StackPanel { Width = 460 };
        _search.PlaceholderText = I18n.T("as.pick.search.ph");
        _search.TextChanged += (_, _) => RenderList(_search.Text);

        var sorts = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6, Margin = new Thickness(0, 6, 0, 6) };
        _sortPid.Content = I18n.T("as.pick.sort.pid");
        _sortImage.Content = I18n.T("as.pick.sort.image");
        _sortDesc.Content = I18n.T("as.pick.sort.desc");
        ToolTipService.SetToolTip(_sortPid, I18n.T("as.pick.sort.pid.tip"));
        ToolTipService.SetToolTip(_sortImage, I18n.T("as.pick.sort.image.tip"));
        ToolTipService.SetToolTip(_sortDesc, I18n.T("as.pick.sort.desc.tip"));
        foreach (var (b, key) in new[] { (_sortPid, "pid"), (_sortImage, "image"), (_sortDesc, "desc") })
        {
            b.Tag = key;
            b.Checked += (_, _) => { _sortKey = key; RenderSortBtns(); RenderList(_search.Text); };
            b.Click += (_, _) => { if (!b.IsChecked == true) b.IsChecked = true; };
            sorts.Children.Add(b);
        }
        _sortImage.IsChecked = true;

        var head = new Grid { Margin = new Thickness(0, 2, 0, 2), Opacity = 0.6 };
        head.Children.Add(ColText(I18n.T("as.pick.col.pid"), 0, 56));
        head.Children.Add(ColText(I18n.T("as.pick.col.name"), 1, GridLength.Auto));
        head.Children.Add(ColText(I18n.T("as.pick.col.image"), 2, new GridLength(1, GridUnitType.Star)));

        _list.Height = 320;
        _list.SelectionMode = Microsoft.UI.Xaml.Controls.ListViewSelectionMode.Single;

        root.Children.Add(_search);
        root.Children.Add(sorts);
        root.Children.Add(head);
        root.Children.Add(_list);
        root.Children.Add(_footer);
        return root;
    }

    private static FrameworkElement ColText(string text, int col, object width)
    {
        var tb = new TextBlock { Text = text, FontSize = 11 };
        var g = new Grid();
        // Convert.ToDouble (not a direct unbox): callers pass int literals, and
        // unboxing a boxed int to double throws InvalidCastException
        if (width is GridLength gl) g.ColumnDefinitions.Add(new ColumnDefinition { Width = gl });
        else g.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(System.Convert.ToDouble(width)) });
        g.ColumnDefinitions.Add(new ColumnDefinition());
        Grid.SetColumn(tb, col);
        g.Children.Add(tb);
        return g;
    }

    private void RenderSortBtns()
    {
        _sortPid.IsChecked = _sortKey == "pid";
        _sortImage.IsChecked = _sortKey == "image";
        _sortDesc.IsChecked = _sortKey == "desc";
    }

    private List<ProcRow> SortProcs(IEnumerable<ProcRow> items)
    {
        // Processes that can't be opened (access denied / unnamed) always sort to the tail
        static int Tail(ProcRow p) => p.Name == I18n.T("as.pick.denied") || p.Name.Length == 0 ? 1 : 0;
        var arr = items.ToList();
        if (_sortKey == "pid")
        {
            arr.Sort((a, b) => Tail(a) - Tail(b) != 0 ? Tail(a) - Tail(b) : a.Pid - b.Pid);
        }
        else if (_sortKey == "desc")
        {
            arr.Sort((a, b) =>
            {
                int t = Tail(a) - Tail(b);
                if (t != 0) return t;
                int noDesc = (a.Desc.Length == 0).CompareTo(b.Desc.Length == 0);
                if (noDesc != 0) return noDesc;
                int d = string.Compare(a.Desc, b.Desc, StringComparison.OrdinalIgnoreCase);
                if (d != 0) return d;
                d = string.Compare(a.Name, b.Name, StringComparison.OrdinalIgnoreCase);
                return d != 0 ? d : a.Pid - b.Pid;
            });
        }
        else
        {
            arr.Sort((a, b) =>
            {
                int t = Tail(a) - Tail(b);
                if (t != 0) return t;
                int d = string.Compare(a.Name, b.Name, StringComparison.OrdinalIgnoreCase);
                return d != 0 ? d : a.Pid - b.Pid;
            });
        }
        return arr;
    }

    private void RenderList(string filter)
    {
        if (_procs is null) return;
        var q = (filter ?? "").Trim().ToLowerInvariant();
        IEnumerable<ProcRow> items = SortProcs(_procs);
        if (q.Length > 0)
        {
            // Match PID / image name / process name (friendly name)
            items = items.Where(p =>
                p.Pid.ToString().Contains(q) ||
                p.Name.ToLowerInvariant().Contains(q) ||
                p.Desc.ToLowerInvariant().Contains(q));
        }
        var arr = items.ToList();
        var rows = new List<FrameworkElement>(Math.Min(arr.Count, 301));
        foreach (var p in arr.Take(300))
        {
            bool sel = p.Pid == _targetPid;
            var g = new Grid
            {
                Padding = new Thickness(8, 4, 8, 4),
                Background = sel
                    ? (Brush)Application.Current.Resources["ControlFillColorSecondaryBrush"]
                    : new SolidColorBrush(Microsoft.UI.Colors.Transparent),
            };
            g.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(56) });
            g.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            g.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1.4, GridUnitType.Star) });

            var pid = new TextBlock { Text = p.Pid.ToString(), FontSize = 12, Opacity = 0.7 };
            var nm = new TextBlock
            {
                Text = p.Desc.Length > 0 ? p.Desc : p.Name,
                FontSize = 12,
                TextTrimming = TextTrimming.CharacterEllipsis,
            };
            ToolTipService.SetToolTip(nm, p.Desc.Length > 0 ? p.Desc : p.Name);
            var img = new TextBlock
            {
                Text = p.Name,
                FontSize = 12,
                FontFamily = new FontFamily("Cascadia Code, Consolas"),
                TextTrimming = TextTrimming.CharacterEllipsis,
                Opacity = 0.7,
            };
            ToolTipService.SetToolTip(img, p.Name);
            Grid.SetColumn(pid, 0);
            Grid.SetColumn(nm, 1);
            Grid.SetColumn(img, 2);
            g.Children.Add(pid);
            g.Children.Add(nm);
            g.Children.Add(img);
            g.PointerPressed += (_, _) =>
            {
                SetTarget(p.Pid, p.Name);
                if (_pickBtn.Flyout is Flyout f) f.Hide();
                Picked?.Invoke(p.Pid, p.Name);
            };
            // process rows are handoff containers (right-tap → Send to, web data-handoff)
            DataLink.Sendable(g, "process", new { pid = p.Pid, name = p.Name });
            rows.Add(g);
        }
        if (arr.Count > 300)
        {
            rows.Add(new TextBlock
            {
                Text = I18n.T("as.pick.more", new Dictionary<string, string> { ["n"] = (arr.Count - 300).ToString() }),
                FontSize = 11,
                Opacity = 0.55,
                Margin = new Thickness(8, 4, 0, 4),
            });
        }
        else if (arr.Count == 0)
        {
            rows.Add(new TextBlock { Text = I18n.T("as.pick.none"), FontSize = 11, Opacity = 0.55, Margin = new Thickness(8, 4, 0, 4) });
        }
        if (arr.Count > 0 && !_descReady)
        {
            rows.Add(new TextBlock { Text = I18n.T("as.pick.desc.pending"), FontSize = 11, Opacity = 0.55, Margin = new Thickness(8, 4, 0, 4) });
        }
        _list.ItemsSource = rows;
        _footer.Text = $"{arr.Count} / {_procs.Count}";
    }

    private void SetTarget(int? pid, string name = "")
    {
        _targetPid = pid;
        _targetName = pid is not null ? (name.Length > 0 ? name : NameOf(pid.Value)) : "";
        _pickBtn.Content = new TextBlock
        {
            Text = pid is null ? "\u2026" : $"{pid} \u00b7 {(_targetName.Length > 0 ? _targetName : "\u2026")}",
            TextTrimming = TextTrimming.CharacterEllipsis,
        };
    }

    /// <summary>Current target (null pid = none yet).</summary>
    public (int? Pid, string Name) GetTarget() => (_targetPid, _targetName);

    public void SetTargetExternal(int? pid, string name) => SetTarget(pid, name);

    private string NameOf(int pid)
        => _procs?.FirstOrDefault(p => p.Pid == pid)?.Name ?? "";

    private void ApplyProcs(JsonDocument doc)
    {
        var root = doc.RootElement;
        var items = new List<ProcRow>();
        if (root.TryGetProperty("items", out var arr) && arr.ValueKind == JsonValueKind.Array)
        {
            foreach (var it in arr.EnumerateArray())
            {
                int pid = it.TryGetProperty("pid", out var pv) && pv.ValueKind == JsonValueKind.Number ? pv.GetInt32() : 0;
                string name = it.TryGetProperty("name", out var nv) ? nv.GetString() ?? "" : "";
                string desc = it.TryGetProperty("desc", out var dv) ? dv.GetString() ?? "" : "";
                items.Add(new ProcRow(pid, name, desc));
            }
        }
        _procs = items;
        _descReady = root.TryGetProperty("desc_ready", out var dr) && dr.ValueKind == JsonValueKind.True;
        _selfPid = root.TryGetProperty("self", out var sv) && sv.ValueKind == JsonValueKind.Number ? sv.GetInt32() : 0;
    }

    /// <summary>Background refetch: one follow-up fetch merges friendly names after desc_ready.</summary>
    private async void PollDesc()
    {
        if (_procs is null || _descReady || _descTries >= 4) return;
        _descTries++;
        await Task.Delay(2500);
        try
        {
            var doc = JsonDocument.Parse(await Api.GetStringAsync("api/addrspace/processes"));
            ApplyProcs(doc);
            RenderList(_search.Text);
            PollDesc();
        }
        catch
        {
            // background refetch failure doesn't affect the main flow
        }
    }

    private async void EnsureLoaded()
    {
        if (_loaded || _loading) return;
        _loading = true;
        try
        {
            ApplyProcs(JsonDocument.Parse(await Api.GetStringAsync("api/addrspace/processes")));
            _loaded = true;
            _loading = false;
            if (_targetPid is null)
            {
                var pid = DefaultPid ?? _selfPid;
                SetTarget(pid, NameOf(pid));
                // the auto-default is a real selection: the host page must load it
                // (web procPicker preselects the self process and pages mount with it)
                Picked?.Invoke(pid, NameOf(pid));
            }
            ListLoaded?.Invoke();
            RenderList(_search.Text);
            PollDesc();
        }
        catch (Exception ex)
        {
            _loading = false;
            _pickBtn.Content = new TextBlock { Text = I18n.T("as.pick.load.failed"), FontSize = 12 };
            _footer.Text = Kit.ErrText(ex);
        }
    }

    /// <summary>Mount hook: in non-lazy mode fetch immediately (deep links need a target).</summary>
    public void Mount()
    {
        if (!Lazy) EnsureLoaded();
        else if (DefaultPid is not null && DefaultPid.Value != 0) SetTarget(DefaultPid.Value, "");
    }
}
