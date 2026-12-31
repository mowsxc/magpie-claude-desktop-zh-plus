import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { packAsar, headerHash, parseAsar, whitelistTargets, patchExe, patchExeHash, exeHash, status, patchedApp, setDefaultLocale, remove, apply, stopApp } from '../lib/copy/zh.js';
import { readAsarFile } from '../lib/asar.mjs';

const NEEDLE = '"pt-BR","id-ID"]';
const REPLACE = '"pt-BR","id-ID","zh-Hans"]';

function makeAsar(file) {
  const js = Buffer.from(`const locales=${NEEDLE};`, 'utf8');
  const header = { files: { assets: { files: { 'shared.js': { size: js.length, offset: '0' } } } } };
  let jsonText = JSON.stringify(header);
  while (Buffer.byteLength(jsonText) % 4 !== 2) jsonText += ' ';
  const jsonSize = Buffer.byteLength(jsonText);
  const base = jsonSize + 18;
  const out = Buffer.alloc(base + js.length);
  out.writeUInt32LE(4, 0);
  out.writeUInt32LE(jsonSize + 10, 4);
  out.writeUInt32LE(jsonSize + 6, 8);
  out.writeUInt32LE(jsonSize, 12);
  out.write(jsonText, 16, 'utf8');
  js.copy(out, base);
  fs.writeFileSync(file, out);
  return js;
}

test('副本核心：asar 加中文资源与白名单后偏移有效、头部哈希稳定', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhplus-copy-'));
  const src = path.join(dir, 'ion-dist.asar');
  const out = path.join(dir, 'new.asar');
  makeAsar(src);
  const ar = parseAsar(src);
  assert.deepEqual(whitelistTargets(ar).map((t) => t.path), ['/assets/shared.js']);

  const zh = Buffer.from('{"hello":"你好"}', 'utf8');
  const res = packAsar(src, out, {
    add: [{ path: 'i18n/zh-Hans.json', data: zh }],
    patchJs: ['/assets/shared.js']
  });
  assert.equal(res.added, 2);
  assert.equal(res.patched, 1);
  assert.match(fs.readFileSync(out).toString('utf8'), /zh-Hans/);

  const packed = parseAsar(out);
  const entry = packed.header.files.i18n.files['zh-Hans.json'];
  const start = packed.base + Number(entry.offset);
  assert.equal(fs.readFileSync(out).subarray(start, start + entry.size).toString('utf8'), zh.toString('utf8'));
  const jsEntry = packed.header.files.assets.files['shared.js'];
  const jsStart = packed.base + Number(jsEntry.offset);
  assert.match(fs.readFileSync(out).subarray(jsStart, jsStart + jsEntry.size).toString('utf8'), /zh-Hans/);
  assert.match(headerHash(out), /^[a-f0-9]{64}$/);
  const priorHeaderHash = headerHash(out);
  packAsar(out, out, { add: [{ path: 'i18n/dynamic/zh-Hans.json', data: Buffer.from('{}') }] });
  assert.notEqual(headerHash(out), priorHeaderHash, '同路径重写必须立即刷新头部哈希缓存');
});

test('副本核心：exe 内嵌 asar 哈希可被替换且可读取', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhplus-copy-'));
  const exe = path.join(dir, 'claude.exe');
  const anchor = '"file":"resources\\\\ion-dist.asar","alg":"SHA256","value":"';
  const old = 'a'.repeat(64);
  const next = 'b'.repeat(64);
  fs.writeFileSync(exe, Buffer.from('prefix' + anchor + old + 'suffix', 'latin1'));
  assert.equal(exeHash(exe).hash, old);
  const changed = patchExe(exe, next);
  assert.equal(changed.changed, true);
  assert.equal(exeHash(exe).hash, next);
  assert.equal(patchExe(exe, next).changed, false);
});

test('副本状态包含官方更新信息', () => {
  const s = status();
  assert.ok(s.update);
  assert.ok('lastSeenVersion' in s.update);
  assert.ok('staged' in s.update);
  assert.ok('appliedTimes' in s.update);
});

