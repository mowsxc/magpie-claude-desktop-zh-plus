# 项目笔记

## 2026-12-21 功能增强与智能化

### P0：桥接程序在 .NET Framework 4 下编译失败（上一轮 0.5.2 引入）
- 现象：注入看守每 60 秒报 `Runtime console adapter compilation failed.`，注入完全失效。
- 根因：`integrations/windows-runtime/RuntimeConsoleBridge.cs` 的"文件选择框去重"用了 C# 元组语法
  `HashSet<(IntPtr handle,long started)>`，而编译用的是 `%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe`
  （C# 5，不支持元组，C# 7 才引入）。上一轮只做了 Node 测试，没有真正编译桥接程序，漏掉了。
- 修复：改成 .NET 4 兼容的 `struct DialogKey` + `KeyOf(IntPtr)`，统一所有调用点
  （`SelectCatalog` 签名、`prior.Contains`、`prior.handle`、自测构造）。
- 防护：新增 `test/bridge-compile.mjs`，用真实 csc.exe 编译并跑 `--self-test`，同时断言两份桥接源码字节一致。
- 教训：**改了 C# 桥接必须真实编译**，Node 测试覆盖不到它。

### 看守进程竞争与重复注入
- 根因 1：`test-runtime-autoload.ps1` 抢锁循环条件是 `$ParentProcessId`，但 `startWatcher` 只传 `HostProcessId`，
  导致 host-bound 看守第一次拿不到锁直接抛 "already owns"，不等待。
  修复：条件改为 `($ParentProcessId -or $HostProcessId)`。
- 根因 2：`$seen.IntersectWith($present)` 在窗口句柄短暂消失时清除记录，导致同一窗口 20 秒后重复注入。
  修复：新增 `$appliedAt` 时间戳表，`Applied` 后 60 秒内抑制同窗口重复注入，并定期清理过期项。
- 附带：host-bound 看守 deadline 是 `MaxValue`，原来仍打印 "for N seconds"，改为 "while plugin host and options are current"。

### 智能化增强
- 后端 `snapshot()` 新增 `suggestion`（level/text/action），按优先级给出建议动作：注入失败→副本 stale→守护异常→未启用。
- 诊断文案按 `autoApply` 分支，关闭时不再误说"启动后会自动汉化"。
- UI：`activeMode` 高亮当前模式卡片；已注入且守护运行时禁用"立即注入"；副本 stale 强制 warn；
  诊断建议渲染成可点按钮；suggestion 可点直达对应操作；诊断页超过 30 秒自动刷新。
- action→按钮映射放前端 `ACTION_TARGET`/`FIX_TARGET`（语义动作 repair ↔ 按钮 id diag-repair）。
- 测试：`test/watchdog.mjs`、`test/ui-contract.mjs`、`test/bridge-compile.mjs`、`test/ui-render.mjs`（最小 DOM stub 真实执行 app.js，验证按钮禁用/高亮/suggestion/stale）。全量 50/50 通过。
- 浏览器实测受限于后台分类器超时（mcp__Claude_Browser__preview_start 不可用），改用 DOM stub 实测替代；后端 suggestion 已用真实 API 调用验证返回正确。

## 2026-12-21 更新后识别已汉化状态

### 现象
- 插件更新（如升到 0.5.3）后弹出控制台，即使 Claude 没重启、页面已是中文，UI 仍显示"等待注入"并反复注入。

### 根因
- 注入状态 `last` 只存在宿主进程内存。插件更新后新宿主进程 `last=null`，看守重新注入；
  但 Claude 页面里 `globalThis.claudeChineseRuntime` 仍是中文态（`alreadyActive`），造成反复触发。
- `skipTicks` 存在 watch-state.json，但旧版本没有记录"哪个会话已注入"。

### 修复（0.5.4）
- 新增 `apply-state.json` 持久化 `{state, locale, sessions, at}`，sessions 是 Claude 主进程的 started 时间集合（会话标识）。
- 注入成功（`apply()` 或 watcher `onState Applied`）时写入当前会话集合。
- 启动时若 `last.state==='Applied'` 且当前 Claude 会话全部包含在已记录 sessions 中，视为"同会话已汉化"：
  恢复 last=Applied（UI 显示已汉化/立即注入禁用），并把 skipTicks 设为当前会话最大值，跳过重复注入。
- Claude 重启（started 变化）→ 会话不匹配 → 正常重新注入。
- Claude 未运行（无会话）→ 不恢复持久化 Applied，避免误报。
- 过渡：从旧版本升级首次运行没有 apply-state.json，会安全注入一次（payload RECEIPT 对 alreadyActive 也输出 Applied）后写入，之后更新不再重复。
- 测试：`test/persist-state.mjs`（4 项）。全量 54/54 通过。

