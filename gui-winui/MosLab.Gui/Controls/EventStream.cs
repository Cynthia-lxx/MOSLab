using Microsoft.UI.Dispatching;
using System.Collections.ObjectModel;
using System.Collections.Specialized;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;

namespace MosLab.Gui.Controls;

/* Live event stream: capped newest-first container with diff updates, ported
 * from web/kit.js streamRows (fswatch / inputdisp style). Retained rows keep
 * their element, so entrance animations never replay for rows already shown.
 *
 * Three entry paths, three treatments:
 * - RenderAll: full (re)build with the staggered full entrance;
 * - AddBatch:  live ingest, only genuinely new rows animate (subtler diff
 *              entrance), retained rows untouched, scroll offset preserved;
 * - ApplyFilter: visibility toggles only; newly revealed rows get the diff
 *              entrance, everything else stays exactly as it was.
 *
 * makeRow(ev) must NOT add any entrance class itself; entrance handling is
 * owned here (same contract as the web version). */

/// <summary>Base event row; pages stamp Seq (web: el.dataset.seq).</summary>
public abstract record StreamEvent
{
    public string Seq { get; init; } = "";
    public bool Off { get; set; }   // filtered-out flag, mirrored on the container
}

public sealed class EventStream<T> : ListView where T : StreamEvent
{
    private readonly Dictionary<string, FrameworkElement> _nodes = new();
    private readonly ObservableCollection<FrameworkElement> _items = new();

    /// <summary>Row factory (web makeRow); must not apply entrance effects.</summary>
    public Func<T, FrameworkElement>? MakeRow { get; set; }

    /// <summary>Filter predicate for the visible/revealed rows (web visible()).</summary>
    public Func<T, bool> Visible { get; set; } = _ => true;

    /// <summary>Retained-row cap (web cap = 300).</summary>
    public int Cap { get; set; } = 300;

    public EventStream()
    {
        ItemsSource = _items;
        _items.CollectionChanged += OnCollectionChanged;
        SelectionMode = Microsoft.UI.Xaml.Controls.ListViewSelectionMode.None;
    }

    private void OnCollectionChanged(object? sender, NotifyCollectionChangedEventArgs e)
    {
        if (e.Action != NotifyCollectionChangedAction.Add || e.NewItems is null) return;
        // diff entrance on live prepends: new items fade in via the theme transition
        if (ItemContainerTransitions.Count == 0)
        {
            ItemContainerTransitions.Add(new Microsoft.UI.Xaml.Media.Animation.AddDeleteThemeTransition());
        }
    }

    private void Trim()
    {
        while (_items.Count > Cap)
        {
            var el = _items[^1];
            _nodes.Remove(GetSeq(el));
            _items.RemoveAt(_items.Count - 1);
        }
    }

    private static string GetSeq(FrameworkElement el) => (string)el.Tag;

    private FrameworkElement Mount(T ev, string entrance, double delayMs)
    {
        var el = _nodes.TryGetValue(ev.Seq, out var prev) ? prev : (MakeRow ?? throw new InvalidOperationException("MakeRow not set"))(ev);
        el.Tag = ev.Seq;
        // replace any stale duplicate node elsewhere in the list (web: prev.el.remove())
        if (_nodes.ContainsKey(ev.Seq))
        {
            var idx = _items.IndexOf(el);
            if (idx >= 0) _items.RemoveAt(idx);
        }
        _nodes[ev.Seq] = el;
        _items.Insert(0, el);
        el.Opacity = ev.Off ? 0.15 : 1;
        if (entrance.Length > 0 && !ev.Off && MosLab.Gui.Helpers.Motion.Scale > 0)
        {
            el.Opacity = 0;
            var timer = Microsoft.UI.Dispatching.DispatcherQueue.GetForCurrentThread().CreateTimer();
            timer.Interval = MosLab.Gui.Helpers.Motion.Dur(delayMs);
            timer.IsRepeating = false;
            timer.Tick += (_, _) =>
            {
                var sb = new Microsoft.UI.Xaml.Media.Animation.Storyboard();
                var fade = new Microsoft.UI.Xaml.Media.Animation.DoubleAnimation { From = 0, To = 1, Duration = MosLab.Gui.Helpers.Motion.Dur(140) };
                Microsoft.UI.Xaml.Media.Animation.Storyboard.SetTarget(fade, el);
                Microsoft.UI.Xaml.Media.Animation.Storyboard.SetTargetProperty(fade, "Opacity");
                sb.Children.Add(fade);
                sb.Begin();
            };
            timer.Start();
        }
        return el;
    }

