# Rattle watcher PoC

已用 **Rattle for Windows x64 v0.1.0-preview.1**（`olekspa/rattle-windows-compiler` 2026-12-30 发布，60 MB 便携包）在 Windows 上实际编译并运行。

- 工具包：`_tmp/rattle-win/Rattle-Windows-x64-v0.1.0-preview.1.zip`（SHA256 `88e0e10a68ed05d95655baf5d0835b70a345d5e27f168d49a8d77be9abff5c4b`，与官方发布页一致）
- 编译：`windows-x64\build.cmd experiments\rattle-watcher\src\main.rt watchcore.exe`（Windows 目标强制 `--unproved`，无形式证明）
- 运行 `watchcore.exe` 输出：
  ```
  decision: Inject(198414)
  after applied: Skip
  ```
- 该程序是看守决策核心（fresh/seen/appliedAt/failedAt/unknownAt/冷却/提权交接）。

## 旧记录

2026-12-22 旧项目 `D:\dev\rattle`（现 `D:\old_to_delete\dev\rattle`）曾下载 `qubitpage/rattle-windows` 的 kit 和原生 `winkit/rattle-for-windows`（`rattle.exe`），并用它编译过 `PrismTail_Rattle.exe`；2026-12-23 02:02 清理命令把 `kit winfork winkit wslsrc` 删除，只剩 `RATTLE_DEEP_DIVE.md` 与日志（旧会话记录保存在 `E:\旧盘文件待整理\Backup-2026-12-23\user-home-full\.claude\projects\D--dev-rattle\`）。

## 接入完整看守仍要做的

- 用 `unsafe extern "win64"` 声明 `LoadLibraryExW`/`GetProcAddress` 动态调用 `user32.dll`（EnumWindows、GetWindowThreadProcessId、IsWindowVisible、GetClassNameW 等）和 `kernel32.dll`（OpenProcess、QueryFullProcessImageNameW、GetProcessTimes、OpenProcessToken、GetTokenInformation 等）。
- 子进程注入用 `std::process::Command` 启动 C# `RuntimeConsoleBridge.exe` 子进程并读 stdout。
- 命名 Mutex、StopFile、HostProcessId 存活检查、ElevationRequired 提权与 UAC 重启。
