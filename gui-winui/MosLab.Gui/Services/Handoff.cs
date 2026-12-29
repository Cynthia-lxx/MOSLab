using System.Collections.Frozen;

namespace MosLab.Gui.Services;

/* Cross-feature object handoff ("Send to …"), ported from web/handoff.js.
 * A Burp-style general pattern:
 * - item = { type, payload }; type is registered in TARGETS; payload holds only
 *   the minimal fields needed for locating the object (e.g. {pid, name}, {path});
 * - the target feature decides how to consume based on type; unknown types are
 *   silently ignored;
 * - per-target slots, no overwriting between slots; claimed items are consumed
 *   (web: localStorage slots survive reloads; the GUI keeps an in-memory bag for
 *   the session);
 * - TTL-capped (process-like objects go stale easily; expired ones are never
 *   delivered, avoiding misleading stale pids);
 * - send() jumps to the target feature by default via NavigateRequested; targets
 *   not yet implemented persist without jumping (consumed at their future mount).
 *
 * Wiring up a new feature:
 * - Sender: Handoff.Send(new { type = "process", payload = ... }, feature) — done;
 * - Receiver: claim("<feature>") at mount and consume by type;
 * - New target: one line in TARGETS. */

public static class Handoff
{
    public sealed record Item(string Type, System.Text.Json.JsonElement Payload, long Ts);

    private const long TtlMs = 5 * 60 * 1000;

    private static readonly System.Collections.Generic.Dictionary<string, Item> _bag = new();

    /// <summary>Raised with the target feature key when a send requests a jump;
    /// MainWindow maps the feature key to its navigation tag.</summary>
    public static event Action<string>? NavigateRequested;

    /// <summary>type -> target features (labelKey reuses the i18n nav keys, names
    /// match the sidebar; same registry as web/handoff.js TARGETS).</summary>
    public static readonly FrozenDictionary<string, FrozenSet<(string Feature, string LabelKey)>> Targets =
        new System.Collections.Generic.Dictionary<string, FrozenSet<(string, string)>>
        {
            ["process"] = new[]
            {
                ("addressspace", "nav.b.addr"),
                ("scheduling", "nav.pt.sched"),
                ("wsview", "nav.mm.wsview"),
                ("wslab", "nav.mm.wslab"),
                ("sharedmem", "nav.mm.sharedmem"),
                ("syncobjects", "nav.pt.sync"),
            }.ToFrozenSet(),
            ["module"] = new[]
            {
                ("wsview", "nav.mm.wsview"),
                ("sharedmem", "nav.mm.sharedmem"),
                ("addressspace", "nav.b.addr"),
            }.ToFrozenSet(),
            ["vaddr"] = new[] { ("vmpaging", "nav.mm.vmpaging") }.ToFrozenSet(),
            ["path"] = new[]
            {
                ("fileattr", "nav.fs.fileattr"),
                ("dirtree", "nav.fs.dirtree"),
                ("fswatch", "nav.fs.fswatch"),
                ("fsbench", "nav.fs.fsbench"),
            }.ToFrozenSet(),
        }.ToFrozenDictionary();

    /// <summary>Store an object into the slot of one target feature and optionally jump.</summary>
    public static void Send(string type, System.Text.Json.JsonElement payload, string feature, bool jump = true)
    {
        _bag[feature] = new Item(type, payload.Clone(), DateTimeOffset.Now.ToUnixTimeMilliseconds());
        if (jump) NavigateRequested?.Invoke(feature);
    }

    /// <summary>Claim the slot of a feature at mount; expired slots deliver null.</summary>
    public static Item? Claim(string feature)
    {
        _bag.TryGetValue(feature, out var item);
        _bag.Remove(feature);
        if (item is null || DateTimeOffset.Now.ToUnixTimeMilliseconds() - item.Ts > TtlMs) return null;
        return item;
    }

    /// <summary>Features with objects pending consumption (expired slots don't count).</summary>
    public static System.Collections.Generic.IEnumerable<string> PendingTargets()
    {
        long now = DateTimeOffset.Now.ToUnixTimeMilliseconds();
        return _bag.Where(kv => now - kv.Value.Ts <= TtlMs).Select(kv => kv.Key);
    }

    public static System.Collections.Generic.IEnumerable<(string Feature, string LabelKey)> TargetsFor(string type)
        => Targets.TryGetValue(type, out var set) ? set : Enumerable.Empty<(string, string)>();
}
