import os from 'node:os';
import path from 'node:path';

export function appSupportDirectory(platform = process.platform, env = process.env, home = os.homedir()) {
  if (platform === 'win32') return env.LOCALAPPDATA || path.win32.join(home, 'AppData', 'Local');
  if (platform === 'darwin') return path.posix.join(home, 'Library', 'Application Support');
  if (platform === 'linux') return path.posix.resolve(env.XDG_CONFIG_HOME || path.posix.join(home, '.config'));
  return path.posix.join(home, '.local', 'share');
}

export const localAppData = appSupportDirectory();
export const claudeHome = path.join(localAppData, 'Claude-3p');
export const configLibrary = path.join(claudeHome, 'configLibrary');

export function stateDirectory(options = {}) {
  return options.stateDirectory ? path.resolve(String(options.stateDirectory)) : path.join(claudeHome, 'zh-plus');
}
