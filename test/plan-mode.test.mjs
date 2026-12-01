/**
 * Test suite for the plan-mode extension.
 *
 * Runs against a throwaway PI_CODING_AGENT_DIR — never touches real plans.
 * Loads the extension with a mocked ExtensionAPI and exercises every flow:
 * registration, approve/adjust/cancel, the enforcement gate, [DONE:n]
 * ticking, /plans done, and the /plan force command.
 *
 * Run: npm test
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";

const tmp = mkdtempSync(path.join(os.tmpdir(), "pi-plan-mode-test-"));
process.env.PI_CODING_AGENT_DIR = tmp;

test.after(() => rmSync(tmp, { recursive: true, force: true }));

/* ---------------- mock pi runtime ---------------- */

const theme = { fg: (_c, s) => s, bold: (s) => s, strikethrough: (s) => `~${s}~` };
// Mock keybindings manager: `matches(data, id)` mirrors the real KeybindingsManager
// API; returning `data === id` lets tests drive named keys (e.g. "tui.select.down")
// straight through the keybindings path. Plain literal keys (j/k, Enter, Esc, …)
// are handled by the components themselves, so both input paths stay testable.
const keybindings = { matches: (data, id) => data === id };
// Fake TUI handed to ui.custom factories; counts repaint requests so tests can
// assert the panel's refresh hook actually asks pi to re-render.
const tui = { renders: 0, requestRender() { this.renders++; } };
const state = {
	tools: {},
	cmds: {},
	shortcuts: [],
	handlers: {},
	entries: [],
	sent: [],
	notifs: [],
	widget: null,
	status: null,
	selectArgs: null,
	customs: [],
	select: async () => "Approve",
	editor: async () => "",
};

const pi = {
	registerTool: (t) => (state.tools[t.name] = t),
	registerCommand: (n, o) => (state.cmds[n] = o),
	registerShortcut: (shortcut, options) => state.shortcuts.push({ shortcut, options }),
	on: (ev, h) => ((state.handlers[ev] ||= []).push(h), () => {}),
	appendEntry: (customType, data) => state.entries.push({ type: "custom", customType, data }),
	sendUserMessage: (content, opts) => state.sent.push({ content, opts }),
	getAllTools: () => [
		{ name: "read", annotations: { readOnlyHint: true } },
		{ name: "edit", annotations: { readOnlyHint: false } },
		{ name: "bash", annotations: {} },
	],
};

const mkCtx = (mode) => ({
	hasUI: true,
	mode,
	ui: {
		theme,
		setStatus: (_k, t) => (state.status = t),
		setWidget: (_k, c) => (state.widget = c),
		notify: (m, t) => state.notifs.push(`${t ?? "info"}: ${m}`),
		select: (title, options, opts) => {
			state.selectArgs = { title, options, opts };
			return state.select();
		},
		editor: () => state.editor(),
		custom: (factory, options) => {
			const record = { factory, options, component: null, closed: false };
			state.customs.push(record);
			// The extension's stored `done` resolves this promise (mirrors pi: factory runs sync).
			return new Promise((resolve) => {
				record.component = factory(tui, theme, keybindings, (value) => {
					record.closed = true;
					resolve(value);
				});
			});
		},
	},
	sessionManager: { getEntries: () => state.entries },
});

const importExt = async () => {
	const mod = await import("../extensions/plan-mode.ts");
	mod.default(pi);
};

/* ---------------- tests (sequential: shared module state) ---------------- */

test("registers tool, commands, events, and workflow guidelines", async () => {
	await importExt();
	assert.ok(state.tools.propose_plan, "propose_plan registered");
	assert.deepEqual(state.tools.propose_plan.exposure, "model-only");
	assert.equal(state.tools.propose_plan.promptGuidelines.length, 4);
	assert.ok(state.tools.propose_plan.promptGuidelines.some((g) => g.includes("Exempt")));
	assert.deepEqual(Object.keys(state.cmds).sort(), ["plan", "plans"]);
	for (const ev of ["tool_call", "turn_end", "session_start", "session_tree"]) {
		assert.ok(state.handlers[ev]?.length, `${ev} handler`);
	}
});

test("approve writes plan file with steps and shows the checklist", async () => {
	state.select = async () => "Approve";
	const r = await state.tools.propose_plan.execute(
		"t1",
		{ title: "Smoke Approve", body: "1. alpha\n2. beta\n3. gamma" },
		undefined,
		undefined,
		mkCtx(),
	);
	assert.equal(r.details.decision, "approved");
	assert.ok(existsSync(r.details.file), "plan file exists");
	assert.match(readFileSync(r.details.file, "utf8"), /^status:\s*approved$/m);
	assert.equal(state.entries.at(-1).data.steps.length, 3);
	assert.ok(state.widget[1].includes("☐ alpha"));
});

test("gate blocks mutating tools while the dialog is open, passes read-only", async () => {
	let release;
	state.select = () => new Promise((res) => (release = () => res("Cancel")));
	const pending = state.tools.propose_plan.execute(
		"t2",
		{ title: "Smoke Gate", body: "1. x" },
		undefined,
		undefined,
		mkCtx(),
	);
	await new Promise((r) => setTimeout(r, 10));
	const gate = state.handlers.tool_call[0];
	assert.equal((await gate({ toolName: "edit" }))?.block, true, "edit blocked");
	assert.equal((await gate({ toolName: "bash" }))?.block, true, "bash blocked");
	assert.equal(await gate({ toolName: "read" }), undefined, "read allowed");
	release();
	await pending;
	assert.equal(await gate({ toolName: "edit" }), undefined, "gate silent when idle");
});

