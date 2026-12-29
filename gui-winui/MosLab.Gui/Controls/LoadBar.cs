using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Media.Animation;
using MosLab.Gui.Helpers;

namespace MosLab.Gui.Controls;

/* Thin progress bar with a percent label (osu ExpandingBar style), ported from
 * web/progress.js createLoadbar: set(loaded, total) with indeterminate fallback,
 * finish() fills to 100% then fades out and detaches itself from its parent.
 * Standing rule: any awaiting container shows a visible loading state. */

public sealed class LoadBar : Grid
{
    private readonly Border _track;
    private readonly Border _fill;
    private readonly TextBlock _label;
    private readonly string _text;
    private bool _finished;

    public LoadBar(string label = "")
    {
        _text = label;
        Height = 18;
        ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

        _track = new Border
        {
            Height = 3,
            CornerRadius = new CornerRadius(2),
            Background = (Brush)Application.Current.Resources["ControlStrokeColorDefaultBrush"],
            VerticalAlignment = VerticalAlignment.Center,
        };
        _fill = new Border
        {
            Width = 0,
            CornerRadius = new CornerRadius(2),
            Background = (Brush)Application.Current.Resources["AccentFillColorDefaultBrush"],
            HorizontalAlignment = HorizontalAlignment.Left,
        };
        _track.Child = _fill;

        _label = new TextBlock
        {
            Text = label,
            FontSize = 11,
            Opacity = 0.65,
            VerticalAlignment = VerticalAlignment.Center,
            Margin = new Thickness(8, 0, 0, 0),
        };
        SetColumn(_label, 1);
        Children.Add(_track);
        Children.Add(_label);
    }

    /// <summary>Report progress; total <= 0 switches to indeterminate mode.</summary>
    public void Set(double loaded, double total)
    {
        if (_finished) return;
        if (total > 0)
        {
            var p = Math.Min(1, loaded / total);
            _fill.Width = Math.Max(2, p * ActualWidth);
            _label.Text = $"{_text} {Math.Round(p * 100)}%".Trim();
        }
        else
        {
            Indeterminate();
        }
    }

    public void Indeterminate()
    {
        if (_finished) return;
        _fill.Width = ActualWidth * 0.3;
        _label.Text = _text;
    }

    /// <summary>Fill to 100%, fade out and remove self from the parent after a beat.</summary>
    public void Finish()
    {
        if (_finished) return;
        _finished = true;
        _fill.Width = ActualWidth;
        _label.Text = $"{_text} 100%".Trim();

        var sb = new Storyboard();
        var fade = new DoubleAnimation { To = 0, Duration = Motion.Dur(260), BeginTime = Motion.Dur(180) };
        Storyboard.SetTarget(fade, this);
        Storyboard.SetTargetProperty(fade, "Opacity");
        sb.Completed += (_, _) => ((Panel?)Parent)?.Children.Remove(this);
        sb.Children.Add(fade);
        sb.Begin();
    }
}
