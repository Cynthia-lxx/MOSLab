using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using MosLab.Gui.Helpers;

namespace MosLab.Gui.Controls;

/// <summary>
/// Tool-style tab strip (mirrors the web ui-tabs pattern: text labels + selection
/// indicator, no boxed buttons, no accordion). Hosts content panes; switching is
/// visibility-based so pane state (scroll position, selection) survives tab swaps.
///
/// Two registration modes:
/// - Declarative (preferred): declare panes as direct XAML children and set the
///   attached <c>PageTabs.Title</c> / <c>PageTabs.TabTag</c> / <c>PageTabs.Selected</c>
///   properties; panes are adopted into the tab host automatically on Loaded.
/// - Programmatic: call AddTab(title, pane, tag, selected) from code-behind.
/// Do not mix both on one instance.
/// </summary>
public sealed class PageTabs : Grid
{
    private readonly SelectorBar _bar = new();
    private readonly Grid _host = new();
    private readonly List<(SelectorBarItem Item, FrameworkElement Pane)> _panes = new();
    private bool _adopted;

    /// <summary>Raised after the visible pane switches; tag identifies the tab.</summary>
    public event EventHandler<string>? SelectionChanged;

    public static readonly DependencyProperty TitleProperty = DependencyProperty.RegisterAttached(
        "Title", typeof(string), typeof(PageTabs), new PropertyMetadata(null));

    public static string GetTitle(FrameworkElement element) => (string)element.GetValue(TitleProperty);
    public static void SetTitle(FrameworkElement element, string value) => element.SetValue(TitleProperty, value);

    public static readonly DependencyProperty TabTagProperty = DependencyProperty.RegisterAttached(
        "TabTag", typeof(string), typeof(PageTabs), new PropertyMetadata(null));

    public static string GetTabTag(FrameworkElement element) => (string)element.GetValue(TabTagProperty);
    public static void SetTabTag(FrameworkElement element, string value) => element.SetValue(TabTagProperty, value);

    public static readonly DependencyProperty SelectedProperty = DependencyProperty.RegisterAttached(
        "Selected", typeof(bool), typeof(PageTabs), new PropertyMetadata(false));

    public static bool GetSelected(FrameworkElement element) => (bool)element.GetValue(SelectedProperty);
    public static void SetSelected(FrameworkElement element, bool value) => element.SetValue(SelectedProperty, value);

    public PageTabs()
    {
        RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Auto) });
        RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
        _bar.Margin = new Thickness(0, 8, 0, 6);
        _bar.SelectionChanged += OnBarChanged;
        Children.Add(_bar);
        _host.SetValue(Grid.RowProperty, 1);
        Children.Add(_host);
        Loaded += (_, _) => AdoptDeclaredPanes();
    }

    /// <summary>Register a pane. Later tab marked selected wins (first selected by default).</summary>
    public void AddTab(string title, FrameworkElement pane, string? tag = null, bool selected = false)
    {
        _adopted = true; // programmatic mode: skip XAML adoption
        Register(pane, title, tag ?? title, selected);
    }

    private void Register(FrameworkElement pane, string title, string tag, bool selected)
    {
        var item = new SelectorBarItem { Text = title, Tag = tag };
        _bar.Items.Add(item);
        pane.Visibility = Visibility.Collapsed;
        _host.Children.Add(pane);
        _panes.Add((item, pane));

        if (selected || _bar.SelectedItem is null)
        {
            _bar.SelectedItem = item;
        }
    }

    // XAML-declared children land in this Grid's own Children (after _bar/_host);
    // move them into the host and turn each into a tab.
    private void AdoptDeclaredPanes()
    {
        if (_adopted)
        {
            return;
        }
        _adopted = true;

        var declared = Children.OfType<FrameworkElement>()
            .Where(c => !ReferenceEquals(c, _bar) && !ReferenceEquals(c, _host))
            .ToList();
        foreach (var pane in declared)
        {
            // panes were parented to this Grid by the XAML parser; detach before
            // re-parenting into the host (an element can only have one parent)
            Children.Remove(pane);
            var title = GetTitle(pane) ?? pane.Name;
            if (string.IsNullOrEmpty(title))
            {
                title = $"Tab {_panes.Count + 1}";
            }
            Register(pane, title, GetTabTag(pane) ?? title, GetSelected(pane));
        }
    }

    private void OnBarChanged(SelectorBar sender, SelectorBarSelectionChangedEventArgs args)
    {
        var tag = SelectedTag;
        foreach (var (item, pane) in _panes)
        {
            if (item == sender.SelectedItem)
            {
                pane.Visibility = Visibility.Visible;
                // in-page tab swap: quick fade-in entrance on the activated pane
                Motion.Enter(pane, 150, 4);
            }
            else
            {
                pane.Visibility = Visibility.Collapsed;
            }
        }
        if (tag is not null)
        {
            SelectionChanged?.Invoke(this, tag);
        }
    }

    public string? SelectedTag => (_bar.SelectedItem?.Tag as string);

    /// <summary>Programmatic tab switch by tag (no-op when the tag is unknown).</summary>
    public void Select(string tag)
    {
        foreach (var item in _bar.Items)
        {
            if ((item.Tag as string) == tag && !ReferenceEquals(item, _bar.SelectedItem))
            {
                _bar.SelectedItem = item;
                return;
            }
        }
    }
}
