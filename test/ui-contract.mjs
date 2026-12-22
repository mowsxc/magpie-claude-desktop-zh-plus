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

test('fetch 失败时递增重试并给出重新打开页面的指引', () => {
  const src = fs.readFileSync(new URL('../ui/app.js', import.meta.url), 'utf8');
  assert.match(src, /async function call\(name, args = \{\}, retry = 2\)/, 'call 带计数重试参数');
  assert.match(src, /if \(retry > 0\)[\s\S]{0,120}return call\(name, args, retry - 1\)/, '递减重试');
  assert.match(src, /请重新打开本页，或重启 Magpie 后重试/, '有明确指引');
});

test('启动器不用 fetch 探测（sandbox CSP 禁止），改用 ts/beat 新鲜度', () => {
  const src = fs.readFileSync(new URL('../page/app.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /fetch\(url\.origin/, '不再 fetch 探测端口');
  assert.match(src, /connect-src 'none'/, '说明 sandbox 限制');
  assert.match(src, /location\.replace\(url\.href\)/, '直接跳转活跃 session');
});

test('启动器连不上时自动重载自愈，最多 3 次', () => {
  const src = fs.readFileSync(new URL('../page/app.js', import.meta.url), 'utf8');
  assert.match(src, /claude-zh-plus-boot-reloads/, '有重载计数');
  assert.match(src, /if \(n < 3\)[\s\S]{0,200}location\.reload\(\)/, '少于3次自动重载');
  assert.match(src, /removeItem\('claude-zh-plus-boot-reloads'\)/, '连上后重置');
});

test('page 与插件列表图标视觉一致（同为“中”字图标）', () => {
  const png = fs.readFileSync(new URL('../page/icon.png', import.meta.url));
  const root = fs.readFileSync(new URL('../icon.png', import.meta.url));
  assert.deepEqual(png, root, '两个 PNG 图标字节一致');
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const b64 = pkg.magpie.icon.match(/base64,([^"']+)/)?.[1] ?? '';
  const svg = Buffer.from(b64, 'base64').toString('utf8');
  assert.ok(svg.includes('中'), '插件列表图标 SVG 含“中”字');
});

test('启动器接入官方 bridge 并等待 magpie.ready，不再自造握手', () => {
  const page = fs.readFileSync(new URL('../page/index.html', import.meta.url), 'utf8');
  const boot = fs.readFileSync(new URL('../page/app.js', import.meta.url), 'utf8');
  assert.match(page, /_magpie\/bridge\.js/, '引入官方 bridge');
  assert.match(boot, /magpie\?\.ready/, '等待 magpie.ready');
  assert.doesNotMatch(boot, /method: 'hello'/, '不再自造 96001 握手');
});
