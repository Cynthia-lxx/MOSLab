using Microsoft.UI.Xaml.Controls;

namespace MosLab.Gui.Controls;

/* Shared nav icon set, ported from web/icons.js (Tabler icons on the web;
 * Segoe Fluent Icons glyphs here). The slot names match the web nav slots so
 * page ports keep their mapping. */

public static class NavIcon
{
    /// <summary>nav slot -> Segoe Fluent Icons glyph (mirrors icons.js mapping).</summary>
    public static readonly System.Collections.Generic.IReadOnlyDictionary<string, string> Glyphs =
        new System.Collections.Generic.Dictionary<string, string>
        {
            ["basics"] = "\uE957",           // cpu
            ["pt"] = "\uE8D3",               // list-details
            ["mm"] = "\uE950",               // memory
            ["fs"] = "\uE8B7",               // folder-open
            ["sim"] = "\uE9D9",              // flask
            ["settings"] = "\uE713",         // settings
            ["syscalls"] = "\uE70F",         // api
            ["shell"] = "\uE756",            // terminal
            ["win32api"] = "\uE782",         // windows logo
            ["addressspace"] = "\uF0E2",     // layout-grid
            ["processes"] = "\uE71D",        // list
            ["syncobjects"] = "\uE8D2",      // arrows-exchange-ish
            ["scheduling"] = "\uEC4F",       // clock
            ["wsview"] = "\uE71E",           // zoom
            ["wslab"] = "\uE9CE",            // adjustments
            ["sharedmem"] = "\uE8C8",        // copy
            ["vmpaging"] = "\uE839",         // route
            ["fileattr"] = "\uE8F5",         // file-info
            ["tools"] = "\uE90F",            // tool
            ["crashlab"] = "\uE7BA",         // alert
            ["pagereplace"] = "\uE8B3",      // replace
            ["memalloc"] = "\uEE1B",         // blocks
            ["server"] = "\uEA15",           // server
            ["appearance"] = "\uE790",       // palette
            ["fswatch"] = "\uE81C",          // history
            ["fslayout"] = "\uEE94",         // database
            ["fsbench"] = "\uE9D5",          // gauge
            ["io"] = "\uE875",               // plug
            ["clock"] = "\uEC4F",            // clock
            ["iodev"] = "\uE772",            // devices
            ["diskio"] = "\uE8A9",           // floppy
            ["inputdisp"] = "\uE7C9",        // mouse
            ["power"] = "\uE7EF",            // battery
            ["armsched"] = "\uE76B",         // arrows-horizontal
        };

    /// <summary>Empty string for unknown names (web icon() contract).</summary>
    public static string Glyph(string slot) => Glyphs.TryGetValue(slot, out var g) ? g : "";

    /// <summary>One glyph as a ready FontIcon (FontIcon unset for unknown names).</summary>
    public static FontIcon? Icon(string slot, double size = 16)
    {
        var g = Glyph(slot);
        return g.Length == 0 ? null : new FontIcon { Glyph = g, FontSize = size };
    }
}
