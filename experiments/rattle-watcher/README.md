# Rattle watcher（Windows 移植版，全功能等价实现）

使用 **Rattle for Windows x64 v0.1.0-preview.1**（`olekspa/rattle-windows-compiler`，2026-12-30 发布）在本机 Windows 上实际编译并运行。

- 工具包：`_tmp/rattle-win/Rattle-Windows-x64-v0.1.0-preview.1.zip`（SHA256 `88e0e10a68ed05d95655baf5d0835b70a345d5e27f168d49a8d77be9abff5c4b`，与官方发布页一致）
- 编译（输出文件名不能已存在；路径不能含逗号）：
  ```
  windows-x64\build.cmd experiments\rattle-watcher\src\main.rt     watchcore.exe
  powershell -NoProfile -ExecutionPolicy Bypass -File experiments\rattle-watcher\build.ps1 `
    -Kit windows-x64 -Output watch_win.exe
  ```
  `build.ps1` 直接调用 `rattle.exe build --table-space 1048576`（默认 1 MiB，实测可用；256 KiB 也可用但余量更小）；kit 自带 `build.cmd` 不传该参数，会用默认 256 MiB 表空间。
- Windows 目标强制 `--unproved`，无形式证明覆盖。

## 文件

| 文件 | 说明 |
|---|---|
| `src/main.rt` | 决策核心实验（同步规则，未接 Win32） |
| `src/watch_win.rt` | 全功能 Windows 看守，与 C# `Watcher` 等价；通过 `-Adapter` 指定已编译的 `RuntimeConsoleBridge.exe` |

## 与 C# Watcher 的等价范围

CLI 沿用 C#：`-Watch -Manifest -BuildDirectory [-HostProcessId] [-StopFile] [-StateFile] [-SkipClaudeStartedThrough] [-PollMs] [-ActivateClaude]`；仅多一个必需的 `-Adapter <bridge.exe>`（Rattle 看守自身不是 bridge，不能像 C# 那样自调用）。已实现：

1. 清单校验：version 1/2、`payload`/`catalog` 文件存在与纯 Rattle SHA-256 校验（`CreateFileW`/`ReadFile` 16 KiB 分块流式计算，不整文件读入）、`CLAUDE_ZH_APPLIED_<32hex>` 格式。
2. 命名 Mutex：`Local\Claude3pZhRuntime-<SHA256(SID|exe小写) 大写十六进制>`，与 C# 同 SID 计算（TOKEN_USER → ConvertSidToStringSidW）；最多等待 6 秒并检查宿主存活，抢占失败写同一 stderr 文案并退出 1。
3. 宿主进程启动时刻绑定、停止文件、`-PollMs` 50..60000（默认 1000）。
4. 候选扫描：可见 `Chrome_WidgetWin_1`、排除 DevTools 标题、`QueryFullProcessImageNameW` 匹配 `sourceExecutable`、`GetProcessTimes` 转 .NET ticks、主窗口取首个无 owner 窗口，必须唯一候选。
5. `fresh`（skip+10,000,000 ticks）、baseline/`seen`、`appliedAt` 60 秒、`failedAt` 3 次、`unknownAt` 3 秒、`timedOut`。
6. 调用 bridge `--classify-window <exe> <pid> <ticks> <window> <main>`（2 秒超时/退出码校验），`MaySchedule` 含 DevTools `app://localhost` 路由与 setup/main 判定。
7. 注入子进程：位置参数 + `--watch-target`/`--watch-window`/`--activate-claude`，stdout/stderr 文件重定向，90 秒超时、250ms 取消检查（停止文件/宿主变化/目标退出）、`TerminateProcess`；stderr `CLAUDE_ZH_SUBMITTING` 检测；解析最后一行 JSON 与 `applicationPid`/`applicationStartTicks`。
8. 失败状态表、`WaitingForClaude` 重试、`InjectionSuspended`、合成状态（`AdapterTimeout`/`OwnerChanged`/`ApplicationExited`）、`AdapterError` 的 `EmptyAdapterOutput`/`InvalidAdapterOutput`。
9. 目标提权且自身未提权时输出 `ElevationRequired` 并退出；`-StateFile` 逐行追加；`result.json` 字段与 ISO 时间；错误信息与退出码。

## 实测结果

- `watchcore.exe`：`decision: Inject(198414)` / `after applied: Skip`。
- SHA-256：`abc`、空串向量与标准一致。
- 真实 Claude 20.10192.1.0（2026-12-30）：Rattle 看守完整启动、关闭并重开 Claude 后独立完成注入：
  - `LoadingLanguage` → `Applied`（`devToolsOpenMethod=Shortcut`, `scriptSubmitted=true`, `pickerIdentityBits=127`, `pickerWindowClass=#32770`, `catalogDialogState=SelectedNative`, `applicationPid=377528`, `applicationStartTicks=639342188614259405`）。
