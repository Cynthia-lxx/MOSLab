using System.Collections.Frozen;

namespace MosLab.Gui.Services;

/* i18n — bilingual dictionary infrastructure, mirroring moslab/web/i18n.js.
 *
 * - Dotted keys carry stable identifiers ("nav.b.addr"); T(key) resolves through
 *   the active locale, falls back to en, then to the key itself.
 * - Placeholder substitution: T("as.pick.more", p) with p["n"] renders {n}.
 * - Locale switching raises LocaleChanged; pages re-render on it (GUI currently
 *   defaults to en per the interim copy rule; zh entries are already loaded).
 * - Terminology is aligned with the Web en dictionary (nav.* keys are the same
 *   identifiers, so future page ports can reuse them verbatim). */

public static class I18n
{
    /// <summary>Raised after the locale changes; subscribers re-render their text.</summary>
    public static event Action? LocaleChanged;

    private static string _locale = "en";

    public static string Locale
    {
        get => _locale;
        set
        {
            if (_locale == value) return;
            _locale = value;
            LocaleChanged?.Invoke();
        }
    }

    public static string T(string key)
    {
        if (Dicts[_locale].TryGetValue(key, out var s)) return s;
        if (Dicts["en"].TryGetValue(key, out var en)) return en;
        return key;
    }

    public static string T(string key, IReadOnlyDictionary<string, string> p)
    {
        var s = T(key);
        foreach (var (k, v) in p) s = s.Replace("{" + k + "}", v);
        return s;
    }

    /// <summary>All dictionaries (exposed for the future GUI search feature, same
    /// shape as the web search index). Built in the static ctor so the Zh/En
    /// field initializers have run first.</summary>
    public static FrozenDictionary<string, FrozenDictionary<string, string>> Dicts { get; }

    static I18n()
    {
        Dicts = new Dictionary<string, FrozenDictionary<string, string>>
        {
            ["zh"] = Zh.ToFrozenDictionary(),
            ["en"] = En.ToFrozenDictionary(),
        }.ToFrozenDictionary();
    }

    /* ---- zh ---- */

