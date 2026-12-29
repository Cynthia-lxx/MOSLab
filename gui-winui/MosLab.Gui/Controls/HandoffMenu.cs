using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using MosLab.Gui.Services;

namespace MosLab.Gui.Controls;

/* Send menu (web/handoff.js openSendMenu): a flat menu with "Jump to" and
 * "Send to" groups over the anchor; entries come from the Handoff TARGETS
 * registry (labelKey reuses the nav i18n keys, names match the sidebar).
 * Targets not yet implemented persist without jumping and are consumed at
 * their future mount — the click just looks quiet, matching the web. */

public static class HandoffMenu
{
    public static void Show(FrameworkElement anchor, Handoff.Item item)
    {
        var targets = Handoff.TargetsFor(item.Type).ToList();
        if (targets.Count == 0)
        {
            return;
        }

        var flyout = new MenuFlyout();
        flyout.Items.Add(Header(I18n.T("ho.jump.to")));
        foreach (var (feature, labelKey) in targets)
        {
            flyout.Items.Add(TargetItem(item, feature, labelKey, jump: true));
        }
        flyout.Items.Add(Header(I18n.T("ho.send.to")));
        foreach (var (feature, labelKey) in targets)
        {
            flyout.Items.Add(TargetItem(item, feature, labelKey, jump: false));
        }
        flyout.ShowAt(anchor);
    }

    private static MenuFlyoutItem Header(string text)
    {
        return new MenuFlyoutItem
        {
            Text = text,
            IsEnabled = false,
            FontSize = 11,
            Opacity = 0.6,
        };
    }

    private static MenuFlyoutItem TargetItem(Handoff.Item item, string feature, string labelKey, bool jump)
    {
        var mi = new MenuFlyoutItem { Text = I18n.T(labelKey) };
        mi.Click += (_, _) => Handoff.Send(item.Type, item.Payload, feature, jump);
        return mi;
    }
}
