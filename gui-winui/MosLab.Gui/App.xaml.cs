using System.IO;

using Microsoft.UI.Xaml;

namespace MosLab.Gui;

public partial class App : Application
{
    private static readonly object LogLock = new();
    private Window? _window;

    public App()
    {
        InitializeComponent();
        UnhandledException += (_, e) =>
        {
            try
            {
                var log = Path.Combine(AppContext.BaseDirectory, "crash.log");
                lock (LogLock)
                {
                    File.AppendAllText(log,
                        $"[{DateTime.Now:HH:mm:ss.fff}] {e.Exception.GetType().FullName}: {e.Message}\n{e.Exception.StackTrace}\n\n");
                }
            }
            catch
            {
                // no-op
            }
        };
    }

    protected override void OnLaunched(LaunchActivatedEventArgs args)
    {
        _window = new MainWindow();
        _window.Activate();
    }
}