    private static readonly Dictionary<string, string> Zh = new()
    {
        // nav groups & items (same identifiers as the web nav keys)
        ["nav.basics"] = "基础", ["nav.b.syscalls"] = "系统调用", ["nav.b.shell"] = "Shell",
        ["nav.b.win32"] = "Win32 API", ["nav.b.addr"] = "地址空间", ["nav.b.peview"] = "PE 文件",
        ["nav.pt"] = "进程与线程", ["nav.pt.processes"] = "进程", ["nav.pt.sync"] = "同步对象",
        ["nav.pt.sched"] = "调度", ["nav.mm"] = "内存管理", ["nav.mm.pagereplace"] = "页面置换",
        ["nav.mm.wsview"] = "工作集检视", ["nav.mm.wslab"] = "工作集实验台",
        ["nav.mm.sharedmem"] = "共享与映射", ["nav.mm.vmpaging"] = "虚拟内存",
        ["nav.mm.memalloc"] = "分配器实验室",
        ["nav.fs"] = "文件系统", ["nav.fs.fileattr"] = "文件档案", ["nav.fs.dirtree"] = "目录与路径",
        ["nav.fs.fswatch"] = "变更日志", ["nav.fs.fslayout"] = "分配结构",
        ["nav.fs.fatsim"] = "FAT 文件系统实验室", ["nav.fs.fsbench"] = "卷与性能",
        ["nav.io"] = "I/O", ["nav.io.clock"] = "时钟与定时", ["nav.io.iodev"] = "设备与驱动",
        ["nav.io.diskio"] = "盘与健康", ["nav.io.inputdisp"] = "输入与显示",
        ["nav.io.power"] = "电源管理", ["nav.io.armsched"] = "磁盘臂调度",
        ["nav.dl"] = "死锁", ["nav.dl.dlock"] = "死锁实验台", ["nav.dl.banker"] = "安全状态与银行家",
        ["nav.tools"] = "工具", ["nav.tools.crashlab"] = "崩溃实验室",
        ["nav.sim"] = "模拟", ["nav.sim.calc"] = "计算器",
        ["nav.settings"] = "设置", ["nav.set.server"] = "运行参数", ["nav.set.appearance"] = "外观",

        // common
        ["ui.refresh"] = "刷新", ["ui.auto.refresh"] = "自动刷新",
        ["ui.refresh.tip"] = "重新加载进程列表与当前进程的区域数据",
        ["ui.auto.tip"] = "每 3 秒自动刷新汇总与区域表",
        ["ui.loading"] = "加载中…", ["ui.invoke"] = "执行",
        ["ui.scan"] = "扫描", ["ui.disassemble"] = "反汇编",
        ["ui.load.failed"] = "加载失败", ["ui.api.failed"] = "接口失败",
        ["ui.confirm"] = "确认执行",
        ["ui.collapse.bar"] = "收起分区",

        // syscalls page
        ["sys.title"] = "系统调用",
        ["sys.tab.invoke"] = "调用台", ["sys.tab.exports"] = "ntdll 导出普查", ["sys.tab.mapping"] = "对照",
        ["sys.filter.ph"] = "按名称过滤…",
        ["sys.col.symbol"] = "符号", ["sys.col.category"] = "类别", ["sys.col.ordinal"] = "Ordinal",
        ["sys.col.rva"] = "RVA", ["sys.col.forwarder"] = "转发",
        ["sys.col.win32"] = "Win32 API", ["sys.col.native"] = "Native API (ntdll)",
        ["sys.census"] = "共 {total} 个导出 · 命中 {matched} 个 · 显示前 {shown} 个",
        ["sys.pick.call"] = "从左侧选择一个调用。",
        ["sys.risk.effect"] = "有副作用", ["sys.risk.readonly"] = "只读",
        ["sys.layer.native"] = "Native API (ntdll)", ["sys.layer.win32"] = "Win32 API (kernel32)",
        ["sys.kv.infoclass"] = "信息类", ["sys.kv.equiv"] = "对应", ["sys.kv.unix"] = "UNIX",
        ["sys.result.empty"] = "尚无执行结果。",
        ["win.tab.catalog"] = "目录", ["win.tab.asm"] = "汇编",
        ["win.col.api"] = "API", ["win.col.module"] = "模块",
        ["win.col.ret"] = "返回", ["win.col.side"] = "安全",
        ["win.asm.ph"] = "x86-64 汇编…", ["ui.assemble"] = "汇编",
        ["win.asm.bytes"] = "字节", ["win.asm.empty"] = "汇编输出会出现在这里。",
        ["win.kv.params"] = "参数",
        ["st.col.index"] = "序号", ["st.col.model"] = "型号",
        ["st.col.size"] = "容量", ["st.col.bus"] = "总线",
        ["st.col.volumes"] = "卷", ["st.col.serial"] = "序列号",
        ["st.kv.drives"] = "物理磁盘", ["st.kv.total"] = "总容量",
        ["st.kv.overview"] = "概览",
        ["st.kv.decimal"] = "十进制换算（1000 进制）",
        ["st.graph.title"] = "容量对比", ["st.kv.geometry"] = "几何参数",
        ["st.kv.cylinders"] = "柱面", ["st.kv.tracks"] = "每柱面磁道",
        ["st.kv.sectors"] = "每磁道扇区", ["st.kv.bps"] = "每扇区字节",
        ["st.kv.product"] = "逻辑容量", ["st.col.path"] = "设备路径",
        ["sys.invoke.failed"] = "调用失败",
        ["cat.process"] = "进程", ["cat.memory"] = "内存", ["cat.file"] = "文件",
        ["cat.system"] = "系统", ["cat.misc"] = "杂项", ["cat.other"] = "其他", ["cat.all"] = "全部",

        // addrspace page
        ["as.title"] = "地址空间",
        ["as.pick.process"] = "目标进程", ["as.pick.search.ph"] = "搜索进程名或 PID",
        ["as.pick.sort.pid"] = "按 PID", ["as.pick.sort.image"] = "按映像名", ["as.pick.sort.desc"] = "按进程名",
        ["as.pick.sort.pid.tip"] = "按 PID 升序排列进程",
        ["as.pick.sort.image.tip"] = "按映像名字母序排列",
        ["as.pick.sort.desc.tip"] = "按进程名排列，无名进程靠后",
        ["as.pick.col.pid"] = "PID", ["as.pick.col.name"] = "进程名", ["as.pick.col.image"] = "映像名",
        ["as.pick.more"] = "还有 {n} 项，继续输入缩小范围", ["as.pick.none"] = "无匹配进程",
        ["as.pick.desc.pending"] = "进程名后台加载中…", ["as.pick.load.failed"] = "进程列表加载失败",
        ["as.pick.denied"] = "(拒绝访问)",
        ["as.empty.regions"] = "先选择目标进程，再查看区域表",
        ["as.hex.hint"] = "点击左侧可读区域查看内容预览",
        ["as.tab.preview"] = "内容预览", ["as.tab.disasm"] = "反汇编", ["as.tab.strings"] = "字符串",
        ["as.tab.marks"] = "书签",
        ["as.col.base"] = "基址", ["as.col.size"] = "大小", ["as.col.state"] = "状态",
        ["as.col.protect"] = "保护", ["as.col.type"] = "类型", ["as.col.mapping"] = "映射",
        ["as.col.addr"] = "地址", ["as.col.bytes"] = "字节", ["as.col.mnemonic"] = "助记符",
        ["as.col.operands"] = "操作数", ["as.col.offset"] = "偏移", ["as.col.length"] = "长度",
        ["as.col.encoding"] = "编码", ["as.col.content"] = "内容",
        ["as.sampling"] = "采样字节", ["as.minlen"] = "最小长度",
        ["as.marks.empty"] = "尚未加入书签。",
        ["as.kv.memload"] = "系统内存负载", ["as.kv.freephys"] = "可用物理内存",
        ["as.kv.workingset"] = "工作集", ["as.kv.modules"] = "模块", ["as.kv.regions"] = "区域总数",
        ["as.kv.bystate"] = "按状态", ["as.kv.bytype"] = "按类型",
        ["as.badge.self"] = "本进程", ["as.badge.pid"] = "PID {pid}",

        // handoff
        ["ho.jump.to"] = "跳转到", ["ho.send.to"] = "发送到",
    };

