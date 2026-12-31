import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { createHash, randomBytes } from 'node:crypto';
import { closeDevTools, listClaudeMains } from './claude.mjs';
import { startWatcher } from './automation.mjs';

export const RETRY_DELAY_MS = 2000;
export const REBIND_POLL_MS = 2000;
export const RESTART_MIN_MS = 5000;
export const RESTART_MAX_MS = 60000;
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

// .NET StartTime.Ticks -> ISO（保留 7 位小数，与 listMains 的 CreationDate 口径一致）。
export function ticksToIso(ticks) {
  const value = BigInt(ticks ?? 0);
  if (value <= EPOCH_TICKS) return null;
  const delta = value - EPOCH_TICKS;
  const seconds = delta / 10000000n;
  const fraction = String(delta % 10000000n).padStart(7, '0');
  const ms = Number(seconds) * 1000;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().replace(/\.\d{3}Z$/, `.${fraction}Z`);
}

export function installChanged(expectedExe, currentDir, exists = fs.existsSync) {
  if (!expectedExe || !currentDir || exists(expectedExe)) return false;
  const legacyPerUser = /^app-\d+(?:\.\d+)*$/i.test(path.basename(currentDir));
  const next = legacyPerUser
    ? path.join(currentDir, 'Claude.exe')
    : path.join(currentDir, 'app', 'Claude.exe');
  return String(next).toLowerCase() !== String(expectedExe).toLowerCase();
}

