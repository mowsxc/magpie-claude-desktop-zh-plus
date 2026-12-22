import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const script = fs.readFileSync(path.join(ROOT, 'scripts', 'test-runtime-autoload.ps1'), 'utf8');

// 说明：test-runtime-autoload.ps1 是 Windows PowerShell 脚本，只有在真实 Claude
// 窗口与 DevTools 环境下才能行为测试。以下正则断言锁定的是"脚本配置约束"
// （阈值、状态名、守卫、BOM 等），改动脚本时必须同步 review；它们不伪装成行为测试。
// 真正的行为测试在 autoapply.mjs / persist-state.mjs / watch-takeover.mjs 中。

test('host-bound 看守抢锁会等待并校验 owner，而不是依赖 ParentProcessId', () => {
  const loop = script.match(/\$lockDeadline=[\s\S]*?if \(!\$owned\)/);
  assert.ok(loop, '存在抢锁循环');
  const body = loop[0];
  assert.match(body, /\$ParentProcessId -or \$HostProcessId/, 'host-bound 与 parent-bound 都延长等待');
  assert.match(body, /\(Test-Owner\) -and \(Get-Date\) -lt \$lockDeadline/, '等待期间持续校验 owner 与截止时刻');
  assert.doesNotMatch(body, /while \(!\$owned -and \$ParentProcessId -and/, '不再因缺少 ParentProcessId 而跳过等待');
});

test('看守用带时间戳的窗口抑制表，避免句柄短暂消失后重复注入', () => {
  assert.match(script, /\$appliedAt=@\{\}/, '存在注入时间戳表');
  assert.match(script, /\$appliedAt\.ContainsKey\(\$key\)[\s\S]{0,160}TotalMilliseconds -lt 60000/, '60 秒内抑制同窗口重复注入');
  assert.match(script, /\$result\.state -eq 'Applied'\) \{[\s\S]{0,40}\$appliedAt\[\$key\]=Get-Date/, '仅确认 Applied 才写入抑制表');
  assert.match(script, /foreach \(\$k in @\(\$appliedAt\.Keys\)\)[\s\S]{0,160}appliedAt\.Remove\(\$k\)/, '定期清理过期抑制项');
});

test('看守不再写独立会话标记，状态统一由宿主 apply-state.json 管理', () => {
  assert.doesNotMatch(script, /applied\.session\.json/, '已移除重复状态文件');
  assert.match(script, /if \(\$result\.state -eq 'Applied'\) \{ \$appliedAt\[\$key\]=Get-Date; \$failedAt\.Remove\(\$processKey\) \}/, '仅维护内存抑制表');
});

test('skipTicks 判断带容差，避免 .NET/JS ticks 亚秒精度差导致误判为新会话', () => {
  assert.match(script, /SkipClaudeStartedThrough\s*\+\s*\d+/, 'fresh 判断对 SkipClaudeStartedThrough 加容差');
  assert.match(script, /fresh=\(\$ticks -ge \$before -and \$ticks -gt \(?\$SkipClaudeStartedThrough \+/, '容差用于 fresh 判断');
});

test('启动看守参数仅传 HostProcessId，回归锁修复的触发条件', async () => {
  const { startWatcher } = await import('../lib/automation.mjs');
  assert.match(startWatcher.toString(), /'-HostProcessId'/, '看守以 host 身份绑定');
});

test('父绑定可选路径在 LiteralPath 前有真值守卫，避免空值绑定错误', () => {
  assert.match(script, /if \(\$RegistryFile -and \(Get-Item -LiteralPath \$RegistryFile\)/, '第47行守卫');
  assert.match(script, /if \(\$RegistryFile\) \{ \$before=\(Get-Item -LiteralPath \$RegistryFile\)/, '第255行守卫');
});

test('runInjection 父绑定四元组齐全才传，避免注册表参数缺失', () => {
  const auto = fs.readFileSync(new URL('../lib/automation.mjs', import.meta.url), 'utf8');
  assert.match(auto, /parentProcessId && parentExecutable && parentStartedBefore && registryFile && registrySha256/, '五元组齐全才传父绑定');
});

test('Get-RuntimeHash 对空路径显式报错，避免 $null 触发参数绑定异常', () => {
  assert.match(script, /function Get-RuntimeHash\(\[string\]\$File\)[\s\S]{0,200}\$File=\[string\]\$File/, '参数归一化');
  assert.match(script, /IsNullOrEmpty\(\$File\)\)\s*\{\s*throw 'Get-RuntimeHash: empty file path/, '空路径显式抛错');
});

test('ps1 脚本必须带 UTF-8 BOM（Windows PowerShell 5.1 中文解析需要）', () => {
  const buf = fs.readFileSync(new URL('../scripts/test-runtime-autoload.ps1', import.meta.url));
  assert.deepEqual([...buf.subarray(0, 3)], [0xEF, 0xBB, 0xBF], '脚本需要 UTF-8 BOM');
});

test('同一会话连续失败达阈值后停止无效重试，新会话会重置', () => {
  assert.match(script, /\$failedAt=@\{\}/, '失败计数表');
  assert.match(script, /\$failedAt\[\$processKey\] -ge 3/, '按会话计数阈值');
  assert.match(script, /CatalogDialogNotAvailable/, '文件框失败计入');
  assert.match(script, /\$failedAt\.Remove\(\$processKey\)/, '成功后清除');
});

test('连续失败达到阈值后输出 InjectionSuspended 并退出看守，宿主长退避', () => {
  assert.match(script, /state='InjectionSuspended'/, '输出暂停状态');
  assert.match(script, /\$suspended=\$true/, '置暂停标志');
  assert.match(script, /!\$suspended -and \(Get-Date\) -lt \$deadline/, '循环检查暂停标志');
  const auto = fs.readFileSync(new URL('../lib/autoapply.mjs', import.meta.url), 'utf8');
  assert.match(auto, /result\.state === 'InjectionSuspended'/, '宿主捕获暂停');
  assert.match(auto, /watch-suspended-backoff/, '宿主长退避');
});
