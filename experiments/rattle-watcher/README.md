# Rattle watcher PoC（实验性，未编译）

本目录按官方 `rattle/docs/GUIDE.md` 与 `skills/rattle/SKILL.md` 的 Rust 方言规范，写了看守决策核心的 Rattle 版本：
`src/main.rt` 只负责候选窗口判定与状态表（seen / appliedAt / failedAt / unknownAt），不含 Win32。

## 为什么没有接入插件

- Rattle 目前只支持 **x86-64 Linux**（README：`Rattle only supports x86-64 Linux`），本机是 Windows 11；本机也无 WSL/Docker/Bazel。
- 官方指南明确：标准库**不能启动进程**；FFI 契约只作为公理且没有覆盖可执行文件的定理；没有 Windows 目标。
- 插件看守需要 Win32（进程枚举、EnumWindows、UIAutomation、SendInput/PostMessage、TokenElevation、命名 Mutex、UAC），这些无法由 Rattle 直接提供。
- 编译器无预编译发行版，需要 Linux + Bazelisk + 4–6 小时自举（32GB 内存）。

## 在 Linux 上如何尝试编译

```sh
# 在 x86-64 Linux（12 核、32GB 内存）按仓库 rattle/README.md 自举出 rattle 编译器后：
git clone https://github.com/anthropics/rattle
# 按官方 tests/outside 方式把本目录作为 Bazel module 接入 @rattle
bazel run //experiments/rattle-watcher:rattle-watcher
```
