import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { z } from 'zod';

interface Settings {
  contextWindowTokens: number;
  sessionWindowHours: number;
  sessionBudgetTokens: number;
  weeklyBudgetTokens: number;
  metricMode: 'all' | 'fresh';
  pinnedRepoPath: string;
  autoRefreshSeconds: number;
}

interface ModelInfo {
  rawModel: string;
  modelName: string;
  effort: string;
}

interface ActiveSession {
  conversationId: string;
  title: string;
  model: ModelInfo;
  turnCount: number;
  lastTimestamp: number;
  isLive: boolean;
  contextTokens: number;
  latestTurn: {
    contextTokens: number;
    inputTokens: number;
    cacheReadTokens: number;
    outputTokens: number;
    timestampMs: number;
  };
  totals: {
    inputTokens: number;
    cacheReadTokens: number;
    outputTokens: number;
    allTokens: number;
    freshTokens: number;
  };
  cacheHitRate: number;
}

interface SessionWindow {
  windowHours: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  allTokens: number;
  freshTokens: number;
  activeTokens: number;
  turnCount: number;
  conversationCount: number;
  nextResetMs: number | null;
}

interface WeeklyWindow {
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  allTokens: number;
  freshTokens: number;
  activeTokens: number;
  turnCount: number;
  conversationCount: number;
}

interface DailyBucket {
  date: string;
  label: string;
  activeTokens: number;
  allTokens: number;
  freshTokens: number;
  turns: number;
}

interface ModelBreakdown {
  modelName: string;
  effort: string;
  activeTokens: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  turns: number;
}

interface RecentSession {
  conversationId: string;
  title: string;
  modelName: string;
  effort: string;
  turnCount: number;
  lastTimestamp: number;
  isLive: boolean;
  contextTokens: number;
  activeTokens: number;
}

interface GitFile {
  path: string;
  absolutePath: string;
  status: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
  added: number;
  deleted: number;
  binary: boolean;
}

interface GitSummary {
  isGitRepo: boolean;
  repoPath: string;
  repoName: string;
  branch: string;
  ahead: number;
  behind: number;
  totalFiles: number;
  totalAdded: number;
  totalDeleted: number;
  files: GitFile[];
  truncatedFileList?: boolean;
  error: string | null;
}

interface DashboardPayload {
  settings: Settings;
  usage: {
    generatedAt: number;
    totalConversationsScanned: number;
    activeSession: ActiveSession | null;
    sessionWindow: SessionWindow;
    weeklyWindow: WeeklyWindow;
    dailyBreakdown: DailyBucket[];
    modelBreakdown: ModelBreakdown[];
    recentSessions: RecentSession[];
  };
  git: GitSummary;
  discoveredRepos: { path: string; name: string }[];
}

interface FileDiffState {
  loading: boolean;
  diff: string;
  error: string | null;
  truncated: boolean;
  scope: 'all' | 'staged' | 'unstaged';
}

const state = {
  data: null as DashboardPayload | null,
  selectedConversationId: '' as string,
  selectedRepoPath: '' as string,
  activeTab: 'diffs' as 'diffs' | 'breakdown',
  diffScope: 'all' as 'all' | 'staged' | 'unstaged',
  expandedFiles: new Set<string>(),
  fileDiffs: new Map<string, FileDiffState>(),
  settingsOpen: false,
  autoRefresh: true,
  refreshing: false,
  canCallServerTools: true,
  refreshTimer: null as number | null,
};

const app = new App({ name: 'Usage & Diff Monitor', version: '1.0.0' }, {});

function fmtTokens(n: number): string {
  if (!Number.isFinite(n)) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}K`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(2)}K`;
  return String(Math.round(n));
}

