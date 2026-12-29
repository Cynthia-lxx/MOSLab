using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Media;

namespace MosLab.Gui.Controls;

/// <summary>
/// Single-select filter chip row with counts (census-style). Horizontally scrollable
/// with a visible-on-overflow scrollbar so clipped chips are always discoverable.
/// Composed (WinUI ScrollViewer is sealed): Grid → ScrollViewer → chip strip.
/// </summary>
public sealed class ChipBar : Grid
{
    private readonly StackPanel _panel = new() { Orientation = Orientation.Horizontal, Spacing = 6 };

    /// <summary>Raised with the newly selected chip key.</summary>
    public event EventHandler<string>? SelectionChanged;

    public ChipBar()
    {
        var scroll = new ScrollViewer
        {
            HorizontalScrollMode = ScrollMode.Auto,
            HorizontalScrollBarVisibility = ScrollBarVisibility.Auto,
            VerticalScrollBarVisibility = ScrollBarVisibility.Disabled,
            Content = _panel,
        };
        Children.Add(scroll);
    }

    /// <summary>Replace the chip set; keys are stable identifiers, selectedKey pre-checks one chip.</summary>
    public void SetChips(IReadOnlyList<(string Key, string Label, int Count)> chips, string selectedKey)
    {
        _panel.Children.Clear();
        foreach (var (key, label, count) in chips)
        {
            var content = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6 };
            content.Children.Add(new TextBlock { Text = label });
            content.Children.Add(new TextBlock { Text = count.ToString(), Opacity = 0.6, FontSize = 11 });

            var chip = new ToggleButton
            {
                Content = content,
                Padding = new Thickness(10, 2, 10, 2),
                CornerRadius = new CornerRadius(12),
                IsChecked = key == selectedKey,
                Tag = key,
            };
            chip.Click += OnChipClick;
            _panel.Children.Add(chip);
        }
    }

    private void OnChipClick(object sender, RoutedEventArgs e)
    {
        if (sender is ToggleButton chip && chip.Tag is string key)
        {
            foreach (var other in _panel.Children.OfType<ToggleButton>())
            {
                other.IsChecked = other == chip;
            }
            SelectionChanged?.Invoke(this, key);
        }
    }
}

/// <summary>
/// Rounded card with optional title + key-value rows (summary-cards style).
/// Uses the default theme card surface. Composed (WinUI Border is sealed):
/// Grid → Border(CornerRadius 8, theme surface) → content stack.
/// </summary>
public sealed class KvCard : Grid
{
    private readonly StackPanel _stack = new() { Spacing = 6 };

    // explicit parameterless constructor: XAML activators require an exact
    // default ctor, optional parameters don't count
    public KvCard() : this(null, null)
    {
    }

    public KvCard(string? title = null, string? badge = null)
    {
        Children.Add(new Border
        {
            CornerRadius = new CornerRadius(8),
            Padding = new Thickness(14, 10, 14, 10),
            Background = (Brush)Application.Current.Resources["CardBackgroundFillColorDefaultBrush"],
            BorderBrush = (Brush)Application.Current.Resources["CardStrokeColorDefaultBrush"],
            BorderThickness = new Thickness(1),
            Child = _stack,
        });
        if (title is not null)
        {
            SetTitle(title, badge);
        }
    }

    public void SetTitle(string title, string? badge = null)
    {
        var head = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10 };
        head.Children.Add(new TextBlock
        {
            Text = title,
            FontSize = 16,
            FontWeight = Microsoft.UI.Text.FontWeights.SemiBold,
            VerticalAlignment = VerticalAlignment.Center,
        });
        if (badge is not null)
        {
            head.Children.Add(new Border
            {
                CornerRadius = new CornerRadius(4),
                Padding = new Thickness(7, 2, 7, 2),
                VerticalAlignment = VerticalAlignment.Center,
                Child = new TextBlock { Text = badge, FontSize = 11 },
            });
        }
        _stack.Children.Insert(0, head);
    }

    /// <summary>Append key-value rows (label left, value right).</summary>
    public void AddRows(IEnumerable<(string Key, string Value)> rows)
    {
        AddRows(rows.Select(r => (r.Key, r.Value, (string?)null)));
    }

    /// <summary>Spec overload: non-null specs mark values as tappable data
    /// (data-inspect parity — every data value on the page opens its card).</summary>
    public void AddRows(IEnumerable<(string Key, string Value, string? Spec)> rows)
    {
        foreach (var (key, value, spec) in rows)
        {
            var grid = new Grid { ColumnSpacing = 10 };
            grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            grid.Children.Add(new TextBlock { Text = key, Opacity = 0.75, FontSize = 12 });
            var v = new TextBlock { Text = value, FontSize = 12, HorizontalAlignment = HorizontalAlignment.Right };
            Grid.SetColumn(v, 1);
            if (spec is not null && value.Length > 0)
            {
                DataLink.Inspect(v, spec);
            }
            grid.Children.Add(v);
            _stack.Children.Add(grid);
        }
    }

    /// <summary>Extra element in the title row (send button, badges).</summary>
    public void AddTitleExtra(FrameworkElement el)
    {
        var head = _stack.Children.OfType<StackPanel>().FirstOrDefault();
        if (head is not null)
        {
            head.Children.Add(el);
        }
    }

    /// <summary>Append a full-width content block (graph, tables, nested panels).</summary>
    public void AddContent(FrameworkElement el)
    {
        _stack.Children.Add(el);
    }

    /// <summary>Two-column twin layout of kv rows (the 按状态 / 按类型 pattern).</summary>
    public void AddTwinRows(string leftTitle, IEnumerable<(string Key, string Value)> leftRows,
                            string rightTitle, IEnumerable<(string Key, string Value)> rightRows)
    {
        AddTwinRows(leftTitle,
            leftRows.Select(r => (r.Key, r.Value, (string?)null)),
            rightTitle,
            rightRows.Select(r => (r.Key, r.Value, (string?)null)));
    }

    /// <summary>Spec overload for twin rows (raw byte sizes behind display values).</summary>
    public void AddTwinRows(string leftTitle, IEnumerable<(string Key, string Value, string? Spec)> leftRows,
                            string rightTitle, IEnumerable<(string Key, string Value, string? Spec)> rightRows)
    {
        var twin = new Grid { ColumnSpacing = 10 };
        twin.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        twin.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });

        StackPanel Side(string t, IEnumerable<(string Key, string Value, string? Spec)> rs)
        {
            var p = new StackPanel { Spacing = 4 };
            p.Children.Add(new TextBlock
            {
                Text = t,
                FontWeight = Microsoft.UI.Text.FontWeights.SemiBold,
                Opacity = 0.8,
                FontSize = 12,
            });
            foreach (var (key, value, spec) in rs)
            {
                var grid = new Grid { ColumnSpacing = 10 };
                grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
                grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
                grid.Children.Add(new TextBlock { Text = key, Opacity = 0.75, FontSize = 12 });
                var v = new TextBlock { Text = value, FontSize = 12, HorizontalAlignment = HorizontalAlignment.Right };
                Grid.SetColumn(v, 1);
                if (spec is not null && value.Length > 0)
                {
                    DataLink.Inspect(v, spec);
                }
                grid.Children.Add(v);
                p.Children.Add(grid);
            }
            return p;
        }

        var left = Side(leftTitle, leftRows);
        var right = Side(rightTitle, rightRows);
        Grid.SetColumn(right, 1);
        twin.Children.Add(left);
        twin.Children.Add(right);
        _stack.Children.Add(twin);
    }
}
