# Antigravity Usage & Diff Monitor (IDE Extension)

Native Antigravity IDE / VS Code extension that docks **Usage Monitor** right next to **Problems / Output / Debug Console / Terminal** (and can be dragged into any sidebar or popped out into an Editor Tab), plus adds an always-visible **status bar indicator**.

## Features
- **Status Bar**: Live model + effort + 5h session % + 7d weekly % + changed files badge (`ΔN`) with rich hover tooltip. Click to focus the Usage Monitor panel.
- **Usage Progress Bars**: Context Window %, rolling 5-hour Session Window % (with reset countdown), and rolling 7-day Weekly Usage % with editable budgets and `All tokens / Excl. cache` toggle.
- **Interactive Git Diffs**: Automatically targets your active IDE workspace folder (with repo switcher), shows inline unified diffs, plus **Diff** (opens native VS Code side-by-side Git Diff editor) and **Open** buttons.
- **Pop-out Editor Tab**: Click `⤢ Editor Tab` (or run `Antigravity Usage Monitor: Open in Editor Tab`) to open it side-by-side with your code and Agent chat.