test("[DONE:n] ticks steps; all-done flips widget and notifies", async () => {
	// the gate test cancelled its plan — approve a fresh one for this test
	state.select = async () => "Approve";
	await state.tools.propose_plan.execute(
		"t0",
		{ title: "Smoke Ticks", body: "1. alpha\n2. beta\n3. gamma" },
		undefined,
		undefined,
		mkCtx(),
	);
	const turnEnd = state.handlers.turn_end[0];
	const ctx = mkCtx();
	await turnEnd({ message: { role: "assistant", content: [{ type: "text", text: "[DONE:1] and [DONE:3]" }] } }, ctx);
	assert.ok(state.widget[1].includes("☑"), "step 1 ticked");
	assert.ok(state.widget[2].includes("☐ beta"), "step 2 open");
	await turnEnd({ message: { role: "assistant", content: [{ type: "text", text: "[DONE:2] [DONE:99]" }] } }, ctx);
	assert.ok(state.widget[0].includes("plan complete"), "complete header");
	assert.ok(state.notifs.some((n) => n.includes("Plan complete")), "completion notify");
});

test("/plans done flips file status and clears the widget", async () => {
	await state.cmds.plans.handler("done", mkCtx());
	assert.equal(state.widget, undefined);
	assert.equal(state.status, undefined);
	const files = state.entries.at(-1).data;
	assert.equal(files.approved, false);
});

test("adjust returns feedback without writing a file", async () => {
	state.select = async () => "Adjust";
	state.editor = async () => "make step 2 optional";
	const before = state.sent.length;
	const r = await state.tools.propose_plan.execute(
		"t3",
		{ title: "Smoke Adjust", body: "1. x" },
		undefined,
		undefined,
		mkCtx(),
	);
	assert.equal(r.details.decision, "adjust");
	assert.equal(r.details.feedback, "make step 2 optional");
	assert.match(r.content[0].text, /Do NOT implement/);
	state.editor = async () => "";
});

test("cancel returns cancelled decision", async () => {
	state.select = async () => "Cancel";
	const r = await state.tools.propose_plan.execute(
		"t4",
		{ title: "Smoke Cancel", body: "1. y" },
		undefined,
		undefined,
		mkCtx(),
	);
	assert.equal(r.details.decision, "cancelled");
	assert.match(r.content[0].text, /Do not implement/);
});

test("prose plan (no numbered steps) falls back to title-only widget", async () => {
	state.select = async () => "Approve";
	const r = await state.tools.propose_plan.execute(
		"t5",
		{ title: "Smoke Prose", body: "just do the thing somehow" },
		undefined,
		undefined,
		mkCtx(),
	);
	assert.equal(state.widget.length, 2);
	assert.ok(state.widget[1].includes("/plans done"));
	// close it so later runs stay clean
	await state.cmds.plans.handler("done", mkCtx());
});

test("/plan: no args → usage; with task → forced instruction", async () => {
	state.notifs.length = 0;
	await state.cmds.plan.handler("", mkCtx());
	assert.ok(state.notifs[0].includes("Usage: /plan"));

	await state.cmds.plan.handler("fix the login bug", mkCtx());
	assert.equal(state.sent.length, 1);
	assert.equal(state.sent[0].opts.expandPromptTemplates, false);
	assert.match(state.sent[0].content, /guaranteed plan trigger/);
	assert.ok(state.sent[0].content.includes("fix the login bug"));
});

test("approval dialog shows a bounded plan preview and blocks as permission", async () => {
	state.select = async () => "Approve";
	const body = ["Intro alpha line", "Intro beta line", "Intro gamma line", "1. step one", "2. step two"].join("\n");
	await state.tools.propose_plan.execute(
		"t6",
		{ title: "Select Preview", body },
		undefined,
		undefined,
		mkCtx(),
	);
	const { title, options, opts } = state.selectArgs;
	assert.ok(title.startsWith("Plan: Select Preview\n\n"), "dialog title starts with Plan: <title>");
	assert.ok(title.includes("Intro alpha line"), "title carries a body preview");
	assert.ok(
		title.includes("… (+2 more lines — full plan in the transcript)"),
		"points at the full plan in the transcript",
	);
	assert.ok(!title.includes("1. step one"), "body beyond the preview is omitted");
	assert.ok(!title.includes(body), "the whole body is not shown in the dialog");
	assert.deepEqual(options, ["Approve", "Adjust", "Cancel"]);
	assert.equal(opts.blockedKind, "permission", "dialog blocks as a permission wait");
	await state.cmds.plans.handler("done", mkCtx());
});

test("approval dialog preview caps a >72-char first line", async () => {
	state.select = async () => "Approve";
	const firstLine = "L".repeat(90);
	const body = [firstLine, "second line", "third line", "4. step four"].join("\n");
	await state.tools.propose_plan.execute("t10", { title: "Preview Cap", body }, undefined, undefined, mkCtx());
	const { title } = state.selectArgs;
	assert.ok(title.includes(`${"L".repeat(71)}…`), "shows the 72-col slice plus the ellipsis");
	assert.ok(!title.includes(firstLine), "the full 90-char line is not shown");
	await state.cmds.plans.handler("done", mkCtx());
});

test("renderCall shows the title and the full plan body", () => {
	const body = "1. alpha step\n2. beta step\n3. gamma step";
	const component = state.tools.propose_plan.renderCall({ title: "Render Me", body }, theme);
	const rendered = component.render(200)
		.map((line) => line.trimEnd())
		.join("\n");
	assert.ok(rendered.includes("propose plan Render Me"), "header keeps the tool title");
	assert.ok(rendered.includes(body), "full plan body is rendered");
});

