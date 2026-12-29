using Microsoft.UI;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;

using MosLab.Gui.Services;

using Windows.Graphics;

using System.Runtime.InteropServices;

namespace MosLab.Gui;

public sealed partial class MainWindow : Window
{
    public MainWindow()
    {
        InitializeComponent();
        ContentFrame.Navigate(typeof(Pages.SyscallsPage));

        // default 1280x840 logical, hard minimum 1100x640 logical: keeps the
        // fixed-width page regions (inspector column, fixed table columns) from
        // being squeezed. AppWindow sizes are PHYSICAL pixels, so scale by the
        // window's DPI (1280 physical on a 200% display = 640 logical, crushed).
        var scale = DpiScale();
        AppWindow.Resize(new SizeInt32((int)(1280 * scale), (int)(840 * scale)));
        // clamp into the work area and center: a DPI-scaled window positioned by
        // the shell can overhang the right edge, pushing values off-screen.
        // GetDisplayArea is unavailable in the projected surface here, so read the
        // monitor work area (physical px, same space as AppWindow.Size) via Win32.
        try
        {
            var hwnd = WinRT.Interop.WindowNative.GetWindowHandle(this);
            var mi = new MonitorInfo { cbSize = Marshal.SizeOf<MonitorInfo>() };
            if (GetMonitorInfo(MonitorFromWindow(hwnd, 2), ref mi))
            {
                int w = AppWindow.Size.Width, h = AppWindow.Size.Height;
                int cw = mi.rcWork.Right - mi.rcWork.Left, ch = mi.rcWork.Bottom - mi.rcWork.Top;
                AppWindow.Move(new PointInt32(
                    Math.Max(mi.rcWork.Left, mi.rcWork.Left + (cw - w) / 2),
                    Math.Max(mi.rcWork.Top, mi.rcWork.Top + (ch - h) / 2)));
            }
        }
        catch
        {
            // positioning is cosmetic
        }
        if (AppWindow.Presenter is OverlappedPresenter presenter)
        {
            presenter.PreferredMinimumWidth = (int)(1100 * scale);
            presenter.PreferredMinimumHeight = (int)(640 * scale);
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

    private double DpiScale()
    {
        try
        {
            var hwnd = WinRT.Interop.WindowNative.GetWindowHandle(this);
            return DpiInterop.GetDpiForWindow(hwnd) / 96.0;
        }
        catch
        {
            return 1.0;
        }
    }

    private static class DpiInterop
    {
        [DllImport("user32.dll")]
        public static extern uint GetDpiForWindow(IntPtr hwnd);
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Rect { public int Left, Top, Right, Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    private struct MonitorInfo
    {
        public int cbSize;
        public Rect rcMonitor;
        public Rect rcWork;
        public uint dwFlags;
    }

    [DllImport("user32.dll")]
    private static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint flags);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool GetMonitorInfo(IntPtr hMonitor, ref MonitorInfo info);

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
                "win32api" => typeof(Pages.Win32ApiPage),
                "storage" => typeof(Pages.StoragePage),
                _ => typeof(Pages.SyscallsPage),
            };
            if (ContentFrame.CurrentSourcePageType != pageType)
            {
                ContentFrame.Navigate(pageType);
            }
        }
    }
}