function makeAsarWithText(file, relPath, text) {
  const js = Buffer.from(text, 'utf8');
  const parts = relPath.split('/').filter(Boolean);
  const leaf = parts.pop();
  let node = { files: {} };
  let cursor = node;
  for (const part of parts) { cursor.files[part] = { files: {} }; cursor = cursor.files[part]; }
  cursor.files[leaf] = { size: js.length, offset: '0' };
  let jsonText = JSON.stringify(node);
  while (Buffer.byteLength(jsonText) % 4 !== 2) jsonText += ' ';
  const jsonSize = Buffer.byteLength(jsonText);
  const base = jsonSize + 18;
  const out = Buffer.alloc(base + js.length);
  out.writeUInt32LE(4, 0);
  out.writeUInt32LE(jsonSize + 10, 4);
  out.writeUInt32LE(jsonSize + 6, 8);
  out.writeUInt32LE(jsonSize, 12);
  out.write(jsonText, 16, 'utf8');
  js.copy(out, base);
  fs.writeFileSync(file, out);
}

test('packAsar 通用精确替换：每个 from 恰好一次，命中 0 或多次报错', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhplus-patch-'));
  const src = path.join(dir, 'app.asar');
  const out = path.join(dir, 'new.asar');
  const rel = 'menu.js';
  makeAsarWithText(src, rel, 'a("Enable Main Process Debugger"); b("Record Performance Trace");');
  const res = packAsar(src, out, {
    patches: [
      { path: rel, from: 'Enable Main Process Debugger', to: '启用主进程调试器' },
      { path: rel, from: 'Record Performance Trace', to: '记录性能跟踪' },
    ]
  });
  assert.equal(res.patched, 0);
  const packed = parseAsar(out);
  const entry = packed.header.files[rel];
  const text = fs.readFileSync(out).subarray(packed.base + Number(entry.offset), packed.base + Number(entry.offset) + entry.size).toString('utf8');
  assert.match(text, /启用主进程调试器/);
  assert.match(text, /记录性能跟踪/);
  assert.doesNotMatch(text, /Enable Main Process Debugger/);
  assert.throws(() => packAsar(src, path.join(dir, 'bad.asar'), {
    patches: [{ path: rel, from: '不存在', to: 'x' }]
  }), /want 1 hit/);
});

test('exe 状态扫描跨 1 MiB 边界并按文件变更刷新缓存', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhplus-exe-scan-'));
  const exe = path.join(dir, 'large.exe');
  const anchor = '"file":"resources\\\\ion-dist.asar","alg":"SHA256","value":"';
  const marker = Buffer.from(anchor, 'latin1');
  const offset = 1024 * 1024 - 7;
  const buffer = Buffer.alloc(1024 * 1024 + 512, 0x41);
  buffer.write(anchor + 'c'.repeat(64), offset, 'latin1');
  fs.writeFileSync(exe, buffer);
  fs.utimesSync(exe, new Date('2025-01-01T00:00:00Z'), new Date('2025-01-01T00:00:00Z'));
  assert.deepEqual(exeHash(exe), { hash: 'c'.repeat(64), at: offset + marker.length });
  buffer.write(anchor + 'd'.repeat(64), offset, 'latin1');
  fs.writeFileSync(exe, buffer);
  fs.utimesSync(exe, new Date('2025-01-02T00:00:00Z'), new Date('2025-01-02T00:00:00Z'));
  assert.deepEqual(exeHash(exe), { hash: 'd'.repeat(64), at: offset + marker.length });
});

test('副本停止失败时拒绝删除文件', () => {
  assert.throws(() => remove({ stop: () => false }), /已保留副本文件/);
});

test('重建停止失败时，在复制或修改文件前退出', () => {
  let stopCalls = 0;
  assert.throws(() => apply({
    resolveInstall: () => ({ package: 'fixture', app: 'unused' }),
    stop: () => { stopCalls += 1; return false; },
  }), /已中止重建/);
  assert.equal(stopCalls, 1);
});

test('副本进程枚举异常时停止确认失败，不会按空列表继续', () => {
  let killCalls = 0;
  assert.equal(stopApp({ list: () => { throw new Error('query failed') }, kill: () => { killCalls += 1 }, timeoutMs: 0 }), false);
  assert.equal(killCalls, 0);
  assert.equal(stopApp({ list: () => [], kill: () => {}, timeoutMs: 0 }), true);
});

