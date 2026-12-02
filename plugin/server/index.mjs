import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { resolveDataDir, SettingsStore } from './storage.mjs';
import { collectUsageTelemetry } from './transcripts.mjs';
import { discoverGitRepos, findGitRootSync, getFileUnifiedDiff, getRepoDiffSummary } from './git-diffs.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');

const APP_RESOURCE_URI = 'ui://usage-monitor/app.html';
const APP_MIME_TYPE = 'text/html;profile=mcp-app';

const dataDir = resolveDataDir();
const settingsStore = new SettingsStore(dataDir);

function readAppHtml() {
  const htmlPath = process.env.USAGE_MONITOR_HTML || path.join(PLUGIN_ROOT, 'ui', 'dist', 'app.html');
  return fs.readFileSync(htmlPath, 'utf8');
}

function formatCompact(n) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

async function getClientRoots(server) {
  try {
    const caps = server.getClientCapabilities?.();
    if (!caps?.roots) return [];
    const res = await server.listRoots();
    const roots = [];
    for (const r of res?.roots || []) {
      if (typeof r.uri === 'string' && r.uri.startsWith('file://')) {
        try {
          roots.push(decodeURIComponent(new URL(r.uri).pathname));
        } catch {
          // ignore malformed URI
        }
      }
    }
    return roots;
  } catch {
    return [];
  }
}

async function buildDashboardPayload(server, { conversationId, repoPath } = {}) {
  const settings = settingsStore.load();
  const usage = collectUsageTelemetry(settings, conversationId || null);

  const clientRoots = await getClientRoots(server);
  const extraRoots = [
    ...(repoPath ? [repoPath] : []),
    ...(settings.pinnedRepoPath ? [settings.pinnedRepoPath] : []),
    ...clientRoots,
    process.cwd(),
  ];

  const discoveredRepos = discoverGitRepos(usage.candidatePaths, extraRoots);

  // Pick active git repo: explicit > pinned > MCP root > cwd > discovered from transcripts
  let selectedRepo = null;
  for (const candidate of [
    repoPath,
    settings.pinnedRepoPath,
    ...clientRoots,
    process.cwd(),
    discoveredRepos[0]?.path,
  ]) {
    const root = findGitRootSync(candidate);
    if (root) {
      selectedRepo = root;
      break;
    }
  }

  const git = await getRepoDiffSummary(selectedRepo || repoPath || settings.pinnedRepoPath || '');

  // Strip raw candidatePaths before sending to UI to keep payload lean
  const { candidatePaths: _ignored, ...cleanUsage } = usage;

  return {
    settings,
    usage: cleanUsage,
    git,
    discoveredRepos,
  };
}

function summarizeForModel(payload) {
  const { usage, settings, git } = payload;
  const lines = [];
  if (usage.activeSession) {
    const s = usage.activeSession;
    const ctxPct = Math.round((s.contextTokens / settings.contextWindowTokens) * 100);
    lines.push(
      `Active session: "${s.title}" | Model: ${s.model.modelName} (${s.model.effort}) | Context: ${formatCompact(s.contextTokens)} / ${formatCompact(settings.contextWindowTokens)} (${ctxPct}%)`,
    );
  } else {
    lines.push('Active session: none found yet.');
  }

  const sessPct = Math.round((usage.sessionWindow.activeTokens / settings.sessionBudgetTokens) * 100);
  const weekPct = Math.round((usage.weeklyWindow.activeTokens / settings.weeklyBudgetTokens) * 100);
  lines.push(
    `Session (${settings.sessionWindowHours}h): ${formatCompact(usage.sessionWindow.activeTokens)} / ${formatCompact(settings.sessionBudgetTokens)} (${sessPct}%)`,
  );
  lines.push(
    `Weekly (7d): ${formatCompact(usage.weeklyWindow.activeTokens)} / ${formatCompact(settings.weeklyBudgetTokens)} (${weekPct}%)`,
  );

  if (git.isGitRepo) {
    lines.push(
      `Git (${git.repoName}@${git.branch}): ${git.totalFiles} changed files (+${git.totalAdded} / -${git.totalDeleted})`,
    );
  } else {
    lines.push('Git: No repository selected (select one inside the Usage Monitor panel).');
  }

  return lines.join('\n');
}

