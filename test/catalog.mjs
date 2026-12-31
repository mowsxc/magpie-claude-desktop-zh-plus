import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { loadVerified, buildResponses, syncCatalogs, checkLocale, cleanCatalogDir, findClaudePackage, isClaudePackageDir, claudeResourcesPath, claudeExecutablePath, readBundledShell } from '../lib/catalog.mjs';
import { readAsarFile, readAsarFiles, readAsarHeader, listAsarDir } from '../lib/asar.mjs';

const require = createRequire(import.meta.url);

const sha = (value) => crypto.createHash('sha256').update(value).digest('hex');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'zhplus-cat-'));

function makePlatformInstall(root, platform) {
  const executable = platform === 'win32'
    ? path.join(root, 'app', 'Claude.exe')
    : platform === 'darwin'
      ? path.join(root, 'Contents', 'MacOS', 'Claude')
      : path.join(root, 'claude-desktop');
  const resources = platform === 'win32'
    ? path.join(root, 'app', 'resources')
    : platform === 'darwin'
      ? path.join(root, 'Contents', 'Resources')
      : path.join(root, 'resources');
  fs.mkdirSync(path.dirname(executable), { recursive: true });
  fs.mkdirSync(resources, { recursive: true });
  fs.writeFileSync(executable, 'fixture');
  fs.writeFileSync(path.join(resources, 'app.asar'), 'fixture');
  return { executable, resources };
}

test('Claude 安装发现：Store 与下载版 MSIX 的发布者后缀不同仍按 Appx 结构识别', () => {
  const dir = tmp();
  const windowsApps = path.join(dir, 'WindowsApps');
  const store = path.join(windowsApps, 'Claude_1.0.0.0_x64__storepublisher');
  const downloaded = path.join(windowsApps, 'Claude_1.0.1.0_x64__sideloadpublisher');
  makePlatformInstall(store, 'win32');
  makePlatformInstall(downloaded, 'win32');
  assert.equal(isClaudePackageDir(store, 'win32'), true);
  assert.equal(findClaudePackage(windowsApps, { platform: 'win32', runtime: false }), downloaded);
});

test('Claude 安装发现：旧版 Windows per-user Setup 目录仍可定位', () => {
  const dir = tmp();
  const legacy = path.join(dir, 'AnthropicClaude', 'app-1.2.3.4');
  makePlatformInstall(legacy, 'win32');
  assert.equal(findClaudePackage(path.join(dir, 'WindowsApps'), { platform: 'win32', runtime: false, env: { LOCALAPPDATA: dir, ProgramFiles: dir }, home: dir }), legacy);
});

test('Claude 安装发现：macOS 应用包和 Linux 官方 deb 路径可解析', () => {
  const dir = tmp();
  const macHome = path.join(dir, 'mac-home');
  const macApp = path.join(macHome, 'Applications', 'Claude.app');
  makePlatformInstall(macApp, 'darwin');
  assert.equal(findClaudePackage(undefined, { platform: 'darwin', home: macHome }), macApp);
  assert.equal(claudeResourcesPath(macApp, 'darwin'), path.join(macApp, 'Contents', 'Resources'));
  assert.equal(path.basename(claudeExecutablePath(macApp, 'darwin')), 'Claude');

  const linuxApp = path.join(dir, 'usr', 'lib', 'claude-desktop');
  makePlatformInstall(linuxApp, 'linux');
  assert.equal(findClaudePackage(undefined, { platform: 'linux', roots: [linuxApp] }), linuxApp);
  assert.equal(claudeResourcesPath(linuxApp, 'linux'), path.join(linuxApp, 'resources'));
  assert.equal(path.basename(claudeExecutablePath(linuxApp, 'linux')), 'claude-desktop');
});

test('候选 macOS/Linux 安装布局 fixture 可读取 app.asar 壳层译文（不代表实机支持）', () => {
  const dir = tmp();
  const macApp = path.join(dir, 'Claude.app');
  const linuxApp = path.join(dir, 'claude-desktop');
  makePlatformInstall(macApp, 'darwin');
  makePlatformInstall(linuxApp, 'linux');
  makeAsar(path.join(macApp, 'Contents', 'Resources', 'app.asar'), { 'resources/i18n/zh-Hans.json': '{"shell":"macOS"}' });
  makeAsar(path.join(linuxApp, 'resources', 'app.asar'), { 'resources/i18n/zh-Hans.json': '{"shell":"Linux"}' });
  assert.deepEqual(readBundledShell('zh-Hans', macApp, 'darwin'), { shell: 'macOS' });
  assert.deepEqual(readBundledShell('zh-Hans', linuxApp, 'linux'), { shell: 'Linux' });
});