## 2026-12-21 Magpie 重启后重复弹文件框 / DevTools 残留

### 现象
- Magpie 重启后检测到 Claude 运行，但对已是中文的窗口又走 `LoadingLanguage → CatalogDialogNotAvailable → Applied`，
  反复弹 catalog 文件框；注入成功后 DevTools 控制台窗口仍残留不关。

### 根因
1. apply-state.json 只在插件进程收到 watcher stdout 回调时才写。Magpie 重启瞬间回调丢失，新实例 boot 时 apply-state 不存在，
   restored 不生效 → 对已中文窗口重新注入。
2. 桥接关闭 DevTools 的条件含 `Pid(GetForegroundWindow())==pid`；文件框关闭后前台可能已切走，条件不满足 → DevTools 残留。

### 修复（0.5.5）
- 看守脚本注入成功后，自己把 `{state, pid, startedTicks, at}` 写到 `runtime/<run>/applied.session.json`，
  不依赖插件进程存活或 stdout 回调。
- 插件 boot 扫描所有 runtime 目录的 applied.session.json，若其中有 Applied 记录的 startedTicks 覆盖当前 Claude 会话，
  视为已汉化：恢复 last=Applied、把 skipTicks 设为当前会话，跳过重复注入。
- 桥接 Applied 后无条件关闭本次拥有的 DevTools（ownsTools + 标题/PID 校验），不再要求前台仍是 Claude，避免误伤用户自有窗口。
- 测试：`test/persist-state.mjs` 新增"仅有看守标记时识别"；`test/watchdog.mjs` 新增会话标记断言；
  `test/bridge-compile.mjs` 新增 DevTools 关闭条件断言。全量 57/57 通过，桥接真实编译+自测通过。

## 2026-12-21 更新后仍弹文件框：ticks 精度差根因

### 现象
- 升到 0.5.5 后，日志已有 `watch-restored`（skipTicks 正确设为当前会话值），但看守仍执行 LoadingLanguage → CatalogDialogNotAvailable 弹文件框。

### 根因（确凿）
- `.NET Get-Process.StartTime.Ticks` 与 JS `isoToTicks(CIM CreationDate)` 对同一 Claude 会话相差 7 个 tick：
  .NET = ...267，JS = ...260（CIM ISO 被截断到 .2730260，而 Get-Process 是 .2730267）。
- 脚本 fresh 判断是 `$ticks -gt $SkipClaudeStartedThrough`，267 > 260 → 判为新会话 → 重新注入已中文窗口。
- 端到端实测：真实 ticks=...267、skipTicks=...260，加 1 秒容差后 FRESH=False。

### 修复（0.5.6）
- 脚本 fresh 判断改为 `$ticks -gt ($SkipClaudeStartedThrough + 10000000)`（1 秒容差）。
- 插件端 tickCoverage 也加 1 秒容差（applied.session.json 与 apply-state 的 ticks 比对）。
- 测试：persist-state 用 tick+7 模拟精度差；watchdog 断言容差存在。全量 58/58 通过。

## 2026-12-21 "更新了却没生效"排查结论（重要）

- 现象：推送 0.5.6 后用户仍看到旧行为（无容差、重复弹文件框）。
- 真相：本地 Magpie 插件安装目录 `~/.config/magpie/plugins/node_modules/magpie-claude-desktop-zh-plus`
  仍是 **0.5.5**，`scripts/test-runtime-autoload.ps1` 无容差补丁；且该目录的 `plugins/bun.lock`
  把依赖锁定在提交 `c8febf7`（=0.5.5），sha512 也是旧的。
- 远端 GitHub HEAD 已是 `dcfeedb`（0.5.6），脚本含 `+ 10000000` 容差，版本与译文包绑定均为 0.5.6。
- 结论：**代码修复有效，但本地 Magpie 从未装到 0.5.6**。必须在 Magpie 里真正更新/重装插件、
  刷新 bun.lock 到最新提交后，重启看守才会生效。不要再根据旧实例的日志误判代码无效。
- 排查口诀：先比对 `已安装目录/package.json` 与 `bun.lock 锁定 commit` 和远端 HEAD，三者一致才谈行为验证。

## 2026-12-21 Magpie 插件机制实证（CLI + 二进制）

