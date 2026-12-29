using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Media.Animation;
using Windows.Foundation;
using Microsoft.UI.Xaml.Shapes;
using MosLab.Gui.Helpers;

namespace MosLab.Gui.Controls;

/* Minimal graph set, ported from vendor ui-graph (itself derived from osu's
 * BarGraph/LineGraph/SegmentedGraph/StarCounter):
 * - Bar: 0..1-normalized bars, 250ms InOutCubic interpolation, existing indices
 *   continue from their last final length, new indices start from 0, min 1.5px;
 * - Line: one polyline revealed by a left-to-right width sweep (~1500ms);
 * - Segmented: tier = floor(v*tierCount), consecutive same-tier spans merged,
 *   opacity 0.35 + 0.65*tier/tiers, static redraw;
 * - Stars: decimal star fill with an 80ms wave-like stagger.
 * Values are normalized against Max (0 = auto, the max of the data). */

public sealed class Graph : UserControl
{
    public enum GraphVariant { Bar, Line, Segmented, Stars }

    private readonly Canvas _canvas = new();

    public GraphVariant Variant { get; set; } = GraphVariant.Bar;
    public double Max { get; set; }
    public int Stars { get; set; } = 10;
    public double StarValue { get; set; }
    public int Tiers { get; set; } = 3;

    public Graph()
    {
        Content = _canvas;
        Height = 80;
    }

    /// <summary>Effective render size: when Height/Width are set explicitly they are
    /// authoritative even before layout (ActualHeight reads 0 pre-arrange, which
    /// made every bar animate to its 1.5px floor).</summary>
    private double PH => Height > 2 ? Height : Math.Max(2, ActualHeight);
    private double PW => Width > 2 ? Width : Math.Max(2, ActualWidth);

    private double[] Normalize(double[] values)
    {
        double max = Max > 0 ? Max : (values.Length > 0 ? Math.Max(0, values.Max()) : 0);
        return max > 0 ? values.Select(v => Math.Max(0, v / max)).ToArray() : values.Select(_ => 0.0).ToArray();
    }

    public void SetValues(double[] values, double[]? starFill = null)
    {
        _canvas.Children.Clear();
        switch (Variant)
        {
            case GraphVariant.Line: RenderLine(Normalize(values)); break;
            case GraphVariant.Segmented: RenderSegments(Normalize(values)); break;
            case GraphVariant.Stars: RenderStars(starFill ?? values); break;
            default: RenderBars(Normalize(values)); break;
        }
    }

    private Brush Accent => (Brush)Application.Current.Resources["AccentFillColorDefaultBrush"];

    private void RenderBars(double[] values)
    {
        int n = Math.Max(1, values.Length);
        double slot = PW > 2 ? PW / n : 6;
        double barW = Math.Max(1.5, slot - 2);
        var rects = new Rectangle[n];
        for (int i = 0; i < n; i++)
        {
            var r = new Rectangle
            {
                Width = barW,
                Height = 1.5,
                Fill = Accent,
                RadiusX = 1,
                RadiusY = 1,
            };
            Canvas.SetLeft(r, i * slot);
            Canvas.SetTop(r, 0);
            _canvas.Children.Add(r);
            rects[i] = r;
        }
        // animate heights to their targets (250ms InOutCubic)
        var sb = new Storyboard();
        var ease = new CubicEase { EasingMode = EasingMode.EaseInOut };
        for (int i = 0; i < n; i++)
        {
            var target = Math.Max(1.5, values[i] * PH);
            // Height is a dependent property for WinUI animations; without
            // EnableDependentAnimation the storyboard is silently skipped and
            // every bar stays at its 1.5px starting height
            var anim = new DoubleAnimation { To = target, Duration = Motion.Dur(250), EasingFunction = ease, EnableDependentAnimation = true };
            Storyboard.SetTarget(anim, rects[i]);
            Storyboard.SetTargetProperty(anim, "Height");
            sb.Children.Add(anim);
        }
        sb.Begin();
    }

    private void RenderLine(double[] values)
    {
        if (values.Length == 0) return;
        double w = Math.Max(1, PW), h = Math.Max(1, PH);
        double min = 0, max = Math.Max(values.Max(), min + 1e-9);
        var pts = new PointCollection();
        for (int i = 0; i < values.Length; i++)
        {
            double x = values.Length > 1 ? (double)i / (values.Length - 1) * w : w;
            double y = (max - values[i]) / (max - min) * h;
            pts.Add(new Point(x, y));
        }
        var line = new Polyline { Points = pts, Stroke = Accent, StrokeThickness = 2 };
        _canvas.Children.Add(line);
        // width-reveal via a clipping rect sweep
        var clip = new RectangleGeometry { Rect = new Rect(0, 0, 0, h) };
        line.Clip = clip;
        var sb = new Storyboard();
        var reveal = new DoubleAnimation
        {
            To = w,
            Duration = Motion.Dur(600),
            EasingFunction = new QuarticEase { EasingMode = EasingMode.EaseOut },
            EnableDependentAnimation = true,
        };
        Storyboard.SetTarget(reveal, clip);
        Storyboard.SetTargetProperty(reveal, "(RectangleGeometry.Rect).(Rect.Width)");
        sb.Children.Add(reveal);
        sb.Begin();
    }

    private void RenderSegments(double[] values)
    {
        int tiers = Math.Max(1, Tiers);
        double w = Math.Max(1, PW), h = Math.Max(1, PH);
        int currentTier = -1, startIndex = 0;
        var segs = new List<(int Tier, int Start, int End)>();
        for (int i = 0; i < values.Length; i++)
        {
            int tier = Math.Min(tiers - 1, (int)(values[i] * tiers));
            if (tier != currentTier)
            {
                if (currentTier >= 0) segs.Add((currentTier, startIndex, i));
                currentTier = tier;
                startIndex = i;
            }
        }
        if (currentTier >= 0) segs.Add((currentTier, startIndex, values.Length));
        int n = Math.Max(1, values.Length);
        foreach (var (tier, start, end) in segs)
        {
            var r = new Rectangle
            {
                Width = (end - start) / (double)n * w,
                Height = h,
                Fill = Accent,
                Opacity = 0.35 + 0.65 * (tier / (double)tiers),
            };
            Canvas.SetLeft(r, start / (double)n * w);
            Canvas.SetTop(r, 0);
            _canvas.Children.Add(r);
        }
    }

    private void RenderStars(double[] fills)
    {
        double ph = PH, pw = PW > 2 ? PW : Stars * 20;
        double total = Math.Max(1, Stars);
        for (int i = 0; i < Stars; i++)
        {
            double amount = i + 1 <= StarValue ? 1 : Math.Clamp(StarValue - i, 0, 1);
            double display = 0.4 + 0.6 * amount;
            var star = new TextBlock
            {
                Text = "\u2605",
                Foreground = Accent,
                FontSize = Math.Max(10, ph - 4),
                Opacity = display,
                RenderTransform = new ScaleTransform { ScaleX = display, ScaleY = display, CenterX = 0, CenterY = 0 },
            };
            Canvas.SetLeft(star, i / total * pw);
            Canvas.SetTop(star, 0);
            _canvas.Children.Add(star);
            var sb = new Storyboard();
            var fade = new DoubleAnimation { To = display, Duration = Motion.Dur(1000) };
            Storyboard.SetTarget(fade, star);
            Storyboard.SetTargetProperty(fade, "Opacity");
            sb.BeginTime = Motion.Dur(i * 80);
            sb.Children.Add(fade);
            sb.Begin();
        }
    }
}
