using Microsoft.UI;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;

using MosLab.Gui.Services;

using Windows.Graphics;

namespace MosLab.Gui;

public sealed partial class MainWindow : Window
{
    public MainWindow()
    {
        InitializeComponent();
        ContentFrame.Navigate(typeof(Pages.SyscallsPage));

        // default 1280x840, hard minimum 1100x640: keeps the fixed-width page
        // regions (inspector column, fixed table columns) from being squeezed
        AppWindow.Resize(new SizeInt32(1280, 840));
        if (AppWindow.Presenter is OverlappedPresenter presenter)
        {
            presenter.PreferredMinimumWidth = 1100;
            presenter.PreferredMinimumHeight = 640;
        }

        // handoff jump routing: feature keys -> nav tags (unimplemented features
        // persist without jumping, consumed at their future mount)
        Handoff.NavigateRequested += feature =>
        {
            DispatcherQueue.TryEnqueue(() =>
            {
                var item = FindNavItem(feature);
                if (item is not null)
                {
                    Nav.SelectedItem = item;
                }
            });
        };
    }

    private NavigationViewItem? FindNavItem(string feature)
    {
        // feature keys that map 1:1 onto implemented nav tags
        string? tag = feature switch
        {
            "addressspace" => "addrspace",
            _ => null,
        };
        return tag is null
            ? null
            : FindNavItemByTag(Nav.MenuItems, tag);
    }

    private static NavigationViewItem? FindNavItemByTag(IEnumerable<object> items, string tag)
    {
        foreach (var i in items.OfType<NavigationViewItem>())
        {
            if ((i.Tag as string) == tag) return i;
            var deep = FindNavItemByTag(i.MenuItems, tag);
            if (deep is not null) return deep;
        }
        return null;
    }

    private void Nav_SelectionChanged(NavigationView sender, NavigationViewSelectionChangedEventArgs args)
    {
        if (args.SelectedItem is NavigationViewItem item && item.Tag is string tag)
        {
            var pageType = tag switch
            {
                "addrspace" => typeof(Pages.AddrspacePage),
                _ => typeof(Pages.SyscallsPage),
            };
            if (ContentFrame.CurrentSourcePageType != pageType)
            {
                ContentFrame.Navigate(pageType);
            }
        }
    }
}
