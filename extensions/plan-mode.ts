/**
 * plan-mode.ts — approval-gated plan workflow for pi
 *
 * Workflow (see ~/.pi/agent/AGENTS.md):
 *   1. For non-trivial tasks the model calls `propose_plan` (title + markdown body)
 *      instead of writing the plan as plain chat text.
 *   2. The tool opens an Approve / Adjust / Cancel dialog and BLOCKS until decided.
 *   3. Approve → the plan is written to ~/.pi/agent/plans/YYYY-MM-DD-<slug>.md
 *      with `status: approved`, and the model is told to implement.
 *      Adjust  → the user's feedback is returned to the model, which re-proposes.
 *      Cancel  → the model must not implement.
 *   4. The approved plan's numbered steps render as a compact checklist widget
 *      (☑/☐, at most 5 lines: a 3-step window around the current step plus a
 *      +N-more pointer — complete: the last ≤3 steps plus the run /plans done
 *      hint; the full list is in /plans). `/plans panel` swaps the widget for
 *      a toggleable full-height right-side panel showing the full checklist
 *      (auto-hidden below 100 columns); clicking the widget opens the panel.
 *      The agent emits [DONE:n] tags as each step finishes; turn_end ticks them
 *      in the widget.
 *   4b. The checklist can instead show as a full-height right-side panel
 *      (bottom PANEL_BOTTOM_RESERVE rows reserved, steps scale with terminal
 *      height): it opens automatically when a plan is approved and on session
 *      resume with an active plan (TUI only); `/plans panel`, ctrl+shift+s,
 *      or a click on it toggles it off/on, and a manual dismissal sticks until
 *      the next plan approval.
 *   4c. Bare `/plans` in TUI mode opens an interactive plan manager: a focused
 *      centered overlay listing every plan (newest first) — d toggles
 *      approved/done, a activates it as the current checklist, x deletes
 *      (inline y/n confirm), Enter views the body, Esc/q closes. Non-TUI keeps
 *      the plain notify listing. The manager only ever opens via /plans.
 *   5. After reporting, `/plans done` flips the plan to `status: done` and
 *      clears the status widget.
 *   6. `/plan <task>` forces the plan flow: it injects an instruction that
 *      skips the "is a plan needed?" judgment (alignment still happens).
 *
 * Enforcement: while the approval dialog is open, any tool call whose tool does
 * not declare `annotations.readOnlyHint: true` is blocked ("waiting for plan
 * approval"). With no plan pending everything is silent, so trivial one-step
 * fixes stay friction-free.
 *
 * State lives in transcript entries (survives resume); approved plan files in
 * ~/.pi/agent/plans/ survive sessions. State survives session resume.
 *
 * Install: part of the pi-extensions package (extensions/plan-mode.ts,
 * auto-discovered via the package manifest; hot-reloadable).
 *
 * Fully self-contained: the workflow rules travel with the tool via
 * `promptGuidelines` (appended to the system prompt while the tool is
 * active), and the plans dir honors PI_CODING_AGENT_DIR. Copying this single
 * file to another pi install is a complete setup.
 */

import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionUIDialogOptions,
	Theme,
} from "@earendil-works/pi-coding-agent";
import {
	type Component,
	type OverlayOptions,
	sliceByColumn,
	type TuiMouseEvent,
	Text,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { Type } from "typebox";

const AGENT_DIR = process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent");
const PLANS_DIR = path.join(AGENT_DIR, "plans");
const STATE_ENTRY = "plan-mode";
const MAX_VISIBLE_STEPS = 3;
const STEP_TEXT_CAP = 64;
/** Rows at the bottom of the terminal the side panel never covers (editor input + status line). */
const PANEL_BOTTOM_RESERVE = 3;
/** Fallback panel height (rows) when the terminal size is unknown — matches visible()'s 24-row gate. */
const PANEL_FALLBACK_ROWS = 24;

interface PlanStep {
	n: number;
	text: string;
	done: boolean;
}

interface PlanState {
	approved: boolean;
	title?: string;
	file?: string;
	steps?: PlanStep[];
}

interface PlanFileEntry {
	name: string;
	status: string;
	title: string;
}

interface PlanDetails {
	decision: "approved" | "adjust" | "cancelled";
	title: string;
	file?: string;
	feedback?: string;
}

const PlanParams = Type.Object({
	title: Type.String({ description: "Short one-line title of the plan (shown in the approval dialog)" }),
	body: Type.String({
		description:
			"The full plan in markdown: numbered steps, files touched, and expected outcome. This exact text is persisted on approval.",
	}),
});

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

function slugify(title: string): string {
	return (
		title
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 60) || "plan"
	);
}

