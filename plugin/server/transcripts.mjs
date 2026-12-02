import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const EFFORT_SUFFIXES = new Map([
  ['none', 'None'],
  ['minimal', 'Minimal'],
  ['low', 'Low'],
  ['medium', 'Medium'],
  ['med', 'Medium'],
  ['high', 'High'],
  ['xhigh', 'XHigh'],
  ['extra-high', 'XHigh'],
  ['max', 'Max'],
]);

/**
 * Parses model identifiers like:
 *  - "gemini-4-neon-high" -> { modelName: "Gemini 4 Neon", effort: "High", rawModel: "gemini-4-neon-high" }
 *  - "Gemini 4 Neon (High)" -> { modelName: "Gemini 4 Neon", effort: "High", rawModel: "Gemini 4 Neon (High)" }
 *  - "claude-sonnet-4-6-xhigh" -> { modelName: "Claude Sonnet 4.6", effort: "XHigh", rawModel: ... }
 */
export function parseModelAndEffort(rawModel) {
  if (!rawModel || typeof rawModel !== 'string') {
    return { rawModel: 'unknown', modelName: 'Unknown Model', effort: 'Default' };
  }
  const trimmed = rawModel.trim();

  // Case 1: Human-readable form like "Gemini 4 Neon (High)"
  const parenMatch = trimmed.match(/^(.*?)\s*\(([^)]+)\)\s*$/);
  if (parenMatch) {
    const base = parenMatch[1].trim();
    const effortCandidate = parenMatch[2].trim().toLowerCase();
    if (EFFORT_SUFFIXES.has(effortCandidate)) {
      return {
        rawModel: trimmed,
        modelName: base || trimmed,
        effort: EFFORT_SUFFIXES.get(effortCandidate),
      };
    }
  }

  // Case 2: Slug form like "gemini-4-neon-high" or "gemini-3-pro-preview-medium"
  const parts = trimmed.split(/[-_]+/).filter(Boolean);
  let effort = 'Default';
  if (parts.length >= 2) {
    const lastTwo = `${parts[parts.length - 2]}-${parts[parts.length - 1]}`.toLowerCase();
    const lastOne = parts[parts.length - 1].toLowerCase();
    if (EFFORT_SUFFIXES.has(lastTwo)) {
      effort = EFFORT_SUFFIXES.get(lastTwo);
      parts.splice(parts.length - 2, 2);
    } else if (EFFORT_SUFFIXES.has(lastOne)) {
      effort = EFFORT_SUFFIXES.get(lastOne);
      parts.pop();
    }
  }

  const formatted = parts
    .map((p) => {
      if (/^\d+(\.\d+)?$/.test(p)) return p;
      if (p.toLowerCase() === 'gpt') return 'GPT';
      if (p.toLowerCase() === 'ai') return 'AI';
      return p.charAt(0).toUpperCase() + p.slice(1);
    })
    .join(' ');

  return {
    rawModel: trimmed,
    modelName: formatted || trimmed,
    effort,
  };
}

function getBrainRoots() {
  const home = os.homedir();
  const candidates = [
    path.join(home, '.gemini', 'antigravity', 'brain'),
    path.join(home, '.gemini', 'antigravity-ide', 'brain'),
    path.join(home, '.gemini', 'antigravity-cli', 'brain'),
  ];
  return candidates.filter((dir) => {
    try {
      return fs.statSync(dir).isDirectory();
    } catch {
      return false;
    }
  });
}

function extractUserTitle(content) {
  if (typeof content !== 'string') return '';
  let text = content;
  const reqMatch = text.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
  if (reqMatch) {
    text = reqMatch[1];
  }
  text = text.replace(/\s+/g, ' ').trim();
  if (text.length > 72) {
    return text.slice(0, 69).trimEnd() + '...';
  }
  return text;
}

function extractSettingsChangeModel(content) {
  if (typeof content !== 'string') return null;
  const m = content.match(/changed setting `Model Selection` from .*? to ([^.\n]+)/i);
  return m ? m[1].trim() : null;
}