用 Magpie 自带 CLI 与二进制字符串实证，纠正此前对更新的误解：
- `C:\Users\mo` 与 `C:\Users\mo` 是同一目录（bash 显示 mo，Windows API 显示真实名），此前诊断读的文件是对的。
- 插件源码没有硬编码用户路径；排查命令里的绝对路径只是临时手段。
- `magpie plugin autoupdate <name>` 查得本插件自动更新=on（"within the hour"）。
- Magpie 二进制（Go/Wails 单文件 exe，内嵌 bun）关键机制：第三方 GitHub 插件靠 `magpie plugin update` 拉新版；
  `bun.lock` 锁提交+sha512，更新时刷新。`default: the magpie community's do, anyone else's wait for you`。
- 实测 `cd <Magpie安装目录> && ./magpie.exe plugin update` 成功：插件从 0.5.5 装到 0.5.6，
  bun.lock 刷新到 `eb2830f`，安装目录脚本含容差补丁、译文包版本 0.5.6。
- 结论：此前"无法更新/仍不识别"与本插件代码无关，是未真正触发 update 导致本地一直停留在 0.5.5；
  官方 update 命令正常。更新后观察 20 秒无 LoadingLanguage/CatalogDialogNotAvailable，状态 persisted/Applied，
  已汉化会话不再重复注入。 Magpie 更新机制健康。

## 2026-12-21 译文补充（Auto memory / 开发者菜单）

### 现象
- 用户点名："Claude saves and uses notes on this computer, including in the terminal." 未翻译；开发者选项翻译不全。

### 根因
- 这两类文案是 bundle 内嵌的 `secret:` 类动态 key（约 2795 条），官方 en-US.json 和自带中文包都不含它们的中文，
  所以随包译文覆盖不到、回退显示英文。不是导入遗漏。

### 修复（0.5.7）
- 新增 `scripts/supplement-translations.mjs`：从官方 asar 的 en-US.json + 所有 `.vite/build/*.js` 提取 key→英文，
  用"英文原文→中文"映射反查真实 key，合并进 base 包并重算 hash/文件名/meta。
- 关键坑：bundle 内嵌 40+ 语言，同一 secret key 在多语言 chunk 重复出现，按 key 收集会互相覆盖；
  解法是把每个值都登记为"值→key"（同 key 多值），按任一语言原文都能反查。
- 另一坑：跨文件累加字符串做正则会吞掉后续内容，必须逐文件独立匹配。
- 首轮补 20 条（用户点名两句 + 开发者菜单全组 + Auto memory 核心文案），base 64602→64614 key。
- 测试：随包译文完整性（中文存在、hash/版本一致）。全量 59/59 通过。

## 2026-12-21 开发者菜单深层项中文化（副本模式）

### 现象
- 用户贴出五项 DevTools 菜单仍是英文：Enable Main Process Debugger / Record Performance Trace /
  Record Rendering Trace (rolling) / Write Main Process Heap Snapshot / Record Memory Trace (auto-stop)。

### 根因
- 这些是 Electron **主进程**硬编码 label（`label:\`...\`` / `x8c()` 返回 `{label:"..."}`），
  不经过 i18n catalog，译文包（payload 只拦渲染进程 fetch）覆盖不到。上一轮补译没包含它们。

### 修复（0.5.8）
- 确认这些 label 在 `app.asar` 的 `.vite/build/index.chunk-e1eazldm.js`，每项恰好出现 1 次。
- exe 完整性表只锁 `ion-dist.asar`，不锁 `app.asar` → 改副本的 app.asar 无需改 exe 哈希。
- `packAsar` 新增通用精确替换 `patches`（`{path,from,to}`，每 from 必须恰好 1 次命中）。
- 新增 `patchMainAppMenu(app)`：副本构建时对 app.asar 菜单 chunk 做 5 项 label 中文化（幂等：已有中文则跳过）。
- 实测：对现有副本就地 patch，五项全中文、英文消失、asar 可解析、副本一致性正常、exe 哈希匹配。
- 注意：这只对**副本模式**生效（官方注入模式碰不到主进程）。
- 测试：通用替换（命中 0/多次报错）、五项 label 表覆盖。全量 61/61 通过。

## 2026-12-21 P0：0.5.8 的副本补丁导致启动 FATAL

### 现象（用户质疑"你自己验证了吗"后实测发现）
- 0.5.8 patch 了 app.asar 的菜单 label，但没同步 exe 完整性表里 app.asar 的哈希。
- 前台启动副本报 `FATAL: Integrity check failed for asar archive entry '<header>' (c408563d... vs fb3ae591...)`，副本根本打不开。
- 0.5.8 当时只验证"字符串替换 + ion-dist 一致性"，漏了 app.asar 自身的完整性校验——验证盲区。

