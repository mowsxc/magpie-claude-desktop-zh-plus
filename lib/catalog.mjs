import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { localAppData } from './paths.mjs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const pluginVersion = () => require('../package.json').version;
import { readAsarFile } from './asar.mjs';

export const LEGACY_CATALOG_ROOT = path.join(localAppData, 'claude-desktop-3p-zh', 'catalogs');
import { UI_LOCALES as LOCALES } from './config.mjs';
export { LOCALES };
const KINDS = ['base', 'dynamic'];
const NAME = /^([0-9a-f]{64})\.json$/;

export function checkLocale(locale) {
  if (!LOCALES.includes(locale)) throw new Error(`locale 必须是 ${LOCALES.join('/')} 之一`);
  return locale;
}

import { sha256 } from './hash.mjs';

export function loadVerified(dir) {
  let names;
  try { names = fs.readdirSync(dir); } catch { return null; }
  const candidates = [];
  for (const name of names) {
    const match = NAME.exec(name);
    if (!match) continue;
    let mtime = 0;
    try { mtime = fs.statSync(path.join(dir, name)).mtimeMs; } catch { /* 按 0 处理 */ }
    candidates.push({ name, hash: match[1], mtime });
  }
  candidates.sort((a, b) => b.mtime - a.mtime);
  for (const candidate of candidates) {
    try {
      const file = path.join(dir, candidate.name);
      const map = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!map || typeof map !== 'object' || Array.isArray(map)) continue;
      const values = Object.values(map);
      if (!values.length || values.some((v) => typeof v !== 'string')) continue;
      if (sha256(JSON.stringify(map)) !== candidate.hash) continue;
      let meta = null;
      try { meta = JSON.parse(fs.readFileSync(`${file}.meta.json`, 'utf8')); } catch { /* 旧包没有 meta */ }
      if (meta?.pluginVersion && meta.pluginVersion !== pluginVersion()) continue;
      return { map, hash: candidate.hash, file, keys: values.length, pluginVersion: meta?.pluginVersion ?? null, source: meta?.source ?? null };
    } catch { /* 换下一个候选 */ }
  }
  return null;
}

const ownDir = (directory, locale, kind) => path.join(directory, 'catalogs', checkLocale(locale), kind);
const bundledRoot = fileURLToPath(new URL('../', import.meta.url));
const bundledDir = (locale, kind, root = bundledRoot) => path.join(root, 'catalogs', checkLocale(locale), kind);
const legacyDir = (locale, kind) => path.join(LEGACY_CATALOG_ROOT, checkLocale(locale), kind);

export function cleanCatalogDir({ directory, locale, keep = 1 }) {
  const removed = [];
  for (const kind of KINDS) {
    const dir = ownDir(directory, locale, kind);
    const active = loadVerified(dir);
    let names;
    try { names = fs.readdirSync(dir); } catch { continue; }
    const candidates = names.filter((name) => NAME.test(name)).sort((a, b) => {
      const ma = fs.statSync(path.join(dir, a)).mtimeMs;
      const mb = fs.statSync(path.join(dir, b)).mtimeMs;
      return mb - ma;
    });
    let kept = 0;
    for (const name of candidates) {
      const file = path.join(dir, name);
      const valid = name === active?.file?.split(/[\\/]/).pop();
      if (!active && kept === 0) { kept += 1; continue; }
      if (valid && kept < keep) { kept += 1; continue; }
      try { fs.unlinkSync(file); } catch { continue; }
      try { fs.unlinkSync(`${file}.meta.json`); } catch { /* 没有 meta */ }
      removed.push(path.join(kind, name));
    }
  }
  return removed;
}

export function syncCatalogs({ directory, locale, log = () => {} }) {
  const result = {};
  for (const kind of KINDS) {
    const own = loadVerified(ownDir(directory, locale, kind));
    const bundled = loadVerified(bundledDir(locale, kind));
    const legacy = loadVerified(legacyDir(locale, kind));
    const source = bundled ?? legacy;
    if (source && (!own || own.hash !== source.hash)) {
      const target = ownDir(directory, locale, kind);
      fs.mkdirSync(target, { recursive: true });
      const file = path.join(target, `${source.hash}.json`);
      fs.writeFileSync(`${file}.tmp`, fs.readFileSync(source.file));
      fs.renameSync(`${file}.tmp`, file);
      log('catalog-synced', kind, source.hash.slice(0, 12), source.keys);
      result[kind] = { action: 'copied', hash: source.hash, keys: source.keys };
    } else if (own) {
      result[kind] = { action: 'unchanged', hash: own.hash, keys: own.keys };
    } else {
      result[kind] = { action: 'missing' };
    }
  }
  return result;
}