const TOOLS = [
  {
    name: 'open_usage_monitor',
    title: 'Usage & Diff Monitor',
    description:
      'Open the Antigravity Usage & Diff Monitor dashboard showing active session context window, rolling 5-hour session and weekly token progress bars, model and effort level, and live workspace git diffs.',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: {
          type: 'string',
          description: 'Optional absolute path to a git repository to inspect diffs for.',
        },
        conversationId: {
          type: 'string',
          description: 'Optional Antigravity conversation ID to focus.',
        },
      },
    },
    _meta: {
      ui: {
        resourceUri: APP_RESOURCE_URI,
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Usage Monitor' },
          { type: 'global', title: 'Usage Monitor' },
        ],
      },
    },
  },
  {
    name: 'get_dashboard_data',
    title: 'Refresh Usage & Diff Dashboard',
    description: 'App-only tool to fetch live token telemetry and git diff summary.',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string' },
        conversationId: { type: 'string' },
      },
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  {
    name: 'get_file_diff',
    title: 'Get File Git Diff',
    description: 'App-only tool to load the unified git diff for a single file.',
    inputSchema: {
      type: 'object',
      required: ['repoPath', 'filePath'],
      properties: {
        repoPath: { type: 'string' },
        filePath: { type: 'string' },
        scope: { type: 'string', enum: ['all', 'staged', 'unstaged'] },
      },
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  {
    name: 'save_settings',
    title: 'Save Usage Monitor Settings',
    description: 'App-only tool to persist token budgets, context window limit, and pinned git repo.',
    inputSchema: {
      type: 'object',
      properties: {
        contextWindowTokens: { type: 'number' },
        sessionWindowHours: { type: 'number' },
        sessionBudgetTokens: { type: 'number' },
        weeklyBudgetTokens: { type: 'number' },
        metricMode: { type: 'string', enum: ['all', 'fresh'] },
        pinnedRepoPath: { type: 'string' },
        autoRefreshSeconds: { type: 'number' },
      },
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
];

const server = new Server(
  {
    name: 'antigravity-usage-monitor',
    version: '1.0.0',
  },
  {
    capabilities: {
      tools: {},
      resources: {},
    },
  },
);

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [
    {
      uri: APP_RESOURCE_URI,
      name: 'Usage & Diff Monitor UI',
      description: 'Interactive Antigravity token usage and git diff dashboard',
      mimeType: APP_MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
  ],
}));

server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
  if (request.params.uri !== APP_RESOURCE_URI) {
    throw new Error(`Unknown resource URI: ${request.params.uri}`);
  }
  const html = readAppHtml();
  return {
    contents: [
      {
        uri: APP_RESOURCE_URI,
        mimeType: APP_MIME_TYPE,
        text: html,
        _meta: {
          ui: {
            prefersBorder: false,
          },
        },
      },
    ],
  };
});

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: TOOLS,
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params;

  if (name === 'open_usage_monitor' || name === 'get_dashboard_data') {
    const payload = await buildDashboardPayload(server, {
      conversationId: typeof args.conversationId === 'string' ? args.conversationId : undefined,
      repoPath: typeof args.repoPath === 'string' ? args.repoPath : undefined,
    });
    return {
      content: [
        {
          type: 'text',
          text: summarizeForModel(payload),
        },
      ],
      structuredContent: payload,
    };
  }

  if (name === 'get_file_diff') {
    const repoPath = typeof args.repoPath === 'string' ? args.repoPath : '';
    const filePath = typeof args.filePath === 'string' ? args.filePath : '';
    const scope = typeof args.scope === 'string' ? args.scope : 'all';
    const result = await getFileUnifiedDiff(repoPath, filePath, scope);
    return {
      content: [
        {
          type: 'text',
          text: result.error ? `Error: ${result.error}` : `Diff loaded for ${filePath}`,
        },
      ],
      structuredContent: {
        repoPath,
        filePath,
        scope,
        ...result,
      },
    };
  }

  if (name === 'save_settings') {
    const updated = settingsStore.save(args || {});
    const payload = await buildDashboardPayload(server, {
      repoPath: updated.pinnedRepoPath || undefined,
    });
    return {
      content: [
        {
          type: 'text',
          text: 'Settings saved.',
        },
      ],
      structuredContent: payload,
    };
  }

  throw new Error(`Unknown tool: ${name}`);
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error('[usage-monitor] fatal error:', err);
  process.exit(1);
});
