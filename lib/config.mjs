import fs from 'node:fs';
import path from 'node:path';

export const UI_LOCALES = ['zh-Hans', 'zh-Hant'];
const checkLocale = (value) => {
  const locale = String(value);
  if (!UI_LOCALES.includes(locale)) throw new Error(`ui.locale 必须是 ${UI_LOCALES.join('/')} 之一`);
  return locale;
};

export const DEFAULTS = Object.freeze({
  ui: { locale: 'zh-Hans', enabled: true, autoApply: true, debugPort: 9229 }
});

function merge(base, patch) {
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (value === undefined) continue;
    if (value && typeof value === 'object' && !Array.isArray(value) && base?.[key] && typeof base[key] === 'object') out[key] = merge(base[key], value);
    else out[key] = value;
  }
  return out;
}

function int(value, name, min, max) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} 必须是 ${min}–${max} 的整数`);
  return n;
}

// 只保留 ui；旧的 proxy/thinking 配置字段会被自动丢弃，不写回。
export function validate(config) {
  const u = config?.ui ?? {};
  return {
    ui: {
      locale: checkLocale(u.locale ?? 'zh-Hans'),
      enabled: u.enabled !== false,
      autoApply: u.autoApply !== false,
      debugPort: int(u.debugPort ?? 9229, 'ui.debugPort', 1024, 65535)
    }
  };
}

export function createConfigStore(directory, options = {}) {
  const file = path.join(directory, 'config.json');
  fs.mkdirSync(directory, { recursive: true });
  let current;
  try {
    const saved = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
    current = validate(merge(merge(DEFAULTS, { ui: options.ui }), saved));
  } catch {
    current = validate(merge(DEFAULTS, {}));
  }
  function persist() {
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(current, null, 2)}\n`);
    fs.renameSync(tmp, file);
  }
  return {
    file,
    get: () => current,
    patch(change) {
      const next = validate(merge(current, change));
      current = next;
      persist();
      return current;
    }
  };
}
