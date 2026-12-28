# gui-winui — WinUI 3 客户端（Prana-2 属区）

C# WinUI 3 桌面客户端，消费现有 FastAPI 后端（HTTP 契约只读）。

## 启动（推荐）

双击 `MOSLab GUI.cmd`，或

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\start-gui.ps1
```

脚本行为：9108 端口后端健康则复用，未监听则用仓库 venv 拉起（隐藏窗口），
就绪后设置 `DOTNET_ROOT` 指向本地 SDK 运行时并打开客户端窗口。
关闭客户端窗口不会停后端；要停后端用任务管理器结束 python（命令行含
`--port 9108`）或 `TaskStop` 对应后台任务。

## 构建

```powershell
P:\Dev\MOSLab\gui-winui\.dotnet\dotnet.exe build gui-winui\MosLab.Gui\MosLab.Gui.csproj -c Debug -p:Platform=x64
```

本地 SDK 与运行时都在 `gui-winui/.dotnet/`（8.0.428），不需要系统安装 .NET 8。
工具链坑见 `.codebuddy/memory/gui-winui-toolchain.md`（XamlCompiler 吞错误、
x:DataType 不能指向嵌套类、DOTNET_ROOT 等）。

## 目录

- `MosLab.Gui/` — C# 工程（页面在 `Pages/`，行模型在 `Models/`，API 客户端在 `Services/`）
- `tools/CaptureHost.cs` — XamlCompiler 错误提取探针（编译器把错误吞进缓冲日志时用）
- `.dotnet/`、`bin/`、`obj/` — 不入库（见 `.gitignore`）