### 修复（0.5.9）
- exe 完整性表里**两条** asar 都有：app.asar 和 ion-dist.asar，哈希都是各自 header 的 SHA256。
- `patchExe` 参数化为通用 `patchExeHash(exe, anchor, hash, label)`；新增 `APP_ASAR_ANCHOR`。
- `patchMainAppMenu` 改完 app.asar 后，用 `headerHash(asar)` 同步 exe 里 app.asar 条目。
- 实测：恢复官方 app.asar → 副本可启动；重新 patch + 同步哈希 → 再次启动无 FATAL。
- 测试：patchExeHash 只改 app.asar 条目、不影响 ion-dist。全量 62/62 通过。

### 教训
- 改任何 asar 后，必须 neutron 检查 exe 完整性表里**所有**对应条目并同步。
- "字符串替换成功"不等于"应用能启动"——必须实测启动。
- 用户说"你自己验证了吗"时，要真的打开应用看，而不是只看文件字节。

## 2026-12-21 诊断误报修复（副本模式）

### 现象（用户让看诊断记录）
副本模式正在运行，诊断却报：Claude 没在运行 / 已暂存更新 19.39161.4 vs 当前 19.39161.4.0 / 最近注入 Unknown(bad) / 建议"上次注入失败"。

### 根因与修复（0.5.10）
- running：`listClaudeMains(pkg/exe)` 只查官方路径，副本进程不算。改为结合 `copyState.copy.running`、
  runningClaudePaths 的官方路径判断；副本在跑显示"中文副本运行中"。
- 版本：`normalizeVersion` 原样比较，19.39161.4 与 .4.0 不等。提取为导出纯函数，统一取 3 段数字比较。
- 注入检查：副本模式启动即中文，不依赖注入守护。diagnose 里 guard/last/runtime 在 copyRunning 时标 off「副本模式无需注入」；
  suggestionFor 在 activeMode==='copy' 时不报注入失败/守护异常。
- 测试：normalizeVersion 等价性。全量 63/63 通过。

## 2026-12-21 frame 层公告中文化（副本模式）

### 现象
- 用户截图 Claude 顶部黄色公告英文："Claude may stop connecting to some older servers as early as January 5, 2027..."

### 根因
- 公告 key `leowGJI2n/` 在我们中文包里已有译文，但公告属于 **frame 层**（独立 WebView/iframe），
  主页面注入（meta i18n-catalogs + 拦 /i18n/ 请求）够不到。
- frame 有独立机制：`i18n/frame-shell/<locale>.json` 目录 + `frame-shell.html` 的
  `data-shipped`/`data-catalogs`（哈希=文件 SHA256 前 8 位）。data-shipped 无 zh-Hans，所以 frame 回退英文。

### 实现（0.5.11，副本模式）
- repackAndSeal 时：把主中文包写进 `i18n/frame-shell/zh-Hans.json`，
  给 frame-shell.html 的 data-shipped 加 zh-Hans、data-catalogs 加 `zh-Hans:<sha8>`。
- packAsar 的 patches 支持同一文件多处替换。
- 实测：对现有副本就地 patch，frame 目录/meta/公告译文全部正确，exe 哈希同步，隔离 userData 启动无 FATAL。
- 测试：frame 目录/meta/哈希算法断言。全量 64 项（injector CDP 偶发超时，单跑稳定通过）。

### 未验证
- frame locale 是否真的等于 zh-Hans（取决于 spa:locale / navigator.languages / artifactPane.locale）。
  官方与副本单实例互斥，无法在开官方时截副本窗口；该项留待副本窗口实测。
- 若 frame locale 非 zh-Hans，公告仍英文——需要进一步强制 frame locale。

## 2026-12-22 deprecation 报告正文中文化（副本模式）

### 现象
- 用户点公告"详情"，弹窗标题"部分服务器可能需要更新"是中文，但正文那一大段
  "Stops working as early as January 5, 2027: - Server with only..." 是英文。

### 根因
- 报告标题/按钮是 i18n key（能翻），但正文是**硬编码 JS 字符串**：
  - `ccee75a7a-CGURHlFG.js`：报告框架串（Stops working as early as / Configuration source / Field names...）。
  - `c74d0451e-C3CkV0uV.js`：oldServers 配置对象的 path/use/effect 字段。
  - 不经过 i18n catalog，译文包/注入都覆盖不到。

