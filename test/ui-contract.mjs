import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../ui/', import.meta.url));
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const js = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');

const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]));

test('app.js 里所有 getElementById 目标在 HTML 中存在', () => {
  const used = new Set([...js.matchAll(/\$\('([^']+)'\)/g)].map(m => m[1]));
  const dynamic = new Set(['mode-copy', 'mode-inject']);
  const missing = [...used].filter(id => !ids.has(id) && !dynamic.has(id));
  assert.deepEqual(missing, []);
});

test('诊断建议按钮映射目标都在页面里', () => {
  const match = js.match(/const FIX_TARGET = \{([^}]+)\}/);
  assert.ok(match, '存在 FIX_TARGET 映射');
  const targets = [...match[1].matchAll(/:\s*'([^']+)'/g)].map(m => m[1]);
  for (const id of targets) assert.ok(ids.has(id), `${id} 存在`);
});

test('suggestion 的 action 都有对应的 UI 按钮映射', () => {
  const source = fs.readFileSync(fileURLToPath(new URL('../index.mjs', import.meta.url)), 'utf8');
  const actions = [...source.matchAll(/action: '([a-z-]+)'/g)].map(m => m[1]);
  const map = js.match(/const ACTION_TARGET = \{([^}]+)\}/);
  assert.ok(map, '存在 ACTION_TARGET 映射');
  const pairs = [...map[1].matchAll(/'([^']+)'\s*:\s*'([^']+)'/g)];
  const keys = new Set(pairs.map(m => m[1]));
  const targets = new Set(pairs.map(m => m[2]));
  for (const action of actions) assert.ok(keys.has(action), `action ${action} 有映射`);
  for (const target of targets) assert.ok(ids.has(target), `${target} 按钮存在`);
});

test('已注入且守护运行时禁用立即注入', () => {
  assert.match(js, /alreadyApplied = last\?\.state === 'Applied' && auto\.running && !auto\.standby/, '禁用条件正确');
  assert.match(js, /apply\.disabled = !!alreadyApplied/, '按钮按条件禁用');
  assert.match(js, /apply\.textContent = alreadyApplied \? '已注入' : '立即注入'/, '按钮文案切换');
});

test('当前运行模式高亮对应模式卡片', () => {
  assert.match(js, /classList\.toggle\('active', status\.activeMode ===/, 'activeMode 驱动高亮');
  assert.ok(ids.has('mode-copy') && ids.has('mode-inject'), '两张模式卡片有 id');
});

test('诊断页超过 30 秒自动刷新', () => {
  assert.match(js, /Date\.now\(\) - lastDiagAt > 30000/, '诊断页带 staleness 刷新');
});

test('fetch 失败时重试一次并给出更新后重新打开页面的指引', () => {
  const src = fs.readFileSync(new URL('../ui/app.js', import.meta.url), 'utf8');
  assert.match(src, /async function call\(name, args = \{\}, retry = true\)/, 'call 带重试参数');
  assert.match(src, /if \(retry\) \{ await new Promise\(r => setTimeout\(r, 600\)\); return call\(name, args, false\)/, '失败重试一次');
  assert.match(src, /插件刚更新时请重新打开本页，或重启 Magpie/, '有明确指引');
});
