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

    /// <summary>Translate a raw zh source string (backend catalog descs, param
    /// labels, inspector anchors). Mirrors the web dictionary shape where the zh
    /// text itself is the key: zh locale returns the text verbatim, en resolves
    /// through the en table, anything unknown passes through unchanged.</summary>
    public static string Tz(string zh)
        => _locale == "zh" ? zh
        : Dicts["en"].TryGetValue(zh, out var en) ? en
        : zh;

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
        ["win.tab.invoke"] = "调用卡", ["win.tab.program"] = "编排",
        ["win.search.ph"] = "搜索 API 或导出…",
        ["win.group.cf"] = "控制流", ["win.group.cf.meta"] = "{n} 块",
        ["win.cf.repeat"] = "循环", ["win.cf.repeat.desc"] = "重复 N 次",
        ["win.cf.if"] = "条件", ["win.cf.if.desc"] = "如果 / 否则",
        ["win.cf.break"] = "跳出", ["win.cf.break.desc"] = "跳出最近循环",
        ["win.cf.continue"] = "下一轮", ["win.cf.continue.desc"] = "进入下一轮循环",
        ["win.cf.badge"] = "积木",
        ["win.group.api"] = "Windows API", ["win.group.api.meta"] = "{n} 个可执行",
        ["win.group.dlls"] = "DLLs", ["win.group.dlls.meta"] = "{n} 个模块",
        ["win.lib.scanning"] = "扫描中 {done}/{total}",
        ["win.lib.exports"] = "{n} 个导出",
        ["win.load.more"] = "加载更多（{a}/{b}）",
        ["win.more.hint"] = "还有 {n} 个 DLL，输入名称搜索可定位。",
        ["win.reading"] = "读取导出表…",
        ["win.trust.ok"] = "通用", ["win.trust.restricted"] = "谨慎", ["win.trust.blocked"] = "拦截",
        ["win.trust.blocked.tip"] = "{module}!{name} 命中高危名称，未开放执行",
        ["win.dyn.tip"] = "{module}!{name} 通用指针签名（最多 4 个参数），在独立子进程执行",
        ["win.dyn.badge"] = "动态 · 子进程隔离",
        ["win.dyn.desc"] = "通用调用 {module}!{name}",
        ["win.dyn.arg"] = "第 {i} 个参数（整数地址 / 文本 / null）",
        ["win.hint.refs"] = "参数可写 $N / $N.ret / $N.out.字段 引用第 N 个调用块",
        ["ui.run.now"] = "立即执行", ["win.add.program"] = "加入编排",
        ["win.no.args"] = "（无输入参数，出参自动生成）",
        ["win.invoke.empty"] = "从左侧选择 API",
        ["win.prg.clear"] = "清空", ["win.hist"] = "历史会话",
        ["win.prg.add"] = "添加调用",
        ["win.prg.empty"] = "画布为空，点击左侧目录加入调用，或在块内添加。",
        ["win.prg.times"] = "次数", ["win.prg.cond"] = "条件",
        ["win.prg.then"] = "满足时", ["win.prg.else"] = "否则", ["win.prg.body"] = "循环体",
        ["win.prg.session"] = "会话 {id} · 成功 {ok} / 失败 {failed}",
        ["win.prg.up"] = "上移", ["win.prg.down"] = "下移", ["win.prg.delete"] = "删除",
        ["win.hist.empty"] = "服务器内存中还没有历史会话。",
        ["win.hist.count"] = "最近 {n} 次，仅存内存",
        ["ui.save"] = "保存", ["ui.saved"] = "已保存", ["ui.save.failed"] = "保存失败",
        ["win.prg.name.ph"] = "编排名称", ["win.prg.auto.name"] = "编排 {time}",
        ["win.my"] = "我的编排", ["win.my.count"] = "我的编排（{n} 份，SQLite 持久化）",
        ["win.my.loading"] = "读取保存的编排…", ["win.my.empty"] = "尚无保存的编排",
        ["win.my.blocks"] = "{n} 块", ["win.my.load"] = "载入",
        ["win.my.saved.yes"] = "已存", ["win.my.saved.no"] = "未存",
        ["win.my.asm.tip"] = "asm 同步文本 {state} · id {id}",
        ["win.my.deleted"] = "已删除",
        ["win.col.api"] = "API", ["win.col.module"] = "模块",
        ["win.col.ret"] = "返回", ["win.col.side"] = "安全",
        ["win.asm.ph"] = "x86-64 汇编…", ["ui.assemble"] = "汇编",
        ["win.asm.bytes"] = "字节", ["win.asm.empty"] = "汇编输出会出现在这里。",
        ["win.asm.sync"] = "已同步", ["win.asm.unsync"] = "已脱钩",
        ["win.asm.sync.tip"] = "汇编与编排自动同步",
        ["win.asm.check"] = "组装校验",
        ["win.asm.check.ok"] = "组装校验通过，{n} 条指令 / {size} 字节",
        ["win.asm.check.none"] = "（没有可校验的指令）",
        ["win.asm.check.tip"] = "占位地址组装，验证每行都是合法 x86-64",
        ["win.asm.err.line"] = "第 {ln} 行 {msg}",
        ["win.asm.hint"] = "x86-64 · Intel 语法 · 与编排自动同步",
        ["win.asm.desync"] = "汇编与编排已脱钩{detail}",
        ["win.asm.desync.detail"] = "（第 {ln} 行 {msg}）",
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
        ["win.tab.invoke"] = "Invoke card", ["win.tab.program"] = "Program",
        ["win.search.ph"] = "Search APIs or exports…",
        ["win.group.cf"] = "Control flow", ["win.group.cf.meta"] = "{n} blocks",
        ["win.cf.repeat"] = "Repeat", ["win.cf.repeat.desc"] = "Loop N times",
        ["win.cf.if"] = "Condition", ["win.cf.if.desc"] = "if / else",
        ["win.cf.break"] = "Break", ["win.cf.break.desc"] = "Leave the nearest loop",
        ["win.cf.continue"] = "Continue", ["win.cf.continue.desc"] = "Next iteration",
        ["win.cf.badge"] = "Block",
        ["win.group.api"] = "Windows API", ["win.group.api.meta"] = "{n} callable",
        ["win.group.dlls"] = "DLLs", ["win.group.dlls.meta"] = "{n} modules",
        ["win.lib.scanning"] = "Scanning {done}/{total}",
        ["win.lib.exports"] = "{n} exports",
        ["win.load.more"] = "Load more ({a}/{b})",
        ["win.more.hint"] = "{n} more DLLs, type a name to locate them.",
        ["win.reading"] = "Reading export table…",
        ["win.trust.ok"] = "generic", ["win.trust.restricted"] = "caution", ["win.trust.blocked"] = "blocked",
        ["win.trust.blocked.tip"] = "{module}!{name} matches the deny-list and cannot be executed",
        ["win.dyn.tip"] = "{module}!{name} generic pointer signature (up to 4 args), executed in an isolated subprocess",
        ["win.dyn.badge"] = "dynamic · subprocess-isolated",
        ["win.dyn.desc"] = "Generic call {module}!{name}",
        ["win.dyn.arg"] = "Argument {i} (integer address / text / null)",
        ["win.hint.refs"] = "Args accept $N / $N.ret / $N.out.field to reference call block N",
        ["ui.run.now"] = "Run", ["win.add.program"] = "Add to program",
        ["win.no.args"] = "(no input params, out params auto-generated)",
        ["win.invoke.empty"] = "Select an API on the left",
        ["win.prg.clear"] = "Clear", ["win.hist"] = "Session history",
        ["win.prg.add"] = "Add call",
        ["win.prg.empty"] = "Canvas is empty, add calls from the catalog on the left.",
        ["win.prg.times"] = "Times", ["win.prg.cond"] = "Condition",
        ["win.prg.then"] = "then", ["win.prg.else"] = "else", ["win.prg.body"] = "body",
        ["win.prg.session"] = "Session {id} · {ok} ok / {failed} failed",
        ["win.prg.up"] = "Move up", ["win.prg.down"] = "Move down", ["win.prg.delete"] = "Delete",
        ["win.hist.empty"] = "No sessions in server memory yet.",
        ["win.hist.count"] = "last {n}, memory only",
        ["ui.save"] = "Save", ["ui.saved"] = "Saved", ["ui.save.failed"] = "Save failed",
        ["win.prg.name.ph"] = "Compose name", ["win.prg.auto.name"] = "Compose {time}",
        ["win.my"] = "My programs", ["win.my.count"] = "My programs ({n}, SQLite)",
        ["win.my.loading"] = "Reading saved programs…", ["win.my.empty"] = "No saved programs",
        ["win.my.blocks"] = "{n} blocks", ["win.my.load"] = "Load",
        ["win.my.saved.yes"] = "saved", ["win.my.saved.no"] = "missing",
        ["win.my.asm.tip"] = "asm sync {state} · id {id}",
        ["win.my.deleted"] = "Deleted",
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

        /* zh-source keys: backend catalog descs, param labels, inspector size
         * anchors. The zh text is the key (same shape as the web en table);
         * resolved via Tz(), zh locale renders the key verbatim. */
        ["0xFFFFFFFF 表示无效（文件不存在）"] = "0xFFFFFFFF means invalid (file missing)",
        ["1 个内存页"] = "1 memory page",
        ["1 个字符"] = "1 ASCII char",
        ["3.5″ 软盘"] = "3.5\" floppy",
        ["64 位用户地址空间"] = "64-bit user address space",
        ["MBR 扇区"] = "MBR sector",
        ["NTSTATUS → Win32 错误码"] = "NTSTATUS → Win32 error code",
        ["ReturnLength 指针，恒为 NULL"] = "ReturnLength pointer, always NULL",
        ["SECURITY_ATTRIBUTES，恒为 NULL"] = "SECURITY_ATTRIBUTES, always NULL",
        ["使当前线程睡眠指定时长（负数 LARGE_INTEGER 表示相对超时）。"] = "Sleep the current thread for the given duration (a negative LARGE_INTEGER denotes a relative timeout).",
        ["关闭句柄"] = "Close handle",
        ["内存状态"] = "Memory status",
        ["内容"] = "Content",
        ["出参 buf 为原始字节 hex（前 256 B）"] = "Out buf is raw bytes as hex (first 256 B)",
        ["出参包含 ullTotalPhys / ullAvailPhys 等"] = "Out params include ullTotalPhys / ullAvailPhys etc.",
        ["前台窗口句柄"] = "Foreground window handle",
        ["区域分配粒度"] = "Allocation granularity",
        ["取 NetBIOS 计算机名。"] = "Return the NetBIOS computer name.",
        ["取 UTC 系统时间（SYSTEMTIME 结构）。"] = "Return the UTC system time (SYSTEMTIME structure).",
        ["取当前进程 PID。"] = "Return the current process ID.",
        ["句柄，可用 $N.ret 引用"] = "Handle; reference it as $N.ret",
        ["如 0xC0000005"] = "e.g. 0xC0000005",
        ["完整路径"] = "Full path",
        ["弹窗（需人工点掉，阻塞队列）"] = "Message box (dismiss manually; blocks the queue)",
        ["当前工作目录（文本在出参 out.text）"] = "Current working directory (text in out.text)",
        ["当前线程 TID"] = "Current thread TID",
        ["当前进程 PID"] = "Current process PID",
        ["打开文件/设备获取句柄"] = "Open file/device and get a handle",
        ["拿到句柄后可用 CloseHandle($N.ret) 关闭"] = "Close it with CloseHandle($N.ret) once obtained",
        ["按类名/标题找窗口"] = "Find window by class/title",
        ["文件属性位"] = "File attribute bits",
        ["服务器进程的命令行"] = "Server process command line",
        ["查询当前进程的基本信息（PID、父进程 PID、PEB 基址、优先级）。"] = "Current process basics (PID, parent PID, PEB base, priority).",
        ["查询系统基础信息（页大小、物理页数、用户态地址范围、处理器数量）。"] = "System basics (page size, physical pages, user-mode address range, processor count).",
        ["查询系统物理内存与虚拟内存的总量和可用量。"] = "Query total and available physical and virtual memory.",
        ["标题"] = "Caption",
        ["模板句柄，恒为 NULL"] = "Template handle, always NULL",
        ["毫秒 (1-2000)"] = "Milliseconds (1-2000)",
        ["父窗口，通常 0"] = "Parent window, usually 0",
        ["版本信息"] = "Version info",
        ["物理/虚拟内存状态"] = "Physical/virtual memory status",
        ["真实系统版本"] = "Real system version",
        ["矩形"] = "Rectangle",
        ["移动鼠标指针"] = "Move the mouse pointer",
        ["窗口句柄"] = "Window handle",
        ["窗口所属线程/进程"] = "Thread/process owning the window",
        ["窗口标题（文本在出参 out.text）"] = "Window title (text in out.text)",
        ["窗口标题，可为 null"] = "Window title, may be null",
        ["窗口矩形"] = "Window rectangle",
        ["窗口类名，可为 null"] = "Window class name, may be null",
        ["系统信息（SystemBasicInformation=0 等）"] = "System info (SystemBasicInformation=0, …)",
        ["系统启动以来的毫秒数"] = "Milliseconds since system start",
        ["系统度量（0=屏宽 1=屏高 …）"] = "System metrics (0=screen width, 1=height, …)",
        ["缓冲区"] = "Buffer",
        ["蓝光单层"] = "Blu-ray (single)",
        ["蜂鸣"] = "Beep",
        ["计算机名"] = "Computer name",
        ["读取高精度性能计数器的当前值与频率。"] = "Read the high-resolution performance counter value and frequency.",
        ["输出缓冲区字节数 ≤65536"] = "Output buffer bytes, ≤65536",
        ["返回调用线程当前所在的逻辑处理器编号。"] = "Return the logical processor the calling thread currently runs on.",
        ["长度指针（LPDWORD）"] = "Length pointer (LPDWORD)",
        ["阻塞当前线程"] = "Block the current thread",
        ["鼠标坐标"] = "Mouse coordinates",
        ["鼠标屏幕坐标"] = "Mouse screen coordinates",

        ["win.asm.sync"] = "In sync", ["win.asm.unsync"] = "Desynced",
        ["win.asm.sync.tip"] = "Assembly auto-syncs with compose",
        ["win.asm.check"] = "Assemble check",
        ["win.asm.check.ok"] = "assemble check passed, {n} instructions / {size} bytes",
        ["win.asm.check.none"] = "(no instructions to assemble)",
        ["win.asm.check.tip"] = "placeholder-address assembly, verifies every line is legal x86-64",
        ["win.asm.err.line"] = "line {ln} {msg}",
        ["win.asm.hint"] = "x86-64 · Intel syntax · auto-syncs with compose",
        ["win.asm.desync"] = "Assembly desynced from compose{detail}",
        ["win.asm.desync.detail"] = " (line {ln} {msg})",
        ["; MOSLab 编排 ⇄ 汇编（同一程序的两种形态，自动同步）"] = "; MOSLab orchestration ⇄ assembly (two forms of one program, auto-sync)",
        ["; 积木侧任何改动会自动重写本文本；编辑本文本会自动尝试还原为积木，"] = "; any change on the block side rewrites this text; editing this text tries to restore the blocks,",
        ["; 超出规范子集则暂时脱钩（改回可解析状态即自动复联）。"] = "; beyond the canonical subset it unhooks (re-linking is automatic once parseable again).",
        ["; Windows x64 调用约定 rcx/rdx/r8/r9 + 栈；$N → slot_N；字符串 → str_K（UTF-16LE）。"] = "; Windows x64 calling convention rcx/rdx/r8/r9 + stack; $N → slot_N; strings → str_K (UTF-16LE).",
        ["; [!] 该引用/表达式无法在汇编中表达，按 0 处理"] = "; [!] reference/expression not expressible in assembly, treated as 0",
        ["; [!] 条件原子无法表达，按恒假处理"] = "; [!] condition atom not expressible, treated as always false",
        ["; [!] 条件无法表达，按恒假处理（原条件 {cond}）"] = "; [!] condition not expressible, treated as always false (original: {cond})",
        ["; [块] repeat {times}"] = "; [block] repeat {times}",
        ["; [块] if {cond}"] = "; [block] if {cond}",
        ["; [!] {kind} 不在任何循环内，已忽略"] = "; [!] {kind} outside any loop, ignored",
        ["（wchar 缓冲区指针）"] = " (wchar buffer pointer)",
        ["（字节缓冲区指针）"] = " (byte buffer pointer)",
        ["寄存器 {reg} 无法识别（超出规范子集）"] = "register {reg} not recognized (outside the canonical subset)",
        ["操作数 {op} 无法识别"] = "operand {op} not recognized",
        ["标签 {label} 无法识别"] = "label {label} not recognized",
        ["指令 {line} 无法识别"] = "instruction {line} not recognized",
        ["调用语句缺少 call 指令"] = "call statement lacks a call instruction",
        ["call 之后缺少 mov [slot_N], rax"] = "mov [slot_N], rax missing after call",
        ["slot 编号应为 {want}，却是 {got}"] = "slot number should be {want}, got {got}",
        ["{api} 不在白名单或动态库中"] = "{api} is not in the whitelist or the export library",
        ["第 {i} 个参数（{name}）缺少装载指令"] = "argument {i} ({name}) has no load instruction",
        ["比较的操作数无法识别"] = "comparison operands not recognized",
        ["无法识别的跳转助记符 {jmp}"] = "unknown jump mnemonic {jmp}",
        ["条件结构缺失（cmp/test + jcc）"] = "condition structure missing (cmp/test + jcc)",
        ["缺少 .Lk_end 收尾"] = ".Lk_end terminator missing",
        ["条件块未闭合"] = "condition block not closed",
        ["push rbx 之后缺少 .Lk_loop 循环头"] = ".Lk_loop header missing after push rbx",
        ["循环计数缺少 mov rbx, …"] = "loop counter lacks mov rbx, …",
        ["循环头缺少 test rbx, rbx"] = "loop header lacks test rbx, rbx",
        ["循环头缺少 je .Lk_end"] = "loop header lacks je .Lk_end",
        ["循环尾结构破损，应为 {want}"] = "loop tail broken, expected {want}",
        ["意外的标签 {label}（块未按规范闭合）"] = "unexpected label {label} (block not closed canonically)",
        ["语句不完整（超出积木可还原的规范子集）"] = "incomplete statement (outside the canonical subset)",
        ["无法识别的语句（超出积木可还原的规范子集）"] = "unrecognized statement (outside the canonical subset)",
        ["意外的标签/指令"] = "unexpected label/instruction",
        ["break/continue 指向的循环不在当前嵌套内"] = "break/continue targets a loop outside the current nesting",

        ["ho.jump.to"] = "Jump to", ["ho.send.to"] = "Send to",
    };
}