function writeCatalog(dir, map) {
  fs.mkdirSync(dir, { recursive: true });
  const hash = sha(JSON.stringify(map));
  fs.writeFileSync(path.join(dir, `${hash}.json`), JSON.stringify(map));
  return hash;
}

function makeAsar(file, files) {
  const tree = { files: {} };
  const chunks = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const parts = name.split('/');
    let node = tree;
    for (const part of parts.slice(0, -1)) node = node.files[part] ??= { files: {} };
    const data = Buffer.from(content);
    node.files[parts.at(-1)] = { size: data.length, offset: String(offset), integrity: { algorithm: 'SHA256', hash: sha(data), blockSize: 4194304, blocks: [sha(data)] } };
    chunks.push(data);
    offset += data.length;
  }
  const json = Buffer.from(JSON.stringify(tree));
  const padded = Math.ceil(json.length / 4) * 4;
  const header = Buffer.alloc(16 + padded);
  header.writeUInt32LE(4, 0);
  header.writeUInt32LE(padded + 8, 4);
  header.writeUInt32LE(padded + 4, 8);
  header.writeUInt32LE(json.length, 12);
  json.copy(header, 16);
  fs.writeFileSync(file, Buffer.concat([header, ...chunks]));
}

test('译文校验：正确通过，被改动或结构不对的一律跳过', () => {
  const dir = tmp();
  const good = writeCatalog(path.join(dir, 'ok'), { a: '你好', b: '世界' });
  assert.equal(loadVerified(path.join(dir, 'ok')).hash, good);

  fs.mkdirSync(path.join(dir, 'tampered'));
  fs.writeFileSync(path.join(dir, 'tampered', `${good}.json`), JSON.stringify({ a: '你好', b: '被改过' }));
  assert.equal(loadVerified(path.join(dir, 'tampered')), null);

  const bad = { a: 1 };
  fs.mkdirSync(path.join(dir, 'nonstring'));
  fs.writeFileSync(path.join(dir, 'nonstring', `${sha(JSON.stringify(bad))}.json`), JSON.stringify(bad));
  assert.equal(loadVerified(path.join(dir, 'nonstring')), null);
  assert.equal(loadVerified(path.join(dir, 'does-not-exist')), null);
});

test('译文校验：locale 只接受白名单，防止路径拼接', () => {
  assert.equal(checkLocale('zh-Hans'), 'zh-Hans');
  assert.throws(() => checkLocale('../x'));
  assert.throws(() => checkLocale('en-US'));
});

test('asar：按路径读取、列目录、校验失败时报错', () => {
  const dir = tmp();
  const file = path.join(dir, 'a.asar');
  makeAsar(file, { 'resources/i18n/zh-Hans.json': '{"x":"壳层"}', 'resources/i18n/zh-Hant.json': '{}' });
  assert.match(readAsarHeader(file).toString('utf8'), /zh-Hans\.json/);
  assert.equal(readAsarFile(file, 'resources/i18n/zh-Hans.json').toString('utf8'), '{"x":"壳层"}');
  const files = readAsarFiles(file, ['resources/i18n/zh-Hans.json', 'resources/i18n/missing.json']);
  assert.equal(files.get('resources/i18n/zh-Hans.json').toString('utf8'), '{"x":"壳层"}');
  assert.equal(files.get('resources/i18n/missing.json'), null);
  assert.deepEqual(listAsarDir(file, 'resources/i18n').sort(), ['zh-Hans.json', 'zh-Hant.json']);
  assert.throws(() => readAsarFile(file, 'resources/i18n/nope.json'));

  const raw = fs.readFileSync(file);
  raw[raw.length - 5] ^= 0xff;
  fs.writeFileSync(file, raw);
  assert.throws(() => readAsarFile(file, 'resources/i18n/zh-Hant.json').length && readAsarFile(file, 'resources/i18n/zh-Hans.json'), /校验失败|asar/);
});