test("long plan renders a compact width-safe string-array widget", async () => {
	state.select = async () => "Approve";
	const title = "A deliberately long plan title that exceeds sixty characters for sure";
	assert.ok(title.length > 60, "title long enough to break an uncapped header");
	const filler = "x".repeat(200);
	const body = Array.from({ length: 10 }, (_, i) => `${i + 1}. step ${i + 1} ${filler}`).join("\n");
	await state.tools.propose_plan.execute("t7", { title, body }, undefined, undefined, mkCtx());
	assert.ok(Array.isArray(state.widget), "string-array widget without a mode");
	assert.ok(state.widget.length <= 5, `at most 5 lines, got ${state.widget.length}`);
	for (const line of state.widget) {
		assert.ok(!line.includes("\u001b"), `array lines stay plain: ${JSON.stringify(line)}`);
		assert.ok(line.length <= 66, `line fits in 66 chars, got ${line.length}: ${JSON.stringify(line)}`);
	}
	assert.ok(state.widget[0].includes("(0/10)"), `capped header keeps the progress suffix: ${JSON.stringify(state.widget[0])}`);
	assert.ok(state.widget.some((l) => l.includes("☐ step 1")), "window shows the current step");
	assert.ok(state.widget.some((l) => l.includes("… +7 more — /plans")), "+N more pointer");
	await state.cmds.plans.handler("done", mkCtx());
});

test("tui mode uses a functional widget truncated to the render width", async () => {
	state.select = async () => "Approve";
	const filler = "y".repeat(200);
	const body = Array.from({ length: 10 }, (_, i) => `${i + 1}. step ${i + 1} ${filler}`).join("\n");
	await state.tools.propose_plan.execute("t8", { title: "TUI Widget", body }, undefined, undefined, mkCtx("tui"));
	// approval auto-opens the side panel (widget suppressed) — toggle it off first
	await state.cmds.plans.handler("panel", mkCtx("tui"));
	assert.equal(typeof state.widget, "function", "functional widget in tui mode");
	const component = state.widget(null, theme);
	assert.equal(typeof component.invalidate, "function", "component invalidates");
	const lines = component.render(40);
	assert.ok(lines.length <= 5, `at most 5 lines, got ${lines.length}`);
	for (const line of lines) {
		// truncateToWidth may append reset codes when it cuts; measure visible columns.
		assert.ok(visibleWidth(line) <= 40, `line fits in 40 cols, got ${visibleWidth(line)}: ${JSON.stringify(line)}`);
	}
	const rerendered = component.render(40);
	assert.notEqual(rerendered, lines, "render returns a fresh array");
	assert.deepEqual(rerendered, lines, "same content when nothing changed");
	component.invalidate();
	assert.ok(component.render(40).length > 0, "renders after invalidate");
	await state.cmds.plans.handler("done", mkCtx());
});

test("checklist window follows the first open step", async () => {
	state.select = async () => "Approve";
	const body = ["1. one", "2. two", "3. three", "4. four", "5. five", "6. six"].join("\n");
	await state.tools.propose_plan.execute("t9", { title: "Window", body }, undefined, undefined, mkCtx());
	const turnEnd = state.handlers.turn_end[0];
	await turnEnd(
		{ message: { role: "assistant", content: [{ type: "text", text: "[DONE:1] [DONE:2] [DONE:3]" }] } },
		mkCtx(),
	);
	assert.ok(state.widget.some((l) => l.includes("✓ approved: Window (3/6)")), "progress in the header");
	assert.ok(state.widget.some((l) => l.includes("four")), "window shows the first open step (4)");
	assert.ok(state.widget.some((l) => l.includes("… +3 more — /plans")), "+3 more pointer");
	await state.cmds.plans.handler("done", mkCtx());
});

test("complete state pins the widget to header, last 3 steps, and the done hint", async () => {
	state.select = async () => "Approve";
	const body = ["1. one", "2. two", "3. three", "4. four", "5. five", "6. six"].join("\n");
	await state.tools.propose_plan.execute("t11", { title: "Complete Pin", body }, undefined, undefined, mkCtx());
	const turnEnd = state.handlers.turn_end[0];
	await turnEnd(
		{
			message: {
				role: "assistant",
				content: [{ type: "text", text: "[DONE:1] [DONE:2] [DONE:3] [DONE:4] [DONE:5] [DONE:6]" }],
			},
		},
		mkCtx(),
	);
	assert.equal(state.widget.length, 5, `exactly 5 lines, got ${state.widget.length}`);
	assert.ok(state.widget[0].includes("✓ plan complete: Complete Pin"), "complete header");
	// the window sits at the END of the list: the last 3 steps, done-styled
	for (const [i, expected] of ["four", "five", "six"].entries()) {
		const line = state.widget[i + 1];
		assert.ok(line.includes("☑"), `line ${i + 1} is a done step: ${JSON.stringify(line)}`);
		assert.ok(line.includes(expected), `line ${i + 1} shows step ${expected}: ${JSON.stringify(line)}`);
	}
	assert.deepEqual(
		state.widget.slice(1, 4),
		["☑ ~four~", "☑ ~five~", "☑ ~six~"],
		"exactly the last 3 steps (done-styled); steps 1-3 are outside the window",
	);
	assert.ok(state.widget[4].includes("run /plans done"), "done hint is the last line");
	assert.ok(!state.widget.some((l) => l.includes("more — /plans")), "no +N more line in the complete state");
	await state.cmds.plans.handler("done", mkCtx());
});

/* ---------------- side panel ---------------- */

