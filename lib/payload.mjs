import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import jsTokens from './vendor/js-tokens.mjs';
import { readAsarFile } from './asar.mjs';
import { buildResponses, findClaudePackage } from './catalog.mjs';

const sha256 = (value) => crypto.createHash('sha256').update(typeof value === 'string' ? Buffer.from(value) : value).digest('hex');

// ---- 从 Claude 前端定位语言 runtime（按结构特征，不写死文件名） ----

function frontendFiles(resources, prefix = 'assets', extension = '.js') {
  const archivePath = path.join(resources, 'ion-dist.asar');
  const directory = path.join(resources, 'ion-dist');
  if (fs.existsSync(path.join(directory, 'i18n', 'en-US.json'))) {
    const out = [];
    const walk = (dir) => {
      for (const name of fs.readdirSync(dir)) {
        const file = path.join(dir, name);
        if (fs.statSync(file).isDirectory()) walk(file);
        else if (file.endsWith(extension)) out.push({ relative: path.posix.join('ion-dist', path.relative(directory, file).replaceAll(path.sep, '/')), text: fs.readFileSync(file, 'utf8') });
      }
    };
    walk(path.join(directory, prefix));
    return out;
  }
  if (!fs.existsSync(archivePath)) throw new Error('找不到 ion-dist 前端资源');
  const entries = listAsar(archivePath, prefix);
  return entries.filter((name) => name.endsWith(extension)).map((name) => ({
    relative: path.posix.join('ion-dist', prefix, name),
    text: readAsarFile(archivePath, path.posix.join(prefix, name)).toString('utf8')
  }));
}

function listAsar(asarPath, prefix) {
  // 递归列出 asar 中某目录下的文件路径（正斜杠），只读。
  const fd = fs.openSync(asarPath, 'r');
  try {
    const head = Buffer.alloc(16);
    fs.readSync(fd, head, 0, 16, 0);
    const json = Buffer.alloc(head.readUInt32LE(12));
    fs.readSync(fd, json, 0, json.length, 16);
    let node = JSON.parse(json.toString('utf8'));
    for (const part of prefix.split('/').filter(Boolean)) node = node?.files?.[part];
    const out = [];
    const walk = (dir, current) => {
      if (!dir?.files) return;
      for (const [name, entry] of Object.entries(dir.files)) {
        const next = current ? current + '/' + name : name;
        if (entry?.files) walk(entry, next);
        else if (typeof entry?.size === 'number') out.push(next);
      }
    };
    walk(node, '');
    return out;
  } finally {
    fs.closeSync(fd);
  }
}

const TRIVIA = new Set(['WhiteSpace', 'LineTerminatorSequence', 'SingleLineComment', 'MultiLineComment', 'HashbangComment']);
const identifier = (token) => token?.type === 'IdentifierName' && /^[$A-Z_a-z][$\w]*$/.test(token.value);

