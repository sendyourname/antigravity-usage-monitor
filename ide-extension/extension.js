'use strict';

const vscode = require('vscode');
const crypto = require('node:crypto');
const path = require('node:path');
const { loadSettings, saveSettings, collectUsageTelemetry } = require('./lib/telemetry');
const { discoverGitRepos, findGitRootSync, getRepoDiffSummary, getFileUnifiedDiff } = require('./lib/git');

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

function getWorkspacePaths() {
  return (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath);
}

async function buildPayload({ conversationId, repoPath } = {}) {
  const settings = loadSettings();
  const usage = collectUsageTelemetry(settings, conversationId || null);

  const wsPaths = getWorkspacePaths();
  const extraRoots = [
    ...(repoPath ? [repoPath] : []),
    ...wsPaths,
    ...(settings.pinnedRepoPath ? [settings.pinnedRepoPath] : []),
  ];
  const discoveredRepos = discoverGitRepos(usage.candidatePaths, extraRoots);

  let selectedRepo = null;
  for (const candidate of [
    repoPath,
    ...wsPaths,
    settings.pinnedRepoPath,
    discoveredRepos[0] && discoveredRepos[0].path,
  ]) {
    const root = findGitRootSync(candidate);
    if (root) {
      selectedRepo = root;
      break;
    }
  }

  const git = await getRepoDiffSummary(selectedRepo || repoPath || settings.pinnedRepoPath || '');
  const { candidatePaths: _ignored, ...cleanUsage } = usage;

  return {
    settings,
    usage: cleanUsage,
    git,
    discoveredRepos,
  };
}