test("panel factory renders title, progress, and every step on its own line", async () => {
	state.select = async () => "Approve";
	await state.tools.propose_plan.execute(
		"p1",
		{
			title: "Panel Plan",
			// step 5 is deliberately huge so the width assertion below actually exercises
			// per-line truncation (dropping truncateToWidth from the panel render fails here)
			body: `1. alpha\n2. beta\n3. gamma\n4. delta\n5. echo ${"long step text ".repeat(9)}end\n6. foxtrot`,
		},
		undefined,
		undefined,
		mkCtx("tui"),
	);
	// approval auto-opened the panel — no /plans panel call needed
	const record = state.customs.at(-1);
	assert.ok(record, "ui.custom was called");
	assert.equal(record.closed, false, "approval auto-opened the side panel");
	// pi re-evaluates visible() every render cycle; simulate the layout call first.
	assert.equal(record.options.overlayOptions.visible(120, 40), true, "visible at 120x40");
	const lines = record.component.render(48);
	assert.equal(lines.length, 37, "full-height column: 40 rows minus 3 reserved = 37 lines");
	for (const line of lines) {
		assert.ok(line.startsWith("│ "), `muted left-edge border on every line: ${JSON.stringify(line)}`);
		assert.ok(visibleWidth(line) <= 48, `line fits in 48 cols: ${JSON.stringify(line)}`);
	}
	assert.ok(lines.some((l) => l.includes("✓ approved: Panel Plan (0/6)")), "header carries title and progress");
	for (const step of ["alpha", "beta", "gamma", "delta", "echo", "foxtrot"]) {
		const hits = lines.filter((l) => l.includes(step));
		assert.equal(hits.length, 1, `step "${step}" appears on exactly one line`);
		assert.ok(hits[0].includes("☐"), `step "${step}" is open: ${JSON.stringify(hits[0])}`);
	}
	const hintIndex = lines.findIndex((l) => l.includes("click / ctrl+shift+s · /plans panel"));
	assert.equal(hintIndex, 7, "hint directly after the 6 steps");
	for (let i = hintIndex + 1; i < lines.length; i++) {
		assert.ok(lines[i].startsWith("│ ") && lines[i].trim() === "│", `padding row at bottom: line ${i}`);
	}
});

test("panel refreshes live when [DONE:n] ticks the checklist", async () => {
	const record = state.customs.at(-1);
	const turnEnd = state.handlers.turn_end[0];
	const rendersBefore = tui.renders;
	await turnEnd(
		{ message: { role: "assistant", content: [{ type: "text", text: "[DONE:1]" }] } },
		mkCtx("tui"),
	);
	assert.ok(tui.renders > rendersBefore, "refresh asked pi to repaint the panel");
	// updateUi took the panel branch: the widget would otherwise be the tui functional widget
	assert.equal(state.widget, undefined, "widget stays suppressed while the panel is open");
	const lines = record.component.render(48);
	assert.ok(lines.some((l) => l.includes("☑") && l.includes("alpha")), "step 1 ticked in the panel");
	assert.ok(lines.some((l) => l.includes("☐ beta")), "step 2 still open");
});

test("/plans panel toggles between the side panel and the widget", async () => {
	const record = state.customs.at(-1);
	assert.equal(record.options.overlay, true, "renders as an overlay");
	const overlayOptions = record.options.overlayOptions;
	assert.equal(overlayOptions.nonCapturing, true, "never takes keyboard focus");
	assert.equal(overlayOptions.visible(99, 40), false, "auto-hidden below 100 columns");
	assert.equal(overlayOptions.visible(100, 24), true, "shown at 100x24");
	assert.equal(state.widget, undefined, "widget suppressed while the panel is open");
	// toggle off: the stored done closes the overlay, the widget comes back
	await state.cmds.plans.handler("panel", mkCtx("tui"));
	assert.equal(record.closed, true, "second /plans panel calls the stored done");
	assert.equal(typeof state.widget, "function", "compact widget restored in tui mode");
	// non-TUI mode refuses to open
	const customsBefore = state.customs.length;
	state.notifs.length = 0;
	await state.cmds.plans.handler("panel", mkCtx());
	assert.equal(state.customs.length, customsBefore, "no overlay in non-TUI mode");
	assert.ok(state.notifs.some((n) => n.includes("requires interactive mode")), "mode notified");
});

test("/plans done closes an open panel before clearing state", async () => {
	await state.cmds.plans.handler("panel", mkCtx("tui"));
	const record = state.customs.at(-1);
	assert.equal(record.closed, false, "panel open");
	await state.cmds.plans.handler("done", mkCtx("tui"));
	assert.equal(record.closed, true, "/plans done called the stored done");
	assert.equal(state.widget, undefined, "widget cleared");
	assert.equal(state.status, undefined, "status cleared");
	assert.equal(state.entries.at(-1).data.approved, false, "state cleared");
});

test("/plans panel without an active plan notifies and does not open", async () => {
	state.notifs.length = 0;
	const customsBefore = state.customs.length;
	await state.cmds.plans.handler("panel", mkCtx("tui"));
	assert.ok(state.notifs.some((n) => n.includes("No active plan.")), "notified");
	assert.equal(state.customs.length, customsBefore, "no overlay opened");
});

test("panel clips steps to the height-derived budget", async () => {
	state.select = async () => "Approve";
	const body = Array.from({ length: 12 }, (_, i) => `${i + 1}. step${i + 1}`).join("\n");
	await state.tools.propose_plan.execute(
		"p2",
		{ title: "Clip Plan", body },
		undefined,
		undefined,
		mkCtx("tui"),
	);
	// approval auto-opened the panel — no /plans panel call needed
	const record = state.customs.at(-1);
	assert.equal(record.closed, false, "panel open right after approve");
	// Small terminal: visible() keeps the h>=24 gate (returns false) but still
	// reports the latest dims, which is what the height-derived budget uses.
	assert.equal(record.options.overlayOptions.visible(120, 12), false, "h>=24 gate intact");
	const lines = record.component.render(120);
	// content height 12 - 3 = 9 → stepBudget 7 (header + hint) → 6 steps + clip line
	assert.equal(lines.length, 9, "content fills the 9-row column exactly");
	assert.ok(lines[0].includes("✓ approved: Clip Plan (0/12)"), "header");
	assert.ok(lines.at(-2).includes("… +6 more — /plans"), "clip line counts the hidden steps");
	assert.ok(lines.at(-1).includes("click / ctrl+shift+s"), "trailing hint after the clip line");
	for (let i = 1; i <= 6; i++) {
		assert.ok(lines.some((l) => l.includes(`step${i}`)), `step ${i} visible`);
	}
	assert.ok(!lines.some((l) => l.includes("step7")), "step 7 clipped");
	for (const line of lines) {
		assert.ok(line.startsWith("│ "), `border on every line: ${JSON.stringify(line)}`);
	}
	await state.cmds.plans.handler("done", mkCtx());
});

