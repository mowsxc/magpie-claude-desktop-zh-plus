import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { localAppData } from './paths.mjs';
import { readAsarFile } from './asar.mjs';

// 旧插件缓存的官方译文目录；plus 只读取，不依赖它在 magpie 里是否启用。
export const LEGACY_CATALOG_ROOT = path.join(localAppData, 'claude-desktop-3p-zh', 'catalogs');
export const LOCALES = ['zh-Hans', 'zh-Hant'];
const KINDS = ['base', 'dynamic'];
const NAME = /^([0-9a-f]{64})\.json$/;

export function checkLocale(locale) {
  if (!LOCALES.includes(locale)) throw new Error(`locale 必须是 ${LOCALES.join('/')} 之一`);
  return locale;
}

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

// 读取目录里最新且通过校验的译文。文件名是“按原顺序紧凑序列化后的 SHA256”，
// 所以文件被截断、改动或不是字符串映射时都会被跳过，而不是被当成译文用上。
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
      return { map, hash: candidate.hash, file, keys: values.length };
    } catch { /* 换下一个候选 */ }
  }
  return null;
}

const ownDir = (directory, locale, kind) => path.join(directory, 'catalogs', checkLocale(locale), kind);
const bundledDir = (locale, kind) => path.join(fileURLToPath(new URL('../', import.meta.url)), 'catalogs', checkLocale(locale), kind);
const legacyDir = (locale, kind) => path.join(LEGACY_CATALOG_ROOT, checkLocale(locale), kind);

// 把校验通过的译文复制进 plus 自己的目录，之后不再依赖旧插件的目录。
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

export function loadCatalog({ directory, locale }) {
  const out = {};
  for (const kind of KINDS) {
    out[kind] = loadVerified(ownDir(directory, locale, kind))
      ?? loadVerified(bundledDir(locale, kind))
      ?? loadVerified(legacyDir(locale, kind));
  }
  return out;
}

// 优先返回“当前正在运行”的 Claude 安装包目录：WindowsApps 里可能同时存在已暂存但未启用的新版本，
// 按版本号取最新会选到未运行的包，导致按 sourceExecutable 匹配窗口失败。
export function findClaudePackage(root = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'WindowsApps')) {
  const normalize = (value) => String(value || '').toLowerCase().replaceAll('/', '\\');
  let running = null;
  if (process.platform === 'win32') {
    try {
      const script = '$ErrorActionPreference="SilentlyContinue"; Get-CimInstance Win32_Process -Filter "Name=\'claude.exe\'" | ForEach-Object { $_.ExecutablePath }';
      const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
      running = output.split(/\r?\n/).map((line) => line.trim()).find((line) => /Claude_[\d.]+_[a-z0-9]+__/i.test(line)) ?? null;
    } catch { /* 查询失败就按目录版本回退 */ }
  }
  let names;
  try { names = fs.readdirSync(root); } catch { return null; }
  const found = [];
  for (const name of names) {
    const match = /^Claude_(\d+(?:\.\d+)*)_(x64|arm64)__/.exec(name);
    if (match) found.push({ dir: path.join(root, name), version: match[1].split('.').map(Number) });
  }
  if (running) {
    const hit = found.find((entry) => normalize(running).startsWith(normalize(entry.dir)));
    if (hit) return hit.dir;
  }
  found.sort((a, b) => {
    for (let i = 0; i < Math.max(a.version.length, b.version.length); i += 1) {
      const diff = (b.version[i] ?? 0) - (a.version[i] ?? 0);
      if (diff) return diff;
    }
    return 0;
  });
  return found[0]?.dir ?? null;
}


// 安装包自带的桌面壳层译文（2296 条左右）。读不到就返回 null，不影响主译文。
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

// 生成要回给 Claude 的两份 JSON：基础译文并入自带壳层译文（冲突时以壳层为准），动态译文原样。
export function buildResponses({ directory, locale, packageDir }) {
  const catalog = loadCatalog({ directory, locale });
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
      dynamicHash: catalog.dynamic?.hash ?? null
    }
  };
}
