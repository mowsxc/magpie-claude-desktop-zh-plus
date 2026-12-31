import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { readAsarFile } from '../lib/asar.mjs';

const automation = fs.readFileSync(new URL('../lib/automation.mjs', import.meta.url), 'utf8');

test('新看守启动前通知其它 runDir 的旧看守退出，即使旧目录尚无 stop 文件', () => {
  assert.match(automation, /stopStaleWatchers/, '存在清理旧看守的函数');
  assert.match(automation, /stopStaleWatchers\(runDir, log\)/, 'startWatcher 调用清理');
  assert.match(automation, /watch\.stop/, '通过 stop 文件通知');
  assert.match(automation, /readdirSync\(root, \{ withFileTypes: true \}\)/, '枚举 runtime 子目录');
  assert.match(automation, /if \(path\.resolve\(stop\) === ownStop \|\| !fs\.existsSync\(pidFile\)\) continue/, '仅有 pid 的旧看守也会被通知');
});

test('runInjection 保留已消费的 JSON 行，finish 时能解析到状态', () => {
  const auto = fs.readFileSync(new URL('../lib/automation.mjs', import.meta.url), 'utf8');
  assert.match(auto, /const jsonLines = \[\]/, '单独保存 JSON 行');
  assert.match(auto, /jsonLines\.push\(line\)/, '流处理时保存');
  assert.match(auto, /\[\.\.\.jsonLines\]\.reverse\(\)/, 'finish 从保存行里取最后一条');
});

test('看守 pid 记录，并先用 stop 文件请求旧看守退出', () => {
  const auto = fs.readFileSync(new URL('../lib/automation.mjs', import.meta.url), 'utf8');
  assert.match(auto, /watch\.pid/, '存在 pid 记录文件');
  assert.match(auto, /fs\.writeFileSync\(stop, '1'\)/, '主动写入 stop 文件，不依赖它预先存在');
  assert.match(auto, /mutex 等待有 6s 上限/, '依靠 Rattle 的有界 mutex 等待，不按可能复用的 PID 强杀进程');
  assert.doesNotMatch(auto, /process\.kill\(oldPid/, '接管不通过 PID 强杀进程');
});

test('manifest 写入绝对路径，spawn 显式 cwd，避免 System32 误解析', () => {
  const auto = fs.readFileSync(new URL('../lib/automation.mjs', import.meta.url), 'utf8');
  assert.match(auto, /path\.resolve\(directory, 'runtime'/, 'runDir 用绝对路径');
  assert.match(auto, /sourceExecutable: path\.resolve\(/, 'exe 用绝对路径');
  assert.equal((auto.match(/cwd: ROOT/g) || []).length, 3, '三处 spawn 都带 cwd');
});
