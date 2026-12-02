'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);
const MAX_DIFF_BYTES = 180_000;

async function runGit(cwd, args) {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      maxBuffer: 4 * 1024 * 1024,
      timeout: 6000,
    });
    return { ok: true, stdout };
  } catch (err) {
    return { ok: false, stdout: err.stdout || '', stderr: err.stderr || err.message };
  }
}

function findGitRootSync(startPath) {
  if (!startPath || typeof startPath !== 'string') return null;
  let current;
  try {
    const resolved = path.resolve(startPath.replace(/^~(?=\/|$)/, os.homedir()));
    const st = fs.statSync(resolved);
    current = st.isDirectory() ? resolved : path.dirname(resolved);
  } catch {
    return null;
  }

  for (let depth = 0; depth < 12; depth++) {
    try {
      if (fs.existsSync(path.join(current, '.git'))) return current;
    } catch {
      return null;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

function discoverGitRepos(candidatePaths = [], extraRoots = []) {
  const seen = new Set();
  const repos = [];
  const addIfRepo = (p) => {
    const root = findGitRootSync(p);
    if (root && !seen.has(root)) {
      seen.add(root);
      repos.push({ path: root, name: path.basename(root) });
    }
  };

  for (const p of extraRoots) addIfRepo(p);
  for (const p of candidatePaths) addIfRepo(p);

  const scratchDir = path.join(os.homedir(), '.gemini', 'antigravity', 'scratch');
  try {
    for (const ent of fs.readdirSync(scratchDir, { withFileTypes: true })) {
      if (ent.isDirectory()) addIfRepo(path.join(scratchDir, ent.name));
    }
  } catch {
    // ignore
  }
  return repos.slice(0, 15);
}

function parseNumstat(stdout) {
  const stats = new Map();
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const binary = parts[0] === '-' || parts[1] === '-';
    stats.set(parts.slice(2).join('\t'), {
      added: binary ? 0 : Number(parts[0]) || 0,
      deleted: binary ? 0 : Number(parts[1]) || 0,
      binary,
    });
  }
  return stats;
}

function countUntrackedLines(repoRoot, relPath) {
  try {
    const full = path.join(repoRoot, relPath);
    const st = fs.statSync(full);
    if (!st.isFile()) return { added: 0, binary: false };
    if (st.size > 512_000) return { added: 0, binary: true };
    const buf = fs.readFileSync(full);
    for (let i = 0; i < Math.min(buf.length, 4096); i++) {
      if (buf[i] === 0) return { added: 0, binary: true };
    }
    const text = buf.toString('utf8');
    if (!text) return { added: 0, binary: false };
    return { added: text.split('\n').length - (text.endsWith('\n') ? 1 : 0), binary: false };
  } catch {
    return { added: 0, binary: false };
  }
}

async function getRepoDiffSummary(repoPath) {
  const root = findGitRootSync(repoPath);
  if (!root) {
    return {
      isGitRepo: false,
      repoPath: repoPath || '',
      repoName: repoPath ? path.basename(repoPath) : '',
      branch: '',
      ahead: 0,
      behind: 0,
      totalFiles: 0,
      totalAdded: 0,
      totalDeleted: 0,
      files: [],
      error: repoPath ? `Not a git repository: ${repoPath}` : 'No git repository selected',
    };
  }

  const [statusRes, unstagedStatRes, stagedStatRes] = await Promise.all([
    runGit(root, ['status', '--porcelain=v1', '-b', '-uall']),
    runGit(root, ['diff', '--numstat']),
    runGit(root, ['diff', '--cached', '--numstat']),
  ]);

  if (!statusRes.ok) {
    return {
      isGitRepo: false,
      repoPath: root,
      repoName: path.basename(root),
      branch: '',
      ahead: 0,
      behind: 0,
      totalFiles: 0,
      totalAdded: 0,
      totalDeleted: 0,
      files: [],
      error: statusRes.stderr || 'Failed to read git status',
    };
  }

  const unstagedStats = parseNumstat(unstagedStatRes.ok ? unstagedStatRes.stdout : '');
  const stagedStats = parseNumstat(stagedStatRes.ok ? stagedStatRes.stdout : '');

  let branch = 'HEAD';
  let ahead = 0;
  let behind = 0;
  const files = [];

  for (const line of statusRes.stdout.split('\n')) {
    if (!line) continue;
    if (line.startsWith('## ')) {
      const header = line.slice(3);
      branch = header.split('...')[0].replace(/^No commits yet on /, '').trim() || 'HEAD';
      const am = header.match(/ahead (\d+)/);
      const bm = header.match(/behind (\d+)/);
      if (am) ahead = Number(am[1]);
      if (bm) behind = Number(bm[1]);
      continue;
    }

    const indexStatus = line[0];
    const workTreeStatus = line[1];
    let filePath = line.slice(3);
    if (filePath.includes(' -> ')) filePath = filePath.split(' -> ').pop();
    if (filePath.startsWith('"') && filePath.endsWith('"')) {
      try {
        filePath = JSON.parse(filePath);
      } catch {
        filePath = filePath.slice(1, -1);
      }
    }

    const isUntracked = indexStatus === '?' && workTreeStatus === '?';
    const isStaged = !isUntracked && indexStatus !== ' ';
    const isUnstaged = !isUntracked && workTreeStatus !== ' ';

    let statusLabel = 'M';
    if (isUntracked) statusLabel = '?';
    else if (indexStatus === 'A' || workTreeStatus === 'A') statusLabel = 'A';
    else if (indexStatus === 'D' || workTreeStatus === 'D') statusLabel = 'D';
    else if (indexStatus === 'R' || workTreeStatus === 'R') statusLabel = 'R';
    else if (indexStatus === 'U' || workTreeStatus === 'U') statusLabel = 'U';

    let added = 0;
    let deleted = 0;
    let binary = false;

    if (isUntracked) {
      const u = countUntrackedLines(root, filePath);
      added = u.added;
      binary = u.binary;
    } else {
      const us = unstagedStats.get(filePath);
      const ss = stagedStats.get(filePath);
      if (us) {
        added += us.added;
        deleted += us.deleted;
        binary = binary || us.binary;
      }
      if (ss) {
        added += ss.added;
        deleted += ss.deleted;
        binary = binary || ss.binary;
      }
    }

    files.push({
      path: filePath,
      absolutePath: path.join(root, filePath),
      status: statusLabel,
      staged: isStaged,
      unstaged: isUnstaged,
      untracked: isUntracked,
      added,
      deleted,
      binary,
    });
  }

  files.sort((a, b) => {
    if (a.untracked !== b.untracked) return a.untracked ? 1 : -1;
    return a.path.localeCompare(b.path);
  });

  return {
    isGitRepo: true,
    repoPath: root,
    repoName: path.basename(root),
    branch,
    ahead,
    behind,
    totalFiles: files.length,
    totalAdded: files.reduce((s, f) => s + f.added, 0),
    totalDeleted: files.reduce((s, f) => s + f.deleted, 0),
    files: files.slice(0, 200),
    error: null,
  };
}

async function getFileUnifiedDiff(repoPath, filePath, scope = 'all') {
  const root = findGitRootSync(repoPath);
  if (!root) return { error: 'Invalid git repository path', diff: '', truncated: false };

  const resolvedFile = path.resolve(root, filePath);
  if (!resolvedFile.startsWith(root + path.sep) && resolvedFile !== root) {
    return { error: 'File path outside repository root', diff: '', truncated: false };
  }
  const relPath = path.relative(root, resolvedFile);

  const lsRes = await runGit(root, ['ls-files', '--error-unmatch', '--', relPath]);
  if (!lsRes.ok) {
    try {
      const st = fs.statSync(resolvedFile);
      if (st.size > 512_000) {
        return {
          error: null,
          diff: `--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1 @@\n+[File too large to preview (${Math.round(st.size / 1024)} KB)]`,
          truncated: true,
        };
      }
      const buf = fs.readFileSync(resolvedFile);
      for (let i = 0; i < Math.min(buf.length, 4096); i++) {
        if (buf[i] === 0) return { error: null, diff: `Binary file ${relPath} (untracked)`, truncated: false };
      }
      const lines = buf.toString('utf8').split('\n');
      if (lines.length && lines[lines.length - 1] === '') lines.pop();
      let diff = `--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${lines.length} @@\n` + lines.map((l) => `+${l}`).join('\n');
      let truncated = false;
      if (diff.length > MAX_DIFF_BYTES) {
        diff = diff.slice(0, MAX_DIFF_BYTES) + '\n... [diff truncated]';
        truncated = true;
      }
      return { error: null, diff, truncated };
    } catch (err) {
      return { error: err.message, diff: '', truncated: false };
    }
  }

  let args;
  if (scope === 'staged') {
    args = ['diff', '--cached', '--no-color', '-U3', '--', relPath];
  } else if (scope === 'unstaged') {
    args = ['diff', '--no-color', '-U3', '--', relPath];
  } else {
    const headCheck = await runGit(root, ['rev-parse', '--verify', 'HEAD']);
    args = headCheck.ok
      ? ['diff', 'HEAD', '--no-color', '-U3', '--', relPath]
      : ['diff', '--cached', '--no-color', '-U3', '--', relPath];
  }

  const res = await runGit(root, args);
  if (!res.ok) return { error: res.stderr || 'git diff failed', diff: '', truncated: false };

  let diff = res.stdout || '';
  let truncated = false;
  if (diff.length > MAX_DIFF_BYTES) {
    diff = diff.slice(0, MAX_DIFF_BYTES) + '\n... [diff truncated]';
    truncated = true;
  }
  return { error: null, diff, truncated };
}

module.exports = {
  findGitRootSync,
  discoverGitRepos,
  getRepoDiffSummary,
  getFileUnifiedDiff,
};