function buildWebviewHtml(webview, extensionUri, mode) {
  const nonce = crypto.randomBytes(16).toString('hex');
  const cssUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', 'webview.css'));
  const jsUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', 'webview.js'));

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <title>Antigravity Usage Monitor</title>
  <link rel="stylesheet" href="${cssUri}" />
</head>
<body data-mode="${mode}">
  <div id="root"></div>
  <div id="toast" class="toast"></div>
  <script nonce="${nonce}" src="${jsUri}"></script>
</body>
</html>`;
}

class UsageMonitorController {
  constructor(context) {
    this.context = context;
    this.panelWebview = null;
    this.editorPanel = null;
    this.lastSelection = { conversationId: '', repoPath: '' };
    this.pendingMaximizeOnLaunch = false;
    this.timer = null;
    this.refreshing = false;

    this.statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    this.statusBar.command = 'antigravityUsageMonitor.focusPanel';
    this.statusBar.text = '$(pulse) AGY Usage';
    this.statusBar.tooltip = 'Click to open Antigravity Usage & Diff Monitor';
    this.statusBar.show();
    context.subscriptions.push(this.statusBar);
  }

  resolveWebviewView(webviewView) {
    this.panelWebview = webviewView.webview;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'media')],
    };
    webviewView.webview.html = buildWebviewHtml(webviewView.webview, this.context.extensionUri, 'panel');

    webviewView.webview.onDidReceiveMessage((msg) => this.handleMessage(webviewView.webview, msg));
    webviewView.onDidDispose(() => {
      if (this.panelWebview === webviewView.webview) this.panelWebview = null;
    });
    webviewView.onDidChangeVisibility(() => {
      if (webviewView.visible) this.refreshAll();
    });

    this.refreshAll();
  }

  openEditorTab() {
    if (this.editorPanel) {
      this.editorPanel.reveal(vscode.ViewColumn.Beside);
      this.refreshAll();
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      'antigravityUsageMonitor.editorTab',
      'Usage & Diff Monitor',
      vscode.ViewColumn.Beside,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'media')],
      },
    );
    panel.iconPath = vscode.Uri.joinPath(this.context.extensionUri, 'media', 'icon.svg');
    panel.webview.html = buildWebviewHtml(panel.webview, this.context.extensionUri, 'editor');
    panel.webview.onDidReceiveMessage((msg) => this.handleMessage(panel.webview, msg));
    panel.onDidDispose(() => {
      if (this.editorPanel === panel) this.editorPanel = null;
    });

    this.editorPanel = panel;
    this.refreshAll();
  }

  async handleMessage(webview, msg) {
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'ready' || msg.type === 'refresh') {
      if (typeof msg.conversationId === 'string') this.lastSelection.conversationId = msg.conversationId;
      if (typeof msg.repoPath === 'string') this.lastSelection.repoPath = msg.repoPath;

      if (msg.type === 'ready' && webview === this.panelWebview && this.pendingMaximizeOnLaunch) {
        this.pendingMaximizeOnLaunch = false;
        const vh = Number(msg.viewportHeight) || 0;
        const sh = Number(msg.screenHeight) || 0;
        // Only toggle maximize if the panel is not already restored in a maximized state.
        if (!sh || vh < sh * 0.55) {
          setTimeout(() => {
            vscode.commands.executeCommand('workbench.action.toggleMaximizedPanel');
          }, 150);
        }
      }

      await this.refreshAll();
      return;
    }

    if (msg.type === 'saveSettings') {
      const updated = saveSettings(msg.settings || {});
      if (typeof updated.pinnedRepoPath === 'string') {
        this.lastSelection.repoPath = updated.pinnedRepoPath;
      }
      await this.refreshAll();
      webview.postMessage({ type: 'toast', message: 'Settings saved' });
      return;
    }

    if (msg.type === 'getFileDiff') {
      const result = await getFileUnifiedDiff(msg.repoPath || '', msg.filePath || '', msg.scope || 'all');
      webview.postMessage({
        type: 'fileDiff',
        filePath: msg.filePath,
        scope: msg.scope || 'all',
        ...result,
      });
      return;
    }

    if (msg.type === 'openFile' && typeof msg.absolutePath === 'string') {
      try {
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(msg.absolutePath));
        await vscode.window.showTextDocument(doc, { preview: false });
      } catch (err) {
        vscode.window.showErrorMessage(`Could not open file: ${err.message}`);
      }
      return;
    }

    if (msg.type === 'openNativeDiff' && typeof msg.absolutePath === 'string') {
      const fileUri = vscode.Uri.file(msg.absolutePath);
      try {
        if (msg.untracked) {
          const doc = await vscode.workspace.openTextDocument(fileUri);
          await vscode.window.showTextDocument(doc, { preview: false });
        } else {
          await vscode.commands.executeCommand('git.openChange', fileUri);
        }
      } catch {
        // Fallback: open the file directly if git extension isn't active for this path
        try {
          const doc = await vscode.workspace.openTextDocument(fileUri);
          await vscode.window.showTextDocument(doc, { preview: false });
        } catch (err) {
          vscode.window.showErrorMessage(`Could not open diff: ${err.message}`);
        }
      }
      return;
    }

    if (msg.type === 'openEditorTab') {
      this.openEditorTab();
    }
  }

  updateStatusBar(payload) {
    const { settings, usage, git } = payload;
    const active = usage.activeSession;

    const modelShort = active ? `${active.model.modelName} (${active.model.effort})` : 'AGY';
    const ctxPct = active
      ? Math.min(100, Math.round((active.contextTokens / Math.max(1, settings.contextWindowTokens)) * 100))
      : 0;
    const sessPct = Math.min(
      100,
      Math.round((usage.sessionWindow.activeTokens / Math.max(1, settings.sessionBudgetTokens)) * 100),
    );
    const weekPct = Math.min(
      100,
      Math.round((usage.weeklyWindow.activeTokens / Math.max(1, settings.weeklyBudgetTokens)) * 100),
    );

    const diffPart = git.isGitRepo && git.totalFiles > 0 ? ` · Δ${git.totalFiles}` : '';
    this.statusBar.text = `$(pulse) ${modelShort} · ${settings.sessionWindowHours}h ${sessPct}% · 7d ${weekPct}%${diffPart}`;

    if (sessPct >= 90 || ctxPct >= 90) {
      this.statusBar.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
    } else if (sessPct >= 70 || ctxPct >= 70) {
      this.statusBar.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    } else {
      this.statusBar.backgroundColor = undefined;
    }

    const md = new vscode.MarkdownString(undefined, true);
    md.isTrusted = false;
    md.appendMarkdown(`**Antigravity Usage & Diff Monitor**\n\n`);
    if (active) {
      md.appendMarkdown(`- **Model:** ${active.model.modelName} (${active.model.effort})\n`);
      md.appendMarkdown(
        `- **Session Context:** ${fmtTokens(active.contextTokens)} / ${fmtTokens(settings.contextWindowTokens)} (${ctxPct}%)\n`,
      );
    }
    md.appendMarkdown(
      `- **Session (${settings.sessionWindowHours}h):** ${fmtTokens(usage.sessionWindow.activeTokens)} / ${fmtTokens(settings.sessionBudgetTokens)} (${sessPct}%)` +
        (usage.sessionWindow.nextResetMs !== null ? ` — rolls in ${fmtDuration(usage.sessionWindow.nextResetMs)}` : '') +
        '\n',
    );
    md.appendMarkdown(
      `- **Weekly (7d):** ${fmtTokens(usage.weeklyWindow.activeTokens)} / ${fmtTokens(settings.weeklyBudgetTokens)} (${weekPct}%)\n`,
    );
    if (git.isGitRepo) {
      md.appendMarkdown(
        `- **Git (${git.repoName}@${git.branch}):** ${git.totalFiles} files (+${git.totalAdded} / -${git.totalDeleted})\n`,
      );
    }
    md.appendMarkdown(`\n*Click to open Usage Monitor panel*`);
    this.statusBar.tooltip = md;
  }

  async refreshAll() {
    if (this.refreshing) return;
    this.refreshing = true;
    try {
      const payload = await buildPayload({
        conversationId: this.lastSelection.conversationId || undefined,
        repoPath: this.lastSelection.repoPath || undefined,
      });
      this.updateStatusBar(payload);

      if (this.panelWebview) {
        this.panelWebview.postMessage({ type: 'dashboard', payload });
      }
      if (this.editorPanel) {
        this.editorPanel.webview.postMessage({ type: 'dashboard', payload });
      }
    } catch (err) {
      this.statusBar.text = '$(warning) AGY Usage';
      this.statusBar.tooltip = `Usage Monitor error: ${err.message}`;
    } finally {
      this.refreshing = false;
    }
  }

  startPolling() {
    this.stopPolling();
    this.timer = setInterval(() => {
      this.refreshAll();
    }, 5000);
  }

  stopPolling() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  dispose() {
    this.stopPolling();
    if (this.editorPanel) this.editorPanel.dispose();
  }
}

function activate(context) {
  const controller = new UsageMonitorController(context);
  context.subscriptions.push(controller);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('antigravityUsageMonitor.panelView', controller, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('antigravityUsageMonitor.focusPanel', async () => {
      await vscode.commands.executeCommand('antigravityUsageMonitor.panelView.focus');
      controller.refreshAll();
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('antigravityUsageMonitor.openEditorTab', () => {
      controller.openEditorTab();
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('antigravityUsageMonitor.refresh', () => {
      controller.refreshAll();
    }),
  );

  context.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument(() => {
      controller.refreshAll();
    }),
  );

  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      controller.refreshAll();
    }),
  );

  controller.refreshAll();
  controller.startPolling();

  const launchBehavior = vscode.workspace
    .getConfiguration('antigravityUsageMonitor')
    .get('launchBehavior', 'maximizePanel');

  if (launchBehavior === 'maximizePanel') {
    controller.pendingMaximizeOnLaunch = true;
    setTimeout(() => {
      vscode.commands.executeCommand('antigravityUsageMonitor.panelView.focus');
    }, 300);
  } else if (launchBehavior === 'focusPanel') {
    setTimeout(() => {
      vscode.commands.executeCommand('antigravityUsageMonitor.panelView.focus');
    }, 300);
  } else if (launchBehavior === 'openEditorTab') {
    setTimeout(() => {
      controller.openEditorTab();
    }, 300);
  }
}

function deactivate() {}

module.exports = { activate, deactivate };