test("panel render falls back to 24 rows before the first visible() call", async () => {
	state.select = async () => "Approve";
	await state.tools.propose_plan.execute(
		"p3",
		{ title: "Fallback Plan", body: "1. only" },
		undefined,
		undefined,
		mkCtx("tui"),
	);
	// approval auto-opened the panel — no /plans panel call needed
	const record = state.customs.at(-1);
	assert.equal(record.closed, false, "panel open right after approve");
	const lines = record.component.render(48);
	assert.equal(lines.length, 21, "unknown dims → 24 rows − 3 reserved = 21 lines");
	assert.ok(lines[0].includes("✓ approved: Fallback Plan"), "header first");
	assert.ok(lines[1].includes("☐ only"), "step line second");
	assert.ok(lines[2].includes("click / ctrl+shift+s"), "hint third");
	for (let i = 3; i < lines.length; i++) {
		assert.ok(lines[i].startsWith("│ ") && lines[i].trim() === "│", `padding row: line ${i}`);
	}
	await state.cmds.plans.handler("done", mkCtx());
});

test("multi-line titles collapse to a single header line", async () => {
	state.select = async () => "Approve";
	await state.tools.propose_plan.execute(
		"p9",
		{ title: "Broken\nTitle", body: "1. x" },
		undefined,
		undefined,
		mkCtx(),
	);
	assert.equal(state.widget.length, 3, "header + 1 step + hint stays 3 lines");
	assert.ok(state.widget[0].includes("Broken Title"), `newline collapsed: ${JSON.stringify(state.widget[0])}`);
	await state.cmds.plans.handler("done", mkCtx());
});

test("[DONE:n] ticks from thinking blocks and string content; toolCall echoes ignored", async () => {
	state.select = async () => "Approve";
	await state.tools.propose_plan.execute(
		"t6",
		{ title: "Smoke Thinking Ticks", body: "1. alpha\n2. beta\n3. gamma" },
		undefined,
		undefined,
		mkCtx(),
	);
	const turnEnd = state.handlers.turn_end[0];
	const ctx = mkCtx();
	// reasoning models routinely emit [DONE:n] in thinking blocks, not visible text
	await turnEnd(
		{
			message: {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "finishing step one [DONE:1]" },
					{ type: "text", text: "done with 1" },
				],
			},
		},
		ctx,
	);
	assert.ok(state.widget[1].includes("☑"), "thinking-block tag ticks the step");
	assert.ok(state.widget[2].includes("☐ beta"), "step 2 still open");
	// [DONE:n] echoed inside toolCall arguments must NOT tick
	await turnEnd(
		{
			message: {
				role: "assistant",
				content: [{ type: "toolCall", toolCall: { name: "x", arguments: "emit [DONE:2] like this" } }],
			},
		},
		ctx,
	);
	assert.ok(state.widget[2].includes("☐ beta"), "toolCall-argument echo does not tick");
	// plain-string content ticks too
	await turnEnd({ message: { role: "assistant", content: "[DONE:2] [DONE:3]" } }, ctx);
	assert.ok(state.widget[0].includes("plan complete"), "string-content tags complete the plan");
	await state.cmds.plans.handler("done", mkCtx());
});

test("/plans suggests its subcommands as argument hints", async () => {
	const completions = state.cmds.plans.getArgumentCompletions;
	assert.ok(completions, "getArgumentCompletions registered");
	const all = await completions("");
	assert.deepEqual(
		all.map((i) => i.value),
		["done", "panel"],
	);
	assert.deepEqual(
		(await completions("p")).map((i) => i.value),
		["panel"],
	);
	assert.deepEqual(await completions("x"), []);
});

/* ---------------- auto-open ---------------- */

test("approval auto-opens the panel in TUI only; dismissal then navigation", async () => {
	state.select = async () => "Approve";
	const before = state.customs.length;
	await state.tools.propose_plan.execute(
		"ao1",
		{ title: "Auto Open", body: "1. alpha\n2. beta" },
		undefined,
		undefined,
		mkCtx("tui"),
	);
	assert.equal(state.customs.length, before + 1, "customs grew without any /plans panel call");
	assert.equal(state.customs.at(-1).closed, false, "panel open right after approve");
	assert.equal(state.widget, undefined, "widget suppressed while the auto-opened panel shows");
	// dismiss it: /plans panel toggles the panel closed and sets the dismissal flag
	await state.cmds.plans.handler("panel", mkCtx("tui"));
	assert.equal(state.customs.at(-1).closed, true, "dismissed via /plans panel");
	assert.equal(typeof state.widget, "function", "widget restored after dismissal");

	// non-TUI approval does not auto-open
	const before2 = state.customs.length;
	await state.tools.propose_plan.execute(
		"ao2",
		{ title: "No Auto", body: "1. alpha" },
		undefined,
		undefined,
		mkCtx(),
	);
	assert.equal(state.customs.length, before2, "no auto-open outside TUI");

	// session_tree with a restored approved state must NOT nag back a dismissed panel
	state.entries.push({
		type: "custom",
		customType: "plan-mode",
		data: { approved: true, title: "Restored Plan", steps: [{ n: 1, text: "alpha", done: false }] },
	});
	const before3 = state.customs.length;
	await state.handlers.session_tree[0]({}, mkCtx("tui"));
	assert.equal(state.customs.length, before3, "dismissed panel is not re-opened on session_tree");
	assert.ok(state.widget, "restored plan still shows the widget");
});