### 实现（0.5.12，副本模式）
- zh.js 新增 REPORT_LABELS / DEPRECATION_LABELS 精确替换表；repackAndSeal 时用 packAsar patches 应用（幂等）。
- 实测：对现有副本就地 patch，7 处替换成功，正文变中文，exe 哈希同步，启动无 FATAL。
- 注意：只翻了当前公告触发的 oldServers 条目；其它 SSH key exchange 等配置项未翻（未触发）。
- 测试：报告补丁表断言 + 真实副本正文中文。全量 65/65 通过。

## 2026-12-22 Setup/Settings 译名区分

### 现象
- 用户截图头像菜单出现两个"设置"，误导。用户指出：Settings→设置，但 Setup（桌面端开发者模式的第三方推理配置）
  不应也译"设置"，应为"配置"。

### 根因
- 中文包里 `dvr19kcO16`(en:"Setup") 被译成"设置"，与 Settings 的 `D3idYvSLF9` 撞车。
- 该 key 用在 index-DHSpQ2zy.js（Wrench 图标 + "Managed by your organization" 旁的按钮，
  即第三方推理配置场景）和 c71860c77.js（配置导入）。

### 修复（0.5.13）
- supplement-translations.mjs 新增 OVERRIDES（按 key 覆盖已有译文）：`dvr19kcO16` → "配置"。
- 其它 Setup key（5AwWZZz2hn"配置"、QUdznM2EDw"初始设置"、AlyB8yWbqt"开始设置"）本就没撞车，保持。
- 测试：Settings 仍"设置"、Setup 为"配置"。全量 66/66 通过。

### 官方文档实证（用户给出，纠正助手错误判断）
- 官方 https://claude.com/docs/third-party/claude-desktop/in-app-configuration 原文：
  "Account menu: open your account menu at the bottom of the sidebar and click Setup. The menu lists Setup
   unless a managed profile or a bootstrap server supplies the configuration."
- 页面配的截图是点 Setup 后的 "Configure third-party inference" 配置窗口，不是头像菜单本身。
- 定性：Setup = 侧边栏底部账户菜单里的**第三方推理配置专用入口**（前提：开启 Developer Mode；
  托管配置/bootstrap 下发时不显示）。Settings = 常规应用设置（Ctrl+,）。
- 助手曾一度误判"两者打开同一窗口、两个译名各有道理"——错。官方明确 Setup 是第三方推理配置入口，
  必须与 Settings 区分。用户提供的译名方案正确。另见 https://claude.com/docs/third-party/claude-desktop/installation?p=2

### 译名约定（重要）
- Settings = 设置（应用偏好设置）
- Setup = 配置（Claude Desktop 账户菜单里的第三方推理配置入口，Configure Third-Party Inference），
  不译"设置"以免误导。此约定已由官方文档确认。

## 2026-12-22 副本启动默认中文 + 更新生效说明

### 现象
- 用户：副本模式打开后不是默认中文，要手动点头像→语言→中文。且插件更新后必须重启 Claude 才生效。

### 根因
- 应用 locale 由 `userData/config.json` 的 `locale` 决定（主进程 XHe() 读 Qs.get('locale')）。
  副本 launch 原来只传 `--claude-web-locale=zh-Hans`，但实测该参数只作用于 webView（hPl 传给附加 webContents），
  不改 config.json。而当前 `Claude-3p/config.json` 的 locale 是 en-US → 打开是英文。
- 之前"弄好了"是用户手动切过中文写了 config/spa:locale；更新/重置后又变回 en-US。

### 修复（0.5.14）
- `setDefaultLocale(locale, file)`：launch 前把 config.json 的 locale 写成目标语言（保留其它字段，已是目标则不写）。
- launch 调用它，副本启动即默认中文，无需手动切。
- copy build 提示改为"点启动副本后生效（默认中文）"，让"需重启"行为明确。
- 测试：setDefaultLocale 保留字段/幂等/文件不存在。全量 67/67 通过。

### "更新后必须重启 Claude"说明
- Electron 固有行为：注入译文在页面加载时一次性应用（setLocaleOverride），副本 asar 补丁在构建时写磁盘；
  运行中的渲染进程不会热重载。插件更新改的是磁盘/宿主，必须重启 Claude 才读到新内容——插件层无法消除。
- 副本 build 本身会 stopApp 关闭 Claude，之后点"启动副本"即全新加载，补丁生效。

## 2026-12-22 通用性审查：setDefaultLocale 是原生操作

