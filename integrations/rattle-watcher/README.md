# 生产 Rattle 看守

`rattle-watcher.exe` 由 `experiments/rattle-watcher/src/watch_win.rt` 使用 `experiments/rattle-watcher/build.ps1`（`--table-space 1048576`）编译。

- 来源提交：见本目录文件首次加入的 git 提交
- 用法：`startWatcher` 用本 exe 作为看守，`-Adapter` 指向按需编译的 `integrations/windows-runtime/RuntimeConsoleBridge.cs` 桥接程序；注入与分类仍由桥接程序完成。
- 提权路径：`scripts/launch-elevated.ps1` 直接以管理员权限启动本 exe，并把 `-StateFile` 加在参数尾部。
- 重新编译后需覆盖本文件并提交；源码与实测记录在 `experiments/rattle-watcher/`。
