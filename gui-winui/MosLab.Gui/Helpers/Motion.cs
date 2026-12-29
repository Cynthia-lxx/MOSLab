using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Media.Animation;
using Microsoft.UI.Dispatching;
using Windows.UI.ViewManagement;

namespace MosLab.Gui.Helpers;

/* motion — animation conventions, mirroring moslab/web/motion.js + motion.css.
 *
 * General conventions (wire new pages this way; do not hand-write swap logic):
 * 1. Page mount            -> Enter(pageRoot): quick fade-in + lift, played once;
 * 2. In-page tab switch    -> PageTabs calls Enter(pane) on activation;
 * 3. Content updates       -> light animations only (row stagger), no re-entrance.
 *
 * Every duration is multiplied by Scale, which is 0 when the system-wide
 * animation setting is off ("Show animations in Windows" = off), the
 * reduce-motion equivalent of --motion-scale: zero JS branching at call sites. */

public static class Motion
{
    /// <summary>0 = system animations disabled, 1 = enabled.</summary>
    public static double Scale { get; }

    static Motion()
    {
        try
        {
            Scale = new UISettings().AnimationsEnabled ? 1 : 0;
        }
        catch
        {
            Scale = 1;
        }
    }

    /// <summary>Duration scaled by the motion scale; 0 under reduced motion.</summary>
    public static TimeSpan Dur(double ms) => TimeSpan.FromMilliseconds(ms * Scale);

    /// <summary>Entrance: opacity 0->1 with a small upward lift (defaults mirror the
    /// web fade-in-up: 160ms, 6px). Safe to call repeatedly.</summary>
    public static void Enter(FrameworkElement el, double ms = 160, double liftPx = 6)
    {
        if (Scale == 0 || el is null)
        {
            if (el is not null) el.Opacity = 1;
            return;
        }
        var translate = new TranslateTransform { Y = liftPx };
        el.RenderTransform = translate;

        var sb = new Storyboard();
        var fade = new DoubleAnimation { From = 0, To = 1, Duration = Dur(ms) };
        Storyboard.SetTarget(fade, el);
        Storyboard.SetTargetProperty(fade, "Opacity");
        sb.Children.Add(fade);

        var lift = new DoubleAnimation { From = liftPx, To = 0, Duration = Dur(ms) };
        Storyboard.SetTarget(lift, translate);
        Storyboard.SetTargetProperty(lift, "Y");
        sb.Children.Add(lift);

        sb.Begin();
    }

    /// <summary>Exit: opacity -> 0 (swap-out leg, ~70ms). Non-blocking by design —
    /// callers hide the pane when the storyboard completes or immediately.</summary>
    public static void Exit(FrameworkElement el, double ms = 70, Action? onDone = null)
    {
        if (Scale == 0 || el is null)
        {
            onDone?.Invoke();
            return;
        }
        var sb = new Storyboard();
        var fade = new DoubleAnimation { To = 0, Duration = Dur(ms) };
        Storyboard.SetTarget(fade, el);
        Storyboard.SetTargetProperty(fade, "Opacity");
        sb.Completed += (_, _) => onDone?.Invoke();
        sb.Children.Add(fade);
        sb.Begin();
    }

    /// <summary>Row-level staggered entrance on list load (web: row-in with
    /// min(i, cap) * stepMs delay). Attaches to ContainerContentChanging and
    /// plays once per realized container, newest data reload replays.</summary>
    public static void AttachRowStagger(ListViewBase list, int cap = 16, double stepMs = 20)
    {
        int index = 0;
        list.ContainerContentChanging += (_, args) =>
        {
            if (args.ItemIndex == 0) index = 0; else index = Math.Max(index, args.ItemIndex);
            var delay = Math.Min(index, cap) * stepMs;
            index++;
            var el = args.ItemContainer;
            if (el is null || Scale == 0) return;
            el.Opacity = 0;
            var t = DispatcherQueue.GetForCurrentThread().CreateTimer();
            t.Interval = Dur(delay);
            t.IsRepeating = false;
            t.Tick += (_, _) =>
            {
                if (Scale == 0) { el.Opacity = 1; return; }
                var sb = new Storyboard();
                var fade = new DoubleAnimation { From = 0, To = 1, Duration = Dur(140) };
                Storyboard.SetTarget(fade, el);
                Storyboard.SetTargetProperty(fade, "Opacity");
                sb.Children.Add(fade);
                sb.Begin();
            };
            t.Start();
        };
    }
}
