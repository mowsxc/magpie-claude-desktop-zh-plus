import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RETRY_DELAY_MS, REBIND_POLL_MS, RESTART_MIN_MS, RESTART_MAX_MS } from '../lib/autoapply.mjs';

// 性能常量：用导出的真实值断言，改代码格式不影响、改行为必失败。
test('看守轮询与退避常量在预期范围', () => {
  assert.equal(RETRY_DELAY_MS, 2000);
  assert.equal(REBIND_POLL_MS, 2000);
  assert.equal(RESTART_MIN_MS, 5000, '>= mutex 6s 等待窗口，避免新看守抢不到锁');
  assert.equal(RESTART_MAX_MS, 60000);
});

// 以下是脚本/浏览器内部常量，无法用 Node 直接行为测试；作为"配置约束"锁定。
const ROOT = fileURLToPath(new URL('../', import.meta.url));
const ps1 = fs.readFileSync(path.join(ROOT, 'scripts/test-runtime-autoload.ps1'), 'utf8');
const payload = fs.readFileSync(path.join(ROOT, 'lib/payload.mjs'), 'utf8');

test('脚本配置约束：Watch 毫秒轮询、超时留余量、编译缓存', () => {
  assert.match(ps1, /Start-Sleep -Milliseconds 500/);
  assert.doesNotMatch(ps1, /Start-Sleep -Seconds 2/);
  assert.match(ps1, /Invoke-NativeAdapter \$native \$adapterArgs 90000/);
  assert.match(ps1, /\$bundle\.successMarker,'15000'\)/);
  assert.match(ps1, /Invoke-NativeAdapter \$native \$arguments 2000/);
  assert.match(ps1, /if \(Test-Path -LiteralPath \$cacheExe\)/);
});

test('回执等待配置为 5s', () => {
  assert.match(payload, /Date\.now\(\) \+ 5000/);
});
