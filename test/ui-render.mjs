import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const html = fs.readFileSync(path.join(ROOT, 'ui/index.html'), 'utf8');
const app = fs.readFileSync(path.join(ROOT, 'ui/app.js'), 'utf8');

// Minimal DOM: parse ids from HTML, support the subset app.js uses.
function makeDom(status) {
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);
  const nodes = new Map();
  class El {
    constructor(id) { this.id = id; this.className = ''; this._text = ''; this.children = []; this.dataset = {}; this.attrs = {}; this.hidden = false; this.disabled = false; this.listeners = {}; this.classList = { toggle: (c, on) => { this._cls = this._cls || new Set(); on ? this._cls.add(c) : this._cls.delete(c); }, add: c => { (this._cls = this._cls || new Set()).add(c); }, remove: c => { (this._cls = this._cls || new Set()).delete(c); } }; }
    set textContent(v) { this._text = String(v); }
    get textContent() { return this._text; }
    setAttribute(k, v) { this.attrs[k] = v; }
    getAttribute(k) { return this.attrs[k]; }
    addEventListener(k, fn) { (this.listeners[k] ||= []).push(fn); }
    append(...n) { this.children.push(...n); }
    replaceChildren(...n) { this.children = n; }
    click() { (this.listeners.click || []).forEach(fn => fn()); }
    querySelectorAll() { return []; }
  }
  for (const id of ids) nodes.set(id, new El(id));
  const document = {
    getElementById: id => nodes.get(id) ?? null,
    createElement: tag => new El('_' + tag),
    createTextNode: t => ({ textContent: t }),
    querySelectorAll: sel => sel === '[data-tab]' ? [] : sel === '[data-panel]' ? [] : [],
    documentElement: { style: { setProperty() {}, colorScheme: '' } },
    addEventListener() {}
  };
  const calls = [];
  const fetch = async (url, opts) => {
    const name = url.split('/').at(-1);
    calls.push(name);
    let result;
    if (name === 'claude_zh_plus_status') result = JSON.stringify(status);
    else if (name === 'claude_zh_plus_logs') result = '(暂无日志)';
    else result = '{}';
    return { status: 200, json: async () => ({ ok: true, result }) };
  };
  const sandbox = {
    document, fetch, URLSearchParams, location: { hash: '#token=TEST', pathname: '/' },
    history: { replaceState() {} }, sessionStorage: { getItem: () => 'TEST', setItem() {} },
    setInterval: () => 0, setTimeout: () => 0, clearTimeout() {}, console,
    navigator: { clipboard: { writeText() {} } },
    parent: null, globalThis: null, JSON, Date, Number, String, Object, Array, Set, Map, RegExp, Math, Promise, BigInt
  };
  sandbox.globalThis = sandbox;
  return { sandbox, nodes, calls };
}

async function run(status) {
  const { sandbox, nodes, calls } = makeDom(status);
  const fn = new Function(...Object.keys(sandbox), app);
  fn(...Object.values(sandbox));
  // refreshStatus is fire-and-forget behind guard(); poll until it renders.
  for (let i = 0; i < 50 && !nodes.get('overall').textContent; i += 1) {
    await new Promise(r => setTimeout(r, 5));
  }
  return { nodes, calls };
}

const base = {
  version: '0.5.3', logFile: 'L', activeMode: 'inject',
  runningClaude: [], suggestion: { level: 'ok', text: '注入模式运行中', action: null },
  copy: { level: 'ok', label: '可用', stale: false, copy: { exists: true, version: 'v' }, catalogs: { keys: 10 } },
  ui: { enabled: true, autoApply: true, locale: 'zh-Hans', info: { baseKeys: 10 },
    auto: { running: true, standby: false, last: { state: 'Applied' }, level: 'ok', label: '已汉化', runtime: { dirs: 2 } } }
};

test('已注入且守护运行时立即注入按钮禁用并显示已注入', async () => {
  const { nodes } = await run(base);
  await new Promise(r => setImmediate(r));
  assert.equal(nodes.get('ui-apply').disabled, true);
  assert.equal(nodes.get('ui-apply').textContent, '已注入');
});

test('activeMode 高亮注入卡片', async () => {
  const { nodes } = await run(base);
  await new Promise(r => setImmediate(r));
  assert.ok(nodes.get('mode-inject')._cls.has('active'));
  assert.ok(!nodes.get('mode-copy')._cls.has('active'));
});

test('suggestion 文案写入 overall 且可点动作可映射', async () => {
  const status = structuredClone(base);
  status.suggestion = { level: 'warn', text: '官方版本已更新，建议重建中文副本', action: 'copy-build' };
  const { nodes } = await run(status);
  await new Promise(r => setImmediate(r));
  assert.equal(nodes.get('overall').textContent, '官方版本已更新，建议重建中文副本');
  assert.equal(nodes.get('overall').dataset.action, 'copy-build');
});

test('副本 stale 时徽标强制 warn', async () => {
  const status = structuredClone(base);
  status.copy.stale = true; status.copy.level = 'ok'; status.copy.label = '可用';
  const { nodes } = await run(status);
  await new Promise(r => setImmediate(r));
  assert.match(nodes.get('copy-badge').className, /warn/);
  assert.equal(nodes.get('copy-badge').textContent, '需重建');
});

test('注入失败时立即注入按钮恢复可用', async () => {
  const status = structuredClone(base);
  status.ui.auto.last = { state: 'Error' };
  status.ui.auto.level = 'bad'; status.ui.auto.label = '注入失败';
  const { nodes } = await run(status);
  await new Promise(r => setImmediate(r));
  assert.equal(nodes.get('ui-apply').disabled, false);
  assert.equal(nodes.get('ui-apply').textContent, '立即注入');
});

test('InjectionSuspended 显示为已暂停而非注入失败', async () => {
  const status = {
    version: '0.5.30', activeMode: 'inject', runningClaude: [], suggestion: null,
    copy: { level: 'ok', label: '可用', stale: false, copy: { exists: true }, catalogs: { keys: 1 } },
    ui: { enabled: true, locale: 'zh-Hans', info: { baseKeys: 1 }, auto: { running: true, owner: true, standby: false, last: { state: 'InjectionSuspended' }, level: 'warn', label: '已暂停，等待下次窗口', runtime: { dirs: 1 } } }
  };
  const dom = makeDom(status);
  const fn = new Function(...Object.keys(dom.sandbox), app);
  fn(...Object.values(dom.sandbox));
  await new Promise(r => setTimeout(r, 100));
  assert.equal(dom.nodes.get('ui-badge').textContent, '已暂停，等待下次窗口');
});
