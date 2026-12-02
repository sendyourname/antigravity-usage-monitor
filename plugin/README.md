# Usage & Diff Monitor (Antigravity MCP App Plugin)

An Antigravity MCP App plugin that renders a live dashboard inside Antigravity's **Side Pane** (`+` menu) and **Left Sidebar** (full-page) showing:

- **Active Model & Effort Level** badge parsed directly from local Antigravity session transcripts.
- **Session Context Window** progress bar (latest turn context occupancy + cache hit rate + session switcher).
- **Session Window (5h)** and **Weekly (7d)** token usage progress bars with editable budgets and an `All tokens` / `Excl. cache` toggle.
- **7-Day Daily Chart & Model/Effort Breakdown** across all local conversations.
- **Live Git Diffs** for your active or selected repository (branch, ahead/behind, `+add/-del` file stats, All/Unstaged/Staged filter, inline expandable unified diffs, and one-click "Open" in Antigravity's side pane).

## Rebuild UI after edits

```bash
npm run build:ui
```