test("next plan approval reopens after a dismissal; session_start auto-opens restored plans", async () => {
	// dismissal flag is still set from the previous test — a NEW approval clears it
	state.select = async () => "Approve";
	await state.tools.propose_plan.execute(
		"ao3",
		{ title: "Reopen Plan", body: "1. one\n2. two" },
		undefined,
		undefined,
		mkCtx("tui"),
	);
	assert.equal(state.customs.at(-1).closed, false, "next plan approval reopens the panel");
	// /plans done clears state, closes the panel, and clears the dismissal flag
	await state.cmds.plans.handler("done", mkCtx("tui"));
	assert.equal(state.customs.at(-1).closed, true, "panel closed by /plans done");

	// session_start with a restored approved plan state (seeded entry) auto-opens
	state.entries.push({
		type: "custom",
		customType: "plan-mode",
		data: { approved: true, title: "Resumed Plan", steps: [{ n: 1, text: "step one", done: false }] },
	});
	const before = state.customs.length;
	await state.handlers.session_start[0]({}, mkCtx("tui"));
	assert.equal(state.customs.length, before + 1, "session_start auto-opened the restored plan's panel");
	assert.equal(state.customs.at(-1).closed, false, "panel open after resume");
	assert.equal(state.widget, undefined, "widget suppressed after the resume auto-open");
});

/* ---------------- shortcut + mouse toggles ---------------- */

const mouseEvent = (type, extra = {}) => ({
	type,
	button: "left",
	x: 0,
	y: 0,
	screenX: 0,
	screenY: 0,
	width: 48,
	height: 37,
	shift: false,
	alt: false,
	ctrl: false,
	...extra,
});

const shortcutHandler = () => state.shortcuts.find((s) => s.shortcut === "ctrl+shift+s").options.handler;

test("ctrl+shift+s is registered and toggles the panel like /plans panel", async () => {
	const sc = state.shortcuts.find((s) => s.shortcut === "ctrl+shift+s");
	assert.ok(sc, "shortcut registered");
	assert.equal(sc.options.description, "Toggle the plan checklist sidebar");
	// the panel is open from the session_start auto-open in the previous test
	const open = state.customs.at(-1);
	assert.equal(open.closed, false, "panel open before the first toggle");
	await shortcutHandler()(mkCtx("tui"));
	assert.equal(open.closed, true, "shortcut closed the open panel");
	assert.equal(typeof state.widget, "function", "widget restored after the shortcut toggle");
	// second invocation reopens it (open path identical to /plans panel)
	const before = state.customs.length;
	await shortcutHandler()(mkCtx("tui"));
	assert.equal(state.customs.length, before + 1, "shortcut opened the closed panel");
	assert.equal(state.customs.at(-1).closed, false, "panel open again");
	assert.equal(state.widget, undefined, "widget suppressed while the panel is open");
	// third invocation closes it again
	await shortcutHandler()(mkCtx("tui"));
	assert.equal(state.customs.at(-1).closed, true, "shortcut toggled the panel closed again");
	assert.equal(typeof state.widget, "function", "widget restored after the second close");
});

test("ctrl+shift+s in non-TUI does not open a sidebar", async () => {
	const before = state.customs.length;
	state.notifs.length = 0;
	await shortcutHandler()(mkCtx());
	assert.equal(state.customs.length, before, "no overlay opened in non-TUI mode");
	assert.ok(state.notifs.some((n) => n.includes("requires interactive mode")), "mode notified");
});

test("clicking the compact widget opens the side panel", async () => {
	const widgetComponent = state.widget(null, theme);
	assert.equal(typeof widgetComponent.handleMouse, "function", "widget exposes handleMouse");
	const before = state.customs.length;
	const result = widgetComponent.handleMouse(mouseEvent("click"));
	assert.deepEqual(result, { handled: true }, "click is consumed");
	assert.equal(state.customs.length, before + 1, "click opened the sidebar");
	assert.equal(state.widget, undefined, "widget suppressed after the click");
});

test("clicking the sidebar collapses it", async () => {
	const record = state.customs.at(-1);
	assert.equal(record.closed, false, "sidebar open");
	assert.equal(typeof record.component.handleMouse, "function", "panel exposes handleMouse");
	const result = record.component.handleMouse(mouseEvent("click", { x: 10, y: 5 }));
	assert.deepEqual(result, { handled: true }, "click is consumed");
	assert.equal(record.closed, true, "click collapsed the panel");
	assert.equal(typeof state.widget, "function", "widget restored");
});

test("non-click mouse events pass through unconsumed", async () => {
	// sidebar: open it again, then wheel/move are ignored
	const before = state.customs.length;
	await shortcutHandler()(mkCtx("tui"));
	const record = state.customs.at(-1);
	assert.equal(record.closed, false, "panel open");
	assert.equal(record.component.handleMouse(mouseEvent("wheel", { wheelDelta: -1 })), undefined, "wheel ignored");
	assert.equal(record.component.handleMouse(mouseEvent("move")), undefined, "move ignored");
	assert.equal(record.closed, false, "non-click events did not close the panel");
	// widget: collapse the panel first, then the restored widget ignores non-clicks
	await shortcutHandler()(mkCtx("tui"));
	const widgetComponent = state.widget(null, theme);
	assert.equal(widgetComponent.handleMouse(mouseEvent("wheel", { wheelDelta: 2 })), undefined, "widget wheel ignored");
	assert.equal(widgetComponent.handleMouse(mouseEvent("press")), undefined, "widget press ignored");
});

/* ---------------- plan manager (/plans overlay) ---------------- */

const plansDir = path.join(tmp, "plans");
const seedPlan = (name, status, title, body = "") => {
	writeFileSync(
		path.join(plansDir, name),
		`---\nstatus: ${status}\ndate: ${name.slice(0, 10)}\ntitle: ${title}\n---\n\n${body}`,
	);
};

