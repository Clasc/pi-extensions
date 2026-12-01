/**
 * Markdown Renderer extension
 *
 * When the agent reads a Markdown file (.md, .markdown, .mdx) with the `read`
 * tool, render it nicely in the TUI instead of dumping raw source:
 * - Collapsed: a compact summary line with a hint to expand.
 * - Expanded (ctrl+e): the full content rendered through pi-tui's Markdown
 *   component - styled headings, lists, tables, quotes, and syntax-highlighted
 *   code blocks - plus a truncation warning when the read was truncated.
 *
 * Display-only: the model still receives the untouched raw file content.
 * All other cases (non-markdown paths, errors, images, partial results) fall
 * through to the built-in read renderer unchanged.
 *
 * Placement: part of the pi-extensions package (extensions/markdown-renderer.ts,
 * auto-discovered via the package manifest; hot-reloadable).
 */

import type { ExtensionAPI, ReadToolDetails } from "@earendil-works/pi-coding-agent";
import { getMarkdownTheme, keyText } from "@earendil-works/pi-coding-agent";
import { Markdown, Text } from "@earendil-works/pi-tui";

const MARKDOWN_PATH = /\.(md|markdown|mdx)$/i;

export default function (pi: ExtensionAPI) {
	pi.registerToolRenderer((toolName, next) => {
		if (toolName !== "read") return next();

		const fallback = next();

		return {
			renderCall: (args: any, theme: any, context: any) => {
				if (fallback?.renderCall) {
					return fallback.renderCall(args, theme, context);
				}
				const text = new Text("", 0, 0);
				text.setText(`${theme.fg("toolTitle", theme.bold("read"))} ${theme.fg("accent", String(args?.path ?? ""))}`);
				return text;
			},

			renderResult: (result: any, options: { expanded: boolean; isPartial: boolean }, theme: any, context: any) => {
				const fallbackResult = () =>
					fallback?.renderResult
						? fallback.renderResult(result, options, theme, context)
						: new Text(theme.fg("toolOutput", "read completed"), 0, 0);

				// While streaming, errors, or anything not a plain text result: built-in behavior.
				if (options.isPartial || context.isError) return fallbackResult();
				const content = result.content?.[0];
				if (content?.type !== "text") return fallbackResult();

				const path: string = context.args?.file_path ?? context.args?.path ?? "";
				if (!MARKDOWN_PATH.test(path)) return fallbackResult();

				const text: string = content.text;

				// Collapsed: compact summary line.
				if (!options.expanded) {
					const lineCount = text.split("\n").length;
					const hint = theme.fg("dim", ` (${keyText("app.tools.expand")} to view rendered)`);
					const t = new Text("", 0, 0);
					t.setText(
						theme.fg("toolTitle", theme.bold("read markdown")) +
							" " +
							theme.fg("accent", path) +
							theme.fg("dim", ` ${lineCount} lines`) +
							hint,
					);
					return t;
				}

				// Expanded: render the content as Markdown.
				const details = result.details as ReadToolDetails | undefined;
				const truncation = details?.truncation;
				// A truncation notice must be plain markdown source so the renderer styles it,
				// not pre-styled ANSI text.
				const note = truncation?.truncated
					? `\n\n> **[Truncated: showing ${truncation.outputLines} of ${truncation.totalLines} lines]**`
					: "";

				return new Markdown(text + note, 0, 1, getMarkdownTheme());
			},
		};
	});
}
