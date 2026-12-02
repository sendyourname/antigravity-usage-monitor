(() => {
  const vscode = acquireVsCodeApi();
  const mode = document.body.dataset.mode || 'panel';

  const state = {
    data: null,
    selectedConversationId: '',
    selectedRepoPath: '',
    activeTab: 'diffs',
    diffScope: 'all',
    expandedFiles: new Set(),
    fileDiffs: new Map(),
    settingsOpen: false,
  };

  function fmtTokens(n) {
    if (!Number.isFinite(n)) return '0';
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
    if (n >= 10_000) return `${(n / 1_000).toFixed(1)}K`;
    if (n >= 1_000) return `${(n / 1_000).toFixed(2)}K`;
    return String(Math.round(n));
  }

  function fmtDuration(ms) {
    if (ms === null || ms <= 0) return 'now';
    const totalMin = Math.ceil(ms / 60_000);
    const h = Math.floor(totalMin / 60);
    const m = totalMin % 60;
    return h > 0 ? `${h}h ${m}m` : `${m}m`;
  }

  function fmtAgo(tsMs) {
    const s = Math.max(0, Math.floor((Date.now() - tsMs) / 1000));
    if (s < 60) return `${s}s ago`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m ago`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h}h ago`;
    return `${Math.floor(h / 24)}d ago`;
  }

  function pctLevel(pct) {
    if (pct >= 90) return 'crit';
    if (pct >= 70) return 'warn';
    return 'ok';
  }

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function toast(msg) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.classList.remove('show'), 2200);
  }

  function requestRefresh() {
    vscode.postMessage({
      type: 'refresh',
      conversationId: state.selectedConversationId,
      repoPath: state.selectedRepoPath,
    });
  }

  function requestFileDiff(filePath) {
    const repoPath = state.data?.git?.repoPath;
    if (!repoPath) return;
    state.fileDiffs.set(filePath, { loading: true, diff: '', error: null, scope: state.diffScope });
    render();
    vscode.postMessage({
      type: 'getFileDiff',
      repoPath,
      filePath,
      scope: state.diffScope,
    });
  }

  function renderDiffHtml(diffText) {
    if (!diffText.trim()) return '<div class="diff-loading">No diff lines for this scope.</div>';
    return diffText
      .split('\n')
      .map((line) => {
        let cls = 'ctx';
        if (
          line.startsWith('+++') ||
          line.startsWith('---') ||
          line.startsWith('diff --git') ||
          line.startsWith('index ')
        ) {
          cls = 'meta';
        } else if (line.startsWith('@@')) {
          cls = 'hunk';
        } else if (line.startsWith('+')) {
          cls = 'add';
        } else if (line.startsWith('-')) {
          cls = 'del';
        }
        return `<div class="diff-line ${cls}">${esc(line || ' ')}</div>`;
      })
      .join('');
  }

  function render() {
    const root = document.getElementById('root');
    if (!root) return;
    const data = state.data;
    if (!data) {
      root.innerHTML = `<div class="app"><div class="empty-state">Loading Antigravity usage telemetry &amp; git diffs...</div></div>`;
      return;
    }

    const { settings, usage, git, discoveredRepos } = data;
    const active = usage.activeSession;
    const modelName = active?.model?.modelName || 'No active model';
    const effort = active?.model?.effort || 'Default';
    const effortSlug = effort.toLowerCase();

    const ctxTokens = active?.contextTokens || 0;
    const ctxLimit = settings.contextWindowTokens;
    const ctxPct = Math.min(100, (ctxTokens / Math.max(1, ctxLimit)) * 100);
    const ctxLevel = pctLevel(ctxPct);

    const sessTokens = usage.sessionWindow.activeTokens;
    const sessLimit = settings.sessionBudgetTokens;
    const sessPct = Math.min(100, (sessTokens / Math.max(1, sessLimit)) * 100);
    const sessLevel = pctLevel(sessPct);

    const weekTokens = usage.weeklyWindow.activeTokens;
    const weekLimit = settings.weeklyBudgetTokens;
    const weekPct = Math.min(100, (weekTokens / Math.max(1, weekLimit)) * 100);
    const weekLevel = pctLevel(weekPct);

    const filteredFiles = (git.files || []).filter((f) => {
      if (state.diffScope === 'staged') return f.staged;
      if (state.diffScope === 'unstaged') return f.unstaged || f.untracked;
      return true;
    });

    const maxDaily = Math.max(1, ...usage.dailyBreakdown.map((d) => d.activeTokens));
    const maxModel = Math.max(1, ...usage.modelBreakdown.map((m) => m.activeTokens));

    root.innerHTML = `
      <div class="app">
        <div class="header">
          <div class="header-left">
            <div class="title">
              <span class="live-dot ${active?.isLive ? '' : 'idle'}"></span>
              Usage &amp; Diff Monitor
            </div>
            <div class="model-cluster">
              <span class="pill model" title="${esc(active?.model?.rawModel || '')}">${esc(modelName)}</span>
              <span class="pill effort-${esc(effortSlug)}">Effort: ${esc(effort)}</span>
            </div>
          </div>
          <div class="header-actions">
            <div class="scope-pills" title="Switch between total tokens (including prompt cache reads) vs uncached input + output only">
              <button type="button" class="${settings.metricMode === 'all' ? 'active' : ''}" data-metric-mode="all">All</button>
              <button type="button" class="${settings.metricMode === 'fresh' ? 'active' : ''}" data-metric-mode="fresh">Excl. cache</button>
            </div>
            <button id="btn-refresh">Refresh</button>
            <button id="btn-settings" class="${state.settingsOpen ? 'active-toggle' : ''}">Budgets</button>
            ${mode !== 'editor' ? '<button id="btn-popout" title="Open in an IDE Editor Tab">⤢ Editor Tab</button>' : ''}
          </div>
        </div>

        <div class="cards-grid">
          <div class="card">
            <div class="card-top">
              <div class="card-label">Session Context</div>
              <div class="card-pct ${ctxLevel}">${ctxPct.toFixed(1)}%</div>
            </div>
            <div class="card-value"><strong>${fmtTokens(ctxTokens)}</strong><span>/ ${fmtTokens(ctxLimit)}</span></div>
            <div class="progress-track"><div class="progress-fill ${ctxLevel}" style="width:${ctxPct.toFixed(1)}%"></div></div>
            <div class="card-meta">
              <span>${active ? `${active.turnCount} turns · ${active.cacheHitRate}% cached` : 'No turns'}</span>
              <span>${active ? fmtAgo(active.lastTimestamp) : ''}</span>
            </div>
          </div>

          <div class="card">
            <div class="card-top">
              <div class="card-label">Session Window (${settings.sessionWindowHours}h)</div>
              <div class="card-pct ${sessLevel}">${sessPct.toFixed(1)}%</div>
            </div>
            <div class="card-value"><strong>${fmtTokens(sessTokens)}</strong><span>/ ${fmtTokens(sessLimit)}</span></div>
            <div class="progress-track"><div class="progress-fill ${sessLevel}" style="width:${sessPct.toFixed(1)}%"></div></div>
            <div class="card-meta">
              <div class="token-chips">
                <span>In <b>${fmtTokens(usage.sessionWindow.inputTokens)}</b></span>
                <span>Cache <b>${fmtTokens(usage.sessionWindow.cacheReadTokens)}</b></span>
                <span>Out <b>${fmtTokens(usage.sessionWindow.outputTokens)}</b></span>
              </div>
              <span>${usage.sessionWindow.nextResetMs !== null ? `rolls in ${fmtDuration(usage.sessionWindow.nextResetMs)}` : 'empty'}</span>
            </div>
          </div>

          <div class="card">
            <div class="card-top">
              <div class="card-label">Weekly Usage (7d)</div>
              <div class="card-pct ${weekLevel}">${weekPct.toFixed(1)}%</div>
            </div>
            <div class="card-value"><strong>${fmtTokens(weekTokens)}</strong><span>/ ${fmtTokens(weekLimit)}</span></div>
            <div class="progress-track"><div class="progress-fill ${weekLevel}" style="width:${weekPct.toFixed(1)}%"></div></div>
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

        ${
          usage.recentSessions.length
            ? `<div class="session-bar">
                <label for="session-select">Session</label>
                <select id="session-select" class="session-select">
                  ${usage.recentSessions
                    .map(
                      (s) =>
                        `<option value="${esc(s.conversationId)}" ${s.conversationId === active?.conversationId ? 'selected' : ''}>${esc(s.title)} (${esc(s.modelName)} · ${esc(s.effort)} · ${fmtTokens(s.contextTokens)} ctx)</option>`,
                    )
                    .join('')}
                </select>
              </div>`
            : ''
        }

        <div class="settings-drawer ${state.settingsOpen ? '' : 'hidden'}">
          <div class="settings-grid">
            <div class="field">
              <label for="cfg-ctx">Context Window Limit</label>
              <input id="cfg-ctx" type="number" min="10000" step="10000" value="${settings.contextWindowTokens}" />
              <div class="preset-row">${[128_000, 200_000, 512_000, 1_000_000, 2_000_000].map((v) => `<button type="button" class="preset-btn" data-target="cfg-ctx" data-val="${v}">${fmtTokens(v)}</button>`).join('')}</div>
            </div>
            <div class="field">
              <label for="cfg-sess">Session Budget (${settings.sessionWindowHours}h)</label>
              <input id="cfg-sess" type="number" min="10000" step="100000" value="${settings.sessionBudgetTokens}" />
              <div class="preset-row">${[2_000_000, 10_000_000, 25_000_000, 50_000_000, 100_000_000].map((v) => `<button type="button" class="preset-btn" data-target="cfg-sess" data-val="${v}">${fmtTokens(v)}</button>`).join('')}</div>
            </div>
            <div class="field">
              <label for="cfg-week">Weekly Budget (7d)</label>
              <input id="cfg-week" type="number" min="50000" step="500000" value="${settings.weeklyBudgetTokens}" />
              <div class="preset-row">${[15_000_000, 50_000_000, 150_000_000, 300_000_000, 500_000_000].map((v) => `<button type="button" class="preset-btn" data-target="cfg-week" data-val="${v}">${fmtTokens(v)}</button>`).join('')}</div>
            </div>
            <div class="field">
              <label for="cfg-hours">Session Window (hours)</label>
              <input id="cfg-hours" type="number" min="1" max="48" value="${settings.sessionWindowHours}" />
            </div>
          </div>
          <div class="settings-footer">
            <span class="settings-note">Budgets sync locally with your Antigravity usage-monitor plugin.</span>
            <div style="display:flex;gap:6px;">
              <button id="btn-cancel-settings" type="button">Close</button>
              <button id="btn-save-settings" type="button" class="primary">Save Budgets</button>
            </div>
          </div>
        </div>

        <div class="tabs-header">
          <div class="tabs-list">
            <button class="tab-btn ${state.activeTab === 'diffs' ? 'active' : ''}" data-tab="diffs">
              Git Diffs <span class="tab-badge">${git.isGitRepo ? git.totalFiles : '—'}</span>
            </button>
            <button class="tab-btn ${state.activeTab === 'breakdown' ? 'active' : ''}" data-tab="breakdown">
              Breakdown <span class="tab-badge">${usage.modelBreakdown.length}</span>
            </button>
          </div>
        </div>

        <div class="tab-panel ${state.activeTab === 'diffs' ? '' : 'hidden'}">
          <div class="git-controls">
            ${
              discoveredRepos.length
                ? `<select id="repo-select">
                    ${discoveredRepos.map((r) => `<option value="${esc(r.path)}" ${r.path === git.repoPath ? 'selected' : ''}>${esc(r.name)}</option>`).join('')}
                  </select>`
                : ''
            }
            <input id="repo-path-input" class="repo-input" type="text" placeholder="/path/to/git/repo" value="${esc(state.selectedRepoPath || git.repoPath || '')}" />
            <button id="btn-set-repo" type="button">Load</button>
          </div>

          ${
            git.isGitRepo
              ? `<div class="git-summary">
                  <div class="git-branch-info">
                    <span class="branch-pill">${esc(git.repoName)} @ ${esc(git.branch)}</span>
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
                            const d = state.fileDiffs.get(f.path);
                            const idx = f.path.lastIndexOf('/');
                            const dir = idx >= 0 ? f.path.slice(0, idx + 1) : '';
                            const base = idx >= 0 ? f.path.slice(idx + 1) : f.path;
                            const badge = f.status === '?' ? 'status-Q' : `status-${f.status}`;
                            return `
                              <div class="file-item">
                                <div class="file-row" data-file="${esc(f.path)}">
                                  <span class="status-badge ${badge}">${esc(f.status)}</span>
                                  <span class="file-path" title="${esc(f.path)}"><span class="file-dir">${esc(dir)}</span>${esc(base)}</span>
                                  <span class="file-stats">
                                    ${f.binary ? '<span class="pill">bin</span>' : `<span class="stat-add">+${f.added}</span><span class="stat-del">-${f.deleted}</span>`}
                                    <button type="button" class="mini-action-btn" data-native-diff="${esc(f.absolutePath)}" data-untracked="${f.untracked ? '1' : '0'}" title="Open native IDE diff editor">Diff</button>
                                    <button type="button" class="mini-action-btn" data-open-file="${esc(f.absolutePath)}" title="Open file in IDE editor">Open</button>
                                  </span>
                                </div>
                                ${isOpen ? `<div class="diff-viewer">${!d || d.loading ? '<div class="diff-loading">Loading diff...</div>' : d.error ? `<div class="diff-loading">Error: ${esc(d.error)}</div>` : renderDiffHtml(d.diff)}</div>` : ''}
                              </div>`;
                          })
                          .join('')}
                      </div>`
                }`
              : `<div class="empty-state">${esc(git.error || 'No git repository detected.')} Enter a local repo path above and click <strong>Load</strong>.</div>`
          }
        </div>

        <div class="tab-panel ${state.activeTab === 'breakdown' ? '' : 'hidden'}">
          <div class="breakdown-grid">
            <div class="panel-box">
              <div class="panel-title">Last 7 Days (${settings.metricMode === 'all' ? 'All Tokens' : 'Excl. Cache'})</div>
              <div class="bar-chart">
                ${usage.dailyBreakdown
                  .map((d) => {
                    const h = Math.max(4, Math.round((d.activeTokens / maxDaily) * 100));
                    return `
                      <div class="bar-col" title="${esc(d.date)}: ${fmtTokens(d.activeTokens)} (${d.turns} turns)">
                        <div class="bar-val">${d.activeTokens > 0 ? fmtTokens(d.activeTokens) : ''}</div>
                        <div class="bar-stick-wrap"><div class="bar-stick" style="height:${d.activeTokens > 0 ? h : 3}%;opacity:${d.activeTokens > 0 ? 1 : 0.22};"></div></div>
                        <div class="bar-label">${esc(d.label)}</div>
                      </div>`;
                  })
                  .join('')}
              </div>
            </div>

            <div class="panel-box">
              <div class="panel-title">7-Day Usage by Model &amp; Effort</div>
              ${
                usage.modelBreakdown.length
                  ? `<div class="model-list">
                      ${usage.modelBreakdown
                        .map((m) => {
                          const w = Math.max(3, Math.round((m.activeTokens / maxModel) * 100));
                          return `
                            <div class="model-row">
                              <div class="model-row-top">
                                <span class="model-row-name">${esc(m.modelName)} <span class="pill effort-${esc(m.effort.toLowerCase())}">${esc(m.effort)}</span></span>
                                <span class="model-row-tokens">${fmtTokens(m.activeTokens)}</span>
                              </div>
                              <div class="mini-bar"><div class="mini-bar-fill" style="width:${w}%"></div></div>
                              <div class="token-chips"><span>${m.turns} turns</span><span>In <b>${fmtTokens(m.inputTokens)}</b></span><span>Cache <b>${fmtTokens(m.cacheReadTokens)}</b></span><span>Out <b>${fmtTokens(m.outputTokens)}</b></span></div>
                            </div>`;
                        })
                        .join('')}
                    </div>`
                  : '<div class="empty-state">No model turns recorded.</div>'
              }
            </div>
          </div>

          <div class="panel-box" style="margin-top:8px;">
            <div class="panel-title">Recent Conversations (${usage.totalConversationsScanned})</div>
            <div class="recent-list">
              ${usage.recentSessions
                .slice(0, 10)
                .map(
                  (s) => `
                  <div class="recent-row ${s.conversationId === active?.conversationId ? 'selected' : ''}" data-conv="${esc(s.conversationId)}">
                    <span class="recent-title" title="${esc(s.title)}">${esc(s.title)}</span>
                    <span class="recent-meta"><span>${esc(s.modelName)} (${esc(s.effort)})</span><span>${fmtTokens(s.contextTokens)} ctx</span><span>${fmtAgo(s.lastTimestamp)}</span></span>
                  </div>`,
                )
                .join('')}
            </div>
          </div>
        </div>

        <div class="footer-bar">
          <span>Updated ${new Date(usage.generatedAt).toLocaleTimeString()}</span>
          <span>${usage.totalConversationsScanned} local transcripts · Auto-refreshes every 5s</span>
        </div>
      </div>
    `;

    bindEvents();
  }

  function bindEvents() {
    document.getElementById('btn-refresh')?.addEventListener('click', () => requestRefresh());
    document.getElementById('btn-popout')?.addEventListener('click', () => {
      vscode.postMessage({ type: 'openEditorTab' });
    });
    document.getElementById('btn-settings')?.addEventListener('click', () => {
      state.settingsOpen = !state.settingsOpen;
      render();
    });
    document.getElementById('btn-cancel-settings')?.addEventListener('click', () => {
      state.settingsOpen = false;
      render();
    });
    document.querySelectorAll('[data-metric-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextMode = btn.dataset.metricMode;
        const cur = state.data?.settings?.metricMode || 'all';
        if (!nextMode || nextMode === cur) return;
        vscode.postMessage({
          type: 'saveSettings',
          settings: { metricMode: nextMode },
        });
      });
    });
    document.getElementById('btn-save-settings')?.addEventListener('click', () => {
      state.settingsOpen = false;
      vscode.postMessage({
        type: 'saveSettings',
        settings: {
          contextWindowTokens: Number(document.getElementById('cfg-ctx')?.value),
          sessionBudgetTokens: Number(document.getElementById('cfg-sess')?.value),
          weeklyBudgetTokens: Number(document.getElementById('cfg-week')?.value),
          sessionWindowHours: Number(document.getElementById('cfg-hours')?.value),
        },
      });
    });
    document.querySelectorAll('.preset-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const input = document.getElementById(btn.dataset.target);
        if (input) input.value = btn.dataset.val;
      });
    });
    document.getElementById('session-select')?.addEventListener('change', (e) => {
      state.selectedConversationId = e.target.value;
      requestRefresh();
    });
    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.activeTab = btn.dataset.tab;
        render();
      });
    });
    document.getElementById('repo-select')?.addEventListener('change', (e) => {
      state.selectedRepoPath = e.target.value;
      state.expandedFiles.clear();
      state.fileDiffs.clear();
      vscode.postMessage({ type: 'saveSettings', settings: { pinnedRepoPath: e.target.value } });
    });
    document.getElementById('btn-set-repo')?.addEventListener('click', () => {
      const val = (document.getElementById('repo-path-input')?.value || '').trim();
      state.selectedRepoPath = val;
      state.expandedFiles.clear();
      state.fileDiffs.clear();
      vscode.postMessage({ type: 'saveSettings', settings: { pinnedRepoPath: val } });
    });
    document.getElementById('repo-path-input')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') document.getElementById('btn-set-repo')?.click();
    });
    document.querySelectorAll('.scope-pills button').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.dataset.scope === state.diffScope) return;
        state.diffScope = btn.dataset.scope;
        const open = Array.from(state.expandedFiles);
        state.fileDiffs.clear();
        render();
        for (const p of open) requestFileDiff(p);
      });
    });
    document.querySelectorAll('.file-row').forEach((row) => {
      row.addEventListener('click', (e) => {
        if (e.target.closest('.mini-action-btn')) return;
        const p = row.dataset.file;
        if (!p) return;
        if (state.expandedFiles.has(p)) {
          state.expandedFiles.delete(p);
          render();
        } else {
          state.expandedFiles.add(p);
          const d = state.fileDiffs.get(p);
          if (!d || d.scope !== state.diffScope) requestFileDiff(p);
          else render();
        }
      });
    });
    document.querySelectorAll('[data-native-diff]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        vscode.postMessage({
          type: 'openNativeDiff',
          absolutePath: btn.dataset.nativeDiff,
          untracked: btn.dataset.untracked === '1',
        });
      });
    });
    document.querySelectorAll('[data-open-file]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        vscode.postMessage({
          type: 'openFile',
          absolutePath: btn.dataset.openFile,
        });
      });
    });
    document.querySelectorAll('.recent-row').forEach((row) => {
      row.addEventListener('click', () => {
        state.selectedConversationId = row.dataset.conv;
        requestRefresh();
      });
    });
  }

  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (!msg) return;
    if (msg.type === 'dashboard' && msg.payload) {
      state.data = msg.payload;
      if (!state.selectedRepoPath && msg.payload.git?.repoPath) {
        state.selectedRepoPath = msg.payload.git.repoPath;
      }
      const existing = new Set((msg.payload.git?.files || []).map((f) => f.path));
      for (const p of Array.from(state.expandedFiles)) {
        if (!existing.has(p)) {
          state.expandedFiles.delete(p);
          state.fileDiffs.delete(p);
        }
      }
      // Don't clobber active budget inputs while user is editing
      if (!state.settingsOpen) render();
    } else if (msg.type === 'fileDiff') {
      state.fileDiffs.set(msg.filePath, {
        loading: false,
        diff: msg.diff || '',
        error: msg.error || null,
        scope: msg.scope || state.diffScope,
      });
      render();
    } else if (msg.type === 'toast' && msg.message) {
      toast(msg.message);
    }
  });

  render();
  vscode.postMessage({
    type: 'ready',
    viewportHeight: window.innerHeight,
    screenHeight: window.screen?.availHeight || 0,
  });
})();