用户强调"机制必须通用、保持原生、不乱改导致冲突"。审查 setDefaultLocale：
- 主进程 locale 决策：XHe() 读 `Qs.get("locale")`，Qs=YVe()=userData/config.json；
  用户通过头像→语言切换时走 YHe(e) → `Qs.set("locale",t)`，写的就是 config.json 的 locale 字段。
- 因此 setDefaultLocale 写 config.json.locale=目标语言，与用户手动切语言**完全等价**，是 Claude 官方原生机制，
  不是乱改。写入值经 `/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/` 校验，保留其它字段，已是目标则不写。
- 官方版与副本共用 Claude-3p userData/config.json；官方注入模式用 setLocaleOverride 强制中文，
  不依赖 config.locale 为 en-US，所以写 zh-Hans 不会与注入冲突。
- 结论：通用、原生、可复现，保留。

## 2026-12-22 注入无感性/速度优化（注入模式）

用户问：能否检测界面"已加载完成"ms 级注入；做不到无感就加快速度。调研结论：
- 延迟来源：autoapply 10s 重试/rebind/restart、ps1 2s 轮询、adapter 25s×N 内部预算、
  catalog picker 15s、payload 15s 回执、每次 csc 编译 bridge。
-  catalog 不能内嵌：base catalog 4.6MB，UIA SetValue 写进 DevTools 极慢/超时——外嵌是必然（cs:2 也禁 clipboard）。

### 优化（0.5.15，全为注入模式，通用无副作用）
- autoapply：RETRY_DELAY/REBIND_POLL/RESTART_MIN 10s/10s/5s → 2s/2s/2s（退避上限 60s 保留）。
- ps1：Watch 主循环 sleep 2s → 500ms；adapter 总超时 120s → 90s；内部预算 25s → 15s；窗口分类 5s → 2s。
- payload：RECEIPT 等待 15s → 5s（外层 200ms 轮询不变）。
- bridge：DialogVisibilityWaitMs 5s → 1s（同步 SelfTest 断言）；SelectCatalog 15s → 5s（3 处）；
  前台等待 1s → 500ms（3 处）；Apply 默认预算 25s → 15s。
- bridge 编译产物按源码哈希缓存到 BuildDirectory，命中跳过 csc。
- 未做：UIA 事件订阅（ms 级）——改动大、生命周期/泄漏风险高；500ms 轮询已把最坏延迟降到 0.5s，安全通用优先。
- 未动：身份校验/marker 唯一化等安全闸门（缩短会牺牲可靠性）。
- 测试：injection-speed.mjs 5 项；bridge 编译+自测通过；全量 72/72。

## 2026-12-22 更新后 Failed to fetch / 热重载真相

### 现象
- 切官方版、更新插件但 Magpie 未重启 → 控制台提示 Failed to fetch。

### 根因
- UI 页面 fetch `/api/tool/{name}`（Magpie 宿主 API，相对路径）。插件更新后宿主工具路由可能短暂指向旧实例，
  网络层 fetch 直接抛 TypeError（Failed to fetch），当前 call() 无捕获、无提示 → 用户看到裸错误。
- 真正"热重载"由 Magpie 宿主控制（侧栏页面是否重新绑定新工具路由），插件层无法强制。
- 附带发现：0.5.15 把 RESTART_MIN 降到 2s，短于 ps1 mutex 等待窗口 6s，导致更新后新看守抢不到锁，
  日志大量 "already owns this application" —— 这个优化反而制造了问题。

### 修复（0.5.16）
- UI call()：fetch 网络层失败时重试一次（600ms），仍失败给明确指引"插件刚更新请重新打开本页或重启 Magpie"。
- RESTART_MIN 恢复 5000（>= mutex 等待窗口），消除 "already owns" 抖动；RETRY/REBIND 仍 2s。
- 测试：UI 重试指引断言、RESTART_MIN 断言。全量 73/73 通过。

### 热重载结论
- 插件无法强制 Magpie 侧栏页面热重载工具路由；能做的是失败重试 + 明确指引。
- 用户侧最短路径：更新后重新打开插件页（不必重启整个 Magpie/Claude）；若仍失败再重启 Magpie。

## 2026-12-22 全量生命周期/并发评估（一次系统性修复）

用户质疑：更新后先关旧的吗？是否屎山？要求全量校验。两个审查代理 + 日志实证结论：
- 日志实证：14 次 autoapply-start，仅 3 次 stop；Magpie 更新插件时宿主**只 start 新实例、不 stop 旧实例**。
- 这不是"代码重复打架"的屎山，而是**生命周期缺 dispose 钩子**：插件工厂无 stop/dispose，宿主不调用清理。