function extractPathsFromToolCalls(toolCalls, pathSet) {
  if (!Array.isArray(toolCalls)) return;
  for (const tc of toolCalls) {
    const args = tc?.args;
    if (!args || typeof args !== 'object') continue;
    for (const key of ['Path', 'path', 'Cwd', 'cwd', 'Directory', 'directory', 'SearchPath', 'TargetFile']) {
      let val = args[key];
      if (typeof val !== 'string') continue;
      // Tool args in transcript.jsonl are sometimes double-JSON-encoded strings like "\"/Users/...\""
      if (val.startsWith('"') && val.endsWith('"')) {
        try {
          val = JSON.parse(val);
        } catch {
          val = val.slice(1, -1);
        }
      }
      if (typeof val === 'string' && val.startsWith('/') && !val.includes('/.gemini/antigravity/builtin/') && !val.includes('/.gemini/antigravity/brain/')) {
        pathSet.add(val);
      }
    }
  }
}

// In-memory cache keyed by transcript path -> { mtimeMs, size, data }
const transcriptCache = new Map();

function parseTranscriptFile(conversationId, filePath, stat) {
  const cached = transcriptCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.data;
  }

  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }

  const lines = raw.split('\n');
  let title = '';
  let firstTimestamp = null;
  let lastTimestamp = null;
  let latestModelRaw = null;
  let latestDisplayModel = null;
  let latestTurnContext = null;

  const turns = [];
  const candidatePaths = new Set();

  let totalInput = 0;
  let totalCacheRead = 0;
  let totalOutput = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }

    const tsMs = entry.created_at ? Date.parse(entry.created_at) : NaN;
    if (Number.isFinite(tsMs)) {
      if (firstTimestamp === null || tsMs < firstTimestamp) firstTimestamp = tsMs;
      if (lastTimestamp === null || tsMs > lastTimestamp) lastTimestamp = tsMs;
    }

    if (entry.type === 'USER_INPUT' && typeof entry.content === 'string') {
      if (!title) {
        const extracted = extractUserTitle(entry.content);
        if (extracted) title = extracted;
      }
      const changedModel = extractSettingsChangeModel(entry.content);
      if (changedModel) {
        latestDisplayModel = changedModel;
      }
    }

    if (entry.type === 'PLANNER_RESPONSE') {
      const inputTokens = Number(entry.input_tokens) || 0;
      const cacheReadTokens = Number(entry.cache_read_tokens) || 0;
      const outputTokens = Number(entry.output_tokens) || 0;
      const modelRaw = typeof entry.model === 'string' && entry.model ? entry.model : latestModelRaw || 'unknown';
      const turnTs = Number.isFinite(tsMs) ? tsMs : stat.mtimeMs;

      latestModelRaw = modelRaw;
      totalInput += inputTokens;
      totalCacheRead += cacheReadTokens;
      totalOutput += outputTokens;

      const contextTokens = inputTokens + cacheReadTokens + outputTokens;
      latestTurnContext = {
        contextTokens,
        inputTokens,
        cacheReadTokens,
        outputTokens,
        timestampMs: turnTs,
      };

      turns.push({
        tsMs: turnTs,
        modelRaw,
        inputTokens,
        cacheReadTokens,
        outputTokens,
      });

      extractPathsFromToolCalls(entry.tool_calls, candidatePaths);
    }
  }

  const parsedModel = parseModelAndEffort(latestModelRaw || latestDisplayModel);
  const data = {
    conversationId,
    title: title || `Session ${conversationId.slice(0, 8)}`,
    filePath,
    mtimeMs: stat.mtimeMs,
    firstTimestamp: firstTimestamp || stat.mtimeMs,
    lastTimestamp: lastTimestamp || stat.mtimeMs,
    model: parsedModel,
    turnCount: turns.length,
    totals: {
      inputTokens: totalInput,
      cacheReadTokens: totalCacheRead,
      outputTokens: totalOutput,
      allTokens: totalInput + totalCacheRead + totalOutput,
      freshTokens: totalInput + totalOutput,
    },
    latestTurnContext: latestTurnContext || {
      contextTokens: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      timestampMs: stat.mtimeMs,
    },
    turns,
    candidatePaths: Array.from(candidatePaths),
  };

  transcriptCache.set(filePath, {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    data,
  });

  return data;
}

function countTokensByMode(turn, metricMode) {
  if (metricMode === 'fresh') {
    return turn.inputTokens + turn.outputTokens;
  }
  return turn.inputTokens + turn.cacheReadTokens + turn.outputTokens;
}

