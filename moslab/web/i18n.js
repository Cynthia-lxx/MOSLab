/* i18n — 轻量双语（zh 默认 / en）。
 *
 * 约定与 vendor 组件一致：
 * - globalThis.UIReference.i18n = 当前词典（组件按 data-i18n-key 自解析）
 * - document 派发 "ui-i18n-change"（组件监听并重解析标签）
 * - 应用侧用 t(key) 取词、applyDom() 刷新 [data-i18n-key] 文本
 * - 语言持久化 localStorage("moslab-lang")，切换即时生效、刷新保持
 */

const DICTS = {
  zh: {
    "nav.settings": "设置",
    "nav.set.server": "运行参数",
    "nav.set.appearance": "外观",

    "nav.basics": "基础",
    "nav.b.syscalls": "系统调用",
    "nav.b.shell": "Shell",
    "nav.b.win32": "Win32 API",
    "nav.b.addr": "地址空间",

    "sys.title": "系统调用",

    "sh.sub": "基于 ConPTY 的多会话终端；输出经 xterm.js 渲染。",
    "sh.restart": "重启会话",
    "sh.exited": "会话已结束",
    "sh.exitedShort": "已结束",
    "sh.disconnected": "连接已断开",
    "sh.new": "新建会话（当前选择的 shell）",
    "sh.close": "关闭标签",
    "sh.pick": "新会话使用的 shell",
    "sh.scan": "扫描系统 shell",
    "sh.scanTip": "遍历 PATH 与常见目录探测更多 shell（秒级，仅手动触发）",
    "sh.scanning": "扫描中…",
    "sh.scanFail": "扫描失败",
    "sh.title": "Shell",
    "w32.title": "Win32 API",
    "as.title": "地址空间",

    "ph.coming": "开发中。",

    "app.title": "外观",
    "app.sub": "主题与语言设置，保存在本地浏览器。",
    "app.theme": "主题",
    "app.theme.note": "立即生效；下次打开自动恢复上次选择",
    "app.lang": "语言",
    "app.lang.note": "立即生效，侧栏与所有页面同步切换",

    "set.title": "运行参数",
    "set.sub": "客户端与服务器运行参数。内嵌客户端内保存后立即生效；浏览器模式下重启 MOSLab 后生效。",
    "set.port": "服务器端口",
    "set.port.listening": "当前监听 {port}",
    "set.console": "程序终端",
    "set.console.note": "开 = python.exe 带控制台；关 = pythonw.exe 无终端静默运行（切换时程序会自动重启）",
    "set.browser": "自动打开浏览器",
    "set.browser.note": "仅服务器模式启动时生效；内嵌客户端忽略",
    "set.mirror": "终端输出镜像",
    "set.mirror.note": "在下方以等宽代码字体实时显示服务端日志（颜色与终端一致）",
    "set.save": "保存并应用",
    "set.term.head": "服务输出 · 实时 · 回放最近 200 行",
    "set.info.console": "控制台",
    "set.info.attached": "已附加",
    "set.info.detached": "未附加",
    "set.info.mode": "运行形态",
    "set.info.client": "内嵌客户端",
    "set.info.server": "浏览器/服务器",
    "set.info.settingsfile": "设置文件",
    "set.saved.browser": "已保存——浏览器模式下重启 MOSLab 后生效",
    "set.saved.applying": "已保存，客户端热应用中…",
    "set.readfail": "读取失败：{err}",
    "set.savefail": "保存失败：{err}",
    "set.port.bad": "端口必须是 1-65535 的整数",
    "set.on": "开",
    "set.off": "关",
    "set.live": "实时",


    "未知错误": "未知错误",
  },

  en: {
    "nav.settings": "Settings",
    "nav.set.server": "Runtime",
    "nav.set.appearance": "Appearance",

    "nav.basics": "Basics",
    "nav.b.syscalls": "Syscalls",
    "nav.b.shell": "Shell",
    "nav.b.win32": "Win32 API",
    "nav.b.addr": "Address Space",

    "sys.title": "Syscalls",

    "sh.sub": "Multi-session terminal on ConPTY, rendered by xterm.js.",
    "sh.restart": "Restart session",
    "sh.exited": "Session ended",
    "sh.exitedShort": "ended",
    "sh.disconnected": "Connection closed",
    "sh.new": "New session (selected shell)",
    "sh.close": "Close tab",
    "sh.pick": "Shell for new sessions",
    "sh.scan": "Scan shells",
    "sh.scanTip": "Scan PATH and common directories for more shells (takes seconds, manual trigger only)",
    "sh.scanning": "Scanning…",
    "sh.scanFail": "Scan failed",

    /* ---- syscalls 页（中文原文作 key，此处只维护 en 映射）---- */
    "在服务器进程内调用 Nt* Native API 与 Win32 API；导出普查实时解析本机 ntdll.dll。": "Invoke Nt* Native API and Win32 API inside the server process; the export census parses the local ntdll.dll live.",
    "从左侧选择一个调用。": "Pick a call from the left.",
    "信息类": "Info class",
    "对应": "Counterpart",
    "有副作用": "effect",
    "只读": "read-only",
    "执行": "Run",
    "执行中…": "Running…",
    "尚无执行结果。": "No result yet.",
    "调用失败": "Call failed",
    "按名称过滤…": "Filter by name…",
    "全部": "All",
    "符号": "Symbol",
    "类别": "Category",
    "转发": "Forwarder",
    "调用台": "Invoke",
    "导出普查": "Export census",
    "对照": "Mapping",
    "系统调用": "Syscalls",
    "共 {n} 个导出 · 命中 {m} 个 · 显示前 {lim} 个": "{n} exports · {m} matched · showing first {lim}",
    "进程": "Process",
    "内存": "Memory",
    "文件": "File",
    "系统": "System",
    "杂项": "Misc",
    "其他": "Other",
    "以下调用在服务器进程内执行": "These calls run inside the server process",

    "查询系统基础信息：页大小、物理页数、用户态地址范围、处理器数量。": "System basic information: page size, physical pages, user-mode address range, processor count.",
    "查询当前进程的基本信息：PID、父进程 PID、PEB 基址、优先级。": "Basic information of the current process: PID, parent PID, PEB base, priority.",
    "读取高精度性能计数器的当前值与频率。": "Read the high-resolution performance counter value and frequency.",
    "返回调用线程当前所在的逻辑处理器编号。": "Return the logical processor the calling thread currently runs on.",
    "使当前线程睡眠指定时长（负数 LARGE_INTEGER 表示相对超时）。": "Sleep the current thread for the given duration (a negative LARGE_INTEGER denotes a relative timeout).",
    "取当前进程 PID。": "Return the current process ID.",
    "取 UTC 系统时间（SYSTEMTIME 结构）。": "Return the UTC system time (SYSTEMTIME structure).",
    "查询系统物理内存与虚拟内存的总量和可用量。": "Query total and available physical and virtual memory.",
    "取 NetBIOS 计算机名。": "Return the NetBIOS computer name.",

    "sh.title": "Shell",
    "w32.title": "Win32 API",
    "as.title": "Address Space",

    "ph.coming": "In development.",

    "app.title": "Appearance",
    "app.sub": "Instant theme and language switching; preferences are stored in this browser.",
    "app.theme": "Theme",
    "app.theme.note": "Applies immediately; restored on next launch",
    "app.lang": "Language",
    "app.lang.note": "Applies immediately across the sidebar and all pages",

    "set.title": "Runtime",
    "set.sub": "Client / server runtime options. Applied hot inside the desktop client; restart MOSLab in browser mode.",
    "set.port": "Server port",
    "set.port.listening": "listening on {port}",
    "set.console": "Program console",
    "set.console.note": "On = python.exe with console; Off = pythonw.exe silent (the app restarts itself when toggled)",
    "set.browser": "Auto-open browser",
    "set.browser.note": "Server mode only; ignored by the desktop client",
    "set.mirror": "Terminal mirror",
    "set.mirror.note": "Live server log below, monospace and colored exactly like the terminal",
    "set.save": "Save & apply",
    "set.term.head": "Server output · live · last 200 lines replayed",
    "set.info.console": "Console",
    "set.info.attached": "attached",
    "set.info.detached": "not attached",
    "set.info.mode": "Mode",
    "set.info.client": "desktop client",
    "set.info.server": "browser/server",
    "set.info.settingsfile": "Settings file",
    "set.saved.browser": "Saved — restart MOSLab to take effect in browser mode",
    "set.saved.applying": "Saved, applying in client…",
    "set.readfail": "Load failed: {err}",
    "set.savefail": "Save failed: {err}",
    "set.port.bad": "Port must be an integer between 1 and 65535",
    "set.on": "On",
    "set.off": "Off",
    "set.live": "live",

    "加载中…": "Loading…",
    // ---- win32api (playground) ----
    "; Windows x64 调用约定：rcx/rdx/r8/r9 + 栈；$N → slot_N；字符串 → str_K（UTF-16LE）。": "; Windows x64 calling convention: rcx/rdx/r8/r9 + stack; $N → slot_N; strings → str_K (UTF-16LE).",
    "; [!] 条件原子无法表达，按恒假处理": "; [!] condition atom not expressible; treated as always-false",
    "; [!] 该引用/表达式无法在汇编中表达，按 0 处理": "; [!] this reference/expression cannot be expressed in assembly; treated as 0",
    "; 积木侧任何改动会自动重写本文本；编辑本文本会自动尝试还原为积木，": "; any block change rewrites this text automatically; editing this text attempts to map back to blocks,",
    "; 超出规范子集则暂时脱钩（改回可解析状态即自动复联）。": "; temporarily desyncing when outside the canonical subset (re-links once it parses again).",
    "WinAPI 试验台": "WinAPI Playground",
    "break/continue 指向的循环不在当前嵌套内": "break/continue targets a loop not in the current nesting",
    "call 之后缺少 mov [slot_N], rax": "missing mov [slot_N], rax after call",
    "push rbx 之后缺少 .Lk_loop 循环头": "missing .Lk_loop header after push rbx",
    "下一轮": "Next iter",
    "保存": "Save",
    "保存失败": "Save failed",
    "删除": "Delete",
    "动态 · 子进程隔离": "Dynamic · subprocess-isolated",
    "历史会话": "Sessions",
    "参数可写 $N / $N.ret / $N.out.字段 引用第 N 个调用块": "Arguments accept $N / $N.ret / $N.out.field to reference call block N",
    "只能出现在循环块内部": "Only valid inside a loop block",
    "可写 $N / $N.ret / $N.out.字段 引用第 N 个调用块": "use $N / $N.ret / $N.out.field to reference call block N",
    "失败": "Failed",
    "如果": "If",
    "已保存": "Saved",
    "已同步": "In sync",
    "已存": "saved",
    "已脱钩": "Desynced",
    "循环头缺少 je .Lk_end": "loop header is missing je .Lk_end",
    "循环头缺少 test rbx, rbx": "loop header is missing test rbx, rbx",
    "循环次数：整数或表达式，可用 $N 引用（如 $2.ret.value）": "Loop count: integer or expression; $N references allowed (e.g. $2.ret.value)",
    "循环计数缺少 mov rbx, …": "missing loop count mov rbx, …",
    "意外的标签/指令": "unexpected label/instruction",
    "我的编排": "My programs",
    "拖到右侧编排画布；也可在画布内拖动排序、拖回左栏删除": "Drag onto the canvas on the right; drag within the canvas to reorder, or drag back to this list to remove",
    "拦截": "Blocked",
    "控制流": "Control flow",
    "搜索 API / 模块…": "Search APIs / modules…",
    "无法识别的语句（超出积木可还原的规范子集）": "unrecognized statement (outside the block-mappable canonical subset)",
    "无说明": "no description",
    "无默认值": "no default",
    "最近一次执行": "Last run",
    "服务器内存中还没有历史会话。": "No sessions in server memory yet.",
    "未存": "missing",
    "条件块未闭合": "conditional block not closed",
    "条件结构缺失（cmp/test + jcc）": "missing conditional structure (cmp/test + jcc)",
    "条件表达式：比较/逻辑运算（支持 && ||），$N.path 引用，如 $1.ret.value == 1": "Condition: comparison/logic operators (&& || allowed), $N.path references, e.g. $1.ret.value == 1",
    "正在扫描 System32 的 PE 导出表…": "Scanning PE export tables in System32…",
    "比较的操作数无法识别": "comparison operands could not be recognized",
    "汇编": "Assembly",
    "点击编辑参数 · 拖动调整位置 · 拖回左侧列表移除": "Click to edit args · drag to reorder · drag back to the left list to remove",
    "白名单内的 API 在本服务器进程中执行；编排区支持循环/条件/跳出块；参数可写 $N / $N.ret / $N.out.字段 引用第 N 个调用块；「编排」与「汇编」是同一程序的两种形态，自动双向同步（汇编超出规范子集时暂时脱钩）": "Whitelisted APIs run inside this server process; the compose area supports loop/branch/break blocks; arguments accept $N / $N.ret / $N.out.field to reference call block N; “Compose” and “Assembly” are two views of the same program, auto-synced both ways (assembly desyncs temporarily when it exceeds the canonical subset)",
    "白名单调用 · 积木编排（循环 / 条件 / 跳出） · NTSTATUS / GetLastError 渲染 · 编排 ⇄ 汇编 实时同步": "Whitelisted calls · block-style compose (loop / branch / break) · NTSTATUS / GetLastError rendering · compose ⇄ assembly live sync",
    "积木": "Block",
    "编排": "Compose",
    "缺少 .Lk_end 收尾": "missing .Lk_end epilogue",
    "语句不完整（超出积木可还原的规范子集）": "incomplete statement (outside the block-mappable canonical subset)",
    "读取会话…": "Reading sessions…",
    "读取保存的编排…": "Reading saved programs…",
    "读取导出表…": "Reading export table…",
    "调用卡": "Call Card",
    "调用语句缺少 call 指令": "call statement is missing the call instruction",
    "谨慎": "Cautious",
    "跳出循环": "Break loop",
    "载入": "Load",
    "返回值": "Return value",
    "通用": "Generic",
    "重复": "Repeat",
    "（wchar 缓冲区指针）": "(wchar buffer pointer)",
    "（字节缓冲区指针）": "(byte buffer pointer)",
    "（把块拖到这里）": "(drag blocks here)",
    "（无输入参数，出参自动生成）": "(no input parameters; outputs are auto-generated)",
    "（没有可校验的指令）": "(no instructions to assemble)",
    "；名称无法确认只读，请谨慎": "; the name does not confirm read-only; use with care",
    "; MOSLab 编排 ⇄ 汇编（同一程序的两种形态，自动同步）": "; MOSLab compose ⇄ assembly (two views of one program, auto-synced)",
    "+ 否则": "+ else",
    "加入编排": "Add to compose",
    "否则": "else",
    "次": "times",
    "清空": "Clear",
    "立即执行": "Run now",
    "组装校验": "Assemble check",
    "那么": "then",
    "汇编与编排自动同步": "Assembly auto-syncs with compose",
    "汇编与编排已脱钩{detail}": "Assembly desynced from compose{detail}",
    "以积木为准重新生成汇编；汇编改回可解析格式后自动重新同步": "Compose edits regenerate the assembly; re-syncs automatically once the assembly parses again",
    "改回可解析格式后自动重新同步；编排页的修改会以积木为准重新生成汇编": "Re-syncs automatically once the text parses again; compose edits regenerate the assembly",
    "x86-64 · Intel 语法 · 与编排自动同步": "x86-64 · Intel syntax · auto-syncs with compose",
    "x64 调用约定：rcx/rdx/r8/r9 + 栈；字符串 str_K 为 UTF-16LE；超出可还原格式时暂时脱钩，恢复后自动重新同步；仅展示与组装校验": "x64 calling convention: rcx/rdx/r8/r9 + stack; strings str_K in UTF-16LE; temporarily desyncs outside the canonical subset and re-syncs on recovery; display and assemble-check only",
    "原因：{msg}": "Reason: {msg}",
    "尚无执行结果": "No results yet",
    "编排为空": "Compose is empty",
    "尚无保存的编排": "No saved programs",
    "从左侧选择 API": "Pick an API on the left",
    "编排名称": "Compose name",
    "; [!] {kind} 不在任何循环内，已忽略": "; [!] {kind} outside any loop; ignored",
    "; [!] 条件无法表达，按恒假处理（原条件：{cond}）": "; [!] condition not expressible; treated as always-false (was: {cond})",
    "; [块] if {cond}": "; [block] if {cond}",
    "; [块] repeat {times}": "; [block] repeat {times}",
    "asm 同步文本 {state} · id {id}": "asm sync {state} · id {id}",
    "slot 编号应为 {want}，却是 {got}": "slot number should be {want}, got {got}",
    "{api} 不在白名单或动态库中": "{api} not in the whitelist or export library",
    "{module}!{name}：命中高危名称黑名单，后端拒绝执行": "{module}!{name}: matches the blocked-name list; execution refused",
    "{module}!{name}：通用指针签名（最多 4 个参数），在独立子进程执行": "{module}!{name}: generic pointer signature (up to 4 args), runs in an isolated subprocess",
    "{n} DLL · {m} 导出": "{n} DLLs · {m} exports",
    "{n} 个可执行": "{n} callable",
    "{n} 块": "{n} blocks",
    "会话 {id} · 成功 {ok} / 失败 {failed}": "Session {id} · ok {ok} / failed {failed}",
    "加载更多（{a}/{b}）": "Load more ({a}/{b})",
    "历史会话（最近 {n} 次，仅存内存）": "Sessions (last {n}, memory only)",
    "循环尾结构破损：应为 {want}": "broken loop tail: expected {want}",
    "意外的标签 {label}（块未按规范闭合）": "unexpected label {label} (block not closed canonically)",
    "我的编排（{n} 份，SQLite 持久化）": "My programs ({n}, SQLite)",
    "扫描中 {a}/{b}": "Scanning {a}/{b}",
    "无法识别的寄存器：{reg}（超出规范子集）": "unknown register: {reg} (outside the canonical subset)",
    "无法识别的指令：{line}": "unknown instruction: {line}",
    "无法识别的操作数：{op}": "unknown operand: {op}",
    "无法识别的标签：{label}": "unknown label: {label}",
    "无法识别的跳转助记符 {jmp}": "unknown jump mnemonic {jmp}",
    "汇编第 {ln} 行无法还原为积木：{line}": "assembly line {ln} cannot map back to blocks: {line}",
    "第 {i} 个参数（{name}）缺少装载指令": "argument {i} ({name}) is missing its load instruction",
    "第 {i} 个参数（整数地址 / 文本 / null）": "argument {i} (integer address / text / null)",
    "第 {ln} 行：{msg}": "line {ln}: {msg}",
    "组装校验通过：{n} 条指令 / {size} 字节（占位地址组装，仅验证每条都是合法 x86-64）": "assemble check passed: {n} instructions / {size} bytes (placeholder addresses; validates each instruction is legal x86-64)",
    "编排 {time}": "Compose {time}",
    "编排（{n} 个顶层块）": "Compose ({n} top-level blocks)",
    "编辑调用 #{no} {api}": "Edit call #{no} {api}",
    "还有 {n} 个 DLL，输入名称搜索可定位。": "{n} more DLLs; type a name to search.",
    "通用调用 {module}!{name}": "Generic call {module}!{name}",
    "默认 {v}": "default {v}",
    "（第 {ln} 行：{msg}）": " (line {ln}: {msg})",
    "保护": "Protect",
    "区域总数": "Total regions",
    "只读检查器：遍历目标进程的虚拟内存区域与模块映射，支持有界内容预览；不包含任何写入能力。点击可读区域行查看内容预览。": "Read-only inspector: walks the target process virtual memory regions and module mappings with bounded content preview; no write capability whatsoever. Click a readable region row to preview its content.",
    "可打印比 {r}": "printable {r}",
    "可用物理内存": "Available physical",
    "基址": "Base",
    "大小": "Size",
    "字节": "bytes",
    "工作集": "Working set",
    "映射": "Mapping",
    "本进程": "self",
    "每 3 秒自动刷新汇总与区域表": "Refresh summary and region table every 3s",
    "点击左侧可读区域查看内容预览": "Click a readable region row on the left to preview its content",
    "状态": "State",
    "状态 {k}": "State {k}",
    "目标进程": "Target process",
    "类型 {k}": "Type {k}",
    "系统内存负载": "System memory load",
    "自动刷新": "Auto refresh",
    "进程列表加载失败": "Failed to load process list",
    "重新加载当前进程的区域数据": "Reload region data for the current process",
    "刷新": "Refresh",
    "模块": "Modules",
    "类型": "Type",
    "地址空间": "Address Space",
    "已丢弃 {n} 行": "{n} rows discarded",
    "已显示 {a} / {b} 个已跟踪区域": "Showing {a} / {b} tracked regions",
    "按状态": "By state",
    "按类型": "By type",
    "搜索进程名或 PID": "Search by name or PID",
    "无匹配进程": "No matching process",
    "还有 {n} 项，继续输入缩小范围": "{n} more; keep typing to narrow down",
    "未知错误": "Unknown error",
  },
};

