using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;

namespace MosLab.Gui.Controls;

/// <summary>Shared loading spinner (web .ui-spinner): any awaiting container shows a
/// visible animated state, never a bare "…". Thin wrapper over the native ring.</summary>
public sealed class Spinner : ProgressRing
{
    public Spinner()
    {
        IsActive = true;
        Width = 16;
        Height = 16;
    }
}
