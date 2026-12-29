using System.Text.Json;
using Microsoft.UI.Input;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using MosLab.Gui.Services;
using Windows.UI.Text;

namespace MosLab.Gui.Controls;

/* Wiring layer for the web data-inspect / data-handoff attributes:
 * - Inspect(el, "n:123") marks a data element: tap opens an Inspector card
 *   (pointer cursor + underline affordance), row-level taps keep working
 *   (web: no stopPropagation);
 * - Sendable(el, "process", new { pid, name }) marks an object container:
 *   right-tap opens the Handoff menu ("Jump to" / "Send to" target groups);
 * specs live in attached properties so recycled containers rebind safely. */

public static class DataLink
{
    /// <summary>Current data-inspect spec ("kind:value").</summary>
    public static readonly DependencyProperty SpecProperty =
        DependencyProperty.RegisterAttached("Spec", typeof(string), typeof(DataLink),
            new PropertyMetadata(null));

    /// <summary>Current handoff item carried by the element.</summary>
    public static readonly DependencyProperty HandoffItemProperty =
        DependencyProperty.RegisterAttached("HandoffItem", typeof(Handoff.Item), typeof(DataLink),
            new PropertyMetadata(null));

    private static readonly DependencyProperty WiredInspectProperty =
        DependencyProperty.RegisterAttached("WiredInspect", typeof(bool), typeof(DataLink),
            new PropertyMetadata(false));

    private static readonly DependencyProperty WiredHandoffProperty =
        DependencyProperty.RegisterAttached("WiredHandoff", typeof(bool), typeof(DataLink),
            new PropertyMetadata(false));

    /// <summary>Mark a data element as inspector-openable on tap.</summary>
    public static T Inspect<T>(T el, string spec) where T : FrameworkElement
    {
        el.SetValue(SpecProperty, spec);
        if (!(bool)el.GetValue(WiredInspectProperty))
        {
            el.SetValue(WiredInspectProperty, true);
            el.Tapped += InspectTapped;
            SetPointer(el);
        }
        MarkInspect(el);
        return el;
    }

    /// <summary>Mark an object container as handoff-sending on right-tap.</summary>
    public static T Sendable<T>(T el, string type, object? payload) where T : FrameworkElement
    {
        el.SetValue(HandoffItemProperty,
            new Handoff.Item(type, JsonSerializer.SerializeToElement(payload ?? new { }), 0));
        if (!(bool)el.GetValue(WiredHandoffProperty))
        {
            el.SetValue(WiredHandoffProperty, true);
            el.RightTapped += HandoffTapped;
        }
        return el;
    }

    /// <summary>Quick-send button (web handoff-btn): left click pops the target menu.</summary>
    public static Button SendButton(string type, object? payload)
    {
        var item = new Handoff.Item(type, JsonSerializer.SerializeToElement(payload ?? new { }), 0);
        var btn = new Button
        {
            Content = I18n.T("ho.send.to"),
            FontSize = 11,
            Padding = new Thickness(8, 2, 8, 2),
            CornerRadius = new CornerRadius(4),
            VerticalAlignment = VerticalAlignment.Center,
        };
        btn.Click += (_, _) => HandoffMenu.Show(btn, item);
        return btn;
    }

    private static void InspectTapped(object sender, TappedRoutedEventArgs e)
    {
        // web: no stopPropagation — row-level clicks (hex preview etc.) keep working
        if (sender is FrameworkElement fe && fe.GetValue(SpecProperty) is string spec)
        {
            Inspector.Show(fe, spec);
        }
    }

    private static void HandoffTapped(object sender, RightTappedRoutedEventArgs e)
    {
        if (sender is FrameworkElement fe && fe.GetValue(HandoffItemProperty) is Handoff.Item item)
        {
            HandoffMenu.Show(fe, item);
        }
    }

    /// <summary>Pointer cursor via ProtectedCursor (protected member, reflection).</summary>
    private static void SetPointer(FrameworkElement el)
    {
        try
        {
            var prop = typeof(UIElement).GetProperty("ProtectedCursor",
                System.Reflection.BindingFlags.Public
                | System.Reflection.BindingFlags.NonPublic
                | System.Reflection.BindingFlags.Instance);
            prop?.SetValue(el, InputSystemCursor.Create(InputSystemCursorShape.Hand));
        }
        catch
        {
            // cursor affordance is cosmetic
        }
    }

    /// <summary>Underline affordance so tappable data is discoverable (web [data-inspect]).</summary>
    private static void MarkInspect(FrameworkElement el)
    {
        if (el is TextBlock tb)
        {
            tb.TextDecorations = TextDecorations.Underline;
        }
    }
}
