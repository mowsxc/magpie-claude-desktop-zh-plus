# Rattle watcher PoC（Windows 移植版实测）

使用 **Rattle for Windows x64 v0.1.0-preview.1**（`olekspa/rattle-windows-compiler`，2026-12-30 发布）在本机 Windows 上实际编译并运行。

- 工具包：`_tmp/rattle-win/Rattle-Windows-x64-v0.1.0-preview.1.zip`（SHA256 `88e0e10a68ed05d95655baf5d0835b70a345d5e27f168d49a8d77be9abff5c4b`，与官方发布页一致）
- 编译（输出文件名不能已存在）：
  ```
  windows-x64\build.cmd experiments\rattle-watcher\src\main.rt     watchcore.exe
  windows-x64\build.cmd experiments\rattle-watcher\src\watch_win.rt watch_win.exe
  ```
- Windows 目标强制 `--unproved`，无形式证明覆盖。

## 文件

| 文件 | 说明 |
|---|---|
| `src/main.rt` | 看守决策核心（fresh/seen/appliedAt/failedAt/unknownAt/冷却/提权交接） |
| `src/watch_win.rt` | 可运行的 Windows 看守原型：1 秒轮询、`FindWindowExW` 找可见 Claude 主窗、`GetWindowThreadProcessId` + `OpenProcess` + `QueryFullProcessImageNameW` + `GetProcessTimes` 验证进程与启动时刻、通过 `CreateProcessW` 启动 C# `RuntimeConsoleBridge.exe` 子进程（stdout 重定向到文件）完成注入 |

## 实测结果

- `watchcore.exe`：输出 `decision: Inject(198414)` / `after applied: Skip`。
- `watch_win.rt` 端到端（真实 Claude 20.10192.1.0 窗口）：
  - `LoadingLanguage` → 第 1 次 `ForegroundActivationDenied` → 第 2 次 `ConsoleValueNotVerified` → 第 3 次 `Applied`（`#32770` 文件框选中，`pickerIdentityBits=127`）。
- 资源（空闲轮询 10 秒）：工作集 **5.9 MB**，私有提交约 **293 MB**（256 MiB 地址空间表预留），CPU 增量低于 15.6ms 计时粒度，约 **<0.1% 单核**；对比 C# 看守 23.9 MB / 1.64%。

## 限制（原型，不是生产 watcher）

- 只按标题/类 `FindWindowExW("Chrome_WidgetWin_1", "Claude")` 找可见主窗，未支持 setup 窗口、多窗口、`EnumWindows` 分类。
- 未实现 C# 看守的命名 Mutex、HostProcessId 启动时刻绑定、`-StateFile`、ElevationRequired 提权重启、`seen/appliedAt/failedAt/unknownAt` 完整状态与 `InjectionSuspended` 之外的细节。
- 子进程通过 `LoadLibraryExW`/`GetProcAddress` 动态调用 `user32.dll`/`kernel32.dll`（Rattle 官方封闭导入表外），`CreateProcessW` 重定向 stdout 到文件。
- `std::process::Command` 在 Windows 预览版报 `starting a process is not supported yet`，所以自行调用 `CreateProcessW`。

## 旧记录（2026-12-22/23）

旧项目 `D:\dev\rattle`（现 `D:\old_to_delete\dev\rattle`）下载过 `qubitpage/rattle-windows` 的 kit 和 `winkit/rattle-for-windows`（`rattle.exe`），并编出 `PrismTail_Rattle.exe`；2026-12-23 02:02 清理命令把 `kit winfork winkit wslsrc` 删除，只剩 `RATTLE_DEEP_DIVE.md` 与日志（旧会话记录：`E:\旧盘文件待整理\Backup-2026-12-23\user-home-full\.claude\projects\D--dev-rattle\23b43d6f-74ac-446d-bf36-5b4464f4910f.jsonl`）。
