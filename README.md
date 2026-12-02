# Antigravity Usage & Diff Monitor

Local, privacy-first token usage and git diff monitoring for **Google Antigravity** — available both as a **native Antigravity IDE (VS Code) Extension** and as an **Antigravity Plugin (MCP App + UI Sidecar)**.

Reads local Antigravity session transcripts (`~/.gemini/antigravity*/brain/*/.system_generated/logs/transcript.jsonl`) directly on your machine with zero external telemetry.

## Features

- **Active Model & Reasoning Effort Badge** — Automatically parses your active model and effort tier (e.g. `Gemini 4 Neon` + `Effort: High`) from local transcripts.
- **Three Live Progress Bars**:
  - **Session Context**: Latest turn's context window occupancy (`input + cache_read + output`) + cache hit rate + session switcher.
  - **Session Window (5h)**: Rolling 5-hour token total across all conversations with `In / Cache / Out` breakdown and rolling expiration countdown.
  - **Weekly Usage (7d)**: Rolling 7-day token total with a 7-day daily bar chart and per-model/effort breakdown.
- **Editable Local Budgets & Cache Toggle** — Switch between **All tokens** (including prompt cache reads) and **Excl. cache** (uncached input + output), and customize context / 5h / weekly budgets with quick presets.
- **Live Workspace Git Diffs** — Branch, ahead/behind, `+added / -deleted` file stats, `All / Unstaged / Staged` filter, click-to-expand syntax-colored unified diffs, and one-click open in the IDE's native diff editor.
- **Native IDE Status Bar** *(IDE Extension)* — Always-visible status bar indicator showing model, effort, 5h/7d percentages, and modified file count (`ΔN`).

> **Note on Quotas:** Antigravity's exact server-side subscription quota caps are not exposed locally, so the 5-hour and weekly progress bars track your exact local token counts against configurable budgets (saved in `~/.gemini/antigravity/plugin_data/usage-monitor/settings.json`).

---

## Repository Layout

```text
├── ide-extension/   # Native Antigravity IDE (VS Code) extension (Bottom Panel + Status Bar + Editor Tab)
└── plugin/          # Antigravity Plugin (MCP App + Sidecar Aux Pane UI)
```

---

## Option 1: Install the Antigravity IDE Extension

Recommended if you use **Antigravity IDE** and want the Usage Monitor docked in the bottom panel (next to *Problems / Output / Debug Console / Terminal*), draggable to any sidebar, or popped out into an Editor Tab — simultaneously alongside your Agent chat.

Requires Python 3 (for `.vsix` packaging) and Antigravity IDE.

```bash
git clone https://github.com/sendyourname/antigravity-usage-monitor.git
cd antigravity-usage-monitor/ide-extension

# Package as a .vsix (zero npm dependencies required)
python3 scripts/build-vsix.py

# Install into Antigravity IDE (macOS path)
"/Applications/Antigravity IDE.app/Contents/Resources/app/bin/antigravity-ide" \
  --install-extension antigravity-usage-monitor-1.1.0.vsix --force
```

Then in Antigravity IDE, run **`Cmd + Shift + P` → `Developer: Reload Window`**.

- By default, **Usage Monitor** focuses and maximizes the bottom panel on launch — configurable via **`Settings → Antigravity Usage Monitor: Launch Behavior`** (`maximizePanel`, `focusPanel`, `openEditorTab`, or `none`).
- Click the **status bar pill** in the bottom right to focus it anytime.
- Click **`⤢ Editor Tab`** (or run `Antigravity Usage Monitor: Open in Editor Tab`) to open it as a split editor tab.

---

## Option 2: Install the Antigravity Plugin (MCP App + UI Sidecar)

Recommended if you use **Antigravity 2.0** (supports both the Side Pane `+` menu / `sidecar://` panel and the full-page Left Sidebar view) or want the `open_usage_monitor` MCP tool in chat.

Requires Node.js 20+.

```bash
git clone https://github.com/sendyourname/antigravity-usage-monitor.git
cp -R antigravity-usage-monitor/plugin ~/.gemini/config/plugins/usage-monitor
cd ~/.gemini/config/plugins/usage-monitor
chmod +x bin/usage-monitor-server
npm install
npm run build:ui
```

Antigravity auto-discovers plugins in `~/.gemini/config/plugins/`. Open **Usage Monitor** from the side pane `+` menu, the left sidebar, or ask Antigravity *"Open my Usage & Diff Monitor dashboard"*.

---

## License

[MIT](./LICENSE)
