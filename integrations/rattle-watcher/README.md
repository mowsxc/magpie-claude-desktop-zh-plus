# 生产 Rattle 看守

`rattle-watcher.exe` 由 `experiments/rattle-watcher/src/watch_win.rt` 使用 `experiments/rattle-watcher/build.ps1`（`--table-space 1048576`）编译。

- 来源提交：见本目录文件首次加入的 git 提交
- 用法：`startWatcher` 用本 exe 作为看守，`-Adapter` 指向按需编译的 `integrations/windows-runtime/RuntimeConsoleBridge.cs` 桥接程序；注入与分类仍由桥接程序完成。
- 提权路径：`scripts/launch-elevated.ps1` 直接以管理员权限启动本 exe，并把 `-StateFile` 加在参数尾部。
- 重新编译后需覆盖本文件并提交；源码与实测记录在 `experiments/rattle-watcher/`。

生产实测（2026-12-30，Magpie 插件更新到 94fe587 后）：`rattle-watcher.exe` 由插件宿主启动，`-Adapter` 指向按需编译的 `bridge-*.exe`；Claude 关闭重开后独立完成 `LoadingLanguage → Applied`。稳定运行占用：工作集 7.4 MB、私有提交 18.1 MB、1 线程、20.3 秒 CPU +0.0156 秒（约 0.08% 单核）；替换前 C# 看守为工作集 26.2 MB、私有提交 18.9 MB、CPU 约 2.7% 单核。
