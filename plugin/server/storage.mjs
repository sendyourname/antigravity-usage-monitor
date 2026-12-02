import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export const DEFAULT_SETTINGS = {
  contextWindowTokens: 1_000_000,
  sessionWindowHours: 5,
  sessionBudgetTokens: 25_000_000,
  weeklyBudgetTokens: 150_000_000,
  metricMode: 'all', // 'all' (input + cache_read + output) | 'fresh' (input + output)
  pinnedRepoPath: '',
  autoRefreshSeconds: 5,
};

export function resolveDataDir(argv = process.argv.slice(2)) {
  for (const arg of argv) {
    if (arg.startsWith('--data_dir=')) {
      const val = arg.slice('--data_dir='.length).trim();
      if (val) return val;
    }
  }
  const idx = argv.indexOf('--data_dir');
  if (idx !== -1 && argv[idx + 1]) {
    return argv[idx + 1].trim();
  }
  if (process.env.PLUGIN_DATA) {
    return process.env.PLUGIN_DATA;
  }
  return path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'usage-monitor');
}

export class SettingsStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.filePath = path.join(dataDir, 'settings.json');
  }

  load() {
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      return sanitizeSettings({ ...DEFAULT_SETTINGS, ...parsed });
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  }

  save(partial) {
    const current = this.load();
    const next = sanitizeSettings({ ...current, ...partial });
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmpPath = `${this.filePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(next, null, 2) + '\n', 'utf8');
    fs.renameSync(tmpPath, this.filePath);
    return next;
  }
}

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function sanitizeSettings(raw) {
  return {
    contextWindowTokens: clampInt(raw.contextWindowTokens, 10_000, 10_000_000, DEFAULT_SETTINGS.contextWindowTokens),
    sessionWindowHours: clampInt(raw.sessionWindowHours, 1, 48, DEFAULT_SETTINGS.sessionWindowHours),
    sessionBudgetTokens: clampInt(raw.sessionBudgetTokens, 10_000, 500_000_000, DEFAULT_SETTINGS.sessionBudgetTokens),
    weeklyBudgetTokens: clampInt(raw.weeklyBudgetTokens, 50_000, 2_000_000_000, DEFAULT_SETTINGS.weeklyBudgetTokens),
    metricMode: raw.metricMode === 'fresh' ? 'fresh' : 'all',
    pinnedRepoPath: typeof raw.pinnedRepoPath === 'string' ? raw.pinnedRepoPath.trim() : '',
    autoRefreshSeconds: clampInt(raw.autoRefreshSeconds, 0, 300, DEFAULT_SETTINGS.autoRefreshSeconds),
  };
}