// 用 token 解析 export { local as exported }，避免把字符串/注释里的名字当成导出。
export function localNamedExport(source, symbol) {
  if (typeof symbol !== 'string' || !/^[$A-Z_a-z][$\w]*$/.test(symbol)) throw new Error('非法 store 符号');
  const tokens = [];
  for (const token of jsTokens(source)) {
    if (token.type === 'Invalid' || token.closed === false) throw new Error('前端 JS token 无法解析');
    if (!TRIVIA.has(token.type)) tokens.push(token);
  }
  const stack = [];
  const aliases = new Set();
  const pairs = { '(': ')', '[': ']', '{': '}' };
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.type === 'TemplateHead') { stack.push('template'); continue; }
    if (token.type === 'TemplateMiddle') { if (stack.at(-1) !== 'template') throw new Error('模板字符串不匹配'); continue; }
    if (token.type === 'TemplateTail') { if (stack.pop() !== 'template') throw new Error('模板字符串不匹配'); continue; }
    if (stack.length === 0 && token.type === 'IdentifierName' && token.value === 'export' && tokens[i + 1]?.value === '{') {
      const entries = [];
      let j = i + 2;
      while (tokens[j]?.value !== '}') {
        if (!identifier(tokens[j])) throw new Error('export 列表无法解析');
        const local = tokens[j++].value;
        let exported = local;
        if (tokens[j]?.value === 'as') { j += 1; if (!identifier(tokens[j])) throw new Error('export 别名无法解析'); exported = tokens[j++].value; }
        entries.push({ local, exported });
        if (tokens[j]?.value === '}') break;
        if (tokens[j++]?.value !== ',') throw new Error('export 列表无法解析');
      }
      if (tokens[j + 1]?.value !== 'from') for (const entry of entries) if (entry.local === symbol) aliases.add(entry.exported);
      i = j;
      continue;
    }
    if (token.type !== 'Punctuator') continue;
    if (pairs[token.value]) stack.push(pairs[token.value]);
    else if ([')', ']', '}'].includes(token.value) && stack.pop() !== token.value) throw new Error('括号不匹配');
  }
  if (stack.length || aliases.size !== 1) throw new Error('无法唯一确定语言 store 的导出名');
  return [...aliases][0];
}

