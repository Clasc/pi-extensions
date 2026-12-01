/**
 * Test suite for the markdown-renderer extension.
 *
 * Loads the extension with a mocked ExtensionAPI and a mocked `read`
 * fallback renderer, then exercises every branch of the registerToolRenderer
 * wrapper: pass-through for other tools, collapsed/expanded markdown
 * rendering (including the truncation note), and all fall-through cases
 * (partial, error, non-text content, non-markdown path, renderCall).
 *
 * Run: npm test
 */
import assert from "node:assert/strict";
import test from "node:test";

// The expanded path renders through the real pi-tui Markdown component, whose
// style functions reach into the package's global theme — initialize it with
// the real theme system (system theme; no theme files involved).
import { initTheme } from "@earendil-works/pi-coding-agent";
initTheme();

const theme = { fg: (_c, s) => s, bold: (s) => s, strikethrough: (s) => s };

const mkState = () => {
	const state = { renderers: {}, fallbackRenderResultCount: 0, fallbackRenderCallCount: 0 };
	state.fallbackFactory = () => ({
		renderCall: (args, t, ctx) => {
			state.fallbackRenderCallCount++;
			return `fallback-call:${args?.path ?? ""}`;
		},
		renderResult: (result, options, t, ctx) => {
			state.fallbackRenderResultCount++;
			return `fallback-result:${ctx?.args?.file_path ?? ctx?.args?.path ?? ""}`;
		},
	});
	state.pi = {
		registerToolRenderer: (fn) => (state.renderers[fn.name ?? "anon"] = fn),
	};
	return state;
};

// Load the extension once; the factory is captured via the mock.
const state = mkState();
const mod = await import("../extensions/markdown-renderer.ts");
mod.default({
	registerToolRenderer: (fn) => (state.renderers.read = fn),
});

const getWrapper = () => {
	assert.ok(state.renderers.read, "registerToolRenderer captured a factory");
	return state.renderers.read;
};

const mdResult = (text) => ({ content: [{ type: "text", text }] });
const mdContext = (path, extra = {}) => ({ args: { file_path: path }, isError: false, ...extra });

/* ---------------- tests ---------------- */

test("non-read tool names return the fallback factory's renderer untouched", () => {
	const fallbackObj = { renderCall: () => {}, renderResult: () => {} };
	const wrapper = getWrapper();
	assert.equal(wrapper("edit", () => fallbackObj), fallbackObj, "same object identity as next()");
});

test("collapsed: markdown path returns a compact summary, not the fallback result", () => {
	const wrapper = getWrapper()("read", state.fallbackFactory);
	const out = wrapper.renderResult(
		mdResult("# Title\n\nbody"),
		{ expanded: false, isPartial: false },
		theme,
		mdContext("notes.md"),
	);
	assert.equal(state.fallbackRenderResultCount, 0, "fallback renderResult not called");
	const lines = out.render(80).join("\n");
	assert.ok(lines.includes("read markdown"), "summary includes the title text");
	assert.ok(lines.includes("notes.md"), "summary includes the path");
	assert.ok(lines.includes("3 lines"), "summary includes the line count");
	assert.ok(lines.includes("to view rendered"), "summary includes the expand hint");
});

test("collapsed: falls back for .path arg style (no file_path)", () => {
	const wrapper = getWrapper()("read", state.fallbackFactory);
	const out = wrapper.renderResult(mdResult("x"), { expanded: false, isPartial: false }, theme, {
		args: { path: "x.md" },
	});
	assert.equal(state.fallbackRenderResultCount, 0, "markdown via args.path still handled");
	const lines = out.render(80).join("\n");
	assert.ok(lines.includes("x.md"));
});

test("expanded: renders Markdown content with the heading and body text", () => {
	const wrapper = getWrapper()("read", state.fallbackFactory);
	const out = wrapper.renderResult(
		mdResult("# Title\n\nbody text"),
		{ expanded: true, isPartial: false },
		theme,
		mdContext("x.md"),
	);
	assert.equal(state.fallbackRenderResultCount, 0, "fallback renderResult not called");
	const lines = out.render(80).join("\n");
	assert.ok(lines.includes("Title"), "heading rendered");
	assert.ok(lines.includes("body text"), "body rendered");
	assert.ok(!lines.includes("Truncated"), "no truncation note without details.truncation");
});