test('生成回包：壳层译文并入基础译文且冲突以壳层为准，动态译文原样', () => {
  const dir = tmp();
  writeCatalog(path.join(dir, 'catalogs', 'zh-Hans', 'base'), { only: '基础', both: '基础版' });
  writeCatalog(path.join(dir, 'catalogs', 'zh-Hans', 'dynamic'), { d: '动态' });
  const pkg = path.join(dir, 'Claude_1.0.0.0_x64__x');
  fs.mkdirSync(path.join(pkg, 'app', 'resources'), { recursive: true });
  makeAsar(path.join(pkg, 'app', 'resources', 'app.asar'), { 'resources/i18n/zh-Hans.json': JSON.stringify({ both: '壳层版', shell: '壳层' }) });

  const out = buildResponses({ directory: dir, locale: 'zh-Hans', packageDir: pkg, bundledDirectory: path.join(dir, 'no-bundled') });
  assert.deepEqual(JSON.parse(out.base), { only: '基础', both: '壳层版', shell: '壳层' });
  assert.deepEqual(JSON.parse(out.dynamic), { d: '动态' });
  assert.equal(out.info.shellKeys, 2);
  assert.equal(out.info.baseKeys, 3);
});

test('同步：从旧缓存复制已校验的译文，重复同步不再复制', () => {
  const dir = tmp();
  const result = syncCatalogs({ directory: dir, locale: 'zh-Hans' });
  for (const kind of ['base', 'dynamic']) assert.ok(['copied', 'unchanged', 'missing'].includes(result[kind].action));
  if (result.base.action === 'copied') {
    assert.equal(syncCatalogs({ directory: dir, locale: 'zh-Hans' }).base.action, 'unchanged');
    assert.equal(loadVerified(path.join(dir, 'catalogs', 'zh-Hans', 'base')).hash, result.base.hash);
  }
});

test('译文包：pluginVersion 与插件版本不符时跳过', () => {
  const dir = tmp();
  const map = { a: '你好' };
  const hash = sha(JSON.stringify(map));
  const file = path.join(dir, `${hash}.json`);
  fs.writeFileSync(file, JSON.stringify(map));
  fs.writeFileSync(`${file}.meta.json`, JSON.stringify({ pluginVersion: '0.0.0' }));
  assert.equal(loadVerified(dir), null);
  fs.unlinkSync(`${file}.meta.json`);
  assert.equal(loadVerified(dir).hash, hash);
});

test('清理旧译文包：保留当前有效包，删除多余包', () => {
  const dir = tmp();
  const base = path.join(dir, 'catalogs', 'zh-Hans', 'base');
  const good = writeCatalog(base, { a: '你好' });
  const old = writeCatalog(base, { b: '旧包' });
  fs.utimesSync(path.join(base, `${old}.json`), new Date(Date.now() - 10000), new Date(Date.now() - 10000));
  const removed = cleanCatalogDir({ directory: dir, locale: 'zh-Hans' });
  assert.ok(removed.some((f) => f.includes(old)));
  assert.ok(fs.existsSync(path.join(base, `${good}.json`)));
  assert.ok(!fs.existsSync(path.join(base, `${old}.json`)));
});

test('清理旧译文包：无有效包时至少保留一个回退', () => {
  const dir = tmp();
  const base = path.join(dir, 'catalogs', 'zh-Hans', 'base');
  const only = writeCatalog(base, { a: '你好' });
  fs.writeFileSync(path.join(base, `${only}.meta.json`), JSON.stringify({ pluginVersion: '0.0.0' }));
  const removed = cleanCatalogDir({ directory: dir, locale: 'zh-Hans' });
  assert.equal(removed.length, 0);
  assert.ok(fs.existsSync(path.join(base, `${only}.json`)));
});

test('随包译文：目标句与开发者菜单已补译且 hash/版本一致', () => {
  const dir = fileURLToPath(new URL('../catalogs/zh-Hans/base', import.meta.url));
  const verified = loadVerified(dir);
  assert.ok(verified, '随包 base 译文通过校验');
  assert.equal(verified.pluginVersion, require('../package.json').version);
  const zh = (s) => s && /[一-鿿]/.test(s);
  // 用户点名的设置页文案与开发者菜单关键项都应有中文
  assert.ok(Object.values(verified.map).some((v) => v.includes('在此电脑上保存并使用笔记')));
  assert.ok(Object.values(verified.map).some((v) => v === '切换开发者工具'));
  assert.ok(Object.values(verified.map).some((v) => v === '显示开发者工具'));
  assert.ok(Object.values(verified.map).every((v) => typeof zh(v) === 'boolean'));
});

test('Setup 与 Settings 译文区分：Setup(第三方推理配置)不译作"设置"', () => {
  const dir = fileURLToPath(new URL('../catalogs/zh-Hans/base', import.meta.url));
  const verified = loadVerified(dir);
  assert.ok(verified);
  // Settings 保持"设置"，Setup(dvr19kcO16) 必须是"配置"，避免头像菜单两个"设置"误导
  assert.equal(verified.map['D3idYvSLF9'], '设置');
  assert.equal(verified.map['dvr19kcO16'], '配置');
});
