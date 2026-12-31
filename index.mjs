import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
import { stateDirectory } from './lib/paths.mjs';
import { createLogger } from './lib/log.mjs';
import { createConfigStore } from './lib/config.mjs';
import { createConsole } from './lib/console.mjs';
import { syncCatalogs, buildResponses, findClaudePackage, cleanCatalogDir, isClaudePackageDir, claudePackageForExecutable, claudeExecutablePath } from './lib/catalog.mjs';
import { createInjector } from './lib/injector.mjs';
import { createCdpWatcher } from './lib/cdp-watcher.mjs';
import { prepareBundle, runInjection } from './lib/automation.mjs';
import { createSessionPublisher } from './lib/session.mjs';
import { createAutoApply } from './lib/autoapply.mjs';
import { closeDevTools, listClaudeMains, listClaudeProcessesSync } from './lib/claude.mjs';
import * as copyZh from './lib/copy/zh.js';

// 归一化版本用于比较：19.39161.4 与 19.39161.4.0 视作同一版本。
export function normalizeVersion(value) {
  const m = String(value ?? '').match(/\d+(?:\.\d+){2,3}/)?.[0];
  if (!m) return null;
  return m.split('.').map(Number).slice(0, 3).join('.');
}

function pathWithin(root, candidate) {
  if (!root || !candidate) return false;
  const base = path.resolve(String(root)).replace(/[\\/]+$/, '').toLowerCase();
  const file = path.resolve(String(candidate)).toLowerCase();
  return file === base || file.startsWith(base + path.sep);
}

export function shouldAutoApply(paths, copyRoot) {
  const normalize = (value) => String(value ?? '').replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase();
  const root = normalize(copyRoot);
  const list = Array.isArray(paths)
    ? paths
    : typeof paths === 'string'
      ? paths.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
      : [];
  const isCopyPath = (value) => {
    const candidate = normalize(value);
    return !!root && (candidate === root || candidate.startsWith(root + '\\'));
  };
  const copyRunning = list.some(isCopyPath);
  const officialRunning = list.some((p) => {
    // A copied install has the same app/Claude.exe + app/resources/app.asar
    // shape as an AppX package. Exclude our copy path before the structural
    // package check so copy-only mode never starts the injection watcher.
    if (isCopyPath(p)) return false;
    const lower = normalize(p);
    return lower.includes('\\windowsapps\\') || !!claudePackageForExecutable(p) || isClaudePackageDir(path.dirname(path.dirname(String(p))));
  });
  return !(copyRunning && !officialRunning);
}

