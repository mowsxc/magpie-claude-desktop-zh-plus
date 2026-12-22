import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const autoapply = fs.readFileSync(path.join(ROOT, 'lib/autoapply.mjs'), 'utf8');
const ps1 = fs.readFileSync(path.join(ROOT, 'scripts/test-runtime-autoload.ps1'), 'utf8');
const payload = fs.readFileSync(path.join(ROOT, 'lib/payload.mjs'), 'utf8');

test('注入看守轮询间隔缩短（保留退避）', () => {
  assert.match(autoapply, /RETRY_DELAY_MS\s*=\s*2000/);
  assert.match(autoapply, /REBIND_POLL_MS\s*=\s*2000/);
  assert.match(autoapply, /RESTART_MIN_MS\s*=\s*5000/, '重启间隔需 >= mutex 等待窗口，避免新看守抢不到锁');
  assert.match(autoapply, /RESTART_MAX_MS\s*=\s*60000/, '退避上限保留');
});

test('Watch 主循环用毫秒级 sleep', () => {
  assert.match(ps1, /Start-Sleep -Milliseconds 500/, '2 秒固定 sleep 改为 500ms');
  assert.doesNotMatch(ps1, /Start-Sleep -Seconds 2/, '不再有 2 秒 sleep');
});

test('adapter 超时与内部阶段预算收紧但留余量', () => {
  assert.match(ps1, /Invoke-NativeAdapter \$native \$adapterArgs 90000/, '总超时 90s');
  assert.match(ps1, /\$bundle\.successMarker,'15000'\)/, '内部预算 15s');
  assert.match(ps1, /Invoke-NativeAdapter \$native \$arguments 2000/, '窗口分类 2s');
});

test('RECEIPT 外部轮询收紧', () => {
  assert.match(payload, /Date\.now\(\) \+ 5000/, '回执等待 5s');
});

test('bridge 编译产物按源码哈希缓存，命中跳过 csc', () => {
  assert.match(ps1, /bridge-"\s*\+\s*\$sourceHash\s*\+\s*"\.exe"/, '缓存文件名含源码哈希');
  assert.match(ps1, /if \(Test-Path -LiteralPath \$cacheExe\)/, '命中缓存走复制分支');
  assert.match(ps1, /\[IO\.File\]::Copy\(\$cacheExe,\$native,\$true\)/, '命中时复制而非重编译');
});
