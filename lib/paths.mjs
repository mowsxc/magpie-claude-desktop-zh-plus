import os from 'node:os';
import path from 'node:path';

export const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
export const claudeHome = path.join(localAppData, 'Claude-3p');
export const configLibrary = path.join(claudeHome, 'configLibrary');

export function stateDirectory(options = {}) {
  return options.stateDirectory ? path.resolve(String(options.stateDirectory)) : path.join(claudeHome, 'zh-plus');
}
