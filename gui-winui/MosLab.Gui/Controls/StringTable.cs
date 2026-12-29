using System.Collections.ObjectModel;
using System.Text;

using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Markup;

namespace MosLab.Gui.Controls;

/// <summary>Column spec for StringTable. Width: "105" (fixed) or "*" / "2*" (star).</summary>
public sealed class TableColumn
{
    public string Header { get; init; } = "";
    public string Width { get; init; } = "*";
    public bool Mono { get; init; }
    public bool Pill { get; init; }
}

/// <summary>A row of cells; bound by index into the generated item template.
/// Specs (parallel to Cells) mark per-cell data-inspect targets; Handoff carries
/// a right-tap send object for the whole row (web data-handoff containers).</summary>
public sealed class TableRow
{
    public TableRow(params string[] cells)
    {
        Cells = cells;
    }

    public string[] Cells { get; }

    // settable (not init): XamlTypeInfo requires writable properties on any
    // type that appears in a DataTemplate (toolchain memo 8)
    public string?[]? Specs { get; set; }

    public Services.Handoff.Item? Handoff { get; set; }
}

/// <summary>
/// Columned data table: header row + virtualized ListView whose item template is
/// generated from the column spec (classic {Binding Cells[i]}, no compiled bind).
/// Most B/S tables translate directly: spec in, ObservableCollection&lt;TableRow&gt; in.
/// </summary>
public sealed class StringTable : Grid
{
    private const string MonoFont = "Cascadia Code, Consolas";

    private readonly ObservableCollection<TableRow> _rows = new();
    private readonly ListView _list = new();

    /// <summary>Raised when a row is clicked (rows are click-enabled when set).</summary>
    public event ItemClickEventHandler? RowClick;

    public ObservableCollection<TableRow> Rows => _rows;

    public StringTable()
    {
        RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Auto) });
        RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
        Children.Add(_list);
        _list.SetValue(Grid.RowProperty, 1);
        _list.ItemsSource = _rows;
    }

    /// <summary>Define columns (rebuilds header + item template). Call once before use.</summary>
    public void SetColumns(IReadOnlyList<TableColumn> columns, bool clickEnabled = false)
    {
        // header: same grid shape; right padding reserves room for the vertical scrollbar
        var header = new Grid { Padding = new Thickness(8, 6, 20, 6), ColumnSpacing = 10, Opacity = 0.55 };
        for (var i = 0; i < columns.Count; i++)
        {
            header.ColumnDefinitions.Add(MakeDefinition(columns[i].Width));
            var label = new TextBlock { Text = columns[i].Header, FontSize = 12 };
            if (i > 0)
            {
                Grid.SetColumn(label, i);
            }
            header.Children.Add(label);
        }
        Children.Insert(0, header);

        _list.ItemTemplate = MakeItemTemplate(columns);
        _list.ContainerContentChanging += OnCellChanging;
        _list.IsItemClickEnabled = clickEnabled;
        if (clickEnabled)
        {
            _list.ItemClick += (sender, args) => RowClick?.Invoke(sender, args);
        }
        _list.SelectionMode = clickEnabled
            ? ListViewSelectionMode.Single
            : ListViewSelectionMode.None;
    }

    /// <summary>Realization/recycle hook: (re)bind per-cell inspect specs and the
    /// row-level handoff object. Handlers read specs from attached properties, so
    /// rebinding a recycled container never re-installs a handler.</summary>
    private void OnCellChanging(ListViewBase sender, ContainerContentChangingEventArgs args)
    {
        if (args.Item is not TableRow row
            || args.ItemContainer.ContentTemplateRoot is not Grid root)
        {
            return;
        }
        var specs = row.Specs;
        for (var i = 0; i < root.Children.Count; i++)
        {
            if (root.Children[i] is FrameworkElement cell
                && specs is not null && i < specs.Length && specs[i] is string spec)
            {
                DataLink.Inspect(cell, spec);
            }
        }
        if (row.Handoff is { } item)
        {
            DataLink.Sendable(root, item.Type, item.Payload);
        }
    }

    private static ColumnDefinition MakeDefinition(string width)
    {
        if (width.EndsWith("*"))
        {
            var prefix = width[..^1];
            var star = prefix.Length == 0 ? 1.0 : double.Parse(prefix);
            return new ColumnDefinition { Width = new GridLength(star, GridUnitType.Star) };
        }
        return new ColumnDefinition { Width = new GridLength(double.Parse(width)) };
    }

    private static DataTemplate MakeItemTemplate(IReadOnlyList<TableColumn> columns)
    {
        var sb = new StringBuilder();
        sb.Append("<DataTemplate xmlns=\"http://schemas.microsoft.com/winfx/2006/xaml/presentation\">");
        sb.Append("<Grid Padding=\"8,3\" ColumnSpacing=\"10\">");
        if (columns.Count > 0)
        {
            sb.Append("<Grid.ColumnDefinitions>");
            foreach (var col in columns)
            {
                var star = col.Width.EndsWith("*")
                    ? (col.Width.Length == 1 ? "1" : col.Width[..^1])
                    : null;
                sb.Append(star is null
                    ? $"<ColumnDefinition Width=\"{col.Width}\"/>"
                    : $"<ColumnDefinition Width=\"{star}*\"/>");
            }
            sb.Append("</Grid.ColumnDefinitions>");
        }
        for (var i = 0; i < columns.Count; i++)
        {
            var col = columns[i];
            var cell = $"Text=\"{{Binding Cells[{i}]}}\"";
            var mono = col.Mono ? $" FontFamily=\"{MonoFont}\"" : "";
            if (col.Pill)
            {
                sb.Append(
                    $"<Border Grid.Column=\"{i}\" CornerRadius=\"4\" Padding=\"6,1\" HorizontalAlignment=\"Left\">" +
                    $"<TextBlock {cell} FontSize=\"11\" TextTrimming=\"CharacterEllipsis\"/></Border>");
            }
            else
            {
                sb.Append(
                    $"<TextBlock Grid.Column=\"{i}\" {cell}{mono} TextTrimming=\"CharacterEllipsis\"/>");
            }
        }
        sb.Append("</Grid></DataTemplate>");
        return (DataTemplate)XamlReader.Load(sb.ToString());
    }
}
