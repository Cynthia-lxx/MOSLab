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
