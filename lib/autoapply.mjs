import fs from 'node:fs';
import path from 'node:path';
import { closeDevTools, listClaudeMains } from './claude.mjs';
import { startWatcher } from './automation.mjs';

const RETRY_DELAY_MS = 2000;
const REBIND_POLL_MS = 2000;
const RESTART_MIN_MS = 5000;
const RESTART_MAX_MS = 60000;
const PACKAGE_TTL_MS = 60000;
const MAX_ATTEMPTS = 5;
const WATCH_STATE_FILE = 'watch-state.json';
const APPLY_STATE_FILE = 'apply-state.json';
const RUNTIME_MAX_AGE_MS = 7 * 24 * 3600 * 1000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const EPOCH_TICKS = 621355968000000000n;

export function isoToTicks(iso) {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?Z$/.exec(String(iso));
  if (!match) return 0n;
  const seconds = Math.round(Date.parse(`${match[1]}Z`) / 1000);
  if (!Number.isFinite(seconds)) return 0n;
  const fraction = (match[2] ?? '').padEnd(7, '0').slice(0, 7);
  return BigInt(seconds) * 10000000n + BigInt(fraction) + EPOCH_TICKS;
}

export function installChanged(expectedExe, currentDir, exists = fs.existsSync) {
  if (!expectedExe || !currentDir || exists(expectedExe)) return false;
  const next = path.join(currentDir, 'app', 'Claude.exe');
  return String(next).toLowerCase() !== String(expectedExe).toLowerCase();
}

