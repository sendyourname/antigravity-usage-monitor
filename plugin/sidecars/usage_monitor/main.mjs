import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SidecarApp, Response } from 'sidecar_sdk';
import { resolveDataDir, SettingsStore } from '../../server/storage.mjs';
import { collectUsageTelemetry } from '../../server/transcripts.mjs';
import { discoverGitRepos, findGitRootSync, getFileUnifiedDiff, getRepoDiffSummary } from '../../server/git-diffs.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const settingsStore = new SettingsStore(resolveDataDir());

async function buildPayload({ conversationId, repoPath } = {}) {
  const settings = settingsStore.load();
  const usage = collectUsageTelemetry(settings, conversationId || null);

  const extraRoots = [
    ...(repoPath ? [repoPath] : []),
    ...(settings.pinnedRepoPath ? [settings.pinnedRepoPath] : []),
  ];
  const discoveredRepos = discoverGitRepos(usage.candidatePaths, extraRoots);

  let selectedRepo = null;
  for (const candidate of [
    repoPath,
    settings.pinnedRepoPath,
    discoveredRepos[0]?.path,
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

const app = new SidecarApp();

app.page('/', () => readFileSync(join(__dirname, 'index.html'), 'utf-8'));

app.api('/styles.css', () => new Response(readFileSync(join(__dirname, 'styles.css'), 'utf-8'), {
  contentType: 'text/css; charset=utf-8',
}), 'GET');

app.api('/app.js', () => new Response(readFileSync(join(__dirname, 'app.js'), 'utf-8'), {
  contentType: 'application/javascript; charset=utf-8',
}), 'GET');

app.api('/api/dashboard', async (data) => {
  const convId = (typeof data?.conversationId === 'string' && data.conversationId.trim())
    ? data.conversationId.trim()
    : (app.config?.conversationId || null);
  const repoPath = typeof data?.repoPath === 'string' ? data.repoPath.trim() : '';
  return await buildPayload({ conversationId: convId, repoPath });
}, 'GET');

app.api('/api/diff', async (data) => {
  const repoPath = typeof data?.repoPath === 'string' ? data.repoPath : '';
  const filePath = typeof data?.filePath === 'string' ? data.filePath : '';
  const scope = typeof data?.scope === 'string' ? data.scope : 'all';
  const result = await getFileUnifiedDiff(repoPath, filePath, scope);
  return { repoPath, filePath, scope, ...result };
}, 'GET');

app.api('/api/settings', async (data) => {
  const updated = settingsStore.save(data && typeof data === 'object' ? data : {});
  const convId = (typeof data?.conversationId === 'string' && data.conversationId.trim())
    ? data.conversationId.trim()
    : (app.config?.conversationId || null);
  return await buildPayload({
    conversationId: convId,
    repoPath: updated.pinnedRepoPath || undefined,
  });
}, 'POST');

app.run();
