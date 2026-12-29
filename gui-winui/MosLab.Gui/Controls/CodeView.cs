using System.Collections.ObjectModel;
using System.Text.RegularExpressions;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using FontStyle = Windows.UI.Text.FontStyle;

namespace MosLab.Gui.Controls;

/* ui-codeview — IDA-flavor disassembly renderer, ported from
 * web/components/ui-codeview (virtualization delegated to the native ListView,
 * which realizes only visible rows, so it stays smooth over 100k+ lines).
 *
 * Row shape (disasm): { addr, bytes, mnemonic, ops, isData? }. Mnemonic classes
 * follow the web palette: ctl (call/jmp/loop) pink, ret yellow, stack purple,
 * db gray italic. Clicking a row dispatches Jump with its address (web
 * "ui-code-jump"; the web's address-cell-only hit area becomes row-level here). */

public sealed class CodeRow
{
    public string Addr { get; set; } = "";
    public string Bytes { get; set; } = "";
    public string Mnemonic { get; set; } = "";
    public string Ops { get; set; } = "";
    public bool IsData { get; set; }

    public CodeRow(string addr, string bytes, string mnemonic, string ops, bool isData = false)
    {
        Addr = addr; Bytes = bytes; Mnemonic = mnemonic; Ops = ops; IsData = isData;
    }

    public enum MnemClass { None, Ctl, Ret, Stack, Db }

    public MnemClass Class
    {
        get
        {
            if (IsData) return MnemClass.Db;
            var m = Mnemonic.ToLowerInvariant();
            if (m.StartsWith("call") || m.StartsWith("j") || m.StartsWith("loop")) return MnemClass.Ctl;
            if (m.StartsWith("ret") || m.StartsWith("iret") || m.StartsWith("leave")) return MnemClass.Ret;
            if (m.StartsWith("push") || m.StartsWith("pop") || m.StartsWith("enter") || m.StartsWith("lea")) return MnemClass.Stack;
            return MnemClass.None;
        }
    }

    public Brush MnemonicBrush => Class switch
    {
        MnemClass.Ctl => Hex("#ff66aa"),
        MnemClass.Ret => Hex("#ffcc22"),
        MnemClass.Stack => Hex("#8c66ff"),
        MnemClass.Db => Hex("#8a8a8a"),
        _ => Hex("#dddddd"),
    };

    public Brush AddrBrush => Hex("#8a8a8a");
    public Brush BytesBrush => Hex("#6a6a6a");
    public Brush OpsBrush => Hex("#dddddd");

    public FontStyle MnemonicStyle => Class == MnemClass.Db ? FontStyle.Italic : FontStyle.Normal;

    private static Brush Hex(string rgb)
    {
        var v = Regex.Match(rgb, "^#([0-9a-f]{6})$", RegexOptions.IgnoreCase);
        byte r = Convert.ToByte(v.Groups[1].Value[..2], 16);
        byte g = Convert.ToByte(v.Groups[1].Value[2..4], 16);
        byte b = Convert.ToByte(v.Groups[1].Value[4..], 16);
        return new SolidColorBrush(Windows.UI.Color.FromArgb(255, r, g, b));
    }
}

public sealed class CodeView : ListView
{
    public ObservableCollection<CodeRow> Rows { get; } = new();

    /// <summary>Raised with the clicked row's address (web ui-code-jump {rva}).</summary>
    public event Action<string>? Jump;

    private const string TemplateXaml =
        "<DataTemplate xmlns=\"http://schemas.microsoft.com/winfx/2006/xaml/presentation\">" +
        "<Grid Height=\"20\" Padding=\"10,0\" ColumnSpacing=\"10\">" +
        "<Grid.ColumnDefinitions>" +
        "<ColumnDefinition Width=\"96\"/><ColumnDefinition Width=\"150\"/>" +
        "<ColumnDefinition Width=\"90\"/><ColumnDefinition Width=\"*\"/>" +
        "</Grid.ColumnDefinitions>" +
        "<TextBlock Text=\"{Binding Addr}\" Foreground=\"{Binding AddrBrush}\" FontSize=\"12\" " +
        "FontFamily=\"Cascadia Code, Consolas\" VerticalAlignment=\"Center\" TextTrimming=\"CharacterEllipsis\"/>" +
        "<TextBlock Grid.Column=\"1\" Text=\"{Binding Bytes}\" Foreground=\"{Binding BytesBrush}\" FontSize=\"12\" " +
        "FontFamily=\"Cascadia Code, Consolas\" VerticalAlignment=\"Center\" TextTrimming=\"CharacterEllipsis\"/>" +
        "<TextBlock Grid.Column=\"2\" Text=\"{Binding Mnemonic}\" Foreground=\"{Binding MnemonicBrush}\" " +
        "FontStyle=\"{Binding MnemonicStyle}\" FontWeight=\"SemiBold\" FontSize=\"12\" " +
        "FontFamily=\"Cascadia Code, Consolas\" VerticalAlignment=\"Center\"/>" +
        "<TextBlock Grid.Column=\"3\" Text=\"{Binding Ops}\" Foreground=\"{Binding OpsBrush}\" FontSize=\"12\" " +
        "FontFamily=\"Cascadia Code, Consolas\" VerticalAlignment=\"Center\" TextTrimming=\"CharacterEllipsis\"/>" +
        "</Grid>" +
        "</DataTemplate>";

    public CodeView()
    {
        SelectionMode = Microsoft.UI.Xaml.Controls.ListViewSelectionMode.None;
        IsItemClickEnabled = true;
        ItemTemplate = (DataTemplate)Microsoft.UI.Xaml.Markup.XamlReader.Load(TemplateXaml);
        // address cells are tappable data (web data-inspect="a:…" on the addr column)
        ContainerContentChanging += (_, args) =>
        {
            if (args.Item is CodeRow r
                && args.ItemContainer.ContentTemplateRoot is Grid g
                && g.Children[0] is TextBlock addr)
            {
                DataLink.Inspect(addr, "a:" + r.Addr);
            }
        };
        ItemClick += (_, args) =>
        {
            if (args.ClickedItem is CodeRow r) Jump?.Invoke(r.Addr);
        };
    }

    /// <summary>Full replacement (page reset).</summary>
    public void SetRows(IEnumerable<CodeRow> rows)
    {
        Rows.Clear();
        foreach (var r in rows) Rows.Add(r);
    }

    /// <summary>Incremental paging (web appendRows): fire when the user scrolls near
    /// the bottom; never big-bang loads.</summary>
    public void AppendRows(IEnumerable<CodeRow> rows)
    {
        foreach (var r in rows) Rows.Add(r);
    }

    /// <summary>Scroll to a row whose address matches (jump target support).</summary>
    public bool ScrollToAddr(string addr)
    {
        for (int i = 0; i < Rows.Count; i++)
        {
            if (string.Equals(Rows[i].Addr, addr, StringComparison.OrdinalIgnoreCase))
            {
                ScrollIntoView(Rows[i]);
                return true;
            }
        }
        return false;
    }
}