export function createAutoApply({ directory, getConfig, log, findPackage, prepare, inject, watch = startWatcher, listMains = listClaudeMains, lockName = 'autoload.lock' }) {
  const lockFile = path.join(directory, lockName);
  const watchStateFile = path.join(directory, WATCH_STATE_FILE);
  const applyStateFile = path.join(directory, APPLY_STATE_FILE);
  function readWatchState() {
    try { const v = JSON.parse(fs.readFileSync(watchStateFile, 'utf8')); return typeof v.skipTicks === 'string' ? BigInt(v.skipTicks) : null; }
    catch { return null; }
  }
  function writeWatchState(ticks) {
    try { fs.mkdirSync(directory, { recursive: true }); fs.writeFileSync(watchStateFile, JSON.stringify({ skipTicks: String(ticks), at: Date.now() })); }
    catch { /* 写失败只影响跨重载缓存，不影响功能 */ }
  }
  function readApplyState() {
    try {
      const v = JSON.parse(fs.readFileSync(applyStateFile, 'utf8'));
      if (typeof v.state !== 'string' || !Array.isArray(v.sessions)) return null;
      return { state: v.state, locale: v.locale ?? null, sessions: v.sessions.filter(s => typeof s === 'string'), at: v.at ?? 0 };
    } catch { return null; }
  }
  const TICK_TOLERANCE = 10000000n; // 1s: .NET/JS sub-microsecond precision差
  function tickCovered(list, target) {
    return list.some((t) => t > target - TICK_TOLERANCE && t < target + TICK_TOLERANCE);
  }
  function recordedAppliedTicks() {
    const ticks = [];
    const root = path.join(directory, 'runtime');
    try {
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        try {
          const v = JSON.parse(fs.readFileSync(path.join(root, entry.name, 'applied.session.json'), 'utf8'));
          if (v.state === 'Applied' && /^\d+$/.test(String(v.startedTicks ?? ''))) ticks.push(BigInt(v.startedTicks));
        } catch { /* 无标记或读取失败 */ }
      }
    } catch { /* 无 runtime 目录 */ }
    return ticks;
  }
  function writeApplyState(state, locale, sessions) {
    try {
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(applyStateFile, JSON.stringify({ state, locale, sessions, at: Date.now() }));
    } catch { /* 写失败只影响跨重载识别，不影响功能 */ }
  }
  let skipTicks = readWatchState();
  let timer = null;
  let rebindTimer = null;
  let running = false;
  let busy = false;
  let booting = false;
  let generation = 0; // stop()/start() 递增，作废旧 boot 的异步 continuation
  let owner = false;
  let watcher = null;
  let watching = false;
  let restarts = 0;
  let autoApplySuspended = false;
  const persisted = readApplyState();
  let last = persisted && persisted.state === 'Applied' ? { at: persisted.at, label: 'persisted', state: 'Applied', attempts: 0, error: null } : null;
  let persistedSessions = persisted?.sessions ?? [];
  let currentSessions = [];
  let boundExe = null;
  let cachedPackage = { at: 0, dir: null };

  function packageDir() {
    if (Date.now() - cachedPackage.at > PACKAGE_TTL_MS) cachedPackage = { at: Date.now(), dir: findPackage() };
    return cachedPackage.dir;
  }

  function acquire() {
    try {
      const old = Number(fs.readFileSync(lockFile, 'utf8'));
      if (old && old !== process.pid) {
        try { process.kill(old, 0); return false; }
        catch (error) { if (error?.code !== 'ESRCH') return false; }
      }
    } catch { /* 没有锁文件 */ }
    try { fs.mkdirSync(directory, { recursive: true }); fs.writeFileSync(lockFile, String(process.pid)); return true; } catch { return false; }
  }
  function release() {
    if (!owner) return;
    owner = false;
    try { if (Number(fs.readFileSync(lockFile, 'utf8')) === process.pid) fs.unlinkSync(lockFile); } catch { /* 忽略 */ }
  }

  function pruneRuntime(keep = 3, maxAgeMs = RUNTIME_MAX_AGE_MS, now = Date.now()) {
    const root = path.join(directory, 'runtime');
    try {
      const dirs = fs.readdirSync(root).map((name) => {
        const stat = fs.statSync(path.join(root, name));
        return { name, t: stat.mtimeMs, active: watching && watcher?.runDir ? path.resolve(root, name) === path.resolve(watcher.runDir) : false };
      }).sort((a, b) => b.t - a.t).filter((entry) => !entry.active);
      let removed = 0;
      for (const entry of dirs.slice(keep)) {
        try { fs.rmSync(path.join(root, entry.name), { recursive: true, force: true }); removed += 1; } catch { /* 占用中，下次再清 */ }
      }
      return removed;
    } catch { return 0; }
  }
  function runtimeStats() {
    const root = path.join(directory, 'runtime');
    try {
      const dirs = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory());
      const ages = dirs.map((e) => Date.now() - fs.statSync(path.join(root, e.name)).mtimeMs);
      return { dirs: dirs.length, oldestMs: ages.length ? Math.max(0, ...ages) : 0 };
    } catch { return { dirs: 0, oldestMs: 0 }; }
  }

  function bridgeState(runDir) {
    try {
      const bridge = path.join(runDir, 'bridge');
      const files = fs.readdirSync(bridge, { recursive: true }).filter((file) => String(file).endsWith('result.json'));
      if (files.length) return JSON.parse(fs.readFileSync(path.join(bridge, String(files.at(-1))), 'utf8')).state ?? null;
    } catch { /* 无报告 */ }
    return null;
  }

  async function apply(label, attempts = MAX_ATTEMPTS) {
    if (busy) return { state: 'Busy', at: Date.now(), label };
    busy = true;
    let finalState = null;
    let error = null;
    let used = 0;
    try {
      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        used = attempt;
        await closeDevTools();
        try {
          const config = getConfig();
          const bundle = prepare({ directory, locale: config.ui.locale, packageDir: packageDir() });
          const result = await inject({ manifestFile: bundle.manifestFile, runDir: bundle.runDir, log: (...parts) => log('bridge', ...parts) });
          finalState = result.result?.state ?? result.result?.uiState ?? bridgeState(bundle.runDir) ?? (result.ok ? 'Unknown' : 'BridgeFailed');
          error = null;
          log('inject', label, `attempt=${attempt}`, `exit=${result.exitCode}`, `state=${finalState}`);
          await closeDevTools();
          if (finalState === 'Applied') break;
        } catch (caught) {
          finalState = 'Error';
          error = caught?.message ?? String(caught);
          log('inject-error', label, `attempt=${attempt}`, error);
        }
        if (attempt < attempts) await sleep(RETRY_DELAY_MS);
      }
      if (finalState !== 'Applied') log('inject-gave-up', label, finalState);
    } finally {
      busy = false;
    }
    last = { at: Date.now(), label, state: finalState, attempts: used, error };
    if (finalState === 'Applied') {
      const sessions = currentSessions.length ? currentSessions : persistedSessions;
      writeApplyState('Applied', getConfig().ui.locale, sessions);
      persistedSessions = sessions;
    }
    return last;
  }

  function later(ms) {
    if (!running) return;
    clearTimeout(timer);
    timer = setTimeout(boot, ms);
    timer.unref?.();
  }

  function watchRebind() {
    clearTimeout(rebindTimer);
    if (!running || !boundExe) return;
    rebindTimer = setTimeout(() => {
      rebindTimer = null;
      if (!running || !boundExe) return;
      const dir = packageDir();
      if (installChanged(boundExe, dir)) {
        log('watch-rebind', `旧路径已失效，改用 ${path.join(dir, 'app', 'Claude.exe')}`);
        skipTicks = null;
        writeWatchState(0n);
        boundExe = null;
        try { watcher?.stop(); } catch { /* 已退出 */ }
      } else {
        watchRebind();
      }
    }, REBIND_POLL_MS);
    rebindTimer.unref?.();
  }

  async function boot() {
    if (!running || booting) return;
    booting = true;
    const gen = generation;
    const stale = () => !running || gen !== generation;
    try {
      if (!owner) owner = acquire();
      if (!owner) return later(5000);
      const dir = packageDir();
      if (!dir) return later(15000);
      pruneRuntime(3);
      const config = getConfig();
      const bundle = prepare({ directory, locale: config.ui.locale, packageDir: dir });
      await closeDevTools();
      if (stale()) return;
      const exe = bundle.manifest?.sourceExecutable;
      const mains = exe ? await listMains(exe) : [];
      if (stale()) return;
      currentSessions = mains.map((m) => m.started).filter(Boolean);
      const sessionTick = mains.reduce((max, m) => { const t = isoToTicks(m.started); return t > max ? t : max; }, 0n);
      // A persisted Applied state with no running Claude is stale; don't claim
      // localization for a session that no longer exists.
      if (!currentSessions.length && last?.label === 'persisted') last = null;
      // A persisted Applied state (in apply-state.json or left by a watcher in
      // runtime/*/applied.session.json) for the same Claude sessions means the
      // pages are already localized. Keep them excluded instead of re-injecting.
      const appliedTicks = recordedAppliedTicks();
      const ticksCovered = currentSessions.length > 0 && currentSessions.every((s) => tickCovered(appliedTicks, isoToTicks(s)));
      const persistedTicks = persistedSessions.map((s) => isoToTicks(s));
      const sessionCovered = currentSessions.length > 0 && currentSessions.every((s) =>
        persistedSessions.includes(s) || tickCovered(persistedTicks, isoToTicks(s)));
      const wasApplied = last?.state === 'Applied' || ticksCovered || sessionCovered;
      const sameSessionApplied = wasApplied && currentSessions.length > 0 && (ticksCovered || sessionCovered);
      // persisted 的"已汉化"只对其记录时的会话有效；Claude 换了会话必须清除，
      // 否则 UI 显示已汉化但实际未注入（用户看到英文界面）。
      if (last?.label === 'persisted' && !sameSessionApplied) {
        log('persisted-stale', `会话已变化，清除已汉化状态：${currentSessions[0] ?? 'none'}`);
        last = null;
      }
      if (sameSessionApplied && skipTicks !== sessionTick) {
        skipTicks = sessionTick;
        writeWatchState(skipTicks);
        log('watch-restored', `same Claude session already localized through ticks=${skipTicks}`);
      } else if (skipTicks === null) {
        skipTicks = sessionTick;
        writeWatchState(skipTicks);
        log('watch-skip', skipTicks > 0n ? `existing Claude through ticks=${skipTicks}` : 'no existing Claude');
      }
      if (sameSessionApplied && last?.label !== 'persisted') last = { at: Date.now(), label: 'persisted', state: 'Applied', attempts: 0, error: null };
      if (stale()) return; // stop() 在 await 期间发生，绝不启动孤儿 watcher
      const startedAt = Date.now();
      watcher = watch({
        manifestFile: bundle.manifestFile,
        runDir: bundle.runDir,
        hostProcessId: process.pid,
        skipClaudeStartedThrough: skipTicks,
        log: (...parts) => log('bridge', ...parts),
        onState: (result) => {
          last = { at: Date.now(), label: 'watch', state: result.state, attempts: 1, error: null };
          if (result.state === 'Applied') {
            const sessions = currentSessions.length ? currentSessions : persistedSessions;
            writeApplyState('Applied', getConfig().ui.locale, sessions);
            persistedSessions = sessions;
          }
        }
      });
      boundExe = bundle.manifest?.sourceExecutable ?? null;
      watching = true;
      log('watch-start', `pid=${watcher.pid}`);
      watchRebind();
      const exit = await watcher.exited;
      watching = false;
      watcher = null;
      clearTimeout(rebindTimer); rebindTimer = null;
      log('watch-exit', `code=${exit.code}`, exit.stderr ? exit.stderr.replace(/\s+/g, ' ').slice(-300) : '');
      if (!running || autoApplySuspended || gen !== generation) return;
      restarts = Date.now() - startedAt > 60000 ? 0 : restarts + 1;
      later(Math.min(RESTART_MIN_MS * 2 ** restarts, RESTART_MAX_MS));
    } catch (error) {
      watching = false;
      if (gen !== generation) return; // 已被 stop() 作废
      log('autoapply-error', error?.message ?? String(error));
      last = { at: Date.now(), label: 'watch', state: 'Error', attempts: 0, error: error?.message ?? String(error) };
      restarts += 1;
      later(Math.min(RESTART_MIN_MS * 2 ** restarts, RESTART_MAX_MS));
    } finally {
      booting = false;
    }
  }

  return {
    start() {
      if (running) return;
      running = true;
      generation += 1;
      restarts = 0;
      log('autoapply-start', '');
      timer = setTimeout(boot, 0);
      timer.unref?.();
    },
    stop() {
      if (!running && !owner) return;
      running = false;
      generation += 1;
      clearTimeout(timer); clearTimeout(rebindTimer);
      timer = null; rebindTimer = null;
      try { watcher?.stop(); } catch { /* 已退出 */ }
      release();
      log('autoapply-stop', '');
    },
    applyNow: async ({ attempts = 2 } = {}) => {
      if (!running) return apply('manual', attempts);
      const wasWatching = watching;
      autoApplySuspended = true;
      clearTimeout(rebindTimer); rebindTimer = null;
      try { watcher?.stop(); } catch { /* 已退出 */ }
      try {
        return await apply('manual', attempts);
      } finally {
        autoApplySuspended = false;
        if (wasWatching) later(RESTART_MIN_MS);
      }
    },
    status: () => {
      const ok = last?.state === 'Applied';
      const level = ok ? 'ok' : last && !ok ? 'bad' : running ? 'warn' : 'idle';
      const label = ok ? '已汉化' : last && !ok ? '注入失败' : running ? '等待注入' : '未运行';
      return { running, owner, standby: running && !owner, watching, busy, last, level, label, runtime: runtimeStats() };
    }
  };
}