### P0 修复（一次性）
1. index.mjs 无 dispose 钩子，无法改宿主行为 → 改为"新实例主动接管旧实例"：
   - automation.mjs: startWatcher 前 stopStaleWatchers(runDir) 枚举 runtime/*/watch.stop，写停止信号让旧看守释放 mutex。
2. autoapply.mjs: later() 加 clearTimeout（避免多个 boot 排队）；boot() 加 booting 重入守卫 + finally 重置。
3. mutex 等待条件已是 ($ParentProcessId -or $HostProcessId)（0.5.6 修），但旧看守永退出才是根因 → 由 #1 解决。

### LiteralPath 错误（持续 10 分钟的 watch-exit code=1）确证
- 触发：脚本第47/255行 `Get-Item -LiteralPath $RegistryFile`，当 $ParentProcessId 非零且 $RegistryFile 为真 $null 时崩。
- 根因入口：automation.mjs runInjection 传 Parent 三元组但不传 Registry → 脚本第30行契约不全。
- 修复：第47/255行加 `$RegistryFile` 真值守卫；runInjection 补齐 registryFile/registrySha256 参数，五元组齐全才传父绑定。
- 为何手动复现不出：当前仓库代码构造不出该组合，来自已安装旧版本的参数契约差异。

### 测试
- watch-takeover.mjs（看守接管）、watchdog.mjs 增 LiteralPath 守卫 + 参数契约断言。
- 全量 76/76 通过，ps1 语法 OK。

### 已知无法消除
- Magpie 宿主不提供插件 dispose 钩子；同进程重载时旧 dashboard/定时器随宿主存活。
  UI 已加重试+指引（重新打开插件页）。真正热重载由宿主控制。

## 2026-12-22 注入模式显示已汉化但界面英文

### 现象
- Magpie/Claude 重启后，状态显示"已注入/已汉化"，实际官方界面英文。

### 根因
- apply-state 记的是旧 Claude 会话（2026-12-21T20:19:39），当前会话是 2026-12-22T02:47:39，不匹配。
- autoapply.mjs:90 工厂创建时无条件把 persisted Applied 恢复成 last；:233 只在"无 Claude 运行"时清除。
- 当前 Claude 在运行（新会话），persisted 的 last=Applied 一直保留 → UI 显示已汉化，但实际从未注入新会话。
- sameSessionApplied 判断（:243）只决定是否更新 skipTicks，不会清除不匹配的 persisted last。
- 另外：手工 ApplyOnce 注入成功不会写 apply-state（只有 watcher 的 onState 写），所以 apply-state 停留在旧会话。

### 修复（0.5.18）
- boot 里：persisted 状态但 !sameSessionApplied 时清空 last + 记 persisted-stale 日志，触发重新注入。
- 测试：换会话后清除状态。全量 77/77 通过。

## 2026-12-22 LiteralPath 崩溃真正根因（终于定位）

### 现象
- 持续十几个版本的 watch-exit code=1 "无法绑定参数 LiteralPath，因为该参数是空值"，
  修了第47/255行 RegistryFile 守卫后仍在。

### 真正根因（实证）
- 并排对比：installed 脚本（无修复）EXIT 1 报 LiteralPath 错；source 脚本（加了 Get-RuntimeHash 空值防护）EXIT 0 成功。
- 根因是 `function Get-RuntimeHash([string]$File)`：当调用处传入 $null（如 manifest 某字段缺失），
  PowerShell 5.1 在**参数绑定阶段**抛 ParameterBindingValidationException。
  错误消息显示的 "LiteralPath" 是误导性的（实际是 File 参数），所以之前一直修错地方（第47/255行）。
- 修复（0.5.19）：Get-RuntimeHash 里 `$File=[string]$File` 归一化 + IsNullOrEmpty 显式抛清晰错误。

### 附带发现
- 另一个 "already owns" 是我自己调试时启动的 zhdbg.ps1 看守进程（PID 10088）持锁不放，已 kill 并清理。
  提醒：调试用的看守脚本必须显式停止，否则会污染 mutex 状态。

### 测试
- watchdog.mjs 加 Get-RuntimeHash 空路径断言；全量 77/77 通过；并排实测 installed 崩/source 成功。

## 2026-12-22 注入失败真因链（干净环境终于定位）

### 两个确凿 bug
1. **runInjection stdout 解析 bug**（automation.mjs）：流处理时把完整行从 stdout 消费删除，
   finish() 再从剩余 stdout 取 JSON → 永远 null → autoapply 误判 BridgeFailed，掩盖真实状态。
   修复：单独保存 jsonLines 数组，finish 从保存行取最后一条。并排实测 result 从 null 变成真实 state。
2. **SelectCatalog 等待过短**（0.5.15 把 15s 改成 5s）：冷启动文件框 5s 内打不开 → CatalogDialogNotAvailable。
   修复：SelectCatalog 主循环恢复 15000（327/347/351），DialogVisibilityWaitMs 1000→3000，
   SelfTest 断言同步。修复后该错误消失。

### 验证状态
- 干净环境下 LiteralPath 错误消失（trap 证实那是调试残留/参数污染，不是插件 bug）。
- 剩余 ConsoleValueNotVerified 在手工反复注入时状态跳动（CatalogDialogNotAvailable↔ConsoleValueNotVerified），
  手工验证本身在污染 DevTools/文件框状态，无法可靠复现。需用户干净重启后验证。

### 测试
- watch-takeover.mjs 加 stdout 解析断言；bridge 编译自测通过；全量 79/79。

## 2026-12-22 "全新启动不行"最终结论

### 现象
- 用户全新启动仍不行；但装 trap 重写脚本（触发 Magpie 重载）+ 清空日志/runtime 后，一次成功：
  watch-state LoadingLanguage → Applied，界面截图确认中文（新建/搜索/插件/公告全中文）。

### 根因
- 0.5.20 代码本身正确。反复失败的真凶是**残留旧看守 + runtime 目录污染**：
  - 每次注入失败 watchdog 反复重启（60s 退避），叠加调试残留进程，形成恶性循环。
  - 旧看守持有 mutex / 旧 stop 文件 / 旧 applied.session 标记互相干扰。
- 我的多轮手工注入验证本身也在污染 DevTools/文件框状态，导致 CatalogDialogNotAvailable↔ConsoleValueNotVerified 跳动。

### 已确认有效的修复（保留）
- 0.5.20 stdout 解析 bug（result=null→BridgeFailed）。
- 0.5.20 SelectCatalog 15s（5s 导致 CatalogDialogNotAvailable）。
- 0.5.17 stopStaleWatchers：新看守启动前通知旧看守退出。

### 遗留
- 插件无法强制 Magpie 宿主在更新时 dispose 旧实例；用户遇到残留污染时，
  Magpie 里彻底关闭插件再开 / 清 runtime 目录可恢复。UI 已有 Failed to fetch 重试与指引。

## 2026-12-22 自动清理残留看守（避免用户手动清）

### 现象
- 残留旧看守持 mutex 导致反复失败；用户需手动清 runtime/进程才能恢复。

### 修复（0.5.21）
- startWatcher spawn 后写 watch.pid 到 runDir；退出时清理。
- stopStaleWatchers 增强：除写 watch.stop，还读旧 runDir 的 watch.pid，
  若旧 pid 仍存活则直接 kill（覆盖"旧看守卡在 mutex 等待读不到 stop"的情况）。
- 测试：watch-takeover.mjs 加 pid 记录/kill 断言。全量 80/80 通过。

### 约定
- 两份桥接源码 (`integrations/windows-runtime/` 与 `windows-runtime/`) 必须字节一致。
- `scripts/test-runtime-autoload.ps1` 必须带 UTF-8 BOM（PowerShell 5.1 中文解析需要），由 .gitattributes 保护。
- 任何复制/重写该脚本的操作都必须保留 BOM，否则注入看守会因解析乱码崩溃。

## 2026-12-22 注入失败最终真因：ps1 丢失 UTF-8 BOM

### 现象
- 反复出现 watch-exit code=1 "无法绑定参数 LiteralPath..."（日志中文乱码），
  但同一份脚本只要重写一次（更新 mtime）下一次就成功，之后又崩。

### 真正根因（实证）
- 崩溃版脚本第一行 `param(` **无 BOM**；成功版第一行 `U+FEFF param(` **有 BOM**。
- PowerShell 5.1 读取无 BOM 的 UTF-8 文件时按系统 ANSI(GBK) 解码，
  中文注释/字符串字节被误解 → 解析错乱 → 参数绑定异常（错误消息乱码）。
- 我用 cp 从 git bash 复制脚本时丢了 BOM，导致"装 trap 重写→成功、恢复→崩"的怪象。

### 修复（0.5.22）
- 源码脚本加 UTF-8 BOM；新增 .gitattributes 声明 scripts/*.ps1 binary 保留字节。
- watchdog.mjs 加 BOM 断言。全量测试通过。

### 关键教训
- 复制/重写 .ps1 必须保留 BOM，否则 Windows PowerShell 5.1 中文解析全乱。
