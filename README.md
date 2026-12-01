# pi-extensions [![CI](https://github.com/Clasc/pi-extensions/actions/workflows/ci.yml/badge.svg)](https://github.com/Clasc/pi-extensions/actions/workflows/ci.yml)

A collection of self-made extensions for [pi](https://pi.dev), shipped as one package. Install once, then enable/disable individual extensions via `pi config`.

## Install

```bash
pi install git:github.com/Clasc/pi-extensions
```

Then `/reload` (or restart pi). Toggle individual extensions on/off with `pi config`; uninstall with `pi remove git:github.com/Clasc/pi-extensions`.

## Extensions

### plan-mode

Approval-gated **plan-first workflow** — forces alignment → plan → explicit approval before any non-trivial implementation.

- **`propose_plan` tool** (model-only): the model presents a plan (title + markdown body); an **Approve / Adjust / Cancel** dialog blocks until you decide. The dialog shows a bounded preview of the plan, and the full plan renders in the transcript above the dialog. Approve → implemented; Adjust → feedback loop; Cancel → no implementation.
- **Enforcement gate**: while the dialog is open, mutating tool calls are blocked; read-only tools pass. With no plan pending, everything is silent (questions, reads, trivial fixes stay friction-free).
- **Plan checklist widget**: the approved plan's numbered steps render above the editor (`☐`/`☑`) as at most 5 lines — one truncated line per visible step, a 3-step window around the current step, progress (`d/t`) in the header, and a `+N more — /plans` pointer; `/plans` shows the full list. The model emits `[DONE:n]` as each step completes (from assistant text and thinking blocks alike) and the widget ticks live; clicking the widget opens the full side panel.
- **Side panel**: the **full checklist in a full-height right-hand sidebar** opens automatically when a plan is approved (and on session resume while a plan is active); `/plans panel`, `ctrl+shift+s`, or a click toggles it off/on (auto-hidden below 100 columns, bottom 3 rows reserved for the editor + status line, visible steps scale with terminal height, never steals keyboard focus; the shortcut is rebindable via pi keybindings, and mouse clicks work in fullscreen mode); a manual dismissal sticks until the next plan approval.
- **Plan manager**: bare `/plans` in the TUI opens a focused overlay listing every plan (newest first) — `d` toggles approved/done, `a` activates it as the current checklist (opens the side panel), `x` deletes with an inline y/n confirm, `Enter` views the full body, `Esc`/`q` closes. Outside the TUI `/plans` keeps the plain listing.
- **Workflow rules travel with the tool** via `promptGuidelines` — the model gets the full convention (when to propose, exemptions, `[DONE:n]`, `/plans done`) in its system prompt. The extension file is fully self-contained.
- **Persistence**: approved plans are written to `<agent-dir>/plans/YYYY-MM-DD-<slug>.md` (`status: approved`). State survives session resume. Works on every device — the plans directory follows `PI_CODING_AGENT_DIR` when set.

#### Commands

| Command | Description |
|---|---|
| `/plan <task>` | Force the plan flow for a task (skips the "is a plan needed?" judgment) |
| `/plan` | Usage hint |
| `/plans` | Open the plan manager (TUI); plain listing otherwise |
| `/plans panel` | Toggle the full-checklist side panel (opens automatically on plan approval / resume; suppresses the widget while open) |
| `ctrl+shift+s` | Toggle the side checklist panel — same toggle as `/plans panel`; rebindable via pi keybindings |
| `/plans done` | Mark the active plan `done` and clear the widget |

### markdown-renderer

Display-only **rendered Markdown** for `read` tool results on `.md` / `.markdown` / `.mdx` files.

- **Collapsed**: a compact summary line (path + line count) with a hint to expand. The model still receives the untouched raw file content — rendering affects the TUI only.
- **Expanded (ctrl+e)**: the full content rendered through pi-tui's Markdown component — styled headings, lists, tables, quotes, and syntax-highlighted code blocks — plus a truncation warning when the read was truncated.
- **Falls through to the built-in read renderer** for everything else: non-markdown paths, errors, images, and partial (streaming) results render unchanged.

#### Optional: pointer in your AGENTS.md

If you keep a user-level `~/.pi/agent/AGENTS.md`, a one-liner keeps it from duplicating the rules:

```markdown
## Plan-first workflow
Non-trivial work requires an aligned, user-approved plan before implementation.
Enforced by the plan-mode extension (`propose_plan`) — rules travel with the tool's
guidelines. Read-only exploration, Q&A, and trivial single-step fixes are exempt.
```

## Coming soon

- **Project overview**

Imported from the author's local setup — drop a file in `extensions/` and it ships.

## Development

```bash
npm run typecheck
npm test
```

Extensions are single files in `extensions/<name>.ts` (a folder when one grows), each fully self-contained. Each has a test file under `test/<name>.test.mjs` (Node's `node --test` picks up `*.test.mjs` in that dir).