test('开发者菜单五项 label 都有中文替换', () => {
  const src = fs.readFileSync(new URL('../lib/copy/zh.js', import.meta.url), 'utf8');
  for (const zh of ['启用主进程调试器', '记录性能跟踪', '记录渲染跟踪', '写入主进程堆快照', '记录内存跟踪']) {
    assert.ok(src.includes(zh), zh + ' 在替换表中');
  }
  assert.match(src, /app\.asar/);
  assert.match(src, /patchMainAppMenu/);
});

test('patchExeHash 支持 app.asar 条目，独立于 ion-dist', () => {
  const src = fs.readFileSync(new URL('../lib/copy/zh.js', import.meta.url), 'utf8');
  assert.match(src, /APP_ASAR_ANCHOR/);
  assert.match(src, /patchExeHash\(exe, APP_ASAR_ANCHOR, headerHash\(asar\)/);
  // 真实行为：伪造一个 exe，含 app.asar 与 ion-dist 两条目，只改 app.asar 那条
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhplus-appseal-'));
  const exe = path.join(dir, 'claude.exe');
  const appAnchor = '"file":"resources\\\\app.asar","alg":"SHA256","value":"';
  const ionAnchor = '"file":"resources\\\\ion-dist.asar","alg":"SHA256","value":"';
  const oldApp = 'a'.repeat(64), oldIon = 'b'.repeat(64), newApp = 'c'.repeat(64);
  fs.writeFileSync(exe, Buffer.from(appAnchor + oldApp + '|' + ionAnchor + oldIon, 'latin1'));
  const r = patchExeHash(exe, appAnchor, newApp, 'app.asar');
  assert.equal(r.changed, true);
  const text = fs.readFileSync(exe, 'latin1');
  assert.ok(text.includes(appAnchor + newApp));
  assert.ok(text.includes(ionAnchor + oldIon), 'ion-dist 条目不受影响');
});

test('frame 公告中文：目录、meta 声明与哈希算法', () => {
  const src = fs.readFileSync(new URL('../lib/copy/zh.js', import.meta.url), 'utf8');
  assert.match(src, /i18n\/frame-shell\/zh-Hans\.json/, 'frame 中文 catalog 路径');
  assert.match(src, /data-shipped/, 'frame data-shipped 声明');
  assert.match(src, /data-catalogs/, 'frame data-catalogs 声明');
  assert.match(src, /sha256\(frameCatalog\)\.slice\(0, 8\)/, '哈希取前 8 位');
  // 真实副本（若已构建）：frame 目录含 zh-Hans 且公告 key 有中文
  const base = path.join(patchedApp(), 'resources', 'ion-dist.asar');
  if (fs.existsSync(base)) {
    const z = JSON.parse(readAsarFile(base, 'i18n/frame-shell/zh-Hans.json').toString('utf8'));
    assert.ok(String(z['leowGJI2n/']).includes('停止连接到某些较旧的服务器'));
    const html = readAsarFile(base, 'frame-shell.html').toString('utf8');
    assert.match(html, /data-shipped="[^"]*zh-Hans"/);
    assert.match(html, /data-catalogs="[^"]*,zh-Hans:[a-f0-9]{8}"/);
  }
});

test('deprecation 报告正文按文案动态定位并替换', () => {
  const src = fs.readFileSync(new URL('../lib/copy/zh.js', import.meta.url), 'utf8');
  assert.match(src, /findHardcodedPatches/);
  assert.match(src, /Stops working as early as/);
  assert.match(src, /Server with only the original Diffie-Hellman/);
  assert.match(src, /commands in chats and tasks will not connect/);
  assert.match(src, /reportPatches/, 'repack 时应用报告补丁');
  assert.doesNotMatch(src, /index\.chunk-[a-z0-9]+\.js|assets\/v1\/[A-Za-z0-9_-]+\.js/);
});

test('setDefaultLocale 把 config.json 的 locale 设为目标语言并保留其它字段', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhplus-locale-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ locale: 'en-US', updaterLastSeenVersion: '19.1', windowSize: 42 }));
  assert.equal(setDefaultLocale('zh-Hans', file), true);
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(cfg.locale, 'zh-Hans');
  assert.equal(cfg.updaterLastSeenVersion, '19.1');
  assert.equal(cfg.windowSize, 42);
  // 已是目标语言则不重写
  assert.equal(setDefaultLocale('zh-Hans', file), false);
  // 文件不存在不报错
  assert.equal(setDefaultLocale('zh-Hans', path.join(dir, 'none.json')), false);
});
