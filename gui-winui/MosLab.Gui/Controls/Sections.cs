using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using MosLab.Gui.Helpers;
using MosLab.Gui.Services;

namespace MosLab.Gui.Controls;

/* Smart accordion, ported from web/kit.js accordion() (the fatsim reference
 * semantics). Per-section size drives the mutex rules:
 * - opening an lg section collapses every other section, and all closed
 *   sections merge into one collapsible bar row (label + one button per
 *   closed section; a bar click opens the target and re-merges);
 * - opening a small section only collapses the lg sections, other small
 *   ones keep their state;
 * - all collapsed: no bar, independent toggles.
 *
 * Bar buttons read the live open-state records, never element ids (the
 * dataset.open lesson). GUI sub-function organization defaults to PageTabs;
 * Sections is for pages whose tall sections stack vertically. */

public sealed class Sections : StackPanel
{
    public enum SectionSize { Sm, Lg }

    private sealed record Sec(string Key, string Title, FrameworkElement Content, SectionSize Size, Button Head, Grid Body);

    private readonly List<Sec> _secs = new();
    private Grid? _bar;

    /// <summary>Run after a bar button opens a section (web onBarOpen).</summary>
    public event Action<string>? BarOpened;

    /// <summary>Run after a head click toggles its section (web afterToggle).</summary>
    public event Action<string, bool>? AfterToggle;

    public Sections() { Spacing = 10; }

    public void AddSection(string key, string title, FrameworkElement content, SectionSize size = SectionSize.Sm)
    {
        var head = new Button
        {
            Content = title,
            HorizontalAlignment = HorizontalAlignment.Stretch,
            HorizontalContentAlignment = HorizontalAlignment.Left,
            CornerRadius = new CornerRadius(6, 6, 0, 0),
        };
        var body = new Grid
        {
            Visibility = Visibility.Collapsed,
            BorderBrush = (Brush)Application.Current.Resources["CardStrokeColorDefaultBrush"],
            BorderThickness = new Thickness(1, 0, 1, 1),
            CornerRadius = new CornerRadius(0, 0, 6, 6),
            Padding = new Thickness(12),
        };
        body.Children.Add(content);
        Children.Add(head);
        Children.Add(body);
        head.Click += (_, _) =>
        {
            bool wasOpen = body.Visibility == Visibility.Visible;
            if (!wasOpen)
            {
                foreach (var s in _secs)
                {
                    if (s.Key == key) continue;
                    // opening an lg section closes everything; a small one only
                    // collapses the lg sections, other small ones stay as they are
                    if (size == SectionSize.Lg || s.Size == SectionSize.Lg) Collapse(s);
                }
            }
            if (wasOpen) Collapse(_secs.First(s => s.Key == key));
            else Expand(_secs.First(s => s.Key == key));
            Apply();
            AfterToggle?.Invoke(key, !wasOpen);
        };
        _secs.Add(new Sec(key, title, content, size, head, body));
    }

    private static void Expand(Sec s) => s.Body.Visibility = Visibility.Visible;
    private static void Collapse(Sec s) => s.Body.Visibility = Visibility.Collapsed;

    private void Apply()
    {
        RemoveBar();
        foreach (var s in _secs) s.Body.Visibility = Visibility.Collapsed;
        bool anyLgOpen = _secs.Any(s => s.Size == SectionSize.Lg && s.Body.Visibility == Visibility.Visible);
        if (!anyLgOpen) return;

        var closed = _secs.Where(s => s.Body.Visibility != Visibility.Visible).ToList();
        foreach (var s in closed) Collapse(s);

        _bar = new Grid { ColumnSpacing = 8 };
        _bar.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        foreach (var _ in closed) _bar.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

        var label = new TextBlock
        {
            Text = I18n.T("ui.collapse.bar"),
            VerticalAlignment = VerticalAlignment.Center,
            Opacity = 0.6,
        };
        _bar.Children.Add(label);
        for (int i = 0; i < closed.Count; i++)
        {
            var sec = closed[i];
            var btn = new Button { Content = sec.Title };
            Grid.SetColumn(btn, i + 1);
            btn.Click += (_, _) =>
            {
                foreach (var s in _secs) Collapse(s);
                Expand(sec);
                Apply();
                BarOpened?.Invoke(sec.Key);
            };
            _bar.Children.Add(btn);
        }
        Children.Add(_bar);
        // collapsed sections keep no visible body; hide their headers too while merged
        foreach (var s in closed) s.Head.Visibility = Visibility.Collapsed;
    }

    private void RemoveBar()
    {
        if (_bar is not null)
        {
            Children.Remove(_bar);
            _bar = null;
        }
        foreach (var s in _secs) s.Head.Visibility = Visibility.Visible;
    }
}
