import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { RECEIPT_SOURCE, buildPayload } from '../lib/payload.mjs';

const marker = 'CLAUDE_ZH_APPLIED_' + 'a'.repeat(32);

test('回执：带引号的标记恰好出现一次（桥接程序硬性要求）', () => {
  const src = RECEIPT_SOURCE('zh-Hans', marker);
  assert.equal(src.split('"' + marker + '"').length - 1, 1);
  assert.doesNotThrow(() => new vm.Script('(' + src + ')'));
  const full = buildPayload({ directory: process.env.TEMP || '.', locale: 'zh-Hans', packageDir: 'C:/Program Files/WindowsApps/Claude_19.39161.4.0_x64__pzs8sxrjxfjjc', externalCatalog: true });
  const fullMarker = full.marker;
  assert.equal(full.payload.split('"' + fullMarker + '"').length - 1, 1);
});

test('回执：页面里放出带 id 的 output 元素，并在控制台打印标记', async () => {
  const src = RECEIPT_SOURCE('zh-Hans', marker);
  const logs = []; const appended = [];
  const o = { style: {}, remove() {} };
  const ctx = {
    Date, setTimeout, Promise, Error,
    globalThis: null,
    console: { info: (m) => logs.push(m) },
    document: { createElement: () => o, body: { append: (el) => appended.push(el) } }
  };
  ctx.globalThis = ctx; ctx.claudeChineseRuntime = { status: () => ({ messagesLocale: 'zh-Hans', restored: false }) };
  vm.createContext(ctx);
  const fn = vm.runInContext('(' + src + ')', ctx);
  await fn();
  assert.deepEqual(logs, [marker]);
  assert.equal(o.id, marker);
  assert.equal(o.textContent, '简体中文已加载');
  assert.equal(appended.length, 1);
});

test('载荷：已激活同语言时返回 alreadyActive，不抛错', async () => {
  const { ACTIVATE_SOURCE } = await import('../lib/payload.mjs');
  const ctx = {
    location: { protocol: 'app:', host: 'localhost' }
  };
  ctx.globalThis = ctx;
  ctx.claudeChineseRuntime = {
    status: () => ({ locale: 'zh-Hans', messagesLocale: 'zh-Hans', served: 2, restored: false })
  };
  vm.createContext(ctx);
  const fn = vm.runInContext('(' + ACTIVATE_SOURCE + ')', ctx);
  const result = await fn({ locale: 'zh-Hans' });
  assert.equal(result.alreadyActive, true);
  assert.equal(result.locale, 'zh-Hans');
});