function today(): string {
	const d = new Date();
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

async function writePlanFile(title: string, body: string): Promise<string> {
	await fs.mkdir(PLANS_DIR, { recursive: true });
	const base = `${today()}-${slugify(title)}`;
	let file = path.join(PLANS_DIR, `${base}.md`);
	for (let i = 2; ; i++) {
		try {
			await fs.access(file);
			file = path.join(PLANS_DIR, `${base}-${i}.md`);
		} catch {
			break;
		}
	}
	const content = `---\nstatus: approved\ndate: ${today()}\ntitle: ${title}\n---\n\n${body.trim()}\n`;
	await fs.writeFile(file, content, "utf8");
	return file;
}

/** Extract numbered steps ("1. …" / "1) …") from a plan body. Empty if none. */
function parseSteps(body: string): PlanStep[] {
	const steps: PlanStep[] = [];
	for (const m of body.matchAll(/^\s*(\d+)[.)]\s+(.+)$/gm)) {
		const n = Number(m[1]);
		if (!Number.isFinite(n)) continue;
		const text = m[2]
			.replace(/\*{1,2}/g, "")
			.replace(/`/g, "")
			.trim();
		if (text) steps.push({ n, text, done: false });
	}
	return steps;
}

/**
 * Body of a plan file: everything after the closing `---` of the frontmatter
 * (or the whole trimmed text when there is no frontmatter).
 */
function planBody(text: string): string {
	const lines = text.split("\n");
	if (lines[0]?.trim() !== "---") return text.trim();
	const close = lines.findIndex((line, i) => i > 0 && line.trim() === "---");
	if (close === -1) return "";
	return lines
		.slice(close + 1)
		.join("\n")
		.trim();
}

/** Bounded dialog preview: first 3 body lines (≤72 visible cols each) + a transcript pointer. */
function dialogPreview(body: string): string {
	const bodyLines = body.split("\n");
	const previewLines = bodyLines.slice(0, 3).map((line) => capPlainText(line, 72));
	let preview = previewLines.join("\n");
	if (bodyLines.length > 3) {
		preview += `\n… (+${bodyLines.length - 3} more lines — full plan in the transcript)`;
	}
	return preview;
}

/**
 * Start index of the visible step window: one step of context before the first
 * open step, clamped so exactly MAX_VISIBLE_STEPS steps fit when possible.
 */
function visibleStepStart(steps: PlanStep[]): number {
	if (steps.length <= MAX_VISIBLE_STEPS) return 0;
	const firstUndone = steps.findIndex((s) => !s.done);
	const focus = firstUndone === -1 ? steps.length - 1 : firstUndone;
	return Math.min(Math.max(focus - 1, 0), steps.length - MAX_VISIBLE_STEPS);
}

/**
 * Truncate plain text to `cap` visible chars (ellipsis included) WITHOUT emitting
 * ANSI — truncateToWidth appends reset codes when it cuts, which would break the
 * string-array path's promise of plain pre-truncated step text.
 */
function capPlainText(text: string, cap: number): string {
	if (visibleWidth(text) <= cap) return text;
	return `${sliceByColumn(text, 0, cap - 1, true)}…`;
}

/** Collapse line breaks so a header stays exactly one rendered line (titles are free-form). */
function oneLine(text: string): string {
	return text.replace(/[\r\n]+/g, " ");
}

interface ChecklistWidgetOptions {
	/**
	 * Truncate the plain header and each step's text to this many visible chars
	 * (ellipsis included) BEFORE applying theme styles — required for the
	 * string-array widget path, which cannot cut styled lines without severing
	 * ANSI sequences.
	 */
	stepTextCap?: number;
}

/**
 * Build the checklist widget lines (header, ≤3 step rows, then the
 * `run /plans done` hint when complete or a more/hint line otherwise) —
 * shared by the TUI functional widget and the RPC string-array fallback so both
 * render identical content. At most 5 lines.
 */
function buildChecklistWidget(
	theme: Theme,
	title: string,
	steps: PlanStep[],
	options: ChecklistWidgetOptions = {},
): string[] {
	const doneCount = steps.filter((s) => s.done).length;
	const allDone = doneCount === steps.length;
	title = oneLine(title);
	// Plain header first (never cut styled text): on the array path the title is
	// budgeted so prefix + title + progress suffix fit the cap, then the whole
	// line is capped as a final guarantee before theming.
	let header: string;
	if (options.stepTextCap === undefined) {
		header = allDone ? `✓ plan complete: ${title}` : `✓ approved: ${title} (${doneCount}/${steps.length})`;
	} else {
		const prefix = allDone ? "✓ plan complete: " : "✓ approved: ";
		const suffix = allDone ? "" : ` (${doneCount}/${steps.length})`;
		const budget = Math.max(options.stepTextCap - visibleWidth(prefix) - visibleWidth(suffix), 1);
		header = capPlainText(`${prefix}${capPlainText(title, budget)}${suffix}`, options.stepTextCap);
	}
	const lines = [theme.fg("success", header)];
	// All-done → the window sits at the end of the list (last ≤3 steps);
	// visibleStepStart's firstUndone === -1 branch keeps it reachable.
	const start = visibleStepStart(steps);
	for (const s of steps.slice(start, start + MAX_VISIBLE_STEPS)) {
		const text = options.stepTextCap === undefined ? s.text : capPlainText(s.text, options.stepTextCap);
		lines.push(
			s.done
				? theme.fg("success", "☑ ") + theme.fg("muted", theme.strikethrough(text))
				: theme.fg("muted", `☐ ${text}`),
		);
	}
	if (allDone) {
		// Complete state: header + last ≤3 done steps + close hint — no +N pointer,
		// so the widget stays at ≤5 lines.
		lines.push(theme.fg("accent", "run /plans done"));
	} else if (steps.length > MAX_VISIBLE_STEPS) {
		lines.push(theme.fg("muted", `… +${steps.length - MAX_VISIBLE_STEPS} more — /plans`));
	} else {
		lines.push(theme.fg("muted", "[DONE:n] ticks · click opens panel"));
	}
	return lines;
}

/**
 * Side-panel checklist lines: header, one line per step, an optional +N-more
 * pointer, and the trailing hint — every line prefixed with a muted left-edge
 * border, padded with empty border rows to fill the terminal height (full-height
 * column, bottom PANEL_BOTTOM_RESERVE rows reserved for editor + status line).
 * The overlay cannot scroll: it renders outside the layout engine (so ScrollView
 * never clips it) and is nonCapturing, so no input reaches it. Instead the step
 * budget derives from the terminal height (termHeight − reserve, header + hint
 * fixed): more steps than that collapse behind a `… +N more — /plans` clip line.
 * termHeight comes from overlayOptions.visible(), which pi re-evaluates every
 * render cycle; 0 means unknown (render before the first visible() call) and
 * falls back to PANEL_FALLBACK_ROWS. Height clamp 3 keeps header + clip + hint
 * well-formed if a caller reports a tiny terminal.
 */
function buildChecklistPanel(theme: Theme, title: string, steps: PlanStep[], termHeight: number): string[] {
	const border = (text: string): string => theme.fg("muted", "│ ") + text;
	const contentHeight =
		termHeight > 0 ? Math.max(termHeight - PANEL_BOTTOM_RESERVE, 3) : PANEL_FALLBACK_ROWS - PANEL_BOTTOM_RESERVE;
	const doneCount = steps.filter((s) => s.done).length;
	const allDone = steps.length > 0 && doneCount === steps.length;
	title = oneLine(title);
	const header =
		steps.length === 0
			? `✓ approved: ${title}`
			: allDone
				? `✓ plan complete: ${title}`
				: `✓ approved: ${title} (${doneCount}/${steps.length})`;
	const lines = [border(theme.fg("success", header))];
	const stepBudget = contentHeight - 2; // header + trailing hint
	const truncated = steps.length > stepBudget;
	const visible = truncated ? steps.slice(0, stepBudget - 1) : steps;
	for (const s of visible) {
		lines.push(
			border(
				s.done
					? theme.fg("success", "☑ ") + theme.fg("muted", theme.strikethrough(s.text))
					: theme.fg("muted", `☐ ${s.text}`),
			),
		);
	}
	if (truncated) lines.push(border(theme.fg("muted", `… +${steps.length - visible.length} more — /plans`)));
	lines.push(
		border(
			steps.length === 0
				? theme.fg("muted", "run /plans done when it is implemented")
				: allDone
					? theme.fg("accent", "run /plans done")
					: theme.fg("muted", "click / ctrl+shift+s · /plans panel"),
		),
	);
	while (lines.length < contentHeight) lines.push(border(""));
	return lines;
}

async function listPlanFiles(): Promise<PlanFileEntry[]> {
	let names: string[];
	try {
		names = await fs.readdir(PLANS_DIR);
	} catch {
		return [];
	}
	const out: PlanFileEntry[] = [];
	for (const name of names.filter((n) => n.endsWith(".md")).sort().reverse()) {
		try {
			const text = await fs.readFile(path.join(PLANS_DIR, name), "utf8");
			const status = text.match(/^status:\s*(\w+)/m)?.[1] ?? "?";
			const title = text.match(/^title:\s*(.+)$/m)?.[1]?.trim() ?? name;
			out.push({ name, status, title });
		} catch {
			/* skip unreadable files */
		}
	}
	return out;
}

/* ------------------------------------------------------------------ */
/* extension                                                           */
/* ------------------------------------------------------------------ */

export default function planModeExtension(pi: ExtensionAPI): void {
	let awaitingDecision = false;
	let state: PlanState = { approved: false };
	let pendingTitle: string | undefined;
	// Open side panel: the stored `done` closes the ctx.ui.custom overlay, the
	// refresh hook repaints it (invalidate + the factory's tui.requestRender).
	// panelDismissed: the user closed the panel via /plans panel — it stays closed
	// (in memory only) until the next manual open or the next plan approval.
	let panel: { close: () => void; refresh: () => void } | undefined;
	let panelDismissed = false;

	/* ---------------- state persistence ---------------- */

	const persist = (): void => {
		pi.appendEntry(STATE_ENTRY, { ...state });
	};

	const restoreState = (ctx: ExtensionContext): void => {
		const entries = ctx.sessionManager.getEntries() as { type?: string; customType?: string; data?: PlanState }[];
		const last = [...entries].reverse().find((e) => e.type === "custom" && e.customType === STATE_ENTRY);
		state = last?.data ?? { approved: false };
	};

	/* ---------------- side panel ---------------- */

	/** Close the checklist panel if open — calling `done` is the only way to dismiss it. */
	const closePanel = (): void => {
		const open = panel;
		panel = undefined;
		open?.close();
	};

	/** Open the full checklist as a non-capturing right-side overlay panel. */
	const openPanel = (ctx: ExtensionContext): void => {
		// Opening (manually or via auto-open) clears any previous dismissal.
		panelDismissed = false;
		if (panel) {
			// Already open: leave it — updateUi repaints it from the fresh state.
			return;
		}
		// Latest terminal dimensions, re-captured on every render cycle: pi calls
		// overlayOptions.visible() each time it lays out the overlay, so render can
		// pad the panel to the current terminal height (fallback: PANEL_FALLBACK_ROWS).
		const dims = { h: 0 };
		void ctx.ui
			.custom(
				(tui, theme, _keybindings, done) => {
					const component = {
						// Live plan state on every render — nothing to cache or invalidate.
						render: (width: number): string[] =>
							buildChecklistPanel(theme, state.title ?? "", state.steps ?? [], dims.h).map((line) =>
								truncateToWidth(line, width),
							),
						invalidate: (): void => {},
						// Click anywhere on the panel collapses it via the shared toggle
						// path (same semantics as /plans panel / ctrl+shift+s); every
						// other mouse event (wheel, move, …) passes through unconsumed.
						handleMouse: (event: TuiMouseEvent) => {
							if (event.type !== "click") return undefined;
							togglePanel(ctx);
							return { handled: true };
						},
					};
					panel = {
						close: () => done(undefined),
						refresh: () => {
							component.invalidate();
							tui.requestRender();
						},
					};
					return component;
				},
				{
					overlay: true,
					overlayOptions: {
						anchor: "right-center",
						width: "30%",
						maxHeight: "100%",
						margin: { right: 1 },
						nonCapturing: true,
						visible: (w, h) => {
							dims.h = h;
							return w >= 100 && h >= 24;
						},
					},
				},
			)
			.catch((err) => {
				panel = undefined;
				ctx.ui.notify(`Checklist panel failed to open: ${String(err)}`, "error");
			});
	};

	/** Auto-open the panel for an active approved plan (TUI, not dismissed, not open). */
	const maybeAutoOpenPanel = (ctx: ExtensionContext): void => {
		if (ctx.mode !== "tui" || panel || panelDismissed || !state.approved || !state.title) return;
		openPanel(ctx);
	};

	/**
	 * Toggle the side panel — the single path shared by `/plans panel`, the
	 * ctrl+shift+s shortcut, and the mouse clicks so the semantics cannot drift.
	 * Open: close via the stored done and mark the dismissal (stays closed until
	 * the next plan approval). Closed: TUI + active plan only, else notify.
	 */
	const togglePanel = (ctx: ExtensionContext): void => {
		if (panel) {
			closePanel();
			panelDismissed = true;
			updateUi(ctx);
			return;
		}
		if (ctx.mode !== "tui") {
			ctx.ui.notify("/plans panel requires interactive mode.", "warning");
			return;
		}
		if (!state.approved || !state.title) {
			ctx.ui.notify("No active plan.", "warning");
			return;
		}
		openPanel(ctx);
		updateUi(ctx);
	};

	/* ---------------- plan manager overlay ---------------- */

	/**
	 * Interactive plans manager: a focused, temporary overlay (list + detail
	 * views, d/a/x actions). Only opened by bare `/plans` in TUI mode; closes
	 * exclusively through the factory's `done` (never OverlayHandle.hide()).
	 */
	const openManager = (ctx: ExtensionContext, initial: PlanFileEntry[]): void => {
		// Latest terminal height, re-captured on every render cycle via visible();
		// 0 means unknown → the detail view falls back to a fixed row budget.
		const dims = { h: 0 };
		let inflight: Promise<void> = Promise.resolve();
		// pi's `custom` options type has no `blocked` field yet — the cast keeps the
		// forward-compatible "waiting for input" hint while satisfying today's type.
		const managerOptions = {
			overlay: true,
			overlayOptions: {
				anchor: "center",
				width: "60%",
				maxHeight: "70%",
				visible: (_w: number, h: number): boolean => {
					dims.h = h;
					return true;
				},
			},
			blocked: { kind: "question", message: "Manage plans" },
		} as { overlay?: boolean; overlayOptions?: OverlayOptions };
		void ctx.ui
			.custom(
				(tui, theme, keybindings, done) => {
					const HEADER = "Plans — d done · a activate · x delete · Enter view · Esc close";
					let items = initial;
					let view: "list" | "detail" = "list";
					let selected = 0;
					let detail: { name: string; title: string; status: string; body: string[] } | undefined;
					let confirmName: string | undefined;
					const badge = (status: string): string =>
						status === "done" ? "✓" : status === "approved" ? "●" : status === "proposed" ? "○" : "?";
					const isActive = (name: string): boolean =>
						state.approved && state.file !== undefined && path.basename(state.file) === name;
					const requestRender = (): void => tui.requestRender();
					// Serializes the async file actions; exposed as `inflight` so callers
					// (tests) can await quiescence deterministically.
					const run = (op: () => Promise<void>): void => {
						inflight = inflight.then(op).catch((err) => {
							ctx.ui.notify(`Plans manager: ${String(err)}`, "error");
						});
					};
					const reload = async (): Promise<void> => {
						items = await listPlanFiles();
						if (selected >= items.length) selected = Math.max(items.length - 1, 0);
					};
					const current = (): PlanFileEntry | undefined => items[selected];
					const clearActive = (): void => {
						// Mirrors `/plans done`: no active plan left, so the dismissal flag is moot.
						state = { approved: false };
						panelDismissed = false;
						persist();
						closePanel();
						updateUi(ctx);
					};
					const readFile = async (name: string): Promise<string | undefined> => {
						try {
							return await fs.readFile(path.join(PLANS_DIR, name), "utf8");
						} catch {
							return undefined;
						}
					};

					const toggleStatus = async (): Promise<void> => {
						const p = current();
						if (!p) return;
						const next = p.status === "approved" ? "done" : p.status === "done" ? "approved" : undefined;
						if (!next) return;
						const text = await readFile(p.name);
						if (!text) return;
						const updated =
							next === "done"
								? text.replace(/^status:\s*approved$/m, "status: done")
								: text.replace(/^status:\s*done$/m, "status: approved");
						if (updated === text) return;
						await fs.writeFile(path.join(PLANS_DIR, p.name), updated, "utf8");
						// Toggling the ACTIVE plan to done ends the workflow: same as /plans done.
						if (next === "done" && isActive(p.name)) clearActive();
						await reload();
						// Keep the cached detail-view badge in sync with the toggle.
						if (detail?.name === p.name) detail.status = next;
						requestRender();
					};

					const activate = async (): Promise<void> => {
						const p = current();
						if (!p) return;
						const text = await readFile(p.name);
						if (!text) return;
						state = {
							approved: true,
							title: text.match(/^title:\s*(.+)$/m)?.[1]?.trim() ?? p.title,
							file: path.join(PLANS_DIR, p.name),
							steps: parseSteps(planBody(text)),
						};
						persist();
						updateUi(ctx);
						// Activating = starting the plan: open the sidebar via the normal
						// auto-open path (it also clears any previous dismissal).
						if (ctx.mode === "tui") openPanel(ctx);
						await reload();
						requestRender();
					};

					const deletePlan = async (): Promise<void> => {
						const name = confirmName;
						confirmName = undefined;
						if (!name) return;
						try {
							await fs.unlink(path.join(PLANS_DIR, name));
						} catch {
							/* already gone */
						}
						if (isActive(name)) clearActive();
						if (view === "detail" && detail?.name === name) {
							view = "list";
							detail = undefined;
						}
						await reload();
						requestRender();
					};

					const openDetail = async (): Promise<void> => {
						const p = current();
						if (!p) return;
						const text = await readFile(p.name);
						if (!text) return;
						detail = { name: p.name, title: p.title, status: p.status, body: planBody(text).split("\n") };
						view = "detail";
						requestRender();
					};

					const backToList = (): void => {
						view = "list";
						detail = undefined;
						requestRender();
					};

					const move = (delta: number): void => {
						if (items.length === 0) return;
						selected = Math.min(Math.max(selected + delta, 0), items.length - 1);
						requestRender();
					};

					const confirmPrompt = (theme: Theme): string =>
						theme.fg("warning", `Delete ${confirmName}? y/n (Esc cancels)`);

					const component: Component & { inflight: Promise<void> } = {
						render(width: number): string[] {
							const lines: string[] = [];
							if (view === "list") {
								lines.push(theme.fg("accent", HEADER));
								if (items.length === 0) lines.push(theme.fg("muted", "(no plans)"));
								for (const [i, p] of items.entries()) {
									const cursor = i === selected ? "▸ " : "  ";
									const prefix = `${cursor}${badge(p.status)} ${p.name.slice(0, 10)} `;
									const suffix = isActive(p.name) ? " ← active" : "";
									const budget = Math.max(width - visibleWidth(prefix) - visibleWidth(suffix), 1);
									const row = `${prefix}${capPlainText(oneLine(p.title), budget)}${suffix}`;
									lines.push(i === selected ? theme.fg("accent", row) : row);
								}
								lines.push(
									confirmName
										? confirmPrompt(theme)
										: theme.fg(
												"muted",
												`${items.length} plan${items.length === 1 ? "" : "s"} · ↑/↓ j/k move · Esc/q close`,
											),
								);
							} else if (detail) {
								// Overlays cannot scroll: clip the body to the overlay height
								// (maxHeight is 70% of the terminal) behind a `… +N more` marker.
								const rows = dims.h > 0 ? Math.max(Math.floor((dims.h * 7) / 10), 5) : 16;
								const budget = Math.max(rows - 2, 3); // header + footer hint reserved
								const clipped = detail.body.length > budget;
								const visible = clipped ? detail.body.slice(0, budget - 1) : detail.body;
								lines.push(theme.fg("accent", `${badge(detail.status)} ${oneLine(detail.title)} (${detail.name})`));
								for (const line of visible) lines.push(line);
								if (clipped) lines.push(theme.fg("muted", `… +${detail.body.length - visible.length} more`));
								lines.push(
									confirmName
										? confirmPrompt(theme)
										: theme.fg("muted", "d toggle · a activate · x delete · Esc back"),
								);
							}
							return lines.map((line) => truncateToWidth(line, width));
						},
						handleInput(data: string): void {
							const matches = (id: "tui.select.up" | "tui.select.down" | "tui.select.confirm" | "tui.select.cancel"): boolean => {
								try {
									return keybindings.matches(data, id);
								} catch {
									return false;
								}
							};
							// Pending delete confirmation swallows everything else.
							if (confirmName) {
								if (data === "y" || data === "Y" || matches("tui.select.confirm")) {
									run(deletePlan);
								} else if (data === "n" || data === "N" || data === "\x1b" || matches("tui.select.cancel")) {
									confirmName = undefined;
									requestRender();
								}
								return;
							}
							// Keybinding-driven keys first, then plain literal keys.
							if (matches("tui.select.down")) return move(1);
							if (matches("tui.select.up")) return move(-1);
							if (matches("tui.select.cancel") || data === "\x1b") {
								if (view === "detail") backToList();
								else done(undefined);
								return;
							}
							if (matches("tui.select.confirm") || data === "\r" || data === "\n") {
								if (view === "list") run(openDetail);
								else backToList();
								return;
							}
							switch (data) {
								case "j":
									return move(1);
								case "k":
									return move(-1);
								case "d":
									return run(toggleStatus);
								case "a":
									return run(activate);
								case "x": {
									const p = current();
									if (p) {
										confirmName = p.name;
										requestRender();
									}
									return;
								}
								case "q":
									return done(undefined);
							}
						},
						invalidate(): void {},
						get inflight(): Promise<void> {
							return inflight;
						},
					};
					return component;
				},
				managerOptions,
			)
			.catch((err) => {
				ctx.ui.notify(`Plans manager failed to open: ${String(err)}`, "error");
			});
	};

	/* ---------------- widget / status ---------------- */

	const updateUi = (ctx: ExtensionContext): void => {
		if (awaitingDecision && pendingTitle) {
			// A new decision is pending: the panel and a widget are never shown together.
			closePanel();
			ctx.ui.setStatus("plan-mode", ctx.ui.theme.fg("warning", `⏸ plan: ${pendingTitle}`));
			ctx.ui.setWidget("plan-mode", [
				ctx.ui.theme.fg("warning", `⏸ awaiting approval: ${pendingTitle}`),
				ctx.ui.theme.fg("muted", "decide in the dialog (Approve / Adjust / Cancel)"),
			]);
		} else if (state.approved && state.title) {
			const th = ctx.ui.theme;
			const title = state.title;
			const steps = state.steps ?? [];
			const allDone = steps.length > 0 && steps.every((s) => s.done);
			ctx.ui.setStatus(
				"plan-mode",
				allDone ? th.fg("success", `✓ plan complete: ${title}`) : th.fg("success", `✓ plan: ${title}`),
			);
			if (panel) {
				// Panel open: it duplicates the checklist widget — suppress the widget
				// and repaint the panel from the fresh state instead.
				ctx.ui.setWidget("plan-mode", undefined);
				panel.refresh();
				return;
			}
			if (steps.length === 0) {
				// Prose plan (no numbered steps): unchanged 2-line widget.
				ctx.ui.setWidget("plan-mode", [
					th.fg("success", `✓ approved: ${title}`),
					th.fg("muted", "run /plans done when it is implemented"),
				]);
				return;
			}
			if (ctx.mode === "tui") {
				// Functional widget: one width-truncated line per row. RPC mode silently
				// drops function widgets, so the array fallback below is used elsewhere.
				ctx.ui.setWidget("plan-mode", (_tui, widgetTheme) => {
					let cachedWidth = -1;
					let cachedLines: string[] = [];
					return {
						render(width: number): string[] {
							if (width !== cachedWidth) {
								cachedLines = buildChecklistWidget(widgetTheme, title, steps).map((line) =>
									truncateToWidth(line, width),
								);
								cachedWidth = width;
							}
							return [...cachedLines];
						},
						invalidate(): void {
							cachedWidth = -1;
						},
						// Click on the compact widget opens the full side panel via the
						// shared toggle path (same guards as /plans panel: TUI, active
						// plan); every other mouse event passes through unconsumed.
						handleMouse: (event: TuiMouseEvent) => {
							if (event.type !== "click") return undefined;
							togglePanel(ctx);
							return { handled: true };
						},
					};
				});
			} else {
				ctx.ui.setWidget("plan-mode", buildChecklistWidget(th, title, steps, { stepTextCap: STEP_TEXT_CAP }));
			}
		} else {
			// No active plan: a stale panel must not outlive its state.
			closePanel();
			ctx.ui.setStatus("plan-mode", undefined);
			ctx.ui.setWidget("plan-mode", undefined);
		}
	};

	/* ---------------- the propose_plan tool ---------------- */

	pi.registerTool({
		name: "propose_plan",
		label: "Plan",
		description:
			"Propose a plan and ask the user for approval before implementing. For any non-trivial task: " +
			"after aligning on requirements, call this tool with a short title and the full markdown plan " +
			"(steps, files touched, expected outcome). The call blocks until the user approves, adjusts, or " +
			"the plan. Implement ONLY when the result says the plan was approved; on 'adjust' revise using " +
			"the feedback and propose again; on 'cancel' do not implement.",
		promptGuidelines: [
			"Before implementing any non-trivial task (file edits, state-changing commands, multi-step work): first align on what needs to be done — ask questions until your view and the user's match — then present the plan with the propose_plan tool (short title + full markdown plan: steps, files touched, expected outcome). Do not present plans as plain chat text.",
			"Implement ONLY when propose_plan returns an approved decision. On 'adjust', revise using the user's feedback and propose_plan again. On 'cancel', do not implement; ask what the user wants instead.",
			"Exempt from planning (just do them): read-only exploration and file inspection, questions / Q&A, and trivial single-step fixes.",
			"While implementing an approved plan, include [DONE:n] in your reply as each numbered step n completes — this ticks the plan checklist widget. After implementing, report what was done against the plan and prompt: run /plans done.",
		],
		exposure: "model-only",
		parameters: PlanParams,
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			if (!ctx.hasUI) {
				throw new Error(
					"propose_plan requires interactive mode (an approval dialog must be shown). " +
						"In non-interactive runs, proceed without planning.",
				);
			}

			awaitingDecision = true;
			pendingTitle = params.title;
			updateUi(ctx);

			try {
				// `blockedKind` (pi ≥ 1.7) reports the dialog as a permission wait in the
				// blocked program status; the cast keeps this compiling against older
				// ExtensionUIDialogOptions types that predate the field.
				const choice = await ctx.ui.select(
					`Plan: ${params.title}\n\n${dialogPreview(params.body)}`,
					["Approve", "Adjust", "Cancel"],
					{ blockedKind: "permission" } as ExtensionUIDialogOptions,
				);

				if (choice === "Approve") {
					const file = await writePlanFile(params.title, params.body);
					state = { approved: true, title: params.title, file, steps: parseSteps(params.body) };
					persist();
					// A new plan starts: surface it immediately — auto-open the side
					// panel in TUI mode (also clears any previous dismissal).
					if (ctx.mode === "tui") openPanel(ctx);
					const details: PlanDetails = { decision: "approved", title: params.title, file };
					return {
						content: [
							{
								type: "text",
								text:
									`Plan APPROVED by the user. Implement it now. ` +
									`Saved to ${file}. ` +
									`Include [DONE:n] in your reply as each numbered step n completes ` +
									`(this ticks the checklist widget). ` +
									`When finished, report against the plan and prompt: run /plans done.`,
							},
						],
						details,
					};
				}

				if (choice === "Adjust") {
					const feedback = await ctx.ui.editor("What should change in the plan?", params.body);
					const trimmed = feedback?.trim() ?? "";
					if (!trimmed || trimmed === params.body.trim()) {
						const details: PlanDetails = { decision: "adjust", title: params.title, feedback: "" };
						return {
							content: [
								{
									type: "text",
									text: "The user selected Adjust but made no changes. Ask them what they want different.",
								},
							],
							details,
						};
					}
					const details: PlanDetails = { decision: "adjust", title: params.title, feedback: trimmed };
					return {
						content: [
							{
								type: "text",
								text:
									`The user wants the plan adjusted. Do NOT implement yet. ` +
									`Revise the plan using this feedback and propose_plan again:\n\n${trimmed}`,
							},
						],
						details,
					};
				}

				// Cancel (or dialog dismissed)
				state = { approved: false };
				panelDismissed = false; // no active plan — the flag is moot
				persist();
				const details: PlanDetails = { decision: "cancelled", title: params.title };
				return {
					content: [
						{
							type: "text",
							text:
								"Plan CANCELLED by the user. Do not implement. " +
								"Ask what they would like to do instead.",
						},
					],
					details,
				};
			} finally {
				awaitingDecision = false;
				pendingTitle = undefined;
				updateUi(ctx);
			}
		},

		renderCall(args, theme) {
			// Full plan body in the transcript — the only place the user sees all of
			// it while the (preview-only) approval dialog is open.
			const header = theme.fg("toolTitle", theme.bold("propose plan ")) + theme.fg("muted", args.title);
			return new Text(`${header}\n${args.body}`, 0, 0);
		},

		renderResult(result, _options, theme) {
			const details = result.details as PlanDetails | undefined;
			if (!details) {
				const text = result.content[0];
				return new Text(text?.type === "text" ? text.text : "", 0, 0);
			}
			switch (details.decision) {
				case "approved":
					return new Text(theme.fg("success", "✓ approved ") + theme.fg("muted", details.title), 0, 0);
				case "adjust":
					return new Text(theme.fg("warning", "✎ adjust ") + theme.fg("muted", details.title), 0, 0);
				case "cancelled":
					return new Text(theme.fg("error", "✗ cancelled ") + theme.fg("muted", details.title), 0, 0);
			}
		},
	});

	/* ---------------- enforcement gate ---------------- */

	pi.on("tool_call", async (event) => {
		if (!awaitingDecision) return undefined;
		const tool = pi.getAllTools().find((t) => t.name === event.toolName);
		if (tool?.annotations?.readOnlyHint === true) return undefined;
		return {
			block: true,
			reason: `plan-mode: a plan ("${pendingTitle}") is awaiting the user's approval — wait for the decision`,
		};
	});

	/* ---------------- [DONE:n] tick tracking ---------------- */

	pi.on("turn_end", async (event, ctx) => {
		if (!state.approved || !state.steps || state.steps.length === 0) return;
		const msg = event.message as { role?: string; content?: unknown };
		if (msg.role !== "assistant") return;
		// [DONE:n] lands in visible text AND thinking blocks (reasoning models routinely
		// put plan updates in thinking — pi's own plan-mode example extracts both).
		// toolCall arguments echo conventions/briefs and must NOT count as ticks.
		const blocks: { type?: string; text?: string; thinking?: string }[] = Array.isArray(msg.content)
			? (msg.content as { type?: string; text?: string; thinking?: string }[])
			: typeof msg.content === "string"
				? [{ type: "text", text: msg.content }]
				: [];
		const text = blocks
			.map((b) => (b?.type === "text" ? b.text : b?.type === "thinking" ? b.thinking : ""))
			.filter((s): s is string => typeof s === "string")
			.join("\n");
		let changed = 0;
		for (const m of text.matchAll(/\[DONE:(\d+)\]/gi)) {
			const step = state.steps.find((s) => s.n === Number(m[1]));
			if (step && !step.done) {
				step.done = true;
				changed++;
			}
		}
		if (changed > 0) {
			persist();
			updateUi(ctx);
			if (state.steps.every((s) => s.done)) {
				ctx.ui.notify(`Plan complete: ${state.title} — run /plans done`, "info");
			}
		}
	});

	/* ---------------- /plan (force a plan) ---------------- */

	pi.registerCommand("plan", {
		description: "Force the plan flow for a task: /plan <task description>",
		getArgumentCompletions: () => null,
		handler: async (args, ctx) => {
			const task = args.trim();
			if (!task) {
				ctx.ui.notify("Usage: /plan <task description>", "warning");
				return;
			}
			pi.sendUserMessage(
				`The user invoked /plan to force a plan for:\n\n${task}\n\n` +
					`This is a guaranteed plan trigger: skip judging whether a plan is needed — it is. ` +
					`Align first (brief clarifying questions if genuinely needed), then call propose_plan ` +
					`with the full plan (steps, files touched, expected outcome). ` +
					`Do NOT implement before the user approves.`,
				{ expandPromptTemplates: false },
			);
		},
	});

	/* ---------------- /plans command ---------------- */

	pi.registerCommand("plans", {
		description:
			"Open the plan manager (TUI) or list saved plans; '/plans done' marks the latest approved plan as done; '/plans panel' toggles the side checklist panel",
		getArgumentCompletions: (prefix) => {
			const items = [
				{ value: "done", label: "done", description: "Mark the active plan done and clear the checklist" },
				{ value: "panel", label: "panel", description: "Toggle the checklist sidebar" },
			];
			return items.filter((i) => i.value.startsWith(prefix.trim()));
		},
		handler: async (args, ctx) => {
			const sub = args.trim();

			if (sub === "done") {
				let file = state.approved ? state.file : undefined;
				if (!file) {
					const approved = (await listPlanFiles()).find((p) => p.status === "approved");
					if (approved) file = path.join(PLANS_DIR, approved.name);
				}
				if (!file) {
					ctx.ui.notify("No approved plan to close.", "warning");
					return;
				}
				try {
					const text = await fs.readFile(file, "utf8");
					await fs.writeFile(file, text.replace(/^status:\s*approved$/m, "status: done"), "utf8");
				} catch (err) {
					ctx.ui.notify(`Failed to update ${path.basename(file)}: ${String(err)}`, "error");
					return;
				}
				closePanel(); // dismiss an open side panel before the state goes away
				panelDismissed = false; // no active plan — the flag is moot
				state = { approved: false };
				persist();
				updateUi(ctx);
				ctx.ui.notify(`✓ Plan marked done: ${path.basename(file)}`, "info");
				return;
			}

			if (sub === "panel") {
				// Same path as the ctrl+shift+s shortcut and the mouse clicks.
				togglePanel(ctx);
				return;
			}

			const plans = await listPlanFiles();
			if (plans.length === 0) {
				ctx.ui.notify(`No plans yet in ${PLANS_DIR}`, "info");
				return;
			}
			if (ctx.mode === "tui") {
				// TUI: the interactive manager overlay (list + detail + d/a/x actions).
				openManager(ctx, plans);
				return;
			}
			// Non-TUI (print/RPC): plain notify listing, unchanged.
			const badge = (s: string): string =>
				s === "done" ? "✓" : s === "approved" ? "●" : s === "proposed" ? "○" : "?";
			const lines = plans.map((p) => `${badge(p.status)} ${p.title}  (${p.name})`);
			if (state.approved && state.title && (state.steps?.length ?? 0) > 0) {
				lines.push("", `Active plan: ${state.title}`);
				for (const s of state.steps!) {
					lines.push(`  ${s.done ? "☑" : "☐"} ${s.n}. ${s.text}`);
				}
			}
			ctx.ui.notify(`Plans (✓ done · ● approved · ○ proposed):\n${lines.join("\n")}`, "info");
		},
	});

	/* ---------------- ctrl+shift+s shortcut ---------------- */

	pi.registerShortcut("ctrl+shift+s", {
		description: "Toggle the plan checklist sidebar",
		handler: (ctx) => {
			togglePanel(ctx);
		},
	});

	/* ---------------- session lifecycle ---------------- */

	pi.on("session_start", async (_event, ctx) => {
		restoreState(ctx);
		maybeAutoOpenPanel(ctx);
		updateUi(ctx);
	});

	pi.on("session_tree", async (_event, ctx) => {
		restoreState(ctx);
		maybeAutoOpenPanel(ctx);
		updateUi(ctx);
	});
}