function fmtDuration(ms: number | null): string {
  if (ms === null || ms <= 0) return 'now';
  const totalMin = Math.ceil(ms / 60_000);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

function fmtAgo(tsMs: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - tsMs) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `${min}m ago`;
  const hrs = Math.floor(min / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function pctLevel(pct: number): 'ok' | 'warn' | 'crit' {
  if (pct >= 90) return 'crit';
  if (pct >= 70) return 'warn';
  return 'ok';
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showToast(msg: string) {
  let el = document.getElementById('toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'toast';
    el.className = 'toast';
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.classList.add('show');
  window.setTimeout(() => el?.classList.remove('show'), 2200);
}

function applyThemeContext(ctx: ReturnType<App['getHostContext']>) {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.setAttribute('data-theme', ctx.theme);
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
}

async function refreshDashboard(opts?: { silent?: boolean }) {
  if (state.refreshing || !state.canCallServerTools) return;
  state.refreshing = true;
  if (!opts?.silent) updateRefreshButton();
  try {
    const args: Record<string, string> = {};
    if (state.selectedConversationId) args.conversationId = state.selectedConversationId;
    if (state.selectedRepoPath) args.repoPath = state.selectedRepoPath;

    const result = await app.callServerTool({
      name: 'get_dashboard_data',
      arguments: args,
    });
    const payload = result?.structuredContent as DashboardPayload | undefined;
    if (payload) {
      applyPayload(payload);
    }
  } catch (err) {
    if (!opts?.silent) {
      showToast(`Refresh failed: ${(err as Error)?.message || 'error'}`);
    }
  } finally {
    state.refreshing = false;
    updateRefreshButton();
  }
}

async function loadFileDiff(filePath: string) {
  const repoPath = state.data?.git?.repoPath;
  if (!repoPath || !state.canCallServerTools) return;

  state.fileDiffs.set(filePath, {
    loading: true,
    diff: '',
    error: null,
    truncated: false,
    scope: state.diffScope,
  });
  render();

  try {
    const result = await app.callServerTool({
      name: 'get_file_diff',
      arguments: {
        repoPath,
        filePath,
        scope: state.diffScope,
      },
    });
    const sc = result?.structuredContent as
      | { diff?: string; error?: string | null; truncated?: boolean }
      | undefined;
    state.fileDiffs.set(filePath, {
      loading: false,
      diff: sc?.diff || '',
      error: sc?.error || null,
      truncated: Boolean(sc?.truncated),
      scope: state.diffScope,
    });
  } catch (err) {
    state.fileDiffs.set(filePath, {
      loading: false,
      diff: '',
      error: (err as Error)?.message || 'Failed to load diff',
      truncated: false,
      scope: state.diffScope,
    });
  }
  render();
}

async function saveSettingsFromForm(partial: Partial<Settings>) {
  if (!state.canCallServerTools) return;
  try {
    const result = await app.callServerTool({
      name: 'save_settings',
      arguments: partial as Record<string, unknown>,
    });
    const payload = result?.structuredContent as DashboardPayload | undefined;
    if (payload) {
      applyPayload(payload);
      showToast('Settings saved');
    }
  } catch (err) {
    showToast(`Save failed: ${(err as Error)?.message || 'error'}`);
  }
}

async function openFileInSidePane(absolutePath: string) {
  try {
    const uri = `file://${encodeURI(absolutePath)}`;
    const res = await app.request(
      {
        method: 'com.google.antigravity/toggle-aux-pane',
        params: { tabType: 'fileView', uri },
      },
      z.object({ isError: z.boolean().optional() }).passthrough(),
    );
    if (res?.isError) {
      showToast('File view is only available in conversation side pane');
    }
  } catch {
    showToast('File view not supported on this surface');
  }
}

function applyPayload(payload: DashboardPayload) {
  state.data = payload;
  if (!state.selectedConversationId && payload.usage.activeSession) {
    state.selectedConversationId = payload.usage.activeSession.conversationId;
  }
  if (!state.selectedRepoPath && payload.git.repoPath) {
    state.selectedRepoPath = payload.git.repoPath;
  }
  // Clear cached diffs for files that no longer exist in git status
  const currentPaths = new Set(payload.git.files.map((f) => f.path));
  for (const p of Array.from(state.expandedFiles)) {
    if (!currentPaths.has(p)) {
      state.expandedFiles.delete(p);
      state.fileDiffs.delete(p);
    }
  }
  scheduleAutoRefresh();
  render();
}

function scheduleAutoRefresh() {
  if (state.refreshTimer !== null) {
    window.clearInterval(state.refreshTimer);
    state.refreshTimer = null;
  }
  const sec = state.data?.settings?.autoRefreshSeconds ?? 5;
  if (state.autoRefresh && sec > 0 && state.canCallServerTools) {
    state.refreshTimer = window.setInterval(() => {
      if (!state.settingsOpen) {
        refreshDashboard({ silent: true });
      }
    }, sec * 1000);
  }
}

function updateRefreshButton() {
  const btn = document.getElementById('btn-refresh') as HTMLButtonElement | null;
  if (btn) {
    btn.disabled = state.refreshing;
    btn.textContent = state.refreshing ? 'Refreshing...' : 'Refresh';
  }
}

function renderDiffHtml(diffText: string): string {
  if (!diffText.trim()) {
    return '<div class="diff-loading">No diff lines for this scope.</div>';
  }
  const lines = diffText.split('\n');
  return lines
    .map((line) => {
      let cls = 'ctx';
      if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff --git') || line.startsWith('index ')) {
        cls = 'meta';
      } else if (line.startsWith('@@')) {
        cls = 'hunk';
      } else if (line.startsWith('+')) {
        cls = 'add';
      } else if (line.startsWith('-')) {
        cls = 'del';
      }
      return `<div class="diff-line ${cls}">${escapeHtml(line || ' ')}</div>`;
    })
    .join('');
}

function render() {
  const root = document.getElementById('root');
  if (!root) return;

  const data = state.data;
  if (!data) {
    root.innerHTML = `<div class="app"><div class="empty-state">Loading Antigravity usage telemetry & git diffs...</div></div>`;
    return;
  }

  const { settings, usage, git, discoveredRepos } = data;
  const active = usage.activeSession;

  const modelName = active?.model?.modelName || 'No active model';
  const effort = active?.model?.effort || 'Default';
  const effortSlug = effort.toLowerCase();

  // Context window %
  const ctxTokens = active?.contextTokens || 0;
  const ctxLimit = settings.contextWindowTokens;
  const ctxPct = Math.min(100, (ctxTokens / Math.max(1, ctxLimit)) * 100);
  const ctxLevel = pctLevel(ctxPct);

  // Rolling 5h session %
  const sessTokens = usage.sessionWindow.activeTokens;
  const sessLimit = settings.sessionBudgetTokens;
  const sessPct = Math.min(100, (sessTokens / Math.max(1, sessLimit)) * 100);
  const sessLevel = pctLevel(sessPct);

  // Rolling 7d weekly %
  const weekTokens = usage.weeklyWindow.activeTokens;
  const weekLimit = settings.weeklyBudgetTokens;
  const weekPct = Math.min(100, (weekTokens / Math.max(1, weekLimit)) * 100);
  const weekLevel = pctLevel(weekPct);

  const filteredFiles = git.files.filter((f) => {
    if (state.diffScope === 'staged') return f.staged;
    if (state.diffScope === 'unstaged') return f.unstaged || f.untracked;
    return true;
  });

  const maxDaily = Math.max(1, ...usage.dailyBreakdown.map((d) => d.activeTokens));
  const maxModel = Math.max(1, ...usage.modelBreakdown.map((m) => m.activeTokens));

  root.innerHTML = `
    <div class="app">
      <!-- Header -->
      <div class="header">
        <div class="header-left">
          <div class="title">
            <span class="live-dot ${active?.isLive ? '' : 'idle'}" title="${active?.isLive ? 'Active session updated recently' : 'Session idle'}"></span>
            Usage & Diff Monitor
          </div>
          <div class="model-cluster">
            <span class="pill model" title="Active model (${escapeHtml(active?.model?.rawModel || '')})">${escapeHtml(modelName)}</span>
            <span class="pill effort-${escapeHtml(effortSlug)}" title="Reasoning effort level">Effort: ${escapeHtml(effort)}</span>
          </div>
        </div>
        <div class="header-actions">
          <button id="btn-metric-mode" title="Toggle counting all tokens (incl. cache reads) vs uncached input + output only">
            ${settings.metricMode === 'all' ? 'All tokens' : 'Excl. cache'}
          </button>
          <button id="btn-auto" class="${state.autoRefresh ? 'active-toggle' : ''}" title="Toggle automatic polling every ${settings.autoRefreshSeconds}s">
            Auto ${state.autoRefresh ? `${settings.autoRefreshSeconds}s` : 'Off'}
          </button>
          <button id="btn-refresh" ${state.refreshing ? 'disabled' : ''}>${state.refreshing ? 'Refreshing...' : 'Refresh'}</button>
          <button id="btn-settings" class="${state.settingsOpen ? 'active-toggle' : ''}">Budgets</button>
        </div>
      </div>

      <!-- Progress Cards -->
      <div class="cards-grid">
        <!-- Context Window Card -->
        <div class="card">
          <div class="card-top">
            <div class="card-label">Session Context</div>
            <div class="card-pct ${ctxLevel}">${ctxPct.toFixed(1)}%</div>
          </div>
          <div class="card-value">
            <strong>${fmtTokens(ctxTokens)}</strong>
            <span>/ ${fmtTokens(ctxLimit)}</span>
          </div>
          <div class="progress-track">
            <div class="progress-fill ${ctxLevel}" style="width: ${ctxPct.toFixed(1)}%"></div>
          </div>
          <div class="card-meta">
            <span>${active ? `${active.turnCount} turns · ${active.cacheHitRate}% cached` : 'No turns recorded'}</span>
            <span>${active ? fmtAgo(active.lastTimestamp) : ''}</span>
          </div>
        </div>

        <!-- 5-Hour Session Window Card -->
        <div class="card">
          <div class="card-top">
            <div class="card-label">Session Window (${settings.sessionWindowHours}h)</div>
            <div class="card-pct ${sessLevel}">${sessPct.toFixed(1)}%</div>
          </div>
          <div class="card-value">
            <strong>${fmtTokens(sessTokens)}</strong>
            <span>/ ${fmtTokens(sessLimit)}</span>
          </div>
          <div class="progress-track">
            <div class="progress-fill ${sessLevel}" style="width: ${sessPct.toFixed(1)}%"></div>
          </div>
          <div class="card-meta">
            <div class="token-chips">
              <span>In <b>${fmtTokens(usage.sessionWindow.inputTokens)}</b></span>
              <span>Cache <b>${fmtTokens(usage.sessionWindow.cacheReadTokens)}</b></span>
              <span>Out <b>${fmtTokens(usage.sessionWindow.outputTokens)}</b></span>
            </div>
            <span>${usage.sessionWindow.nextResetMs !== null ? `rolls in ${fmtDuration(usage.sessionWindow.nextResetMs)}` : 'empty'}</span>
          </div>
        </div>

        <!-- Weekly Usage Card -->
        <div class="card">
          <div class="card-top">
            <div class="card-label">Weekly Usage (7d)</div>
            <div class="card-pct ${weekLevel}">${weekPct.toFixed(1)}%</div>
          </div>
          <div class="card-value">
            <strong>${fmtTokens(weekTokens)}</strong>
            <span>/ ${fmtTokens(weekLimit)}</span>
          </div>
          <div class="progress-track">
            <div class="progress-fill ${weekLevel}" style="width: ${weekPct.toFixed(1)}%"></div>
          </div>
          <div class="card-meta">
            <div class="token-chips">
              <span>In <b>${fmtTokens(usage.weeklyWindow.inputTokens)}</b></span>
              <span>Cache <b>${fmtTokens(usage.weeklyWindow.cacheReadTokens)}</b></span>
              <span>Out <b>${fmtTokens(usage.weeklyWindow.outputTokens)}</b></span>
            </div>
            <span>${usage.weeklyWindow.conversationCount} chats</span>
          </div>
        </div>
      </div>

      <!-- Active Session Switcher -->
      ${
        usage.recentSessions.length > 0
          ? `<div class="session-bar">
              <label for="session-select">Session</label>
              <select id="session-select" class="session-select">
                ${usage.recentSessions
                  .map(
                    (s) =>
                      `<option value="${escapeHtml(s.conversationId)}" ${
                        s.conversationId === active?.conversationId ? 'selected' : ''
                      }>${escapeHtml(s.title)} (${escapeHtml(s.modelName)} · ${escapeHtml(s.effort)} · ${fmtTokens(s.contextTokens)} ctx)</option>`,
                  )
                  .join('')}
              </select>
            </div>`
          : ''
      }

      <!-- Collapsible Settings Drawer -->
      <div class="settings-drawer ${state.settingsOpen ? '' : 'hidden'}">
        <div class="settings-grid">
          <div class="field">
            <label for="cfg-ctx">Context Window Limit (tokens)</label>
            <input id="cfg-ctx" type="number" min="10000" step="10000" value="${settings.contextWindowTokens}" />
            <div class="preset-row">
              ${[128_000, 200_000, 512_000, 1_000_000, 2_000_000]
                .map(
                  (v) =>
                    `<button type="button" class="preset-btn" data-target="cfg-ctx" data-val="${v}">${fmtTokens(v)}</button>`,
                )
                .join('')}
            </div>
          </div>
          <div class="field">
            <label for="cfg-sess">Session Budget (${settings.sessionWindowHours}h tokens)</label>
            <input id="cfg-sess" type="number" min="10000" step="100000" value="${settings.sessionBudgetTokens}" />
            <div class="preset-row">
              ${[2_000_000, 10_000_000, 25_000_000, 50_000_000, 100_000_000]
                .map(
                  (v) =>
                    `<button type="button" class="preset-btn" data-target="cfg-sess" data-val="${v}">${fmtTokens(v)}</button>`,
                )
                .join('')}
            </div>
          </div>
          <div class="field">
            <label for="cfg-week">Weekly Budget (7d tokens)</label>
            <input id="cfg-week" type="number" min="50000" step="500000" value="${settings.weeklyBudgetTokens}" />
            <div class="preset-row">
              ${[15_000_000, 50_000_000, 150_000_000, 300_000_000, 500_000_000]
                .map(
                  (v) =>
                    `<button type="button" class="preset-btn" data-target="cfg-week" data-val="${v}">${fmtTokens(v)}</button>`,
                )
                .join('')}
            </div>
          </div>
          <div class="field">
            <label for="cfg-hours">Session Window (hours)</label>
            <input id="cfg-hours" type="number" min="1" max="48" value="${settings.sessionWindowHours}" />
          </div>
        </div>
        <div class="settings-footer">
          <span class="settings-note">Budgets are saved locally for your progress bars (server plan quotas aren't exposed locally).</span>
          <div style="display:flex;gap:6px;">
            <button id="btn-cancel-settings" type="button">Close</button>
            <button id="btn-save-settings" type="button" class="primary">Save Budgets</button>
          </div>
        </div>
      </div>

      <!-- Tabs -->
      <div class="tabs-header">
        <div class="tabs-list">
          <button class="tab-btn ${state.activeTab === 'diffs' ? 'active' : ''}" data-tab="diffs">
            Git Diffs <span class="tab-badge">${git.isGitRepo ? git.totalFiles : '—'}</span>
          </button>
          <button class="tab-btn ${state.activeTab === 'breakdown' ? 'active' : ''}" data-tab="breakdown">
            Usage Breakdown <span class="tab-badge">${usage.modelBreakdown.length}</span>
          </button>
        </div>
      </div>

      <!-- Git Diffs Tab -->
      <div class="tab-panel ${state.activeTab === 'diffs' ? '' : 'hidden'}">
        <div class="git-controls">
          ${
            discoveredRepos.length > 0
              ? `<select id="repo-select" title="Discovered git repositories">
                  ${discoveredRepos
                    .map(
                      (r) =>
                        `<option value="${escapeHtml(r.path)}" ${
                          r.path === git.repoPath ? 'selected' : ''
                        }>${escapeHtml(r.name)} (${escapeHtml(r.path)})</option>`,
                    )
                    .join('')}
                </select>`
              : ''
          }
          <input id="repo-path-input" class="repo-input" type="text" placeholder="/path/to/git/repo" value="${escapeHtml(state.selectedRepoPath || git.repoPath || '')}" />
          <button id="btn-set-repo" type="button">Load Repo</button>
        </div>

        ${
          git.isGitRepo
            ? `
            <div class="git-summary">
              <div class="git-branch-info">
                <span class="branch-pill">${escapeHtml(git.repoName)} @ ${escapeHtml(git.branch)}</span>
                ${git.ahead || git.behind ? `<span class="pill">↑${git.ahead} ↓${git.behind}</span>` : ''}
                <span>${filteredFiles.length} file${filteredFiles.length === 1 ? '' : 's'}</span>
                <span class="stat-add">+${git.totalAdded}</span>
                <span class="stat-del">-${git.totalDeleted}</span>
              </div>
              <div class="scope-pills">
                <button type="button" class="${state.diffScope === 'all' ? 'active' : ''}" data-scope="all">All</button>
                <button type="button" class="${state.diffScope === 'unstaged' ? 'active' : ''}" data-scope="unstaged">Unstaged</button>
                <button type="button" class="${state.diffScope === 'staged' ? 'active' : ''}" data-scope="staged">Staged</button>
              </div>
            </div>

            ${
              filteredFiles.length === 0
                ? `<div class="empty-state">Working tree clean${state.diffScope !== 'all' ? ` (${state.diffScope})` : ''}.</div>`
                : `<div class="file-list">
                    ${filteredFiles
                      .map((f) => {
                        const isOpen = state.expandedFiles.has(f.path);
                        const diffState = state.fileDiffs.get(f.path);
                        const slashIdx = f.path.lastIndexOf('/');
                        const dirPart = slashIdx >= 0 ? f.path.slice(0, slashIdx + 1) : '';
                        const basePart = slashIdx >= 0 ? f.path.slice(slashIdx + 1) : f.path;
                        const badgeCls = f.status === '?' ? 'status-Q' : `status-${f.status}`;
                        return `
                          <div class="file-item">
                            <div class="file-row" data-file="${escapeHtml(f.path)}">
                              <span class="status-badge ${badgeCls}">${escapeHtml(f.status)}</span>
                              <span class="file-path" title="${escapeHtml(f.path)}">
                                <span class="file-dir">${escapeHtml(dirPart)}</span>${escapeHtml(basePart)}
                              </span>
                              <span class="file-stats">
                                ${f.binary ? '<span class="pill">bin</span>' : `<span class="stat-add">+${f.added}</span><span class="stat-del">-${f.deleted}</span>`}
                                <button type="button" class="open-file-btn" data-open-file="${escapeHtml(f.absolutePath)}" title="Open file in Antigravity side pane">Open</button>
                              </span>
                            </div>
                            ${
                              isOpen
                                ? `<div class="diff-viewer">
                                    ${
                                      !diffState || diffState.loading
                                        ? '<div class="diff-loading">Loading diff...</div>'
                                        : diffState.error
                                          ? `<div class="diff-loading">Error: ${escapeHtml(diffState.error)}</div>`
                                          : renderDiffHtml(diffState.diff)
                                    }
                                  </div>`
                                : ''
                            }
                          </div>
                        `;
                      })
                      .join('')}
                  </div>`
            }
          `
            : `<div class="empty-state">
                ${escapeHtml(git.error || 'No git repository detected yet.')}<br/>
                Enter any local git repository path above and click <strong>Load Repo</strong> to view live diffs.
              </div>`
        }
      </div>

      <!-- Usage Breakdown Tab -->
      <div class="tab-panel ${state.activeTab === 'breakdown' ? '' : 'hidden'}">
        <div class="breakdown-grid">
          <div class="panel-box">
            <div class="panel-title">Last 7 Days (${settings.metricMode === 'all' ? 'All Tokens' : 'Excl. Cache'})</div>
            <div class="bar-chart">
              ${usage.dailyBreakdown
                .map((d) => {
                  const hPct = Math.max(4, Math.round((d.activeTokens / maxDaily) * 100));
                  return `
                    <div class="bar-col" title="${escapeHtml(d.date)}: ${fmtTokens(d.activeTokens)} tokens (${d.turns} turns)">
                      <div class="bar-val">${d.activeTokens > 0 ? fmtTokens(d.activeTokens) : ''}</div>
                      <div class="bar-stick-wrap">
                        <div class="bar-stick" style="height: ${d.activeTokens > 0 ? hPct : 3}%; opacity: ${d.activeTokens > 0 ? 1 : 0.22};"></div>
                      </div>
                      <div class="bar-label">${escapeHtml(d.label)}</div>
                    </div>
                  `;
                })
                .join('')}
            </div>
          </div>

          <div class="panel-box">
            <div class="panel-title">7-Day Usage by Model & Effort</div>
            ${
              usage.modelBreakdown.length === 0
                ? '<div class="empty-state">No model turns recorded in the last 7 days.</div>'
                : `<div class="model-list">
                    ${usage.modelBreakdown
                      .map((m) => {
                        const wPct = Math.max(3, Math.round((m.activeTokens / maxModel) * 100));
                        return `
                          <div class="model-row">
                            <div class="model-row-top">
                              <span class="model-row-name">
                                ${escapeHtml(m.modelName)}
                                <span class="pill effort-${escapeHtml(m.effort.toLowerCase())}">${escapeHtml(m.effort)}</span>
                              </span>
                              <span class="model-row-tokens">${fmtTokens(m.activeTokens)}</span>
                            </div>
                            <div class="mini-bar"><div class="mini-bar-fill" style="width:${wPct}%"></div></div>
                            <div class="token-chips">
                              <span>${m.turns} turns</span>
                              <span>In <b>${fmtTokens(m.inputTokens)}</b></span>
                              <span>Cache <b>${fmtTokens(m.cacheReadTokens)}</b></span>
                              <span>Out <b>${fmtTokens(m.outputTokens)}</b></span>
                            </div>
                          </div>
                        `;
                      })
                      .join('')}
                  </div>`
            }
          </div>
        </div>

        <div class="panel-box" style="margin-top: 10px;">
          <div class="panel-title">Recent Conversations (${usage.totalConversationsScanned} total scanned)</div>
          <div class="recent-list">
            ${usage.recentSessions
              .slice(0, 10)
              .map(
                (s) => `
                <div class="recent-row ${s.conversationId === active?.conversationId ? 'selected' : ''}" data-conv="${escapeHtml(s.conversationId)}">
                  <span class="recent-title" title="${escapeHtml(s.title)}">${escapeHtml(s.title)}</span>
                  <span class="recent-meta">
                    <span>${escapeHtml(s.modelName)} (${escapeHtml(s.effort)})</span>
                    <span>${fmtTokens(s.contextTokens)} ctx</span>
                    <span>${fmtAgo(s.lastTimestamp)}</span>
                  </span>
                </div>
              `,
              )
              .join('')}
          </div>
        </div>
      </div>

      <div class="footer-bar">
        <span>Updated ${new Date(usage.generatedAt).toLocaleTimeString()}</span>
        <span>Scanned ${usage.totalConversationsScanned} local Antigravity transcripts</span>
      </div>
    </div>
  `;

  bindEvents();
}

function bindEvents() {
  document.getElementById('btn-refresh')?.addEventListener('click', () => refreshDashboard());

  document.getElementById('btn-auto')?.addEventListener('click', () => {
    state.autoRefresh = !state.autoRefresh;
    scheduleAutoRefresh();
    render();
  });

  document.getElementById('btn-settings')?.addEventListener('click', () => {
    state.settingsOpen = !state.settingsOpen;
    render();
  });

  document.getElementById('btn-cancel-settings')?.addEventListener('click', () => {
    state.settingsOpen = false;
    render();
  });

  document.getElementById('btn-metric-mode')?.addEventListener('click', () => {
    const current = state.data?.settings?.metricMode || 'all';
    saveSettingsFromForm({ metricMode: current === 'all' ? 'fresh' : 'all' });
  });

  document.getElementById('btn-save-settings')?.addEventListener('click', () => {
    const ctx = Number((document.getElementById('cfg-ctx') as HTMLInputElement)?.value);
    const sess = Number((document.getElementById('cfg-sess') as HTMLInputElement)?.value);
    const week = Number((document.getElementById('cfg-week') as HTMLInputElement)?.value);
    const hours = Number((document.getElementById('cfg-hours') as HTMLInputElement)?.value);
    state.settingsOpen = false;
    saveSettingsFromForm({
      contextWindowTokens: ctx,
      sessionBudgetTokens: sess,
      weeklyBudgetTokens: week,
      sessionWindowHours: hours,
    });
  });

  document.querySelectorAll<HTMLButtonElement>('.preset-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetId = btn.dataset.target;
      const val = btn.dataset.val;
      if (!targetId || !val) return;
      const input = document.getElementById(targetId) as HTMLInputElement | null;
      if (input) input.value = val;
    });
  });

  document.getElementById('session-select')?.addEventListener('change', (e) => {
    state.selectedConversationId = (e.target as HTMLSelectElement).value;
    refreshDashboard();
  });

  document.querySelectorAll<HTMLButtonElement>('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.tab as 'diffs' | 'breakdown' | undefined;
      if (tab) {
        state.activeTab = tab;
        render();
      }
    });
  });

  document.getElementById('repo-select')?.addEventListener('change', (e) => {
    const val = (e.target as HTMLSelectElement).value;
    state.selectedRepoPath = val;
    state.expandedFiles.clear();
    state.fileDiffs.clear();
    saveSettingsFromForm({ pinnedRepoPath: val });
  });

  document.getElementById('btn-set-repo')?.addEventListener('click', () => {
    const val = (document.getElementById('repo-path-input') as HTMLInputElement)?.value?.trim() || '';
    state.selectedRepoPath = val;
    state.expandedFiles.clear();
    state.fileDiffs.clear();
    saveSettingsFromForm({ pinnedRepoPath: val });
  });

  document.getElementById('repo-path-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      document.getElementById('btn-set-repo')?.click();
    }
  });

  document.querySelectorAll<HTMLButtonElement>('.scope-pills button').forEach((btn) => {
    btn.addEventListener('click', () => {
      const scope = btn.dataset.scope as 'all' | 'staged' | 'unstaged' | undefined;
      if (!scope || scope === state.diffScope) return;
      state.diffScope = scope;
      // Reload any currently expanded diffs for the new scope
      const toReload = Array.from(state.expandedFiles);
      state.fileDiffs.clear();
      render();
      for (const filePath of toReload) {
        loadFileDiff(filePath);
      }
    });
  });

  document.querySelectorAll<HTMLElement>('.file-row').forEach((row) => {
    row.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('.open-file-btn')) return;
      const filePath = row.dataset.file;
      if (!filePath) return;
      if (state.expandedFiles.has(filePath)) {
        state.expandedFiles.delete(filePath);
        render();
      } else {
        state.expandedFiles.add(filePath);
        const cached = state.fileDiffs.get(filePath);
        if (!cached || cached.scope !== state.diffScope) {
          loadFileDiff(filePath);
        } else {
          render();
        }
      }
    });
  });

  document.querySelectorAll<HTMLButtonElement>('.open-file-btn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const abs = btn.dataset.openFile;
      if (abs) openFileInSidePane(abs);
    });
  });

  document.querySelectorAll<HTMLElement>('.recent-row').forEach((row) => {
    row.addEventListener('click', () => {
      const convId = row.dataset.conv;
      if (convId) {
        state.selectedConversationId = convId;
        refreshDashboard();
      }
    });
  });
}

// Register MCP App handlers BEFORE connect() so no host notification is missed.
app.ontoolinput = () => {
  if (!state.data) render();
};

app.ontoolresult = (result) => {
  const payload = result?.structuredContent as DashboardPayload | undefined;
  if (payload) {
    applyPayload(payload);
  }
};

app.ontoolcancelled = () => {
  showToast('Tool execution cancelled');
};

app.onhostcontextchanged = (ctx) => {
  applyThemeContext(ctx);
};

async function init() {
  render();
  await app.connect();
  applyThemeContext(app.getHostContext());
  const caps = app.getHostCapabilities();
  state.canCallServerTools = caps?.serverTools !== undefined ? Boolean(caps.serverTools) : true;
  // If no initial tool result arrived yet (e.g. direct reopen), fetch live data right away.
  if (!state.data && state.canCallServerTools) {
    await refreshDashboard({ silent: true });
  }
}

init().catch((err) => {
  const root = document.getElementById('root');
  if (root) {
    root.innerHTML = `<div class="app"><div class="empty-state">Failed to connect to Antigravity host: ${escapeHtml(String(err))}</div></div>`;
  }
});
