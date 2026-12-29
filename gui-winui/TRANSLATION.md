# B/S → GUI 基础设施翻译表

Web 版 UI 基础设施在 GUI（WinUI 3）中的复现映射。新页面从 B/S 翻译到 GUI 时，
按下表逐项对号即可；名词术语以 Web en 词典为准（GUI 侧 I18n 使用同一套键名）。

## 目录约定

| Web | GUI |
|---|---|
| `moslab/web/kit.js` 等散装模块 | `gui-winui/MosLab.Gui/Helpers/` |
| 弹层/服务类（i18n、handoff、inspector） | `gui-winui/MosLab.Gui/Services/` |
| 自绘组件 | `gui-winui/MosLab.Gui/Controls/` |
| 页面 | `gui-winui/MosLab.Gui/Pages/`（`controls:PageTabs` 声明式注册） |

## 模块级映射

| Web 模块 | GUI 对应 | 说明 |
|---|---|---|
| `api.js` | `Services/MosLabApi.cs` | 同一 FastAPI 后端契约；`MoslabError` 现抛类型化异常 |
| `kit.js`（格式化区） | `Helpers/Kit.cs` | fmtInt/fmtMiB/fmtBytes/fmtBytesNA/shortTime/tInspect/hexAddr/hexPad/modBase/mulberry32/ErrText |
| `kit.js` armConfirm | `Controls/ConfirmButton.cs` | Arm 模式（2.5s 确认窗）+ Hold 模式（按住填充） |
| `kit.js` streamRows | `Controls/EventStream.cs` | 封顶 newest-first + renderAll/addBatch/applyFilter/reset 语义，行保留节点不重播动画 |
| `kit.js` accordion 三式 | `Controls/Sections.cs` | lg/sm 互斥 + 合并收纳条；GUI 子功能默认 PageTabs，Sections 供纵叠高区页面 |
| `textfilter.js` | `Helpers/TextFilter.cs` | makeMatcher：可编译则正则（不分大小写），否则子串 |
| `unitconv.js` | `Helpers/UnitConv.cs` | Windows 计算器 Data 类全表 + 换算 |
| `progress.js` createLoadbar | `Controls/LoadBar.cs` | 3px 细进度条 + 百分比 + indeterminate + finish 自淡出自移除 |
| `progress.js` apiGetProgress | `MosLabApi.GetJsonWithProgressAsync` | 分块读流 + IProgress 回调 |
| `spinner.js` | `Controls/Spinner.cs` | ProgressRing 薄包装（awaiting 容器必须有可见加载态） |
| `motion.js`/`motion.css` | `Helpers/Motion.cs` | MotionScale（系统动画关闭时为 0，等价 --motion-scale）、Enter/Exit（进场/换场）、行错峰 |
| `i18n.js` | `Services/I18n.cs` | 点号键 + zh/en 双语词典 + LocaleChanged；键名与 Web 对齐 |
| `icons.js` | `Controls/NavIcon.cs` | nav slot → 字形映射（Web 为 Tabler SVG，GUI 为 Segoe Fluent Icons） |
| `tooltip.js` | 原生 `ToolTipService.SetToolTip` | Web 需自绘是浏览器环境问题；WinUI 3 桌面原生 tooltip 可靠，无需复刻 |
| `procPicker.js` | `Controls/ProcPicker.cs` | Flyout 弹层：搜索 + 三键排序 + lazy 按需拉取 + desc 后台渐进合并 + access denied 排尾 |
| `inspector.js` | `Controls/Inspector.cs` | n/a/s/c/t/d/r/temp/dur/b/x/p 卡；AddressLocator 钩子留给地址空间页（m/f 靠它） |
| `handoff.js` | `Services/Handoff.cs` | Send to 对象交接：TARGETS 注册表 + send/claim + TTL + 跨页跳转事件 |
| `nav.js`/`router.js` | `MainWindow.xaml` NavigationView | 导航树 + Tag 路由；页面按需懒挂载（算力调度纪律） |
| `search.js` | （待办） | GUI 全局搜索，复刻侧边栏详细搜索；词典数据经 `I18n.Dicts` 暴露 |
| `elevate.js` | （待办） | 提权请求仍走后端契约 |
| `vendor ui-*`（22 件） | 见下表 | osu 系组件的 WinUI 对应 |

## vendor ui-* 组件映射

| Web 组件 | GUI 对应 |
|---|---|
| ui-button / ui-checkbox / ui-textbox / ui-dropdown / ui-slider / ui-range-slider / ui-progress / ui-counter / ui-menu / ui-scroll / ui-panel | 原生控件（Button / CheckBox / TextBox / ComboBox / Slider / ProgressBar / NumberBox / MenuFlyout / ScrollViewer / Border 卡） |
| ui-spinner | `Controls/Spinner.cs` |
| ui-tabs | `Controls/PageTabs.cs`（SelectorBar 宿主，声明式注册：`PageTabs.Title/TabTag/Selected` 附加属性） |
| ui-table（vendor） | `Controls/StringTable.cs`（列规格 + Rows 集合 + RowClick；Pill 列） |
| ui-tree | 原生 TreeView |
| ui-breadcrumb | 面包屑由 NavigationView pane 表达，无需独立控件 |
| ui-graph | `Controls/Graph.cs`（bar/line/segmented/stars） |
| ui-hold-button | `Controls/ConfirmButton.cs` Hold 模式 |
| ui-hotkey | 原生 KeyboardAccelerators |
| ui-action-rail / ui-layered-view / ui-reveal-overlay / ui-motion-container / ui-sections | 随页面落位时按需复刻（StackPanel 组合 / Popup / Motion） |
| MOSLab ui-codeview | `Controls/CodeView.cs`（IDA 风反汇编：助记符着色 + Jump 事件 + ListView 虚拟化） |

## 新页面翻译清单（checklist）

1. 页面骨架：`Pages/XxxPage.xaml`，页头只留标题（不放描述句），主体套 `controls:PageTabs`。
2. 文案：全部经 `I18n.T(key)`，键先补进 `Services/I18n.cs` zh/en 两份词典。
3. 表格：StringTable 列规格；事件流：EventStream；进程目标：ProcPicker。
4. 数值可解读字段调用 `Inspector.Show(anchor, "s:...")` 等。
5. 对象交接：可发送行加 `Handoff.Send`，目标页 mount 时 `Handoff.Claim`。
6. 动效：进场 `Motion.Enter`，行列表 `Motion.AttachRowStagger`，禁手写时序。
7. 长任务：LoadBar + `GetJsonWithProgressAsync`；等待容器放 Spinner。