export function createAutoApply({ directory, getConfig, log, findPackage, prepare, inject, watch = startWatcher, listMains = listClaudeMains, close = closeDevTools, lockName = 'autoload.lock' }) {
  const lockFile = path.join(directory, lockName);
  const lockIdentity = process.platform === 'win32' ? lockName.toLowerCase() : lockName;
  const reclaimKey = createHash('sha256').update(`${path.resolve(directory).toLowerCase()}\0${lockIdentity}`).digest('hex');
  const reclaimEndpoint = process.platform === 'win32'
    ? `\\\\.\\pipe\\magpie-claude-desktop-zh-plus-reclaim-${reclaimKey}`
    : path.join(directory, `.${lockName}.${reclaimKey}.reclaim.sock`);
  // PID alone is not an owner identity: two plugin instances can live in the
  // same Magpie/Bun process and therefore share process.pid.
  const lockToken = `${process.pid}:${randomBytes(16).toString('hex')}`;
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
  let useElevated = false;
  let elevationDeniedFor = null;
  let lastRequiredTicks = null;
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

  function pidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try { process.kill(pid, 0); return true; }
    catch (error) { return error?.code === 'EPERM'; }
  }
  function withReclaimMutex(reclaim) {
    return new Promise((resolve) => {
      const server = net.createServer();
      let settled = false;
      server.once('error', () => {
        if (settled) return;
        settled = true;
        resolve(false);
      });
      server.listen(reclaimEndpoint, () => {
        let result = false;
        try { result = reclaim(); } catch { result = false; }
        server.close(() => {
          if (settled) return;
          settled = true;
          resolve(result);
        });
      });
    });
  }
  function createLock() {
    let fd;
    try {
      fd = fs.openSync(lockFile, 'wx', 0o600);
      fs.writeFileSync(fd, lockToken);
      owner = true;
      return true;
    } catch { return false; }
    finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* already closed */ } }
  }
  async function acquire() {
    try { fs.mkdirSync(directory, { recursive: true }); } catch { return false; }
    if (createLock()) return true;
    let raw;
    try { raw = fs.readFileSync(lockFile, 'utf8').trim(); } catch { return false; }
    if (raw === lockToken) { owner = true; return true; }
    const match = /^(\d+)(?::[a-f0-9]{32})?$/.exec(raw);
    if (!match) return false;
    const oldPid = Number(match[1]);
    // A legacy PID-only lock or another token from this process belongs to a
    // different live instance. Never let it be mistaken for our own lock.
    if (oldPid === process.pid || pidAlive(oldPid)) return false;
    // The OS-owned named pipe serializes stale-lock recovery and is released
    // automatically if the reclaiming host exits mid-operation.
    return withReclaimMutex(() => {
      try {
        if (fs.readFileSync(lockFile, 'utf8').trim() !== raw || pidAlive(oldPid)) return false;
        fs.unlinkSync(lockFile);
        return createLock();
      } catch { return false; }
    });
  }
  function release() {
    if (!owner) return;
    owner = false;
    try { if (fs.readFileSync(lockFile, 'utf8').trim() === lockToken) fs.unlinkSync(lockFile); } catch { /* 忽略 */ }
  }

  function pruneRuntime(keep = 3, maxAgeMs = RUNTIME_MAX_AGE_MS, now = Date.now()) {
    const root = path.join(directory, 'runtime');
    try {
      const dirs = fs.readdirSync(root).map((name) => {
        const dir = path.join(root, name);
        const stat = fs.statSync(dir);
        let liveWatcher = false;
        try { liveWatcher = pidAlive(Number(fs.readFileSync(path.join(dir, 'watch.pid'), 'utf8'))); } catch { /* no watcher pid */ }
        const active = (watching && watcher?.runDir && path.resolve(dir) === path.resolve(watcher.runDir)) || liveWatcher;
        return { name, t: stat.mtimeMs, active };
      }).sort((a, b) => b.t - a.t);
      let removed = 0;
      let kept = 0;
      for (const entry of dirs) {
        if (entry.active) continue;
        if (now - entry.t <= maxAgeMs && kept < keep) { kept += 1; continue; }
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
        await close();
        try {
          const config = getConfig();
          const bundle = prepare({ directory, locale: config.ui.locale, packageDir: packageDir() });
          const result = await inject({ manifestFile: bundle.manifestFile, runDir: bundle.runDir, log: (...parts) => log('bridge', ...parts) });
          finalState = result.result?.state ?? result.result?.uiState ?? bridgeState(bundle.runDir) ?? (result.ok ? 'Unknown' : 'BridgeFailed');
          error = null;
          log('inject', label, `attempt=${attempt}`, `exit=${result.exitCode}`, `state=${finalState}`);
          await close();
          if (finalState === 'Applied' || finalState === 'ElevationDenied') break;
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
        const legacyPerUser = /^app-\d+(?:\.\d+)*$/i.test(path.basename(dir));
        const nextExe = legacyPerUser ? path.join(dir, 'Claude.exe') : path.join(dir, 'app', 'Claude.exe');
        log('watch-rebind', `旧路径已失效，改用 ${nextExe}`);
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
      if (!owner) owner = await acquire();
      if (stale()) { release(); return; }
      if (!owner) return later(5000);
      const dir = packageDir();
      if (!dir) return later(15000);
      pruneRuntime(3);
      const config = getConfig();
      const bundle = prepare({ directory, locale: config.ui.locale, packageDir: dir });
      await close();
      if (stale()) return;
      const exe = bundle.manifest?.sourceExecutable;
      const mains = exe ? await listMains(exe) : [];
      if (stale()) return;
      currentSessions = mains.map((m) => m.started).filter(Boolean);
      const sessionTick = mains.reduce((max, m) => { const t = isoToTicks(m.started); return t > max ? t : max; }, 0n);
      // A persisted Applied state with no running Claude is stale; don't claim
      // localization for a session that no longer exists.
      if (!currentSessions.length && last?.label === 'persisted') last = null;
      // 旧版本曾把 Applied 写进 apply-state 但 sessions 字段记成旧会话，
      // 而 at 时间恰是被注入会话的启动时刻。若 at 与当前会话相差 <60s，
      // 说明这份 Applied 就是给当前会话的，自愈修正 sessions 避免重复注入。
      if (persisted?.state === 'Applied' && persisted.at && currentSessions.length === 1) {
        const sessionMs = Date.parse(currentSessions[0]);
        if (Number.isFinite(sessionMs) && Math.abs(persisted.at - sessionMs) < 60000 && !persistedSessions.includes(currentSessions[0])) {
          persistedSessions = [currentSessions[0]];
          writeApplyState('Applied', getConfig().ui.locale, persistedSessions);
          log('apply-state-healed', `会话 ${currentSessions[0]} 的 Applied 记录被修正`);
        }
      }
      // 单一会话口径：apply-state.json 的 ISO 会话与当前 listMains 的 ISO 精确匹配。
      const sessionCovered = currentSessions.length > 0 && currentSessions.every((s) => persistedSessions.includes(s));
      const wasApplied = last?.state === 'Applied' || sessionCovered;
      const sameSessionApplied = wasApplied && sessionCovered;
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
      let suspended = false;
      let elevationRequested = false;
      let elevationTicks = null;
      watcher = watch({
        manifestFile: bundle.manifestFile,
        runDir: bundle.runDir,
        hostProcessId: process.pid,
        elevated: useElevated,
        skipClaudeStartedThrough: skipTicks,
        log: (...parts) => log('bridge', ...parts),
        onState: (result) => {
          last = { at: Date.now(), label: 'watch', state: result.state, attempts: 1, error: null };
          if (result.state === 'ElevationRequired') {
            elevationRequested = true;
            if (result.applicationStartTicks) { elevationTicks = String(result.applicationStartTicks); lastRequiredTicks = elevationTicks; }
          }
          if (result.state === 'InjectionSuspended') suspended = true;
          if (result.state === 'Applied') {
            // 用回执里的会话 ticks 作为权威标识，避免看守运行期间 Claude 重启后
            // 用 boot 时的陈旧 currentSessions 写状态。
            const appliedSession = ticksToIso(result.applicationStartTicks);
            const sessions = appliedSession ? [appliedSession] : (currentSessions.length ? currentSessions : persistedSessions);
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
      if (elevationRequested && !useElevated) {
        const ticks = elevationTicks ?? lastRequiredTicks;
        if (ticks && elevationDeniedFor === ticks) {
          log('elevation-suppressed', `会话已拒绝过管理员授权：${ticks}`);
          last = { at: Date.now(), label: 'watch', state: 'ElevationDenied', attempts: 1, error: 'administrator authorization declined' };
          later(RESTART_MAX_MS);
        } else {
          useElevated = true;
          log('elevation-relaunch', 'Claude 以管理员身份运行，改用管理员权限看守');
          later(300);
        }
        return;
      }
      if (useElevated && last?.state === 'ElevationDenied') {
        useElevated = false;
        elevationDeniedFor = elevationTicks ?? lastRequiredTicks ?? 'unknown';
        log('elevation-denied', '未获得管理员授权，暂停自动注入，稍后重试');
        later(RESTART_MAX_MS);
        return;
      }
      // 管理员看守退出后不长期保留提权偏好：下次启动按窗口新鲜度决定是否再次请求。
      if (useElevated) useElevated = false;
      if (suspended) {
        // 连续失败后已停止看守：长时间退避，避免刚关闭又立刻重开反复弹文件框。
        restarts = 0;
        log('watch-suspended-backoff', `等待 ${RESTART_MAX_MS / 1000}s 后重试`);
        later(RESTART_MAX_MS);
      } else {
        restarts = Date.now() - startedAt > 60000 ? 0 : restarts + 1;
        later(Math.min(RESTART_MIN_MS * 2 ** restarts, RESTART_MAX_MS));
      }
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
      useElevated = false;
      elevationDeniedFor = null;
      lastRequiredTicks = null;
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
      elevationDeniedFor = null;
      try { watcher?.stop(); } catch { /* 已退出 */ }
      try {
        return await apply('manual', attempts);
      } finally {
        autoApplySuspended = false;
        useElevated = false;
        if (wasWatching) later(RESTART_MIN_MS);
      }
    },
    status: () => {
      const ok = last?.state === 'Applied';
      const suspendedState = last?.state === 'InjectionSuspended';
      const elevationDenied = last?.state === 'ElevationDenied';
      const elevationPending = last?.state === 'ElevationRequired';
      const level = ok ? 'ok' : suspendedState || elevationDenied || elevationPending ? 'warn' : last && !ok ? 'bad' : running ? 'warn' : 'idle';
      const label = ok ? '已汉化' : suspendedState ? '已暂停，等待下次窗口' : elevationDenied ? '需要管理员授权' : elevationPending ? '正在请求管理员授权' : last && !ok ? '注入失败' : running ? '等待注入' : '未运行';
      return { running, owner, standby: running && !owner, watching, busy, last, level, label, runtime: runtimeStats() };
    }
  };
}