const openManager = async () => {
	const before = state.customs.length;
	await state.cmds.plans.handler("", mkCtx("tui"));
	const record = state.customs.at(-1);
	assert.equal(state.customs.length, before + 1, "manager opened via bare /plans");
	assert.equal(record.closed, false, "manager stays open");
	return record;
};

// Sends a key and returns the component's inflight promise (actions chain onto it,
// so awaiting it deterministically quiesces pending file operations).
const mgrKey = (record, data) => {
	record.component.handleInput(data);
	return record.component.inflight;
};

// A side panel left open by an earlier test would swallow `a`'s openPanel call.
const closeAnyPanel = async () => {
	const last = state.customs.at(-1);
	if (last && last.closed === false && last.options.overlayOptions?.nonCapturing === true) {
		await state.cmds.plans.handler("panel", mkCtx("tui"));
		assert.equal(last.closed, true, "leftover side panel closed");
	}
};

test("plan manager list: badges, newest-first order, active marker, width fit", async () => {
	await closeAnyPanel();
	seedPlan("2025-02-01-zeta.md", "done", "Zeta Done Plan");
	seedPlan("2025-02-02-alpha.md", "approved", "Alpha Approved Plan");
	seedPlan("2025-03-01-mid.md", "proposed", "Mid Proposed Plan");
	// make 2025-03-01-mid.md the active plan without opening the panel
	state.entries.push({
		type: "custom",
		customType: "plan-mode",
		data: {
			approved: true,
			title: "Mid Proposed Plan",
			file: path.join(plansDir, "2025-03-01-mid.md"),
			steps: [{ n: 1, text: "one", done: false }],
		},
	});
	await state.handlers.session_tree[0]({}, mkCtx()); // non-TUI: no panel auto-open
	const record = await openManager();
	assert.equal(record.options.overlay, true, "overlay");
	assert.equal(record.options.overlayOptions.nonCapturing, undefined, "focused, not nonCapturing");
	assert.equal(record.options.overlayOptions.anchor, "center", "centered overlay");
	assert.deepEqual(record.options.blocked, { kind: "question", message: "Manage plans" });
	const lines = record.component.render(100);
	assert.ok(lines[0].includes("d done · a activate · x delete · Enter view · Esc close"), "header actions");
	const idx = (needle) => lines.findIndex((l) => l.includes(needle));
	const rowOf = (needle) => lines[idx(needle)];
	const zeta = idx("Zeta Done Plan");
	const alpha = idx("Alpha Approved Plan");
	const mid = idx("Mid Proposed Plan");
	assert.ok(zeta > alpha && alpha > mid, "newest name first: mid < alpha < zeta");
	assert.ok(rowOf("Zeta Done Plan").includes("✓"), "done badge");
	assert.ok(rowOf("Alpha Approved Plan").includes("●"), "approved badge");
	assert.ok(rowOf("Mid Proposed Plan").includes("○"), "proposed badge");
	assert.ok(rowOf("Mid Proposed Plan").includes(" ← active"), "active marker");
	assert.ok(rowOf("Alpha Approved Plan").includes("2025-02-02"), "date from filename");
	for (const line of lines) assert.ok(visibleWidth(line) <= 100, `fits 100: ${JSON.stringify(line)}`);
	const narrow = record.component.render(28);
	for (const line of narrow) assert.ok(visibleWidth(line) <= 28, `fits 28: ${JSON.stringify(line)}`);
	assert.ok(narrow.some((l) => l.includes(" ← active")), "active marker survives truncation");
	record.component.handleInput("q");
	assert.equal(record.closed, true, "list closes via done");
});

test("plan manager navigation: keybinding ids down/up and literal j/k, clamped", async () => {
	seedPlan("9995-12-31-manager-nav.md", "approved", "Nav Newest");
	const record = await openManager();
	const sel = () => record.component.render(100).findIndex((l) => l.includes("▸ "));
	const first = sel();
	assert.ok(first > 0, "newest row selected below the header");
	record.component.handleInput("tui.select.down");
	assert.equal(sel(), first + 1, "down via keybindings id");
	record.component.handleInput("j");
	assert.equal(sel(), first + 2, "down via literal j");
	record.component.handleInput("k");
	assert.equal(sel(), first + 1, "up via literal k");
	record.component.handleInput("tui.select.up");
	assert.equal(sel(), first, "up via keybindings id");
	record.component.handleInput("k");
	assert.equal(sel(), first, "clamped at the first row");
	for (let i = 0; i < 100; i++) record.component.handleInput("tui.select.down");
	assert.equal(sel(), record.component.render(100).length - 2, "clamped at the last row");
	record.component.handleInput("q");
});

test("plan manager detail: Enter shows the body with a +N clip marker, Esc returns", async () => {
	const body = Array.from({ length: 30 }, (_, i) => `detail line ${i + 1}`).join("\n");
	seedPlan("9996-12-31-manager-detail.md", "approved", "Detail Plan", body);
	const record = await openManager();
	record.component.handleInput("tui.select.confirm"); // Enter via keybindings id
	await mgrKey(record, "tui.select.confirm");
	let lines = record.component.render(80);
	assert.ok(lines.some((l) => l.includes("Detail Plan")), "detail header shows the title");
	assert.ok(lines.some((l) => l.includes("detail line 1")), "body starts at the top");
	assert.ok(lines.some((l) => l.includes("detail line 13")), "13 body lines in the fallback budget");
	assert.ok(!lines.some((l) => l.includes("detail line 14")), "clipped after the budget");
	assert.ok(lines.some((l) => l.includes("… +17 more")), "clip marker counts the hidden lines");
	// `d` in detail view rewrites status and keeps the cached detail badge in sync
	await mgrKey(record, "d");
	assert.match(readFileSync(path.join(plansDir, "9996-12-31-manager-detail.md"), "utf8"), /^status:\s*done$/m);
	assert.ok(record.component.render(80).some((l) => l.includes("✓ Detail Plan")), "detail badge updates live after d");
	await mgrKey(record, "d");
	assert.ok(record.component.render(80).some((l) => l.includes("● Detail Plan")), "badge flips back on reopen");
	for (const line of lines) assert.ok(visibleWidth(line) <= 80, `fits 80: ${JSON.stringify(line)}`);
	record.component.handleInput("\x1b"); // literal Esc back to the list
	assert.ok(record.component.render(80)[0].includes("Plans —"), "back to the list header");
	record.component.handleInput("\n"); // literal Enter into detail again
	await mgrKey(record, "\n");
	assert.ok(record.component.render(80).some((l) => l.includes("detail line 1")), "detail again");
	record.component.handleInput("tui.select.cancel"); // Esc id back to the list
	assert.ok(record.component.render(80)[0].includes("Plans —"), "Esc id returns to the list");
	record.component.handleInput("q");
});

