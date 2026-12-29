namespace MosLab.Gui.Models;

// Top-level types (not nested): XAML x:DataType cannot resolve nested classes
// through a using: namespace, and unresolved DataType silently kills XAML pass 2.

public sealed class ProcessRow
{
    public int Pid { get; init; }
    public string Name { get; init; } = "";
    public string Label { get; init; } = "";
}

// addrspace region rows (StringTable click mapping)
public sealed class RegionRow
{
    public string Base { get; init; } = "";
    public long SizeBytes { get; init; }
    public long BaseNum { get; init; }
    public string SizeH { get; init; } = "";
    public string State { get; init; } = "";
    public string Protect { get; init; } = "";
    public string Type { get; init; } = "";
    public string Module { get; init; } = "";
    public bool Readable { get; init; }
}

// --- syscalls invoke console ---

public sealed class InvokeArg
{
    public string Key { get; init; } = "";
    public string Label { get; init; } = "";
    public int Default { get; init; }
    public int Min { get; init; }
    public int Max { get; init; }
}

public sealed class CatalogItem
{
    public string Name { get; init; } = "";
    public string Layer { get; init; } = "";
    public string Category { get; init; } = "";
    public string InfoClass { get; init; } = "";
    public string Desc { get; init; } = "";
    public string Equiv { get; init; } = "";
    public string Unix { get; init; } = "";
    public string Risk { get; init; } = "";
    public InvokeArg[] Args { get; init; } = System.Array.Empty<InvokeArg>();
}

// --- UNIX → Win32 → Native mapping (static table) ---

public sealed class MappingRow
{
    public string Unix { get; init; } = "";
    public string Win32 { get; init; } = "";
    public string Native { get; init; } = "";
}

// --- win32 api playground ---

public sealed class WinApiItem
{
    public string Name { get; init; } = "";
    public string Module { get; init; } = "";
    public string Desc { get; init; } = "";
    public string Side { get; init; } = "";
    public string Ret { get; init; } = "";
    public string Note { get; init; } = "";
    /// <summary>Auto-discovered export called through the generic pointer
    /// signature (dynSpec); runs isolated in a backend subprocess.</summary>
    public bool IsDynamic { get; init; }
    public WinApiParam[] Params { get; init; } = System.Array.Empty<WinApiParam>();
}

public sealed class WinApiParam
{
    public string Name { get; init; } = "";
    public string Type { get; init; } = "";
    public string Desc { get; init; } = "";
    public double Default { get; init; }
    public bool Optional { get; init; }
    public bool Hidden { get; init; }
}

/// <summary>Orchestration block (call / repeat / if / break / continue); JSON
/// shape mirrors the backend run_program contract (core/winapi.py).</summary>
public sealed class ProgNode
{
    public string Kind { get; set; } = "call";
    public string Api { get; set; } = "";
    public string? Module { get; set; }
    public string? Path { get; set; }
    public Dictionary<string, string> Args { get; } = new();
    public string Times { get; set; } = "3";
    public string Cond { get; set; } = "$1.ret != 0";
    public List<ProgNode> Body { get; } = new();
    public List<ProgNode> Else { get; } = new();
    public int Uid { get; set; }
    /// <summary>Static call-block slot (DFS order, 1-based) shown as #N.</summary>
    public int Slot { get; set; }
}

/// <summary>One system DLL discovered by the export-table scan.</summary>
public sealed class LibraryModule
{
    public string Name { get; init; } = "";
    public string Path { get; init; } = "";
    public int Count { get; init; }
}

/// <summary>One export function of a DLL (trust: ok / restricted / blocked).</summary>
public sealed class ExportItem
{
    public string Name { get; init; } = "";
    public long Ordinal { get; init; }
    public string Trust { get; init; } = "ok";
}

/// <summary>Paged export cache for one DLL (web moduleCache parity).</summary>
public sealed class ModulePage
{
    public List<ExportItem> Rows { get; } = new();
    public int Total { get; set; }
    public bool Done { get; set; }
    public bool Loading { get; set; }
}

// --- storage overview ---

public sealed class DriveItem
{
    public int Index { get; init; }
    public string Model { get; init; } = "";
    public string Serial { get; init; } = "";
    public long SizeBytes { get; init; }
    public string Bus { get; init; } = "";
    public string Path { get; init; } = "";
    public int Cylinders { get; init; }
    public int TracksPerCylinder { get; init; }
    public int SectorsPerTrack { get; init; }
    public int BytesPerSector { get; init; }
    public string[] Volumes { get; init; } = System.Array.Empty<string>();
}
