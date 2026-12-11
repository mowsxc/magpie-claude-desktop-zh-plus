import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ClaudeZhPlus as plugin } from '../index.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'zhplus-'));

test('工具表与界面汉化配置（纯界面插件，无代理/网关/翻译）', async () => {
  const dir = tmp();
  const api = await plugin({ directory: path.resolve('.') }, { stateDirectory: dir, sessionDirectory: dir, ui: { autoApply: false } });
  try {
    const names = Object.keys(api.tool).sort();
    assert.deepEqual(names, [
      'claude_zh_plus_config',
      'claude_zh_plus_console',
      'claude_zh_plus_copy',
      'claude_zh_plus_diagnose',
      'claude_zh_plus_logs',
      'claude_zh_plus_repair',
      'claude_zh_plus_status',
      'claude_zh_plus_toggle',
      'claude_zh_plus_ui'
    ]);

    const status = JSON.parse(await api.tool.claude_zh_plus_status.execute({}));
    assert.equal(status.version, '0.3.0');
    assert.equal(status.ui.enabled, true);
    assert.equal(status.ui.autoApply, false);
    assert.equal(status.proxy, undefined, '不再暴露代理状态');
    assert.equal(status.thinking, undefined, '不再暴露思考汉化状态');
    assert.equal(status.gateway, undefined, '不再暴露网关状态');

    // 配置只剩 ui；旧字段即使传入也被丢弃。
    const cfg = JSON.parse(await api.tool.claude_zh_plus_config.execute({}));
    assert.deepEqual(Object.keys(cfg), ['ui']);
    const patched = JSON.parse(await api.tool.claude_zh_plus_config.execute({ patch: { ui: { locale: 'zh-Hant' }, proxy: { port: 3426 } } }));
    assert.equal(patched.ui.locale, 'zh-Hant');
    assert.equal(patched.proxy, undefined);

    // 确认词：改动配置的动作必须有 confirm。
    await assert.rejects(() => api.tool.claude_zh_plus_toggle.execute({ on: false }), /confirm/);
    await assert.rejects(() => api.tool.claude_zh_plus_repair.execute({}), /confirm/);
    await assert.rejects(() => api.tool.claude_zh_plus_ui.execute({ action: 'apply' }), /confirm/);

    // 关掉界面汉化后不再有自动注入。
    const off = JSON.parse(await api.tool.claude_zh_plus_toggle.execute({ on: false, confirm: 'toggle' }));
    assert.equal(off.on, false);
    const after = JSON.parse(await api.tool.claude_zh_plus_status.execute({}));
    assert.equal(after.ui.enabled, false);
  } finally {
    await api.tool.claude_zh_plus_console.execute({ action: 'stop' }).catch(() => {});
  }
});
