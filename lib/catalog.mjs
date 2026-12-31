import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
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

const isFile = (file) => { try { return fs.statSync(file).isFile(); } catch { return false; } };
const isDirectory = (dir) => { try { return fs.statSync(dir).isDirectory(); } catch { return false; } };

export function claudeResourcesPath(packageDir, platform = process.platform) {
  if (!packageDir) return null;
  const candidates = platform === 'win32'
    ? [path.join(packageDir, 'app', 'resources'), path.join(packageDir, 'resources')]
    : platform === 'darwin'
      ? [path.join(packageDir, 'Contents', 'Resources')]
      : [path.join(packageDir, 'resources')];
  return candidates.find((dir) => isDirectory(dir) && (isFile(path.join(dir, 'app.asar')) || isFile(path.join(dir, 'ion-dist.asar')))) ?? null;
}

export function claudeExecutablePath(packageDir, platform = process.platform) {
  if (!packageDir) return null;
  const candidates = platform === 'win32'
    ? [path.join(packageDir, 'app', 'Claude.exe'), path.join(packageDir, 'Claude.exe')]
    : platform === 'darwin'
      ? [path.join(packageDir, 'Contents', 'MacOS', 'Claude')]
      : [path.join(packageDir, 'claude-desktop')];
  return candidates.find(isFile) ?? null;
}

export function isClaudePackageDir(dir, platform = process.platform) {
  return !!claudeResourcesPath(dir, platform) && !!claudeExecutablePath(dir, platform);
}

export function claudePackageForExecutable(executablePath, platform = process.platform) {
  if (!executablePath) return null;
  let dir = path.dirname(String(executablePath));
  for (let depth = 0; depth < 3; depth += 1) {
    if (isClaudePackageDir(dir, platform)) return dir;
    dir = path.dirname(dir);
  }
  return null;
}

function compareVersions(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const diff = (b[i] ?? 0) - (a[i] ?? 0);
    if (diff) return diff;
  }
  return 0;
}

export function findClaudePackage(root, options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const home = options.home ?? os.homedir();
  const windowsRoot = root ?? path.join(env.ProgramFiles || 'C:\\Program Files', 'WindowsApps');
  const normalize = (value) => String(value || '').toLowerCase().replaceAll('/', '\\');
  const candidates = [];
  const add = (dir, priority) => {
    if (!dir) return;
    let abs;
    try { abs = path.resolve(String(dir).trim()); } catch { return; }
    if (!isClaudePackageDir(abs, platform)) return;
    if (candidates.some((entry) => normalize(entry.dir) === normalize(abs))) return;
    const match = PACKAGE_DIR.exec(path.basename(abs));
    const legacy = /^app-(\d+(?:\.\d+)*)$/i.exec(path.basename(abs));
    const version = match?.[2] ?? legacy?.[1] ?? '';
    candidates.push({ dir: abs, version: version ? version.split('.').map(Number) : [], priority });
  };

  if (platform === 'win32') {
    if (options.runtime ?? true) {
      // Appx 清单身份（Name 仍为 Claude，与包名前缀无关）。
      try {
        const script = '$ErrorActionPreference="SilentlyContinue"; Get-AppxPackage -Name Claude | ForEach-Object { $_.InstallLocation }';
        const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
        for (const line of String(output).split(/\r?\n/)) add(line.trim(), 3);
      } catch { /* 查询失败按目录回退 */ }
      // 运行中进程路径反推包目录。
      try {
        const script = '$ErrorActionPreference="SilentlyContinue"; Get-CimInstance Win32_Process -Filter "Name=\'claude.exe\'" | ForEach-Object { $_.ExecutablePath }';
        const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
        const prefix = `${normalize(windowsRoot)}\\`;
        for (const line of String(output).split(/\r?\n/)) {
          const executable = line.trim();
          const pathLower = normalize(executable);
          const index = pathLower.indexOf(prefix);
          if (index >= 0) {
            const first = pathLower.slice(index + prefix.length).split('\\')[0];
            if (first) add(path.join(windowsRoot, first), 2);
          }
          // Legacy per-user Setup installs keep the executable under
          // %LOCALAPPDATA%\\AnthropicClaude\\app-<version> instead of WindowsApps.
          const appDir = path.dirname(executable);
          if (/^app-\d+(?:\.\d+)*$/i.test(path.basename(appDir))) add(appDir, 2);
        }
      } catch { /* 查询失败按目录回退 */ }
    }

    const legacyRoot = path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'AnthropicClaude');
    let legacyDirs = [];
    try { legacyDirs = fs.readdirSync(legacyRoot); } catch { /* no legacy per-user install */ }
    for (const name of legacyDirs) if (/^app-\d+(?:\.\d+)*$/i.test(name)) add(path.join(legacyRoot, name), 1);

    let names;
    try { names = fs.readdirSync(windowsRoot); } catch { names = []; }
    for (const name of names) if (PACKAGE_DIR.test(name)) add(path.join(windowsRoot, name), 0);
  } else if (platform === 'darwin') {
    const roots = options.roots ? [...options.roots] : [path.join(home, 'Applications', 'Claude.app'), '/Applications/Claude.app'];
    if (root) roots.unshift(root);
    for (let index = 0; index < roots.length; index += 1) add(roots[index], roots.length - index);
  } else if (platform === 'linux') {
    const roots = options.roots ? [...options.roots] : ['/usr/lib/claude-desktop', '/opt/claude-desktop'];
    if (root) roots.unshift(root);
    for (let index = 0; index < roots.length; index += 1) add(roots[index], roots.length - index);
    const executable = options.executable;
    if (executable) {
      try { add(path.dirname(fs.realpathSync(executable)), roots.length + 1); } catch { /* unresolvable launcher */ }
    }
  } else if (root) {
    add(root, 1);
  }
  candidates.sort((a, b) => (b.priority - a.priority) || compareVersions(a.version, b.version));
  return candidates[0]?.dir ?? null;
}


export function readBundledShell(locale, packageDir = findClaudePackage(), platform = process.platform) {
  if (!packageDir) return null;
  try {
    const resources = claudeResourcesPath(packageDir, platform);
    if (!resources) return null;
    const buffer = readAsarFile(path.join(resources, 'app.asar'), `resources/i18n/${checkLocale(locale)}.json`);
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