    /* ---- en ---- */

    private static readonly Dictionary<string, string> En = new()
    {
        ["nav.basics"] = "Basics", ["nav.b.syscalls"] = "Syscalls", ["nav.b.shell"] = "Shell",
        ["nav.b.win32"] = "Win32 API", ["nav.b.addr"] = "Address Space", ["nav.b.peview"] = "PE Files",
        ["nav.pt"] = "Processes & Threads", ["nav.pt.processes"] = "Processes",
        ["nav.pt.sync"] = "Sync Objects", ["nav.pt.sched"] = "Scheduling",
        ["nav.mm"] = "Memory Management", ["nav.mm.pagereplace"] = "Page Replacement",
        ["nav.mm.wsview"] = "Working Set", ["nav.mm.wslab"] = "Working-Set Lab",
        ["nav.mm.sharedmem"] = "Shared Memory", ["nav.mm.vmpaging"] = "Virtual Memory",
        ["nav.mm.memalloc"] = "Allocator Lab",
        ["nav.fs"] = "File System", ["nav.fs.fileattr"] = "File Dossier",
        ["nav.fs.dirtree"] = "Directories & Paths", ["nav.fs.fswatch"] = "Change Log",
        ["nav.fs.fslayout"] = "Allocation Layouts", ["nav.fs.fatsim"] = "FAT Lab",
        ["nav.fs.fsbench"] = "Volumes and I/O",
        ["nav.io"] = "I/O", ["nav.io.clock"] = "Clocks & Timers", ["nav.io.iodev"] = "Devices & Drivers",
        ["nav.io.diskio"] = "Disks & Health", ["nav.io.inputdisp"] = "Input & Display",
        ["nav.io.power"] = "Power", ["nav.io.armsched"] = "Disk-Arm Scheduling",
        ["nav.dl"] = "Deadlock", ["nav.dl.dlock"] = "Deadlock Lab",
        ["nav.dl.banker"] = "Safe State & Banker",
        ["nav.tools"] = "Tools", ["nav.tools.crashlab"] = "Crash Lab",
        ["nav.sim"] = "Simulations", ["nav.sim.calc"] = "Calculator",
        ["nav.settings"] = "Settings", ["nav.set.server"] = "Runtime", ["nav.set.appearance"] = "Appearance",

        ["ui.refresh"] = "Refresh", ["ui.auto.refresh"] = "Auto refresh",
        ["ui.refresh.tip"] = "Reload the process list and the current process regions",
        ["ui.auto.tip"] = "Refresh the summary and region table every 3 seconds",
        ["ui.loading"] = "Loading…", ["ui.invoke"] = "Invoke",
        ["ui.scan"] = "Scan", ["ui.disassemble"] = "Disassemble",
        ["ui.load.failed"] = "Load failed", ["ui.api.failed"] = "API failed",
        ["ui.confirm"] = "Confirm",
        ["ui.collapse.bar"] = "Collapsed sections",

        ["sys.title"] = "Syscalls",
        ["sys.tab.invoke"] = "Invoke", ["sys.tab.exports"] = "ntdll exports", ["sys.tab.mapping"] = "Mapping",
        ["sys.filter.ph"] = "Filter by name…",
        ["sys.col.symbol"] = "Symbol", ["sys.col.category"] = "Category", ["sys.col.ordinal"] = "Ordinal",
        ["sys.col.rva"] = "RVA", ["sys.col.forwarder"] = "Forwarder",
        ["sys.col.win32"] = "Win32 API", ["sys.col.native"] = "Native API (ntdll)",
        ["sys.census"] = "{total} exports · {matched} matched · showing first {shown}",
        ["sys.pick.call"] = "Select a call on the left.",
        ["sys.risk.effect"] = "Effect", ["sys.risk.readonly"] = "Read-only",
        ["sys.layer.native"] = "Native API (ntdll)", ["sys.layer.win32"] = "Win32 API (kernel32)",
        ["sys.kv.infoclass"] = "Info class", ["sys.kv.equiv"] = "Equiv", ["sys.kv.unix"] = "UNIX",
        ["sys.result.empty"] = "No result yet.",
        ["win.tab.catalog"] = "Catalog", ["win.tab.asm"] = "Assembler",
        ["win.col.api"] = "API", ["win.col.module"] = "Module",
        ["win.col.ret"] = "Ret", ["win.col.side"] = "Safety",
        ["win.asm.ph"] = "x86-64 assembly…", ["ui.assemble"] = "Assemble",
        ["win.asm.bytes"] = "Bytes", ["win.asm.empty"] = "Assembled output appears here.",
        ["win.kv.params"] = "Parameters",
        ["st.col.index"] = "Index", ["st.col.model"] = "Model",
        ["st.col.size"] = "Size", ["st.col.bus"] = "Bus",
        ["st.col.volumes"] = "Volumes", ["st.col.serial"] = "Serial",
        ["st.kv.drives"] = "Physical drives", ["st.kv.total"] = "Total capacity",
        ["st.kv.overview"] = "Overview",
        ["st.kv.decimal"] = "Decimal (1000-based)",
        ["st.graph.title"] = "Capacity share", ["st.kv.geometry"] = "Geometry",
        ["st.kv.cylinders"] = "Cylinders", ["st.kv.tracks"] = "Tracks / cylinder",
        ["st.kv.sectors"] = "Sectors / track", ["st.kv.bps"] = "Bytes / sector",
        ["st.kv.product"] = "Logical capacity", ["st.col.path"] = "Device path",
        ["sys.invoke.failed"] = "Invoke failed",
        ["cat.process"] = "Process", ["cat.memory"] = "Memory", ["cat.file"] = "File",
        ["cat.system"] = "System", ["cat.misc"] = "Misc", ["cat.other"] = "Other", ["cat.all"] = "All",

        ["as.title"] = "Address Space",
        ["as.pick.process"] = "Target process", ["as.pick.search.ph"] = "Search process name or PID",
        ["as.pick.sort.pid"] = "By PID", ["as.pick.sort.image"] = "By image", ["as.pick.sort.desc"] = "By process",
        ["as.pick.sort.pid.tip"] = "Sort processes by PID, ascending",
        ["as.pick.sort.image.tip"] = "Sort alphabetically by image name",
        ["as.pick.sort.desc.tip"] = "Sort by process name, unnamed last",
        ["as.pick.col.pid"] = "PID", ["as.pick.col.name"] = "Process name", ["as.pick.col.image"] = "Image name",
        ["as.pick.more"] = "{n} more, keep typing to narrow down", ["as.pick.none"] = "No matching process",
        ["as.pick.desc.pending"] = "Process names loading in the background…",
        ["as.pick.load.failed"] = "Failed to load the process list",
        ["as.pick.denied"] = "(access denied)",
        ["as.empty.regions"] = "Select a target process to list regions",
        ["as.hex.hint"] = "Click a readable region on the left",
        ["as.tab.preview"] = "Preview", ["as.tab.disasm"] = "Disassembly", ["as.tab.strings"] = "Strings",
        ["as.tab.marks"] = "Bookmarks",
        ["as.col.base"] = "Base", ["as.col.size"] = "Size", ["as.col.state"] = "State",
        ["as.col.protect"] = "Protect", ["as.col.type"] = "Type", ["as.col.mapping"] = "Mapping",
        ["as.col.addr"] = "Address", ["as.col.bytes"] = "Bytes", ["as.col.mnemonic"] = "Mnemonic",
        ["as.col.operands"] = "Operands", ["as.col.offset"] = "Offset", ["as.col.length"] = "Length",
        ["as.col.encoding"] = "Encoding", ["as.col.content"] = "Content",
        ["as.sampling"] = "Sample bytes", ["as.minlen"] = "Min length",
        ["as.marks.empty"] = "No bookmarks yet.",
        ["as.kv.memload"] = "Memory load", ["as.kv.freephys"] = "Free physical",
        ["as.kv.workingset"] = "Working set", ["as.kv.modules"] = "Modules", ["as.kv.regions"] = "Regions",
        ["as.kv.bystate"] = "By state", ["as.kv.bytype"] = "By type",
        ["as.badge.self"] = "self", ["as.badge.pid"] = "PID {pid}",

        ["ho.jump.to"] = "Jump to", ["ho.send.to"] = "Send to",
    };
}