export async function ClaudeZhPlus(input = {}, options = {}) {
  const directory = stateDirectory(options);
  const log = createLogger(directory);
  const store = createConfigStore(directory, options);
  const getConfig = () => store.get();
  const autoApply = createAutoApply({ directory, getConfig, log, findPackage: findClaudePackage, prepare: prepareBundle, inject: runInjection });

  let uiLastError = null;
  let uiInfo = null;
  let injector = null;
  let manualAttachCandidate = null;
  let manualAttachAbort = null;
  let manualAttachGeneration = 0;
  const hosted = typeof input.directory === 'string' && path.isAbsolute(input.directory);
  const cdpWatcherSupported = process.platform === 'darwin' || process.platform === 'linux';
  const autoApplySupported = process.platform === 'win32' || cdpWatcherSupported;
  const installPathVerified = process.platform === 'win32';
  const copySupported = process.platform === 'win32';
  const cdpWatcher = cdpWatcherSupported ? createCdpWatcher({
    getConfig,
    getResponses: () => {
      const config = getConfig();
      return buildResponses({ directory, locale: config.ui.locale, packageDir: findClaudePackage() });
    },
    log
  }) : null;

  function currentAutoState() {
    if (!cdpWatcher) return autoApply.status();
    const state = cdpWatcher.status();
    const manual = injector?.status();
    if (!manual?.attached) return state;
    return {
      ...state,
      running: true,
      attached: true,
      manual: true,
      injector: manual,
      last: { at: Date.now(), label: 'manual-cdp', state: manual.fulfilled > 0 ? 'Applied' : 'Connected', attempts: 1, error: null }
    };
  }
  function cdpAttached() { return !!(injector?.status().attached || cdpWatcher?.status().attached); }

  function detachManualInjector() {
    manualAttachGeneration += 1;
    manualAttachAbort?.abort();
    manualAttachAbort = null;
    try { manualAttachCandidate?.detach(); } catch { /* socket 已关闭 */ }
    manualAttachCandidate = null;
    const current = injector;
    injector = null;
    try { current?.detach(); } catch { /* socket 已关闭 */ }
  }

  function refreshUi() {
    try {
      const config = getConfig();
      if (!config.ui.enabled) return { enabled: false };
      const packageDir = findClaudePackage();
      const built = buildResponses({ directory, locale: config.ui.locale, packageDir });
      uiInfo = { ...built.info, packageDir, debugPort: config.ui.debugPort };
      uiLastError = null;
      return uiInfo;
    } catch (error) {
      uiLastError = error.message;
      log('ui-prepare-failed', uiLastError);
      return { enabled: true, error: uiLastError };
    }
  }

  async function attachManualCdp(config, info = uiInfo) {
    detachManualInjector();
    const generation = manualAttachGeneration;
    const candidate = createInjector({
      locale: config.ui.locale,
      log,
      getResponses: () => buildResponses({ directory, locale: getConfig().ui.locale, packageDir: findClaudePackage() })
    });
    const controller = new AbortController();
    manualAttachCandidate = candidate;
    manualAttachAbort = controller;
    const endpoint = `http://127.0.0.1:${config.ui.debugPort}/json/version`;
    try {
      const response = await fetch(endpoint, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const version = await response.json();
      if (!version.webSocketDebuggerUrl) throw new Error('调试端口没有 webSocketDebuggerUrl');
      const wsUrl = new URL(version.webSocketDebuggerUrl);
      if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(wsUrl.hostname.toLowerCase())) throw new Error('CDP WebSocket 地址不是本机地址');
      if (generation !== manualAttachGeneration) { candidate.detach(); return { attached: false, cancelled: true, endpoint, info }; }
      await candidate.attach(wsUrl.toString(), { signal: controller.signal });
      if (generation !== manualAttachGeneration) { candidate.detach(); return { attached: false, cancelled: true, endpoint, info }; }
      if (manualAttachCandidate === candidate) manualAttachCandidate = null;
      if (manualAttachAbort === controller) manualAttachAbort = null;
      injector = candidate;
      const status = candidate.status();
      return { attached: true, state: status.fulfilled > 0 ? 'Applied' : 'Connected', endpoint, info, injector: status };
    } catch (error) {
      candidate.detach();
      if (manualAttachCandidate === candidate) manualAttachCandidate = null;
      if (manualAttachAbort === controller) manualAttachAbort = null;
      if (generation !== manualAttachGeneration) return { attached: false, cancelled: true, endpoint, info };
      throw new Error(`连不上调试端口 ${config.ui.debugPort}：${error.message}。需要用 --remote-debugging-port 启动 Claude 才会生效。`);
    }
  }

  function runningClaudePaths() {
    try {
      const all = listClaudeProcessesSync();
      const ids = new Set(all.map((entry) => entry.pid));
      return all.filter((entry) => !ids.has(Number(entry.parent))).map((entry) => entry.path);
    } catch { return []; }
  }

  function syncAutoApply() {
    detachManualInjector();
    if (!hosted) return;
    const { ui } = getConfig();
    if (!ui.enabled || !ui.autoApply) {
      autoApply.stop(); cdpWatcher?.stop();
      return;
    }
    if (cdpWatcherSupported) {
      autoApply.stop();
      cdpWatcher.start();
      return;
    }
    if (!autoApplySupported) { autoApply.stop(); return; }
    if (shouldAutoApply(runningClaudePaths(), copyZh.patchedApp())) autoApply.start();
    else autoApply.stop();
  }

  async function autoRebuildCopy() {
    if (!hosted || !copySupported) return;
    let state;
    try { state = copyZh.status(); } catch { return; }
    if (!state.stale || !state.copy.exists || !state.install?.package) return;
    const paths = runningClaudePaths();
    const copyRoot = String(copyZh.patchedApp()).toLowerCase();
    const copyRunning = paths.some((p) => pathWithin(copyRoot, p));
    const officialRunning = paths.some((p) => !pathWithin(copyRoot, p) && !!claudePackageForExecutable(p));
    if (copyRunning) {
      log('copy-autobuild-deferred', '中文副本正在运行，跳过本次重建');
      return;
    }
    if (officialRunning) {
      log('copy-autobuild-deferred', '官方 Claude 正在运行，跳过本次重建');
      return;
    }
    const markerFile = path.join(directory, 'copy-autobuild.json');
    let marker;
    try { marker = JSON.parse(fs.readFileSync(markerFile, 'utf8')); } catch { marker = null; }
    if (marker?.package === state.install.package) return;
    autoApply.stop();
    await closeDevTools();
    try {
      const result = copyZh.apply({ catalogs: copyCatalogs(), force: true, log: (...p) => log('copy-autobuild', ...p) });
      log('copy-autobuild-done', state.install.package, result.headerHash ?? '');
      fs.writeFileSync(markerFile, JSON.stringify({ package: state.install.package, at: Date.now() }));
    } catch (error) {
      log('copy-autobuild-failed', error?.message ?? String(error));
    } finally {
      syncAutoApply();
    }
  }
  const autoRebuildTimer = setTimeout(() => { autoRebuildCopy().catch((error) => log('copy-autobuild-error', error?.message ?? String(error))); }, 4000);
  autoRebuildTimer.unref?.();

  function suggestionFor({ config, copyState, auto, activeMode }) {
    const autoState = auto ?? {};
    const copyMode = activeMode === 'copy';
    // 注入失败/守护状态只在注入模式有意义；副本模式启动即中文，与注入无关。
    if (!copyMode && cdpWatcherSupported && config.ui.enabled && config.ui.autoApply) {
      if (autoState.attached) return { level: autoState.last?.state === 'Applied' ? 'ok' : 'warn', text: autoState.last?.state === 'Applied' ? 'Node.js CDP 守护已注入译文' : 'Node.js CDP 守护已连接，等待译文请求', action: null };
      if (!autoState.running) return { level: 'warn', text: 'Node.js CDP 守护已停止；重新开启汉化或执行 ui attach', action: null };
      return { level: 'warn', text: 'Node.js CDP 守护运行中，等待 Claude 调试端口；请以 --remote-debugging-port 启动 Claude', action: null };
    }
    if (!copyMode && autoState.last?.state === 'ElevationDenied') return { level: 'bad', text: 'Claude 以管理员身份运行，需要管理员授权才能注入：点「一键修复」并允许', action: 'repair' };
    if (!copyMode && autoState.last?.state === 'ElevationRequired') return { level: 'warn', text: '检测到管理员权限的 Claude，正在请求管理员授权', action: null };
    if (!copyMode && config.ui.enabled && autoState.last && autoState.last.state !== 'Applied' && autoState.last.state !== 'InjectionSuspended' && autoState.last.label !== 'persisted') return { level: 'bad', text: '上次注入失败，点「一键修复」重试', action: 'repair' };
    if (!copyMode && autoState.last?.state === 'InjectionSuspended') return { level: 'warn', text: '已暂停注入，等待下次 Claude 窗口', action: null };
    if (!copyMode && !autoApplySupported) return { level: 'warn', text: '此平台暂未适配自动汉化守护', action: null };
    if (copyState.stale) return { level: 'warn', text: '官方版本已更新，建议重建中文副本', action: 'copy-build' };
    if (!copyMode && config.ui.enabled && config.ui.autoApply && !autoState.running) return { level: 'warn', text: '自动汉化守护未运行，点「一键修复」恢复', action: 'repair' };
    if (!copyMode && config.ui.enabled && autoState.standby) return { level: 'warn', text: '守护处于备用，另一个宿主持有锁', action: null };
    if (!config.ui.enabled && !copyState.copy?.exists) return { level: 'idle', text: '两种模式均未启用，选一种开始', action: null };
    if (copyMode) return { level: 'ok', text: '副本模式运行中，启动即中文', action: null };
    if (activeMode === 'inject') return { level: 'ok', text: '注入模式运行中', action: null };
    return null;
  }

  function snapshot() {
    const config = getConfig();
    const paths = runningClaudePaths();
    const copyRoot = String(copyZh.patchedApp()).toLowerCase();
    const copyRunning = paths.some((p) => pathWithin(copyRoot, p));
    const officialRunning = paths.some((p) => !pathWithin(copyRoot, p) && !!claudePackageForExecutable(p));
    const activeMode = copyRunning && !officialRunning ? 'copy' : officialRunning || cdpAttached() ? 'inject' : 'standby';
    const copyState = copyZh.status();
    const auto = currentAutoState();
    return {
      version: require('./package.json').version,
      hosted,
      stateDirectory: directory,
      activeMode,
      runningClaude: paths,
      suggestion: suggestionFor({ config, copyState, auto, activeMode }),
      ui: {
        enabled: config.ui.enabled,
        autoApply: config.ui.autoApply,
        autoApplySupported,
        cdpWatcherSupported,
        locale: config.ui.locale,
        debugPort: config.ui.debugPort,
        info: uiInfo,
        lastError: uiLastError,
        injector: injector?.status() ?? cdpWatcher?.status().injector ?? null,
        auto
      },
      copy: copyState,
      logFile: log.file
    };
  }

  function copyCatalogs() {
    return copyZh.catalogsFromPlus({
      stateDirectory: directory,
      locale: getConfig().ui.locale,
      findClaudePackage,
      buildResponses
    });
  }

  const text = (value) => JSON.stringify(value, null, 2);
  const noArgs = { type: 'object', properties: {}, additionalProperties: false };

  async function diagnose() {
    const config = getConfig();
    const checks = [];
    const add = (id, name, level, detail, fix) => checks.push({ id, name, level, detail, ...(fix ? { fix } : {}) });

    const pkg = findClaudePackage();
    add('claude', installPathVerified ? 'Claude 安装' : 'Claude 安装路径（候选）', pkg ? (installPathVerified ? 'ok' : 'warn') : 'bad', pkg
      ? (installPathVerified ? pkg : `${pkg}（路径候选；本平台未做实机验证）`)
      : '没找到 Claude 安装目录');
    const copyState = copyZh.status();
    const copyRunning = !!copyState.copy?.running;
    const paths = runningClaudePaths();
    const copyRoot = String(copyZh.patchedApp()).toLowerCase();
    const officialRunning = paths.some((p) => !pathWithin(copyRoot, p) && !!claudePackageForExecutable(p));
    const executable = claudeExecutablePath(pkg);
    const attached = cdpAttached();
    const anyRunning = copyRunning || officialRunning || attached || (installPathVerified && executable ? (await listClaudeMains(executable)).length > 0 : false);
    const runningHint = cdpWatcherSupported
      ? `Node.js 守护等待 CDP；请以 --remote-debugging-port=${config.ui.debugPort} 启动 Claude`
      : autoApplySupported
      ? config.ui.enabled && config.ui.autoApply ? 'Claude 没有在运行，启动后会自动汉化' : 'Claude 没有在运行，手动启动后可点「立即注入」'
      : 'Node.js CDP 守护等待调试端口；Claude 需以 --remote-debugging-port 启动';
    const runningDetail = copyRunning && !officialRunning ? '中文副本运行中' : attached ? '已连接调试端口' : anyRunning ? `${paths.length || 1} 个主进程` : runningHint;
    add('running', 'Claude 运行', anyRunning ? 'ok' : 'warn', runningDetail);
    const claudeProcesses = listClaudeProcessesSync();
    const elevatedClaude = installPathVerified && claudeProcesses.some((entry) => entry.elevated && !!claudePackageForExecutable(entry.path));
    add('elevation', '管理员权限', elevatedClaude ? 'warn' : 'ok',
      elevatedClaude ? 'Claude 以管理员身份运行，注入需要管理员权限的辅助进程（会弹一次 UAC 授权）' : 'Claude 运行权限正常',
      elevatedClaude ? '点「一键修复」并允许管理员授权；或在插件控制台里授权' : undefined);
    const officialVersion = copyState.install?.package ?? null;
    const copyVersion = copyState.copy?.version ?? null;
    add('version', '版本检查', copyState.stale ? 'warn' : 'ok',
      copyState.stale ? `官方 ${officialVersion ?? '—'}，副本 ${copyVersion ?? '—'}，需重建副本` : `官方与副本一致：${officialVersion ?? '—'}`,
      copyState.stale ? '点副本模式里的「构建 / 重建」' : undefined);
    const stagedRaw = copyState.update?.staged;
    const stagedVersion = typeof stagedRaw === 'string' ? (/\d/.test(stagedRaw) ? stagedRaw : null) : stagedRaw?.version ?? null;
    const currentVersion = normalizeVersion(officialVersion);
    const stagedPending = !!stagedRaw && (!stagedVersion || !currentVersion || normalizeVersion(stagedVersion) !== currentVersion);
    add('update', 'Claude 更新', stagedPending ? 'warn' : 'ok',
      stagedPending ? `已暂存更新 ${stagedVersion ?? '（类型 ' + String(stagedRaw) + '）'}，当前 ${currentVersion ?? '—'}，完成更新后重建副本` : `当前版本 ${currentVersion ?? '—'}，无待完成更新`,
      stagedPending ? '在 Claude 内完成更新并重启，再重建副本' : undefined);

    // 译文完整性对两种模式都重要，不能因界面汉化开关关闭而跳过。
    const info = refreshUi();
    add('catalog', '中文译文', info.error ? 'bad' : 'ok', info.error ?? `已翻译 ${info.translatedKeys ?? 0} / 保留英文 ${info.preservedKeys ?? 0} / 合计 ${info.baseKeys ?? 0}，包版本 ${info.catalogPluginVersion ?? '未标注'}，哈希 ${info.baseHash?.slice(0, 12) ?? '—'}`, info.error ? '点「一键修复」重新同步译文' : undefined);
    if (!config.ui.enabled) {
      add('ui', '界面汉化', 'off', '开关已关闭');
    } else {
      const auto = currentAutoState();
      if (copyRunning) {
        // 副本模式启动即中文，不经过注入守护；这些检查不适用。
        add('guard', '自动汉化守护', 'off', '副本模式无需注入守护');
        add('last', '最近一次注入', 'off', '副本模式不依赖运行时注入');
      } else if (cdpWatcherSupported) {
        if (!config.ui.autoApply && auto.attached) add('guard', 'Node.js CDP 连接', 'ok', '已手动连接调试端口；自动重连关闭');
        else if (!config.ui.autoApply) add('guard', 'Node.js CDP 守护', 'off', '配置里关闭了自动连接，可通过 ui attach 手动连接');
        else if (auto.attached) add('guard', 'Node.js CDP 守护', 'ok', `已连接 127.0.0.1:${config.ui.debugPort}，复用插件宿主 Node.js 进程`);
        else if (auto.running) add('guard', 'Node.js CDP 守护', 'warn', `守护正在运行，等待 127.0.0.1:${config.ui.debugPort}/json/version；请以 --remote-debugging-port=${config.ui.debugPort} 启动 Claude`);
        else add('guard', 'Node.js CDP 守护', 'bad', '守护没有运行，Claude 重启后不会自动连接', '重新打开界面汉化开关');
        add('runtime', '运行方式', 'ok', '复用插件宿主 Node.js 进程，无独立 watcher exe');
        if (auto.last) add('last', '最近连接状态', auto.last.state === 'Applied' ? 'ok' : 'warn', `${auto.last.state}${auto.last.error ? `：${auto.last.error}` : ''}`);
      } else {
        const auto = autoApply.status();
        if (!config.ui.autoApply) add('guard', '自动汉化守护', 'off', '配置里关闭了自动注入，只能手动应用');
        else if (!auto.running) add('guard', '自动汉化守护', 'bad', '没有运行，Claude 重启后不会自动汉化', '点「一键修复」或重新打开界面汉化开关');
        else if (auto.standby) add('guard', '自动汉化守护', 'warn', '另一个进程持有自动汉化锁（可能是旧的 autoload 脚本），本插件处于备用');
        else add('guard', '自动汉化守护', 'ok', auto.owner ? 'Claude 启动后自动注入' : '另一个宿主持有守护锁，本宿主待命');
        add('runtime', '运行目录', (auto.runtime?.dirs ?? 0) > 4 ? 'warn' : 'ok', `${auto.runtime?.dirs ?? 0} 个目录，保留当前与最近 3 个`);
        if (auto.last) {
          const ok = auto.last.state === 'Applied';
          add('last', '最近一次注入', ok ? 'ok' : 'bad', `${auto.last.state}（尝试 ${auto.last.attempts} 次）${auto.last.error ? '：' + auto.last.error : ''}`, ok ? undefined : '点「一键修复」：会先关掉残留的开发者工具窗口再重试');
        }
      }
    }

    const count = (level) => checks.filter((c) => c.level === level).length;
    return { checks, ok: count('ok'), warn: count('warn'), bad: count('bad') };
  }

  async function repair() {
    const config = getConfig();
    const steps = [];
    const step = (name, ok, detail = '') => steps.push({ name, ok, detail });

    if (!autoApplySupported) {
      const info = refreshUi();
      step('跨平台注入', false, info.error ?? '请使用「管理界面汉化」的 CDP attach，并以 --remote-debugging-port 启动 Claude');
      return { steps };
    }

    if (cdpWatcherSupported) {
      const info = refreshUi();
      step('准备中文译文', !info.error, info.error ?? `${info.baseKeys ?? 0} 条词条`);
      if (!info.error && config.ui.autoApply && hosted) {
        syncAutoApply();
        const state = await cdpWatcher.checkNow();
        step('Node.js CDP 守护', !!state.attached, state.attached
          ? `已连接 127.0.0.1:${config.ui.debugPort}；译文响应 ${state.injector?.fulfilled ?? 0} 次`
          : `等待 127.0.0.1:${config.ui.debugPort}/json/version；请以 --remote-debugging-port=${config.ui.debugPort} 启动 Claude`);
      } else {
        step('Node.js CDP 守护', false, hosted ? '自动连接已关闭；可用 ui attach 手动连接' : '非宿主模式不启动自动守护');
      }
      return { steps };
    }

    const paths = runningClaudePaths();
    const copyRoot = String(copyZh.patchedApp()).toLowerCase();
    const copyRunning = paths.some((p) => pathWithin(copyRoot, p));
    if (copyRunning) {
      // 副本模式启动即中文，不经过注入；只同步译文并提示重建。
      let info = refreshUi();
      if (info.error) { try { syncCatalogs({ directory, locale: config.ui.locale, log }); info = refreshUi(); } catch {} }
      step('中文译文', !info.error, info.error ?? (info.baseKeys ? `${info.baseKeys} 条词条，副本已内置，如需更新请点「构建 / 重建」` : '已就绪'));
      return { steps };
    }

    await closeDevTools();
    step('关闭残留的开发者工具窗口', true);

    if (config.ui.enabled) {
      let info = refreshUi();
      if (info.error) {
        try { syncCatalogs({ directory, locale: config.ui.locale, log }); } catch (error) { log('sync-failed', error.message); }
        info = refreshUi();
      }
      try {
        const removed = cleanCatalogDir({ directory, locale: config.ui.locale });
        if (removed.length) step('清理旧译文包', true, removed.join('、'));
      } catch (error) {
        step('清理旧译文包', false, error?.message ?? String(error));
      }
      step('准备中文译文', !info.error, info.error ?? (info.baseKeys ? `${info.baseKeys} 条词条` : '已就绪'));
      syncAutoApply();
      step('自动汉化守护', !hosted || autoApply.status().running, hosted ? '' : '非宿主模式不启动守护');
      if (!info.error) {
        const result = await autoApply.applyNow({ attempts: 3 });
        step('注入译文', result.state === 'Applied', result.state + (result.error ? '：' + result.error : ''));
      }
    }
    return { steps };
  }

  const confirmed = (value, name) => {
    if (value !== name) throw new Error(`需要用户确认：请把 confirm 设为 "${name}"`);
  };

  const tools = {
    claude_zh_plus_status: {
      description: '查看状态：activeMode（当前运行模式）、suggestion（建议动作）、界面汉化、自动注入守护与最近一次注入结果。只读。',
      args: noArgs,
      execute: async () => text(snapshot())
    },
    claude_zh_plus_toggle: {
      description: '一键开关界面汉化：Windows 使用 UI Automation 看守；macOS/Linux 在开放 CDP 调试端口时由插件宿主内 Node.js 守护连接并断线重连。关闭会停止注入守护。需先征得用户同意，并把 confirm 设为 "toggle"。',
      args: { type: 'object', properties: { on: { type: 'boolean' }, confirm: { type: 'string' } }, required: ['on'], additionalProperties: false },
      execute: async ({ on, confirm }) => {
        confirmed(confirm, 'toggle');
        if (typeof on !== 'boolean') throw new Error('on 必须是 true 或 false');
        store.patch({ ui: { enabled: on } });
        syncAutoApply();
        if (!on) {
          uiInfo = null;
          uiLastError = null;
          return text({ on, note: '界面汉化已关闭，自动注入已停止；已经注入的窗口重启 Claude 后恢复英文' });
        }
        const info = refreshUi();
        if (info.error) throw new Error(`译文还没准备好：${info.error}。到「诊断」点一键修复。`);
        if (cdpWatcherSupported) {
          if (!getConfig().ui.autoApply || !hosted) return text({ on, note: '界面汉化已开启；自动守护未启用，请使用 ui attach 手动连接调试端口' });
          const state = await cdpWatcher.checkNow();
          return text({ on, attached: state.attached, watcher: state, note: state.attached
            ? `Node.js 守护已连接 127.0.0.1:${getConfig().ui.debugPort}，后续会监测断线并重连`
            : `Node.js 守护已启动，等待 Claude 的 CDP 端口；请以 --remote-debugging-port=${getConfig().ui.debugPort} 启动 Claude` });
        }
        if (!autoApplySupported) return text({ on, note: '此平台暂未适配自动汉化守护' });
        autoApply.applyNow({ attempts: 3 }).catch((error) => log('inject-error', 'toggle', error?.message ?? String(error)));
        return text({ on, note: '界面汉化已开启，正在向当前 Claude 窗口注入；之后每次启动 Claude 都会自动汉化' });
      }
    },
    claude_zh_plus_diagnose: {
      description: '诊断各环节：Claude 安装与运行、中文译文、自动注入守护与最近一次注入结果。只读。',
      args: noArgs,
      execute: async () => text(await diagnose())
    },
    claude_zh_plus_repair: {
      description: 'Windows 重试 UI Automation 注入；macOS/Linux 检查 Node.js CDP 守护并尝试连接调试端口。需确认并把 confirm 设为 "repair"。',
      args: { type: 'object', properties: { confirm: { type: 'string' } }, additionalProperties: false },
      execute: async ({ confirm } = {}) => {
        confirmed(confirm, 'repair');
        return text(await repair());
      }
    },
    claude_zh_plus_ui: {
      description: '管理界面汉化：sync 从已校验的译文缓存复制中文；prepare 校验译文；Windows apply 使用 UI Automation 守护，macOS/Linux apply/attach 使用宿主内 Node.js CDP 守护并自动重连；status 查看状态。macOS/Linux 需以 --remote-debugging-port 启动 Claude。',
      args: {
        type: 'object',
        properties: { action: { type: 'string', enum: ['sync', 'prepare', 'apply', 'attach', 'status', 'detach'] }, confirm: { type: 'string' } },
        required: ['action'],
        additionalProperties: false
      },
      execute: async ({ action, confirm }) => {
        const config = getConfig();
        if (action === 'sync') return text(syncCatalogs({ directory, locale: config.ui.locale, log }));
        if (action === 'prepare') return text(refreshUi());
        if (action === 'detach') {
          cdpWatcher?.stop();
          detachManualInjector();
          return text({ attached: false, watcherRunning: false });
        }
        if (action === 'apply') {
          confirmed(confirm, 'apply');
          if (!config.ui.enabled) throw new Error('ui.enabled 为 false；先打开界面汉化开关');
          const info = refreshUi();
          if (info.error) throw new Error(info.error);
          if (cdpWatcherSupported) {
            if (config.ui.autoApply && hosted) {
              cdpWatcher.start();
              const result = await cdpWatcher.checkNow();
              return text({ state: result.last?.state ?? (result.attached ? 'Connected' : 'WaitingForCdp'), error: result.lastError, attached: result.attached, watcher: result, info });
            }
            return text(await attachManualCdp(config, info));
          }
          if (!autoApplySupported) throw new Error('此平台暂未适配自动注入');
          const result = await autoApply.applyNow({ attempts: 3 });
          return text({ ...result, info: uiInfo });
        }
        if (action === 'attach') {
          if (!config.ui.enabled) throw new Error('ui.enabled 为 false；先打开界面汉化开关');
          const info = refreshUi();
          if (info.error) throw new Error(info.error);
          if (cdpWatcherSupported && config.ui.autoApply && hosted) {
            cdpWatcher.start();
            const state = await cdpWatcher.checkNow();
            return text({ attached: state.attached, endpoint: state.endpoint, watcher: state, info });
          }
          return text(await attachManualCdp(config, info));
        }
        return text({ enabled: config.ui.enabled, locale: config.ui.locale, info: uiInfo, lastError: uiLastError, injector: injector?.status() ?? cdpWatcher?.status().injector ?? null, auto: currentAutoState(), autoApplySupported, cdpWatcherSupported });
      }
    },
    claude_zh_plus_copy: {
      description: '中文副本：build 复制并重建中文 Claude 副本，launch 启动副本，remove 删除副本，status 查看状态。build/remove 会短暂关闭 Claude，需确认并把 confirm 设为动作名。',
      args: { type: 'object', properties: { action: { type: 'string', enum: ['status', 'build', 'launch', 'remove'] }, confirm: { type: 'string' } }, required: ['action'], additionalProperties: false },
      execute: async ({ action, confirm }) => {
        if (action === 'status') return text(copyZh.status());
        if (!copySupported) throw new Error('中文副本模式目前仅支持 Windows');
        if (action !== 'launch') confirmed(confirm, action);
        if (action === 'build') {
          autoApply.stop();
          await closeDevTools();
          const catalogs = copyCatalogs();
          let result;
          try {
            result = copyZh.apply({ catalogs, force: true, log: (...p) => log('copy', ...p) });
          } finally {
            syncAutoApply();
          }
          return text({ action, ...result, info: catalogs.meta, note: '副本已用当前随包译文重建；若官方版正在运行，建议先正常退出再启动副本。' });
        }
        if (action === 'launch') {
          const exe = copyZh.launch(getConfig().ui.locale);
          return text({ action, exe, note: '中文副本已启动；这是独立入口，配置和会话与官方版共用。' });
        }
        if (action === 'remove') {
          autoApply.stop();
          let root;
          try {
            root = copyZh.remove();
          } finally {
            syncAutoApply();
          }
          return text({ action, removed: root });
        }
        throw new Error('action 只能是 status/build/launch/remove');
      }
    },
    claude_zh_plus_config: {
      description: '读取或修改插件配置（自动注入开关、界面语言、调试端口）。不传 patch 则只读；修改会先校验。',
      args: { type: 'object', properties: { patch: { type: 'object' } }, additionalProperties: false },
      execute: async ({ patch } = {}) => {
        if (patch && Object.keys(patch).length) { store.patch(patch); syncAutoApply(); }
        return text(getConfig());
      }
    },
    claude_zh_plus_logs: {
      description: '查看插件最近的日志行（内存环形缓冲），用于排查注入失败。',
      args: { type: 'object', properties: { count: { type: 'integer', minimum: 1, maximum: 600 } }, additionalProperties: false },
      execute: async ({ count = 80 } = {}) => log.tail(count).join('\n') || '(暂无日志)'
    },
    claude_zh_plus_diagnostic_package: {
      description: '导出诊断包：插件版本、当前模式、译文包信息、副本状态、配置和最近日志。只读。',
      args: noArgs,
      execute: async () => {
        const s = snapshot();
        return text({
          at: new Date().toISOString(),
          pluginVersion: s.version,
          activeMode: s.activeMode,
          runningClaude: s.runningClaude,
          ui: s.ui,
          copy: s.copy,
          config: getConfig(),
          diagnostic: (await diagnose()).checks,
          recentLogs: log.tail(120)
        });
      }
    }
  };

  if (getConfig().ui.enabled) refreshUi();
  syncAutoApply();

  const dashboard = createConsole({ tools, log, embed: hosted });
  const session = createSessionPublisher(options.sessionDirectory);

  async function openDashboard() {
    const url = await dashboard.start();
    if (hosted) session.publish(url);
    return url;
  }
  if (hosted) await openDashboard().catch((error) => log('console-autostart-failed', error?.message ?? String(error)));

  return {
    tool: {
      ...tools,
      claude_zh_plus_console: {
        description: '打开或关闭本机控制台（只监听 127.0.0.1 的网页）。open 返回带一次性令牌的地址，用浏览器打开；令牌随控制台重启而变，不要转发给别人。',
        args: { type: 'object', properties: { action: { type: 'string', enum: ['open', 'stop'] } }, additionalProperties: false },
        execute: async ({ action = 'open' } = {}) => {
          if (action === 'stop') { session.retire(); autoApply.stop(); cdpWatcher?.stop(); detachManualInjector(); await dashboard.stop(); return text({ running: false }); }
          const url = await openDashboard();
          syncAutoApply();
          return text({ running: true, url, note: '用浏览器打开这个地址；令牌只在此地址里，页面会把它从地址栏抹掉。' });
        }
      }
    }
  };
}