// 解析前端语言 runtime 很贵（遍历 asar 里全部 JS，约 26 秒）。
// 结果按“安装包 + ion-dist.asar 的 size/mtime”缓存：进程内内存缓存 + 磁盘缓存跨宿主重启复用，
// Claude 升级后 stamp 变化会自动失效重算。
let bindingCache = null;
function bindingCacheFile() {
  try { return path.join(stateDirForBinding(), 'runtime-binding.json'); } catch { return null; }
}
function stateDirForBinding() {
  // 与状态目录一致：LOCALAPPDATA/Claude-3p/zh-plus。
  const local = process.env.LOCALAPPDATA || path.join(process.env.HOME || '', 'AppData', 'Local');
  return path.join(local, 'Claude-3p', 'zh-plus');
}
export function readRuntimeBinding(source) {
  const packageDir = source && fs.existsSync(source) ? source : findClaudePackage();
  if (!packageDir) throw new Error('找不到 Claude 安装目录');
  const resources = path.join(packageDir, 'app', 'resources');
  const archivePath = path.join(resources, 'ion-dist.asar');
  const directory = path.join(resources, 'ion-dist');
  let stamp = '';
  try {
    const target = fs.existsSync(archivePath) ? archivePath : path.join(directory, 'assets');
    const stat = fs.statSync(target);
    stamp = `${target}|${stat.size}|${stat.mtimeMs}`;
  } catch { /* 取不到就每次重算 */ }
  if (bindingCache && bindingCache.stamp === stamp) return bindingCache.value;
  const cacheFile = bindingCacheFile();
  if (stamp && cacheFile) {
    try {
      const saved = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      if (saved.stamp === stamp && saved.value && typeof saved.value.runtimeUrl === 'string' && /^[a-f0-9]{64}$/.test(saved.value.runtimeSha256) && typeof saved.value.storeExport === 'string') {
        bindingCache = { stamp, value: saved.value };
        return saved.value;
      }
    } catch { /* 缓存损坏或不存在，重算 */ }
  }
  const js = frontendFiles(resources);
  const runtimes = js.filter((x) => x.text.includes('"spa:locale"') && x.text.includes('meta[name="i18n-catalogs"]'));
  if (runtimes.length !== 1) throw new Error(`无法定位语言 runtime：找到 ${runtimes.length} 个候选`);
  const stores = [...runtimes[0].text.matchAll(/var ([$\w]+)=[$\w]+\(\(e,t\)=>\(\{messages:\{\},messagesLocale:null,gates:\[\]/g)];
  if (stores.length !== 1) throw new Error(`无法定位语言 store：找到 ${stores.length} 个候选`);
  const value = {
    runtimeUrl: '/' + runtimes[0].relative.replaceAll('\\', '/').replace(/^ion-dist\//, ''),
    runtimeSha256: sha256(runtimes[0].text),
    storeExport: localNamedExport(runtimes[0].text, stores[0][1])
  };
  bindingCache = { stamp, value };
  if (stamp && cacheFile) {
    try {
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
      const tmp = `${cacheFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ stamp, value }));
      fs.renameSync(tmp, cacheFile);
    } catch { /* 写缓存失败不影响功能 */ }
  }
  return value;
}

// ---- 注入载荷：spec.base 存在时译文内嵌；不存在时弹出文件选择框读取 catalog 文件（译文过大，无法写进控制台输入框） ----

export const ACTIVATE_SOURCE = `async function activateRuntimeCatalog(spec) {
  if (location.protocol + '//' + location.host !== 'app://localhost') throw new Error('Wrong frontend.');
  if (globalThis.claudeChineseRuntime) throw new Error('Already active.');
  let base = spec.base;
  if (base === undefined) {
    const file = await new Promise((resolve, reject) => {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = '.json,application/json';
      input.style.display = 'none';
      let settled = false;
      const timer = setTimeout(() => settle(null, new Error('Catalog selection timed out.')), 60000);
      function settle(value, error) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        input.remove();
        if (error) reject(error); else resolve(value);
      }
      input.addEventListener('change', () => settle(input.files[0] || null, input.files[0] ? null : new Error('No catalog selected.')));
      input.addEventListener('cancel', () => settle(null, new Error('Catalog selection cancelled.')));
      document.body.append(input);
      input.click();
    });
    const catalogBytes = await file.arrayBuffer();
    const catalogDigest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', catalogBytes))].map(x => x.toString(16).padStart(2, '0')).join('');
    if (catalogDigest !== spec.catalogSha256) throw new Error('Catalog changed.');
    base = JSON.parse(new TextDecoder('utf-8').decode(catalogBytes));
  }
  const originalFetch = globalThis.fetch;
  const response = await originalFetch(spec.runtimeUrl, { cache: 'no-store' });
  if (!response.ok) throw new Error('Cannot load runtime.');
  const bytes = await response.arrayBuffer();
  const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(x => x.toString(16).padStart(2, '0')).join('');
  if (digest !== spec.runtimeSha256) throw new Error('Claude changed.');
  const module = await import(spec.runtimeUrl);
  const store = module[spec.storeExport];
  if (typeof store?.getState !== 'function' || typeof store?.setState !== 'function' || typeof store.getState().setLocaleOverride !== 'function') throw new Error('Unsupported store.');
  const before = store.getState();
  const previous = { localeOverride: before.localeOverride, localeChoice: before.localeChoice };
  let meta = document.querySelector('meta[name="i18n-catalogs"]');
  const created = !meta;
  if (!meta) { meta = document.createElement('meta'); meta.name = 'i18n-catalogs'; document.head.append(meta); }
  const oldCatalogs = meta.getAttribute('data-i18n-catalogs');
  const oldCut = meta.getAttribute('data-i18n-cut');
  const marker = spec.locale + ':zhplus.zhplus';
  const entries = (oldCatalogs || '').split(',').filter(Boolean);
  if (entries.some(x => x.split(':')[0] === spec.locale)) { if (created) meta.remove(); throw new Error('Locale already declared.'); }
  const newCatalogs = [...entries, marker].join(',');
  const cut = oldCut || '';
  const routes = new Map([
    ['/i18n/' + cut + spec.locale + '.json', base],
    ['/i18n/dynamic/' + spec.locale + '.json', spec.dynamic]
  ]);
  let served = 0, restored = false;
  const wrappedFetch = function(input, init) {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url, location.href);
    const method = (init?.method || (typeof input === 'object' && input?.method) || 'GET').toUpperCase();
    const body = location.protocol + '//' + location.host === url.protocol + '//' + url.host && method === 'GET' ? routes.get(url.pathname) : undefined;
    if (body !== undefined) { served++; return Promise.resolve(new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json; charset=utf-8' } })); }
    return Reflect.apply(originalFetch, globalThis, [input, init]);
  };
  const restoreAttribute = (name, value) => value === null ? meta.removeAttribute(name) : meta.setAttribute(name, value);
  const control = {
    locale: spec.locale,
    status() { return { locale: spec.locale, messagesLocale: store.getState().messagesLocale, served, restored }; },
    restore() {
      if (restored) return;
      restored = true;
      if (globalThis.fetch === wrappedFetch) globalThis.fetch = originalFetch;
      if (meta.getAttribute('data-i18n-catalogs') === newCatalogs) {
        if (created) meta.remove();
        else { restoreAttribute('data-i18n-catalogs', oldCatalogs); restoreAttribute('data-i18n-cut', oldCut); }
      }
      store.getState().setLocaleOverride(previous.localeOverride);
      store.setState({ localeChoice: previous.localeChoice });
      if (globalThis.claudeChineseRuntime === control) delete globalThis.claudeChineseRuntime;
    }
  };
  meta.setAttribute('data-i18n-catalogs', newCatalogs);
  globalThis.fetch = wrappedFetch;
  globalThis.claudeChineseRuntime = control;
  try { store.getState().setLocaleOverride(spec.locale); }
  catch (error) { control.restore(); throw error; }
  return control.status();
}`.replace(/\r?\n\s*/g, ' '); // 单行：控制台编辑器只把可见行放进可访问性树，多行载荷无法完整读回

// 页面内回执：桥接程序选完文件后焦点不在 DevTools，只能从主窗口读取带 id 的元素（与上游一致）。
export function RECEIPT_SOURCE(locale, marker) {
  const l = JSON.stringify(locale), m = JSON.stringify(marker);
  const done = locale === 'zh-Hant' ? '繁體中文已載入' : '简体中文已加载';
  return [
    'async () => {',
    ' const end = Date.now() + 15000; let s = null;',
    ' while (Date.now() < end) { const t = globalThis.claudeChineseRuntime && globalThis.claudeChineseRuntime.status(); if (t && t.messagesLocale === ' + l + ' && !t.restored) { s = t; break; } await new Promise(r => setTimeout(r, 100)); }',
    ' if (!s) throw new Error("Chinese catalog application was not acknowledged.");',
    ' const mk = ' + m + '; console.info(mk);',
    ' const o = document.createElement("output"); o.id = mk;',
    ' o.style.cssText = "position:fixed;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);pointer-events:none";',
    ' document.body.append(o); o.textContent = ' + JSON.stringify(done) + '; setTimeout(() => o.remove(), 30000);',
    '}'
  ].join(' ');
}

export function buildPayload({ directory, locale, packageDir, externalCatalog = false }) {
  const built = buildResponses({ directory, locale, packageDir });
  const binding = readRuntimeBinding(packageDir ?? findClaudePackage());
  const spec = {
    locale,
    runtimeUrl: binding.runtimeUrl,
    runtimeSha256: binding.runtimeSha256,
    storeExport: binding.storeExport,
    ...(externalCatalog
      ? { catalogSha256: sha256(built.base) }
      : { base: JSON.parse(built.base.toString('utf8')) }),
    dynamic: JSON.parse(built.dynamic.toString('utf8'))
  };
  const specJson = JSON.stringify(spec);
  const marker = 'CLAUDE_ZH_APPLIED_' + crypto.randomBytes(16).toString('hex');
  const payload = `(${ACTIVATE_SOURCE})(${JSON.stringify(spec)}).then(${RECEIPT_SOURCE(locale, marker)}).catch(e => console.error('${marker}_FAIL', e.message));`;
  return {
    marker,
    specHash: sha256(specJson),
    payload,
    bytes: Buffer.byteLength(payload),
    catalog: externalCatalog ? built.base : null,
    info: built.info,
    binding
  };
}