export function loadCatalog({ directory, locale, bundledDirectory = bundledRoot }) {
  const out = {};
  for (const kind of KINDS) {
    out[kind] = loadVerified(bundledDir(locale, kind, bundledDirectory))
      ?? loadVerified(ownDir(directory, locale, kind))
      ?? loadVerified(legacyDir(locale, kind));
  }
  return out;
}

// Appx 包名前缀由发布者决定，重装后可能变化；定位只依赖结构特征。
const PACKAGE_DIR = /^([^\\/]+)_(\d+(?:\.\d+)*)_(x64|arm64)__([A-Za-z0-9]+)$/i;

export function isClaudePackageDir(dir) {
  try {
    return fs.statSync(path.join(dir, 'app', 'Claude.exe')).isFile()
      && fs.statSync(path.join(dir, 'app', 'resources', 'app.asar')).isFile();
  } catch { return false; }
}

function compareVersions(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const diff = (b[i] ?? 0) - (a[i] ?? 0);
    if (diff) return diff;
  }
  return 0;
}

export function findClaudePackage(root = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'WindowsApps'), options = {}) {
  const normalize = (value) => String(value || '').toLowerCase().replaceAll('/', '\\');
  const candidates = [];
  const add = (dir, priority) => {
    if (!dir) return;
    let abs;
    try { abs = path.resolve(String(dir).trim()); } catch { return; }
    if (!isClaudePackageDir(abs)) return;
    if (candidates.some((entry) => normalize(entry.dir) === normalize(abs))) return;
    const match = PACKAGE_DIR.exec(path.basename(abs));
    candidates.push({ dir: abs, version: match ? match[2].split('.').map(Number) : [], priority });
  };

  if ((options.runtime ?? process.platform === 'win32')) {
    // Appx 清单身份（Name 仍为 Claude，与包名前缀无关）。
    try {
      const script = '$ErrorActionPreference="SilentlyContinue"; Get-AppxPackage -Name Claude | ForEach-Object { $_.InstallLocation }';
      const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
      for (const line of String(output).split(/\r?\n/)) add(line.trim(), 2);
    } catch { /* 查询失败按目录回退 */ }
    // 运行中进程路径反推包目录。
    try {
      const script = '$ErrorActionPreference="SilentlyContinue"; Get-CimInstance Win32_Process -Filter "Name=\'claude.exe\'" | ForEach-Object { $_.ExecutablePath }';
      const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
      const prefix = `${normalize(root)}\\`;
      for (const line of String(output).split(/\r?\n/)) {
        const pathLower = normalize(line);
        const index = pathLower.indexOf(prefix);
        if (index < 0) continue;
        const first = pathLower.slice(index + prefix.length).split('\\')[0];
        if (first) add(path.join(root, first), 1);
      }
    } catch { /* 查询失败按目录回退 */ }
  }

  let names;
  try { names = fs.readdirSync(root); } catch { names = []; }
  for (const name of names) {
    if (PACKAGE_DIR.test(name)) add(path.join(root, name), 0);
  }
  candidates.sort((a, b) => (b.priority - a.priority) || compareVersions(a.version, b.version));
  return candidates[0]?.dir ?? null;
}


export function readBundledShell(locale, packageDir = findClaudePackage()) {
  if (!packageDir) return null;
  try {
    const buffer = readAsarFile(path.join(packageDir, 'app', 'resources', 'app.asar'), `resources/i18n/${checkLocale(locale)}.json`);
    const map = JSON.parse(buffer.toString('utf8'));
    return map && typeof map === 'object' && !Array.isArray(map) ? map : null;
  } catch {
    return null;
  }
}

export function buildResponses({ directory, locale, packageDir, bundledDirectory = bundledRoot }) {
  const catalog = loadCatalog({ directory, locale, bundledDirectory });
  if (!catalog.base) throw new Error('没有可用且校验通过的基础译文，先执行 sync，或确认旧插件的缓存还在');
  const shell = readBundledShell(locale, packageDir);
  const base = { ...catalog.base.map, ...(shell ?? {}) };
  const dynamic = catalog.dynamic?.map ?? {};
  return {
    base: Buffer.from(JSON.stringify(base)),
    dynamic: Buffer.from(JSON.stringify(dynamic)),
    info: {
      locale,
      baseKeys: Object.keys(base).length,
      dynamicKeys: Object.keys(dynamic).length,
      shellKeys: shell ? Object.keys(shell).length : 0,
      baseHash: catalog.base.hash,
      dynamicHash: catalog.dynamic?.hash ?? null,
      catalogPluginVersion: catalog.base.pluginVersion ?? null,
      catalogSource: catalog.base.source ?? null,
      translatedKeys: Object.values(catalog.base.map).filter((v) => typeof v === 'string' && /[一-鿿]/.test(v)).length,
      preservedKeys: Object.values(catalog.base.map).filter((v) => typeof v === 'string' && !/[一-鿿]/.test(v)).length
    }
  };
}