test("expanded: truncation note is appended when details.truncation.truncated", () => {
	const wrapper = getWrapper()("read", state.fallbackFactory);
	const result = mdResult("body");
	result.details = { truncation: { truncated: true, outputLines: 10, totalLines: 42 } };
	const out = wrapper.renderResult(result, { expanded: true, isPartial: false }, theme, mdContext("big.md"));
	const lines = out.render(80).join("\n");
	assert.ok(lines.includes("Truncated"), "truncation warning present");
	assert.ok(lines.includes("10 of 42 lines"), "truncation numbers present");
});

test("expanded: no truncation note when truncated is false", () => {
	const wrapper = getWrapper()("read", state.fallbackFactory);
	const result = mdResult("body");
	result.details = { truncation: { truncated: false, outputLines: 42, totalLines: 42 } };
	const out = wrapper.renderResult(result, { expanded: true, isPartial: false }, theme, mdContext("big.md"));
	const lines = out.render(80).join("\n");
	assert.ok(!lines.includes("Truncated"), "no warning when not truncated");
});

test("partial results fall through to the fallback", () => {
	const wrapper = getWrapper()("read", state.fallbackFactory);
	const out = wrapper.renderResult(
		mdResult("# Title\n\nbody"),
		{ expanded: true, isPartial: true },
		theme,
		mdContext("x.md"),
	);
	assert.equal(state.fallbackRenderResultCount, 1, "fallback renderResult called");
	assert.equal(out, "fallback-result:x.md", "fallback's return value passed through");
});

test("error results fall through to the fallback", () => {
	const wrapper = getWrapper()("read", state.fallbackFactory);
	const out = wrapper.renderResult(
		mdResult("# Title\n\nbody"),
		{ expanded: true, isPartial: false },
		theme,
		mdContext("x.md", { isError: true }),
	);
	assert.equal(state.fallbackRenderResultCount, 2, "fallback renderResult called");
	assert.equal(out, "fallback-result:x.md");
});

test("non-text content falls through to the fallback", () => {
	const wrapper = getWrapper()("read", state.fallbackFactory);
	const out = wrapper.renderResult(
		{ content: [{ type: "image", data: "…" }] },
		{ expanded: true, isPartial: false },
		theme,
		mdContext("x.md"),
	);
	assert.equal(state.fallbackRenderResultCount, 3, "fallback renderResult called");
	assert.equal(out, "fallback-result:x.md");
});

test("non-markdown path falls through to the fallback", () => {
	const wrapper = getWrapper()("read", state.fallbackFactory);
	const out = wrapper.renderResult(
		mdResult("const x = 1;"),
		{ expanded: true, isPartial: false },
		theme,
		mdContext("x.ts"),
	);
	assert.equal(state.fallbackRenderResultCount, 4, "fallback renderResult called");
	assert.equal(out, "fallback-result:x.ts");
});

test("renderCall delegates to the fallback's renderCall", () => {
	const wrapper = getWrapper()("read", state.fallbackFactory);
	const before = state.fallbackRenderCallCount;
	const out = wrapper.renderCall({ path: "x.md" }, theme, { args: { file_path: "x.md" } });
	assert.equal(state.fallbackRenderCallCount, before + 1, "fallback renderCall called");
	assert.equal(out, "fallback-call:x.md", "fallback's return value passed through");
});

test("renderCall still delegates even for non-markdown contexts (no path filtering)", () => {
	const wrapper = getWrapper()("read", state.fallbackFactory);
	const before = state.fallbackRenderCallCount;
	wrapper.renderCall({ path: "x.ts" }, theme, { args: { path: "x.ts" } });
	assert.equal(state.fallbackRenderCallCount, before + 1, "fallback renderCall called");
});