test("plan manager d toggles frontmatter status both directions", async () => {
	const name = "9997-12-31-manager-toggle.md";
	seedPlan(name, "approved", "Toggle Plan");
	const file = path.join(plansDir, name);
	const record = await openManager();
	await mgrKey(record, "d"); // row 0 = newest = Toggle Plan
	assert.match(readFileSync(file, "utf8"), /^status:\s*done$/m, "approved → done");
	assert.doesNotMatch(readFileSync(file, "utf8"), /^status:\s*approved$/m);
	await mgrKey(record, "d");
	assert.match(readFileSync(file, "utf8"), /^status:\s*approved$/m, "done → approved");
	record.component.handleInput("q");
});

test("plan manager a activates: state, persist, active marker, sidebar opens", async () => {
	const name = "9998-12-31-manager-activate.md";
	seedPlan(name, "approved", "Activate Plan", "1. one\n2. two");
	const record = await openManager();
	const customsBefore = state.customs.length;
	await mgrKey(record, "a");
	const persisted = state.entries.at(-1).data;
	assert.equal(persisted.approved, true, "state approved");
	assert.equal(persisted.title, "Activate Plan", "title from frontmatter");
	assert.equal(path.basename(persisted.file), name, "file points at the plan");
	assert.equal(persisted.steps.length, 2, "steps parsed from the body");
	assert.ok(
		record.component.render(100).some((l) => l.includes(" ← active")),
		"row shows the active marker after activation",
	);
	assert.equal(state.customs.length, customsBefore + 1, "sidebar opened");
	const side = state.customs.at(-1);
	assert.notEqual(side, record, "sidebar is a separate overlay");
	assert.equal(side.options.overlayOptions.nonCapturing, true, "sidebar stays nonCapturing");
	assert.equal(side.closed, false, "sidebar open");
	// d on the now-active plan → done clears active state and closes the sidebar
	await mgrKey(record, "d");
	assert.match(readFileSync(path.join(plansDir, name), "utf8"), /^status:\s*done$/m, "status done");
	assert.equal(state.entries.at(-1).data.approved, false, "active state cleared");
	assert.equal(state.widget, undefined, "widget cleared");
	assert.equal(side.closed, true, "sidebar closed with the active plan");
	assert.equal(record.closed, false, "manager undisturbed by d on the active plan");
	await mgrKey(record, "d"); // restore approved for later seeds
	assert.match(readFileSync(path.join(plansDir, name), "utf8"), /^status:\s*approved$/m, "status restored");
	record.component.handleInput("q");
});

test("plan manager x delete: y/n confirm, cancel keeps, active delete clears state", async () => {
	seedPlan("9999-12-31-manager-del1.md", "approved", "Del One");
	seedPlan("9999-12-30-manager-del2.md", "approved", "Del Two");
	const f1 = path.join(plansDir, "9999-12-31-manager-del1.md");
	const f2 = path.join(plansDir, "9999-12-30-manager-del2.md");
	const record = await openManager();
	record.component.handleInput("x"); // row 0 = del1
	assert.ok(
		record.component.render(100).some((l) => l.includes("Delete 9999-12-31-manager-del1.md? y/n")),
		"inline confirm prompt",
	);
	record.component.handleInput("n");
	assert.ok(existsSync(f1), "n cancels the delete");
	// confirm deletes the file
	record.component.handleInput("x");
	await mgrKey(record, "y");
	assert.ok(!existsSync(f1), "y deletes the file");
	// activate del2 (now row 0), then delete it → active state cleared, sidebar closed
	await mgrKey(record, "a");
	const side = state.customs.at(-1);
	assert.equal(side.closed, false, "sidebar open for the activated plan");
	record.component.handleInput("x");
	await mgrKey(record, "y");
	assert.ok(!existsSync(f2), "active plan file deleted");
	assert.equal(state.entries.at(-1).data.approved, false, "active state cleared by delete");
	assert.equal(side.closed, true, "sidebar closed with the active plan");
	assert.equal(record.closed, false, "manager stays open");
	record.component.handleInput("q");
	assert.equal(record.closed, true, "q closes via done");
});

test("plan manager closes via done on q and literal Esc", async () => {
	seedPlan("9999-12-31-manager-close.md", "approved", "Close Plan");
	const r1 = await openManager();
	r1.component.handleInput("q");
	assert.equal(r1.closed, true, "q closes via done");
	const r2 = await openManager();
	r2.component.handleInput("\x1b");
	assert.equal(r2.closed, true, "literal Esc closes via done");
});

test("bare /plans in non-TUI keeps the notify listing and never opens ui.custom", async () => {
	state.notifs.length = 0;
	const customsBefore = state.customs.length;
	await state.cmds.plans.handler("", mkCtx());
	assert.equal(state.customs.length, customsBefore, "no overlay outside TUI");
	const listing = state.notifs.find((n) => n.includes("Plans (✓ done · ● approved · ○ proposed)"));
	assert.ok(listing, "plain listing notify kept");
	assert.ok(listing.includes("Toggle Plan"), "listing shows plan titles");
});
