using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using System.Threading.Tasks;

using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;

using MosLab.Gui.Controls;
using MosLab.Gui.Helpers;
using MosLab.Gui.Models;
using MosLab.Gui.Services;

namespace MosLab.Gui.Pages;

public sealed partial class StoragePage : Page
{
    private List<DriveItem> _drives = new();
    private double[] _scaleValues = System.Array.Empty<double>();

    public StoragePage()
    {
        InitializeComponent();

        Inspector.AddressLocator = null;

        RefreshBtn.Content = I18n.T("ui.refresh");
        ToolTipService.SetToolTip(RefreshBtn, I18n.T("ui.refresh.tip"));

        DriveTable.SetColumns(new[]
        {
            new TableColumn { Header = I18n.T("st.col.index"), Width = "46", Mono = true },
            new TableColumn { Header = I18n.T("st.col.model"), Width = "2*", Mono = true },
            new TableColumn { Header = I18n.T("st.col.size"), Width = "90" },
            new TableColumn { Header = I18n.T("st.col.bus"), Width = "70", Mono = true },
            new TableColumn { Header = I18n.T("st.col.volumes"), Width = "90", Mono = true },
            new TableColumn { Header = I18n.T("st.col.serial"), Width = "1.4*", Mono = true },
        }, clickEnabled: true);
        DriveTable.RowClick += DriveRow_Click;

        Loaded += async (_, _) => await LoadDrivesAsync();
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

    private async void Refresh_Click(object sender, RoutedEventArgs e)
    {
        await LoadDrivesAsync();
    }

    private async Task LoadDrivesAsync()
    {
        try
        {
            using var doc = await WithLoaderAsync(I18n.T("ui.loading"),
                () => FetchAsync("api/diskio/drives"));
            _drives = doc.RootElement.GetProperty("items").EnumerateArray()
                .Select(i => new DriveItem
                {
                    Index = i.GetProperty("index").GetInt32(),
                    Model = i.TryGetProperty("model", out var m) ? m.GetString() ?? "" : "",
                    Serial = i.TryGetProperty("serial", out var sr) ? sr.GetString() ?? "" : "",
                    SizeBytes = i.TryGetProperty("size_bytes", out var sb) && sb.ValueKind == JsonValueKind.Number
                        ? sb.GetInt64() : 0,
                    Bus = i.TryGetProperty("bus", out var b) ? b.GetString() ?? "" : "",
                    Path = i.TryGetProperty("path", out var p) ? p.GetString() ?? "" : "",
                    Cylinders = i.TryGetProperty("cylinders", out var cy) ? cy.GetInt32() : 0,
                    TracksPerCylinder = i.TryGetProperty("tracks_per_cylinder", out var tc) ? tc.GetInt32() : 0,
                    SectorsPerTrack = i.TryGetProperty("sectors_per_track", out var st) ? st.GetInt32() : 0,
                    BytesPerSector = i.TryGetProperty("bytes_per_sector", out var bs) ? bs.GetInt32() : 0,
                    Volumes = i.TryGetProperty("volumes", out var vs) && vs.ValueKind == JsonValueKind.Array
                        ? vs.EnumerateArray().Select(v => v.GetString() ?? "").ToArray()
                        : System.Array.Empty<string>(),
                })
                .ToList();

            RenderSummary();
            RenderScale();
            DriveTable.Rows.Clear();
            foreach (var d in _drives)
            {
                DriveTable.Rows.Add(new TableRow(
                    d.Index.ToString(),
                    d.Model,
                    Kit.FmtBytes(d.SizeBytes),
                    d.Bus,
                    string.Join(" ", d.Volumes),
                    d.Serial)
                {
                    // every data cell is tappable (index → n:, size → s:)
                    Specs = new string?[]
                    {
                        "n:" + d.Index,
                        null,
                        d.SizeBytes > 0 ? "s:" + d.SizeBytes : null,
                        null, null, null,
                    },
                });
            }
            DetailPanel.Children.Clear();
        }
        catch (Exception ex)
        {
            SummaryPanel.Children.Clear();
            SummaryPanel.Children.Add(new TextBlock
            {
                Text = I18n.T("ui.load.failed") + ": " + Kit.ErrText(ex),
                Opacity = 0.7,
            });
        }
    }

    private void RenderSummary()
    {
        SummaryPanel.Children.Clear();
        var total = _drives.Sum(d => d.SizeBytes);

        var card = new KvCard(I18n.T("st.kv.overview"));
        var decimalLadder = DecimalLadder(total);
        card.AddRows(new (string, string, string?)[]
        {
            (I18n.T("st.kv.drives"), _drives.Count.ToString(), "n:" + _drives.Count),
            (I18n.T("st.kv.total"), Kit.FmtBytes(total), total > 0 ? "s:" + total : null),
            (I18n.T("st.kv.decimal"), decimalLadder, null),
        });
        SummaryPanel.Children.Add(card);
    }

    /// <summary>Decimal (1000-based) capacity ladder, Windows Calculator Data category
    /// semantics via UnitConv; picks the largest unit that still reads ≥ 1.</summary>
    private static string DecimalLadder(long bytes)
    {
        if (bytes <= 0)
        {
            return "0 B";
        }
        string? best = null;
        double bestVal = 0;
        foreach (var u in UnitConv.DataUnits.OrderBy(u => u.Ratio))
        {
            var v = UnitConv.Convert(bytes / 1048576.0, UnitConv.DataBase, u.Id) ?? 0;
            if (v >= 1)
            {
                best = $"{Kit.FmtInt((long)Math.Round(v))} {u.Id}";
                bestVal = v;
            }
        }
        _ = bestVal;
        return best ?? $"{bytes} B";
    }

    /// <summary>Relative-capacity bar strip (Graph bar). Rendered once after load;
    /// SizeChanged re-renders since the canvas metrics depend on ActualWidth/Height.</summary>
    private void RenderScale()
    {
        if (_scaleGraph is not null)
        {
            _scaleGraph.SetValues(_scaleValues);
            return;
        }
        ScaleCard.SetTitle(I18n.T("st.graph.title"));
        _scaleValues = _drives.Select(d => (double)d.SizeBytes).ToArray();
        _scaleGraph = new Graph { Variant = Graph.GraphVariant.Bar, Height = 80 };
        ScaleCard.AddContent(_scaleGraph);
        _scaleGraph.SizeChanged += (_, _) => _scaleGraph!.SetValues(_scaleValues);
    }

    private Graph? _scaleGraph;

    private void DriveRow_Click(object sender, ItemClickEventArgs e)
    {
        if (e.ClickedItem is not TableRow row || row.Cells.Length == 0)
        {
            return;
        }
        if (!int.TryParse(row.Cells[0], out var index))
        {
            return;
        }
        var d = _drives.FirstOrDefault(x => x.Index == index);
        if (d is null)
        {
            return;
        }

        DetailPanel.Children.Clear();
        var card = new KvCard(
            d.Model.Length > 0 ? d.Model : d.Path,
            d.Volumes.Length > 0 ? string.Join(" ", d.Volumes) : null);

        // logical capacity from CHS geometry vs reported size, both inspectable
        var logical = (long)d.Cylinders * d.TracksPerCylinder * d.SectorsPerTrack * d.BytesPerSector;
        card.AddRows(new (string, string, string?)[]
        {
            (I18n.T("st.kv.product"), Kit.FmtBytes(logical), logical > 0 ? "s:" + logical : null),
            (I18n.T("st.col.size"), Kit.FmtBytes(d.SizeBytes), d.SizeBytes > 0 ? "s:" + d.SizeBytes : null),
        });
        card.AddTitleExtra(DataLink.SendButton("path", new { path = d.Path }));
        card.AddTwinRows(I18n.T("st.kv.geometry"), new (string, string, string?)[]
        {
            (I18n.T("st.kv.cylinders"), d.Cylinders.ToString(), "n:" + d.Cylinders),
            (I18n.T("st.kv.tracks"), d.TracksPerCylinder.ToString(), "n:" + d.TracksPerCylinder),
            (I18n.T("st.kv.sectors"), d.SectorsPerTrack.ToString(), "n:" + d.SectorsPerTrack),
            (I18n.T("st.kv.bps"), d.BytesPerSector.ToString(), "n:" + d.BytesPerSector),
        }, I18n.T("st.col.serial"), new (string, string, string?)[]
        {
            (I18n.T("st.col.serial"), d.Serial, null),
            (I18n.T("st.col.path"), d.Path, null),
        });
        DetailPanel.Children.Add(card);
    }
}
