import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ClaudeZhPlus as plugin } from '../index.mjs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'zhplus-'));

test('工具表与界面配置', async () => {
  const dir = tmp();
  const api = await plugin({ directory: path.resolve('.') }, { stateDirectory: dir, sessionDirectory: dir, ui: { autoApply: false } });
  try {
    const names = Object.keys(api.tool).sort();
    assert.deepEqual(names, [
      'claude_zh_plus_config',
      'claude_zh_plus_console',
      'claude_zh_plus_copy',
      'claude_zh_plus_diagnose',
      'claude_zh_plus_diagnostic_package',
      'claude_zh_plus_logs',
      'claude_zh_plus_repair',
      'claude_zh_plus_status',
      'claude_zh_plus_toggle',
      'claude_zh_plus_ui'
    ]);

    const status = JSON.parse(await api.tool.claude_zh_plus_status.execute({}));
    assert.equal(status.version, require('../package.json').version);
    assert.equal(status.ui.enabled, true);
    assert.equal(status.ui.autoApply, false);
    assert.deepEqual(Object.keys(status), ['version', 'hosted', 'stateDirectory', 'activeMode', 'runningClaude', 'suggestion', 'ui', 'copy', 'logFile']);
    assert.ok(['inject', 'copy', 'standby'].includes(status.activeMode));
    assert.ok(status.suggestion === null || (typeof status.suggestion.text === 'string' && typeof status.suggestion.level === 'string'));
    const pkg = JSON.parse(await api.tool.claude_zh_plus_diagnostic_package.execute({}));
    assert.equal(pkg.pluginVersion, status.version);
    assert.ok(Array.isArray(pkg.diagnostic));
    assert.ok(Array.isArray(pkg.recentLogs));

    const cfg = JSON.parse(await api.tool.claude_zh_plus_config.execute({}));
    assert.deepEqual(Object.keys(cfg), ['ui']);
    const patched = JSON.parse(await api.tool.claude_zh_plus_config.execute({ patch: { ui: { locale: 'zh-Hant' } } }));
    assert.equal(patched.ui.locale, 'zh-Hant');
    assert.deepEqual(Object.keys(patched), ['ui']);

    await assert.rejects(() => api.tool.claude_zh_plus_toggle.execute({ on: false }), /confirm/);
    await assert.rejects(() => api.tool.claude_zh_plus_repair.execute({}), /confirm/);
    await assert.rejects(() => api.tool.claude_zh_plus_ui.execute({ action: 'apply' }), /confirm/);

    const off = JSON.parse(await api.tool.claude_zh_plus_toggle.execute({ on: false, confirm: 'toggle' }));
    assert.equal(off.on, false);
    const after = JSON.parse(await api.tool.claude_zh_plus_status.execute({}));
    assert.equal(after.ui.enabled, false);
  } finally {
    await api.tool.claude_zh_plus_console.execute({ action: 'stop' }).catch(() => {});
  }
});

test('运行副本时不启动注入守护', async () => {
  const { shouldAutoApply } = await import('../index.mjs');
  const copy = 'C:\\Users\\x\\AppData\\Local\\Claude-3p\\zh-plus\\copy\\app\\claude.exe';
  const official = 'C:\\Program Files\\WindowsApps\\Claude_19_x64__x\\app\\Claude.exe';
  assert.equal(shouldAutoApply([copy], 'C:\\Users\\x\\AppData\\Local\\Claude-3p\\zh-plus\\copy\\app'), false);
  assert.equal(shouldAutoApply([official], 'C:\\Users\\x\\AppData\\Local\\Claude-3p\\zh-plus\\copy\\app'), true);
  assert.equal(shouldAutoApply([copy, official], 'C:\\Users\\x\\AppData\\Local\\Claude-3p\\zh-plus\\copy\\app'), true);
  assert.equal(shouldAutoApply([], 'C:\\Users\\x\\AppData\\Local\\Claude-3p\\zh-plus\\copy\\app'), true);
});

test('运行模式判断容忍非数组输入', async () => {
  const { shouldAutoApply } = await import('../index.mjs');
  const root = 'C:\\Users\\x\\AppData\\Local\\Claude-3p\\zh-plus\\copy\\app';
  assert.equal(shouldAutoApply(undefined, root), true);
  assert.equal(shouldAutoApply(null, root), true);
  assert.equal(shouldAutoApply('C:\\Program Files\\WindowsApps\\Claude_19_x64__x\\app\\Claude.exe\n', root), true);
  assert.equal(shouldAutoApply('C:\\Users\\x\\AppData\\Local\\Claude-3p\\zh-plus\\copy\\app\\claude.exe\n', root), false);
});

test('副本路径判断需要目录边界', async () => {
  const { shouldAutoApply } = await import('../index.mjs');
  const root = 'C:\\Users\\u\\AppData\\Local\\Claude-3p\\zh-plus\\copy\\app';
  assert.equal(shouldAutoApply([root + '\\claude.exe'], root), false);
  assert.equal(shouldAutoApply([root + '-old\\claude.exe'], root), true);
  assert.equal(shouldAutoApply([root + '-old\\claude.exe', 'C:\\Program Files\\WindowsApps\\Claude_19_x64__x\\app\\Claude.exe'], root), true);
});

test('版本归一化：尾部 .0 不影响更新判断', async () => {
  const { normalizeVersion } = await import('../index.mjs');
  assert.equal(normalizeVersion('19.39161.4'), '19.39161.4');
  assert.equal(normalizeVersion('19.39161.4.0'), '19.39161.4');
  assert.equal(normalizeVersion('19.39161.4'), normalizeVersion('19.39161.4.0'));
  assert.equal(normalizeVersion('Claude 19.39161.4'), '19.39161.4');
  assert.equal(normalizeVersion(''), null);
});