- 状态机（fake adapter，不触碰 UI）：
  - `FocusChanged` 连续 3 次：`WaitingForClaude` attempt 1/2/3 → `InjectionSuspended`（`reason=repeated failures`）。
  - 空输出：`AdapterError`（`EmptyAdapterOutput`），写入 `seen` 不重试。
  - 失败但 `scriptSubmitted=true`：直接记录状态、不进入重试。
  - `-SkipClaudeStartedThrough` 覆盖当前会话：baseline 模式 0 次分类/注入，`result.json` state=null。
- Mutex：与生产 C# 看守同名；宿主存活时约 6 秒后退出 1，文案与 C# 一致。
- 退出码：缺少清单/非法清单/宿主不存在/互斥占用均为 1。
- 资源（空闲轮询 1 秒，15~20 秒采样，无增长；CPU 增量均低于 15.6ms 计时粒度，即 <0.08% 单核）：
  - 初版 `build.cmd`（256 MiB 表空间 + 整文件读取哈希）：工作集 24.4 MB，私有提交 329.2 MB。
  - 仅 `--table-space 4194304`（4 MiB，整文件哈希）：24.3 MB / 74.7 MB。
  - + 流式 SHA-256，`--table-space 4194304`：7.2 MB / 45.2 MB。
  - + 流式 SHA-256，`--table-space 1048576`（当前 `build.ps1` 默认）：**7.2 MB / 42.2 MB**。
  - + 流式 SHA-256，`--table-space 262144`（256 KiB）：7.2 MB / 41.4 MB。
  - C# 对照（同机同时段）：工作集 25→26.2 MB，私有提交 17.8→18.9 MB，CPU +0.547 秒（约 2.7% 单核）。
  - **生产实测（插件 94fe587 已切换 Rattle 看守，`rattle-watcher.exe` PID 384388，稳定运行后）**：工作集 7.4 MB，私有提交 18.1 MB，1 线程，20.3 秒 CPU +0.015625 秒（约 0.08% 单核）；启动早期曾为 7.2 MB / 42.2 MB，运行后运行时回收线程与堆页，稳定在 18.1 MB。同一进程在 Claude 关闭重开后独立完成注入（09:40:16 `LoadingLanguage` → 09:40:21 `Applied`），插件状态 `watch/Applied`。
  - 原因：① Rattle 默认在 `.data` 预留 256 MiB 泛型运行表空间，加载即计入私有提交；② 原实现 `std::fs::read` 整读 4.8 MB `catalog.json` 再复制一份做 SHA-256，触发运行时多块 8 MB 堆。两项处理后私有提交从 329.2 MB 降到 42.2 MB（−87.2%），工作集从 24.4 MB 降到 7.2 MB（−70.5%）。
  - 剩余下限：加载 `user32.dll` 的 Rattle 进程空程序约 41 MB 私有提交（运行时每线程 8 MB 堆块决定）；当前看守已接近该下限。C# 私有提交更低（18.9 MB），但工作集和 CPU 高于本版 Rattle：Rattle 7.2 MB 工作集 vs C# 26.2 MB，CPU <0.08% vs 2.7% 单核。
- 测试后已恢复生产 C# 看守，Claude 由生产看守重新注入并显示已汉化（`autoApply=true`, `Applied`）。

## 已知差异 / 边界

- 多一个 `-Adapter` 参数（见上）。
- 分类/注入输出用固定临时文件（`buildDir\classify-out.txt`、`adapter-out.txt`），不是匿名管道；状态语义一致，但同一 buildDir 只能有一个看守（与 C# 的 Mutex 约束相同）。
- 标题转字符串只保留 ASCII，仅用于 DevTools 标题/URL 判定。
- 子进程创建失败时按合成取消状态处理（C# 为未捕获异常退出）。
- 通过 `LoadLibraryExW`/`GetProcAddress` 动态调用 `user32.dll`/`kernel32.dll`/`advapi32.dll` 中 Rattle 标准库未暴露的函数；`std::process::Command` 在 Windows 预览版报 `starting a process is not supported yet`。

## 旧记录（2026-12-22/23）

旧项目 `D:\dev\rattle`（现 `D:\old_to_delete\dev\rattle`）下载过 `qubitpage/rattle-windows` 的 kit 和 `winkit/rattle-for-windows`（`rattle.exe`），并编出 `PrismTail_Rattle.exe`；2026-12-23 02:02 清理命令把 `kit winfork winkit wslsrc` 删除，只剩 `RATTLE_DEEP_DIVE.md` 与日志（旧会话记录：`E:\旧盘文件待整理\Backup-2026-12-23\user-home-full\.claude\projects\D--dev-rattle\23b43d6f-74ac-446d-bf36-5b4464f4910f.jsonl`）。