let lang = localStorage.getItem("moslab-lang") === "zh" ? "zh" : "en";

export function t(key, params) {
  let s = DICTS[lang][key] ?? DICTS.zh[key] ?? key;
  if (params) {
    for (const [k, v] of Object.entries(params)) s = s.replaceAll(`{${k}}`, String(v));
  }
  return s;
}

export function getLang() {
  return lang;
}

/** 切换语言：更新 UIReference 全局词典 → 刷 [data-i18n-key] → 派发组件级刷新事件。 */
export function setLang(next) {
  if (!DICTS[next] || next === lang) return lang;
  lang = next;
  localStorage.setItem("moslab-lang", lang);
  globalThis.UIReference = { ...(globalThis.UIReference ?? {}), i18n: DICTS[lang] };
  applyDom();
  document.dispatchEvent(new CustomEvent("ui-i18n-change"));
  return lang;
}

/** 刷新 i18n 标记的 DOM：
 * - [data-i18n-key] → textContent（有 Shadow Root 的组件自解析，跳过）
 * - [data-i18n-ph]  → placeholder（输入框）
 * - [data-i18n-title] → title 属性 */
export function applyDom(root = document) {
  root.querySelectorAll("[data-i18n-key]").forEach((el) => {
    if (el.shadowRoot) return;   // ui-button/ui-tabs 等组件按 ui-i18n-change 自刷新
    el.textContent = t(el.dataset.i18nKey);
  });
  root.querySelectorAll("[data-i18n-ph]").forEach((el) => {
    el.setAttribute("placeholder", t(el.dataset.i18nPh));
  });
  root.querySelectorAll("[data-i18n-title]").forEach((el) => {
    el.setAttribute("title", t(el.dataset.i18nTitle));
  });
}

globalThis.UIReference = { ...(globalThis.UIReference ?? {}), i18n: DICTS[lang] };