    /// <summary>Full (re)build: initial mount or session resume; staggered entrance.</summary>
    public void RenderAll(IEnumerable<T> evs)
    {
        _nodes.Clear();
        _items.Clear();
        var recent = evs.TakeLast(Cap).Reverse();   // newest first
        int i = 0;
        foreach (var ev in recent)
        {
            var el = (MakeRow ?? throw new InvalidOperationException("MakeRow not set"))(ev);
            el.Tag = ev.Seq;
            var off = !Visible(ev);
            ev.Off = off;
            if (!off && MosLab.Gui.Helpers.Motion.Scale > 0)
            {
                el.Opacity = 0;
                var delay = Math.Min(i, 16) * 20;
                var timer = Microsoft.UI.Dispatching.DispatcherQueue.GetForCurrentThread().CreateTimer();
                timer.Interval = MosLab.Gui.Helpers.Motion.Dur(delay);
                timer.IsRepeating = false;
                timer.Tick += (_, _) =>
                {
                    var sb = new Microsoft.UI.Xaml.Media.Animation.Storyboard();
                    var fade = new Microsoft.UI.Xaml.Media.Animation.DoubleAnimation { From = 0, To = 1, Duration = MosLab.Gui.Helpers.Motion.Dur(140) };
                    Microsoft.UI.Xaml.Media.Animation.Storyboard.SetTarget(fade, el);
                    Microsoft.UI.Xaml.Media.Animation.Storyboard.SetTargetProperty(fade, "Opacity");
                    sb.Children.Add(fade);
                    sb.Begin();
                };
                timer.Start();
                i++;
            }
            else
            {
                el.Opacity = 1;
            }
            _nodes[ev.Seq] = el;
            _items.Add(el);
        }
    }

    /// <summary>Live ingest, evs oldest→newest; prepending in order leaves the newest
    /// on top. Filtered-out rows are kept hidden so a later filter switch reveals
    /// them without rebuilding. Returns the number of visible rows added.</summary>
    public int AddBatch(IEnumerable<T> evs)
    {
        var list = evs.ToList();
        if (list.Count == 0) return 0;
        var sv = FindDescendant<ScrollViewer>(this);
        bool atTop = sv is null || sv.VerticalOffset <= 1;
        double prevH = sv?.ScrollableHeight ?? 0;
        int shown = 0;
        int n = list.Count;
        for (int j = 0; j < n; j++)
        {
            var ev = list[j];
            ev.Off = !Visible(ev);
            if (!ev.Off) shown++;
            Mount(ev, ev.Off ? "" : "diff", ev.Off ? 0 : Math.Min(n - 1 - j, 16) * 20);
        }
        Trim();
        // keep the viewport anchored when not at the top
        if (!atTop && shown > 0 && sv is not null)
        {
            double delta = (sv.ScrollableHeight - prevH);
            if (delta > 0) sv.ChangeView(null, sv.VerticalOffset + delta, null, disableAnimation: true);
        }
        return shown;
    }

    /// <summary>Filter switch with typed events: visibility toggles over retained
    /// rows only; rows that become visible get the diff entrance, dimmed rows
    /// keep their identity stable instead of being removed.</summary>
    public int ApplyFilter(IEnumerable<T> retained)
    {
        int revealed = 0;
        foreach (var ev in retained)
        {
            if (!_nodes.TryGetValue(ev.Seq, out var el)) continue;
            bool show = Visible(ev);
            bool offNow = !show;
            if (!offNow && ev.Off)
            {
                ev.Off = false;
                var idx = _items.IndexOf(el);
                if (idx >= 0)
                {
                    _items.RemoveAt(idx);
                    Mount(ev, MosLab.Gui.Helpers.Motion.Scale > 0 ? "diff" : "", 0);
                }
                revealed++;
            }
            else if (offNow && !ev.Off)
            {
                ev.Off = true;
                el.Opacity = 0.15;   // dimmed rather than removed keeps row identity stable
            }
        }
        return revealed;
    }

    /// <summary>Drop everything (clear button, restart).</summary>
    public void Reset()
    {
        _nodes.Clear();
        _items.Clear();
    }

    private static TDesc? FindDescendant<TDesc>(DependencyObject root) where TDesc : DependencyObject
    {
        int count = Microsoft.UI.Xaml.Media.VisualTreeHelper.GetChildrenCount(root);
        for (int i = 0; i < count; i++)
        {
            var child = Microsoft.UI.Xaml.Media.VisualTreeHelper.GetChild(root, i);
            if (child is TDesc hit) return hit;
            var deep = FindDescendant<TDesc>(child);
            if (deep is not null) return deep;
        }
        return null;
    }
}
