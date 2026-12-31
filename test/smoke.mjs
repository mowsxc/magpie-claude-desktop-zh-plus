import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ClaudeZhPlus as plugin } from '../index.mjs';
import { createRequire } from 'node:module';
import { createConfigStore } from '../lib/config.mjs';
import { appSupportDirectory } from '../lib/paths.mjs';
const require = createRequire(import.meta.url);

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'zhplus-'));

test('状态目录默认值遵循 Windows、macOS 和 XDG 路径约定', () => {
  assert.equal(appSupportDirectory('win32', { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' }, 'C:\\Users\\u'), 'C:\\Users\\u\\AppData\\Local');
  assert.equal(appSupportDirectory('darwin', {}, '/Users/u'), '/Users/u/Library/Application Support');
  assert.equal(appSupportDirectory('linux', {}, '/home/u'), '/home/u/.config');
  assert.equal(appSupportDirectory('linux', { XDG_CONFIG_HOME: '/mnt/profile/config' }, '/home/u'), '/mnt/profile/config');
});

test('旧 zh-Hant 配置迁移到 zh-Hans 并保留其他设置', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ ui: { locale: 'zh-Hant', enabled: false, debugPort: 9333 } }));
  const config = createConfigStore(dir).get();
  assert.deepEqual(config.ui, { locale: 'zh-Hans', enabled: false, autoApply: true, debugPort: 9333 });
});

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
    await assert.rejects(
      () => api.tool.claude_zh_plus_config.execute({ patch: { ui: { locale: 'zh-Hant' } } }),
      /zh-Hans/,
      '没有随包提供完整繁体基础译文时必须明确拒绝该 locale'
    );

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

const COPY_ROOT = path.join('TEST_ROOT', 'AppData', 'Local', 'Claude-3p', 'zh-plus', 'copy', 'app');
const OFFICIAL_EXE = path.join('TEST_ROOT', 'Program Files', 'WindowsApps', 'Claude_19_x64__x', 'app', 'Claude.exe')

test('运行副本时不启动注入守护', async () => {
  const { shouldAutoApply } = await import('../index.mjs');
  const dir = tmp();
  const copyRoot = path.join(dir, 'Claude-3p', 'zh-plus', 'copy', 'app');
  fs.mkdirSync(path.join(copyRoot, 'resources'), { recursive: true });
  fs.writeFileSync(path.join(copyRoot, 'Claude.exe'), 'fixture');
  fs.writeFileSync(path.join(copyRoot, 'resources', 'app.asar'), 'fixture');
  const copy = path.join(copyRoot, 'Claude.exe');
  assert.equal(shouldAutoApply([copy], copyRoot), false, '真实副本目录结构不能被误认成官方 AppX 包');
  assert.equal(shouldAutoApply([OFFICIAL_EXE], COPY_ROOT), true);
  assert.equal(shouldAutoApply([copy, OFFICIAL_EXE], copyRoot), true);
  assert.equal(shouldAutoApply([], COPY_ROOT), true);
});

test('运行模式判断容忍非数组输入', async () => {
  const { shouldAutoApply } = await import('../index.mjs');
  assert.equal(shouldAutoApply(undefined, COPY_ROOT), true);
  assert.equal(shouldAutoApply(null, COPY_ROOT), true);
  assert.equal(shouldAutoApply(OFFICIAL_EXE + '\n', COPY_ROOT), true);
  assert.equal(shouldAutoApply(path.join(COPY_ROOT, 'claude.exe') + '\n', COPY_ROOT), false);
});

test('副本路径判断需要目录边界', async () => {
  const { shouldAutoApply } = await import('../index.mjs');
  const root = path.join('TEST_ROOT', 'copy', 'app');
  assert.equal(shouldAutoApply([root + path.sep + 'claude.exe'], root), false);
  assert.equal(shouldAutoApply([root + '-old' + path.sep + 'claude.exe'], root), true);
  assert.equal(shouldAutoApply([root + '-old' + path.sep + 'claude.exe', OFFICIAL_EXE], root), true);
});

test('版本归一化：尾部 .0 不影响更新判断', async () => {
  const { normalizeVersion } = await import('../index.mjs');
  assert.equal(normalizeVersion('19.39161.4'), '19.39161.4');
  assert.equal(normalizeVersion('19.39161.4.0'), '19.39161.4');
  assert.equal(normalizeVersion('19.39161.4'), normalizeVersion('19.39161.4.0'));
  assert.equal(normalizeVersion('Claude 19.39161.4'), '19.39161.4');
  assert.equal(normalizeVersion(''), null);
});
