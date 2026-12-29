using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using Windows.Foundation;
using MosLab.Gui.Helpers;
using MosLab.Gui.Services;

namespace MosLab.Gui.Controls;

/* Destructive-action confirmation button, ported from web/kit.js armConfirm +
 * vendor ui-hold-button. Two modes:
 * - Arm (default): first click arms (2.5s window, label swaps to the confirm
 *   text), second click executes; the window expiring silently disarms.
 * - Hold: press and hold while an accent fill sweeps across the button,
 *   releasing early cancels; a full sweep executes once. */

public sealed class ConfirmButton : Button
{
    public enum ConfirmMode { Arm, Hold }

    private readonly TextBlock _label = new();
    private Brush? _baseBg;
    private bool _armed;
    private string _baseText = "";
    private DispatcherTimer? _armTimer;
    private DispatcherTimer? _holdTimer;
    private double _holdT;

    public ConfirmMode Mode { get; set; } = ConfirmMode.Arm;

    /// <summary>Confirm-phase label (Arm mode).</summary>
    public string? ConfirmText { get; set; }

    /// <summary>Hold sweep duration in ms (Hold mode).</summary>
    public double HoldMs { get; set; } = 1200;

    /// <summary>Raised when the action is actually confirmed (second click or full hold).</summary>
    public event Action? Confirmed;

    public ConfirmButton()
    {
        base.Content = _label;
        Click += OnClick;
        _baseText = "Confirm";
        _label.Text = _baseText;
    }

    public new object Content
    {
        get => _baseText;
        set
        {
            _baseText = value?.ToString() ?? "";
            _label.Text = _baseText;
        }
    }

    private void OnClick(object sender, RoutedEventArgs e)
    {
        if (Mode == ConfirmMode.Hold) return;
        if (_armed)
        {
            Disarm();
            Confirmed?.Invoke();
            return;
        }
        _armed = true;
        _label.Text = ConfirmText ?? I18n.T("ui.confirm");
        _armTimer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(2500) };
        _armTimer.Tick += (_, _) => Disarm();
        _armTimer.Start();
    }

    private void Disarm()
    {
        _armTimer?.Stop();
        _armTimer = null;
        _armed = false;
        _label.Text = _baseText;
    }

    /* ---- hold mode: the fill sweeps through a background gradient ---- */

    protected override void OnPointerPressed(PointerRoutedEventArgs e)
    {
        base.OnPointerPressed(e);
        if (Mode != ConfirmMode.Hold || !IsEnabled) return;
        _baseBg ??= Background;
        _holdT = 0;
        _holdTimer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(30) };
        _holdTimer.Tick += (_, _) =>
        {
            _holdT += 30;
            RenderHold(Math.Min(1, _holdT / HoldMs));
            if (_holdT >= HoldMs)
            {
                CancelHold();
                Confirmed?.Invoke();
            }
        };
        _holdTimer.Start();
        CapturePointer(e.Pointer);
    }

    protected override void OnPointerReleased(PointerRoutedEventArgs e)
    {
        base.OnPointerReleased(e);
        if (Mode == ConfirmMode.Hold) CancelHold();
    }

    protected override void OnPointerExited(PointerRoutedEventArgs e)
    {
        base.OnPointerExited(e);
        if (Mode == ConfirmMode.Hold) CancelHold();
    }

    private void RenderHold(double t)
    {
        if (t <= 0)
        {
            Background = _baseBg;
            return;
        }
        var accent = (Windows.UI.Color)Application.Current.Resources["SystemAccentColor"];
        var clear = Windows.UI.Color.FromArgb(0, accent.R, accent.G, accent.B);
        var stops = new GradientStopCollection
        {
            new() { Color = accent, Offset = 0 },
            new() { Color = accent, Offset = t },
            new() { Color = clear, Offset = Math.Min(1, t + 0.001) },
        };
        Background = new LinearGradientBrush(stops, 0)
        {
            StartPoint = new Point(0, 0),
            EndPoint = new Point(1, 0),
        };
    }

    private void CancelHold()
    {
        _holdTimer?.Stop();
        _holdTimer = null;
        RenderHold(0);
    }
}
