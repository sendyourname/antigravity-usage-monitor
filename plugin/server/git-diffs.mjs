import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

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

export function findGitRootSync(startPath) {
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
      if (fs.existsSync(path.join(current, '.git'))) {
        return current;
      }
    } catch {
      return null;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

export function discoverGitRepos(candidatePaths = [], extraRoots = []) {
  const seen = new Set();
  const repos = [];

  const addIfRepo = (p) => {
    const root = findGitRootSync(p);
    if (root && !seen.has(root)) {
      seen.add(root);
      repos.push({
        path: root,
        name: path.basename(root),
      });
    }
  };

  for (const p of extraRoots) addIfRepo(p);
  for (const p of candidatePaths) addIfRepo(p);

  // Also check scratch directory for git repos
  const scratchDir = path.join(os.homedir(), '.gemini', 'antigravity', 'scratch');
  try {
    const entries = fs.readdirSync(scratchDir, { withFileTypes: true });
    for (const ent of entries) {
      if (ent.isDirectory()) {
        addIfRepo(path.join(scratchDir, ent.name));
      }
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
    const added = parts[0] === '-' ? null : Number(parts[0]) || 0;
    const deleted = parts[1] === '-' ? null : Number(parts[1]) || 0;
    const filePath = parts.slice(2).join('\t');
    const binary = parts[0] === '-' || parts[1] === '-';
    stats.set(filePath, { added: added || 0, deleted: deleted || 0, binary });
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
    // Quick binary check (NUL byte in first 4KB)
    const sampleLen = Math.min(buf.length, 4096);
    for (let i = 0; i < sampleLen; i++) {
      if (buf[i] === 0) return { added: 0, binary: true };
    }
    const text = buf.toString('utf8');
    if (!text) return { added: 0, binary: false };
    const lines = text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
    return { added: lines, binary: false };
  } catch {
    return { added: 0, binary: false };
  }
}

export async function getRepoDiffSummary(repoPath) {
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

  const lines = statusRes.stdout.split('\n');
  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith('## ')) {
      const header = line.slice(3);
      const branchPart = header.split('...')[0].replace(/^No commits yet on /, '').trim();
      branch = branchPart || 'HEAD';
      const aheadMatch = header.match(/ahead (\d+)/);
      const behindMatch = header.match(/behind (\d+)/);
      if (aheadMatch) ahead = Number(aheadMatch[1]);
      if (behindMatch) behind = Number(behindMatch[1]);
      continue;
    }

    const indexStatus = line[0];
    const workTreeStatus = line[1];
    let filePath = line.slice(3);
    if (filePath.includes(' -> ')) {
      filePath = filePath.split(' -> ').pop();
    }
    // Unquote git-quoted paths if necessary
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
      indexStatus,
      workTreeStatus,
      staged: isStaged,
      unstaged: isUnstaged,
      untracked: isUntracked,
      added,
      deleted,
      binary,
    });
  }

  // Sort: modified/staged first, untracked last, then alphabetically
  files.sort((a, b) => {
    if (a.untracked !== b.untracked) return a.untracked ? 1 : -1;
    return a.path.localeCompare(b.path);
  });

  const totalAdded = files.reduce((sum, f) => sum + f.added, 0);
  const totalDeleted = files.reduce((sum, f) => sum + f.deleted, 0);

  return {
    isGitRepo: true,
    repoPath: root,
    repoName: path.basename(root),
    branch,
    ahead,
    behind,
    totalFiles: files.length,
    totalAdded,
    totalDeleted,
    files: files.slice(0, 200),
    truncatedFileList: files.length > 200,
    error: null,
  };
}

export async function getFileUnifiedDiff(repoPath, filePath, scope = 'all') {
  const root = findGitRootSync(repoPath);
  if (!root) {
    return { error: 'Invalid git repository path', diff: '', truncated: false };
  }

  // Prevent path traversal outside the repo root
  const resolvedFile = path.resolve(root, filePath);
  if (!resolvedFile.startsWith(root + path.sep) && resolvedFile !== root) {
    return { error: 'File path is outside repository root', diff: '', truncated: false };
  }

  const relPath = path.relative(root, resolvedFile);

  // Check if file is untracked
  const lsRes = await runGit(root, ['ls-files', '--error-unmatch', '--', relPath]);
  if (!lsRes.ok) {
    // Untracked file: synthesize a unified diff preview
    try {
      const st = fs.statSync(resolvedFile);
      if (st.size > 512_000) {
        return { error: null, diff: `--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1 @@\n+[File too large to preview (${Math.round(st.size / 1024)} KB)]`, truncated: true };
      }
      const buf = fs.readFileSync(resolvedFile);
      for (let i = 0; i < Math.min(buf.length, 4096); i++) {
        if (buf[i] === 0) {
          return { error: null, diff: `Binary file ${relPath} (untracked)`, truncated: false };
        }
      }
      const text = buf.toString('utf8');
      const lines = text.split('\n');
      if (lines.length && lines[lines.length - 1] === '') lines.pop();
      let diff = `--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${lines.length} @@\n` +
        lines.map((l) => `+${l}`).join('\n');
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
    // Compare working tree directly against HEAD (falls back to --cached if no HEAD yet)
    const headCheck = await runGit(root, ['rev-parse', '--verify', 'HEAD']);
    args = headCheck.ok
      ? ['diff', 'HEAD', '--no-color', '-U3', '--', relPath]
      : ['diff', '--cached', '--no-color', '-U3', '--', relPath];
  }

  const res = await runGit(root, args);
  if (!res.ok) {
    return { error: res.stderr || 'git diff failed', diff: '', truncated: false };
  }

  let diff = res.stdout || '';
  let truncated = false;
  if (diff.length > MAX_DIFF_BYTES) {
    diff = diff.slice(0, MAX_DIFF_BYTES) + '\n... [diff truncated]';
    truncated = true;
  }

  return { error: null, diff, truncated };
}