function localDateKey(tsMs) {
  const d = new Date(tsMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function shortDayLabel(dateKey) {
  const [y, m, d] = dateKey.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  return dt.toLocaleDateString('en-US', { weekday: 'short' });
}

export function collectUsageTelemetry(settings, requestedConversationId = null) {
  const nowMs = Date.now();
  const sessionWindowMs = settings.sessionWindowHours * 3600 * 1000;
  const sessionCutoff = nowMs - sessionWindowMs;
  const weekCutoff = nowMs - 7 * 24 * 3600 * 1000;

  const brainRoots = getBrainRoots();
  const conversationsMap = new Map();

  for (const root of brainRoots) {
    let entries;
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const convId = ent.name;
      if (conversationsMap.has(convId)) continue;

      const transcriptPath = path.join(root, convId, '.system_generated', 'logs', 'transcript.jsonl');
      let stat;
      try {
        stat = fs.statSync(transcriptPath);
      } catch {
        continue;
      }

      const parsed = parseTranscriptFile(convId, transcriptPath, stat);
      if (parsed && parsed.turnCount > 0) {
        conversationsMap.set(convId, parsed);
      }
    }
  }

  const allConversations = Array.from(conversationsMap.values()).sort(
    (a, b) => b.lastTimestamp - a.lastTimestamp,
  );

  // Pick active conversation: explicit request > ANTIGRAVITY_CONVERSATION_ID > most recent
  const envConvId = process.env.ANTIGRAVITY_CONVERSATION_ID || null;
  let activeConv = null;
  if (requestedConversationId) {
    activeConv = conversationsMap.get(requestedConversationId) || null;
  }
  if (!activeConv && envConvId) {
    activeConv = conversationsMap.get(envConvId) || null;
  }
  if (!activeConv && allConversations.length > 0) {
    activeConv = allConversations[0];
  }

  // Rolling 5h session window & rolling 7d weekly window aggregates
  const sessionWindow = {
    windowHours: settings.sessionWindowHours,
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    allTokens: 0,
    freshTokens: 0,
    activeTokens: 0,
    turnCount: 0,
    conversationCount: 0,
    oldestTurnTsMs: null,
    nextResetMs: null,
  };

  const weeklyWindow = {
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    allTokens: 0,
    freshTokens: 0,
    activeTokens: 0,
    turnCount: 0,
    conversationCount: 0,
  };

  // Initialize 7-day daily buckets (oldest -> today)
  const dailyMap = new Map();
  for (let i = 6; i >= 0; i--) {
    const key = localDateKey(nowMs - i * 24 * 3600 * 1000);
    dailyMap.set(key, {
      date: key,
      label: shortDayLabel(key),
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      allTokens: 0,
      freshTokens: 0,
      activeTokens: 0,
      turns: 0,
    });
  }

  const modelBreakdownMap = new Map();
  const discoveredCandidatePaths = [];

  for (const conv of allConversations) {
    let convInSession = false;
    let convInWeek = false;

    for (const p of conv.candidatePaths) {
      if (discoveredCandidatePaths.length < 40) {
        discoveredCandidatePaths.push(p);
      }
    }

    for (const turn of conv.turns) {
      const turnAll = turn.inputTokens + turn.cacheReadTokens + turn.outputTokens;
      const turnFresh = turn.inputTokens + turn.outputTokens;
      const turnActive = countTokensByMode(turn, settings.metricMode);

      if (turn.tsMs >= sessionCutoff) {
        convInSession = true;
        sessionWindow.inputTokens += turn.inputTokens;
        sessionWindow.cacheReadTokens += turn.cacheReadTokens;
        sessionWindow.outputTokens += turn.outputTokens;
        sessionWindow.allTokens += turnAll;
        sessionWindow.freshTokens += turnFresh;
        sessionWindow.activeTokens += turnActive;
        sessionWindow.turnCount += 1;
        if (sessionWindow.oldestTurnTsMs === null || turn.tsMs < sessionWindow.oldestTurnTsMs) {
          sessionWindow.oldestTurnTsMs = turn.tsMs;
        }
      }

      if (turn.tsMs >= weekCutoff) {
        convInWeek = true;
        weeklyWindow.inputTokens += turn.inputTokens;
        weeklyWindow.cacheReadTokens += turn.cacheReadTokens;
        weeklyWindow.outputTokens += turn.outputTokens;
        weeklyWindow.allTokens += turnAll;
        weeklyWindow.freshTokens += turnFresh;
        weeklyWindow.activeTokens += turnActive;
        weeklyWindow.turnCount += 1;

        const dayKey = localDateKey(turn.tsMs);
        const bucket = dailyMap.get(dayKey);
        if (bucket) {
          bucket.inputTokens += turn.inputTokens;
          bucket.cacheReadTokens += turn.cacheReadTokens;
          bucket.outputTokens += turn.outputTokens;
          bucket.allTokens += turnAll;
          bucket.freshTokens += turnFresh;
          bucket.activeTokens += turnActive;
          bucket.turns += 1;
        }

        const parsed = parseModelAndEffort(turn.modelRaw);
        const mKey = `${parsed.modelName}::${parsed.effort}`;
        let mb = modelBreakdownMap.get(mKey);
        if (!mb) {
          mb = {
            modelName: parsed.modelName,
            effort: parsed.effort,
            rawModel: parsed.rawModel,
            inputTokens: 0,
            cacheReadTokens: 0,
            outputTokens: 0,
            allTokens: 0,
            freshTokens: 0,
            activeTokens: 0,
            turns: 0,
          };
          modelBreakdownMap.set(mKey, mb);
        }
        mb.inputTokens += turn.inputTokens;
        mb.cacheReadTokens += turn.cacheReadTokens;
        mb.outputTokens += turn.outputTokens;
        mb.allTokens += turnAll;
        mb.freshTokens += turnFresh;
        mb.activeTokens += turnActive;
        mb.turns += 1;
      }
    }

    if (convInSession) sessionWindow.conversationCount += 1;
    if (convInWeek) weeklyWindow.conversationCount += 1;
  }

  if (sessionWindow.oldestTurnTsMs !== null) {
    sessionWindow.nextResetMs = Math.max(0, sessionWindow.oldestTurnTsMs + sessionWindowMs - nowMs);
  }

  const activeSession = activeConv
    ? {
        conversationId: activeConv.conversationId,
        title: activeConv.title,
        model: activeConv.model,
        turnCount: activeConv.turnCount,
        lastTimestamp: activeConv.lastTimestamp,
        isLive: nowMs - activeConv.lastTimestamp < 120_000,
        contextTokens: activeConv.latestTurnContext.contextTokens,
        latestTurn: activeConv.latestTurnContext,
        totals: activeConv.totals,
        cacheHitRate:
          activeConv.totals.inputTokens + activeConv.totals.cacheReadTokens > 0
            ? Math.round(
                (activeConv.totals.cacheReadTokens /
                  (activeConv.totals.inputTokens + activeConv.totals.cacheReadTokens)) *
                  100,
              )
            : 0,
      }
    : null;

  const recentSessions = allConversations.slice(0, 25).map((c) => ({
    conversationId: c.conversationId,
    title: c.title,
    modelName: c.model.modelName,
    effort: c.model.effort,
    turnCount: c.turnCount,
    lastTimestamp: c.lastTimestamp,
    isLive: nowMs - c.lastTimestamp < 120_000,
    contextTokens: c.latestTurnContext.contextTokens,
    allTokens: c.totals.allTokens,
    freshTokens: c.totals.freshTokens,
    activeTokens: settings.metricMode === 'fresh' ? c.totals.freshTokens : c.totals.allTokens,
  }));

  const modelBreakdown = Array.from(modelBreakdownMap.values()).sort(
    (a, b) => b.activeTokens - a.activeTokens,
  );

  // Prioritize active conversation's candidate paths first
  const orderedPaths = [
    ...(activeConv ? activeConv.candidatePaths : []),
    ...discoveredCandidatePaths,
  ];

  return {
    generatedAt: nowMs,
    brainRootsFound: brainRoots.length,
    totalConversationsScanned: allConversations.length,
    activeSession,
    sessionWindow,
    weeklyWindow,
    dailyBreakdown: Array.from(dailyMap.values()),
    modelBreakdown,
    recentSessions,
    candidatePaths: orderedPaths,
  };
}
