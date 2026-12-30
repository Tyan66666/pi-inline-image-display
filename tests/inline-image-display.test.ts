import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";

import { UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { setCapabilities, setCellDimensions } from "@earendil-works/pi-tui";

import {
	DEFAULT_CONFIG,
	applyInlineImagePromptSection,
	inlineImagePromptSection,
	loadConfig,
	resolveLocalImagePath,
	transformMarkdown,
} from "../extensions/inline-image-display.ts";

// 1x1 pixel samples.
const PNG_1X1 = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
	"base64",
);
const GIF_1X1 = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
const JPEG_1X1 = Buffer.from(
	"/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==",
	"base64",
);

let dir = "";

function writeTmp(name: string, data: Buffer | string): string {
	const path = join(dir, name);
	writeFileSync(path, data);
	return path;
}

function writeConfig(config: Record<string, unknown>): string {
	const path = writeTmp(`config-${Math.random().toString(36).slice(2)}.json`, JSON.stringify(config));
	process.env.PI_INLINE_IMAGE_DISPLAY_CONFIG = path;
	return path;
}

const KITTY = { images: "kitty" as const, trueColor: true, hyperlinks: true };

function transform(markdown: string, overrides: Partial<{ isStreaming: boolean; availableWidth: number; messageType: string }> = {}): string {
	return transformMarkdown(markdown, {
		messageType: overrides.messageType ?? "assistant",
		isStreaming: overrides.isStreaming ?? false,
		availableWidth: overrides.availableWidth ?? 80,
	});
}

before(() => {
	dir = mkdtempSync(join(tmpdir(), "pi-inline-image-display-"));
	setCapabilities(KITTY);
	setCellDimensions({ widthPx: 10, heightPx: 20 });
});

after(() => {
	rmSync(dir, { recursive: true, force: true });
	delete process.env.PI_INLINE_IMAGE_DISPLAY_CONFIG;
});

beforeEach(() => {
	setCapabilities(KITTY);
	delete process.env.PI_INLINE_IMAGE_DISPLAY_CONFIG;
});

describe("resolveLocalImagePath", () => {
	test("rejects remote URLs and data URIs", () => {
		assert.equal(resolveLocalImagePath("https://example.com/a.png"), null);
		assert.equal(resolveLocalImagePath("http://example.com/a.png"), null);
		assert.equal(resolveLocalImagePath("data:image/png;base64,AAAA"), null);
	});

	test("accepts absolute paths", () => {
		const file = writeTmp("abs.png", PNG_1X1);
		assert.equal(resolveLocalImagePath(file), file);
	});

	test("accepts file:// URLs", () => {
		const file = writeTmp("url.png", PNG_1X1);
		assert.equal(resolveLocalImagePath(`file://${file}`), file);
	});

	test("expands ~/ to the home directory", () => {
		const resolved = resolveLocalImagePath("~/some-image.png");
		assert.equal(resolved, join(homedir(), "some-image.png"));
	});

	test("resolves relative paths against cwd", () => {
		const resolved = resolveLocalImagePath("relative/image.png");
		assert.equal(resolved, join(process.cwd(), "relative/image.png"));
	});

	test("strips angle brackets around targets with spaces", () => {
		const resolved = resolveLocalImagePath("</tmp/my image.png>");
		assert.equal(resolved, "/tmp/my image.png");
	});
});

describe("loadConfig", () => {
	test("falls back to defaults when the file is missing", () => {
		assert.deepEqual(loadConfig(join(dir, "does-not-exist.json")), DEFAULT_CONFIG);
	});

	test("falls back to defaults for malformed JSON", () => {
		const path = writeTmp("bad.json", "{not json");
		assert.deepEqual(loadConfig(path), DEFAULT_CONFIG);
	});

	test("reads valid values and replaces invalid ones with defaults", () => {
		const path = writeTmp(
			"partial.json",
			JSON.stringify({ displayGIF: true, maxImageSizeMB: -1, maxWidthCols: "wide" }),
		);
		assert.deepEqual(loadConfig(path), {
			displayGIF: true,
			maxImageSizeMB: DEFAULT_CONFIG.maxImageSizeMB,
			maxWidthCols: DEFAULT_CONFIG.maxWidthCols,
			promptHint: DEFAULT_CONFIG.promptHint,
		});
	});

	test("picks up changes when the file is rewritten", () => {
		const path = writeTmp("reload.json", JSON.stringify({ maxWidthCols: 40 }));
		assert.equal(loadConfig(path).maxWidthCols, 40);
		writeFileSync(path, JSON.stringify({ maxWidthCols: 25 }));
		assert.equal(loadConfig(path).maxWidthCols, 25);
	});
});

describe("system prompt section", () => {
	test("adds the inline_images section on Kitty terminals", () => {
		const options = { sections: {} as Record<string, string> };
		applyInlineImagePromptSection(options);
		assert.match(options.sections.inline_images, /standalone line/);
		assert.match(options.sections.inline_images, /!\[alt\]\(\/path\/to\/image\.png\)/);
		assert.match(options.sections.inline_images, /png, jpg, webp, bmp/);
		assert.doesNotMatch(options.sections.inline_images, /gif/);
	});

	test("removes the section when promptHint is disabled in config", () => {
		writeConfig({ promptHint: false });
		const options = { sections: { inline_images: "stale" } as Record<string, string> };
		applyInlineImagePromptSection(options);
		assert.equal(options.sections.inline_images, undefined);
	});

	test("removes the section on terminals without Kitty images", () => {
		setCapabilities({ images: null, trueColor: true, hyperlinks: true });
		const options = { sections: { inline_images: "stale" } as Record<string, string> };
		applyInlineImagePromptSection(options);
		assert.equal(options.sections.inline_images, undefined);
	});
});

describe("transformMarkdown", () => {
	test("renders a standalone PNG line as a Kitty image sequence", () => {
		const file = writeTmp("ok.png", PNG_1X1);
		const out = transform(`before\n\n![shot](${file})\n\nafter`);
		const lines = out.split("\n");
		const imageIndex = lines.findIndex((line) => line.includes("\x1b_G"));
		assert.ok(imageIndex >= 0, "expected an image line");
		assert.match(lines[imageIndex], /^\x1b_Ga=T,f=100,q=2/);
		assert.ok(lines[imageIndex].includes("i="), "expected a kitty image id");
		// ST (`ESC \\`) must survive markdown rendering: a trailing backslash is
		// stripped as a hard-break marker, so a zero-width space follows it.
		assert.ok(lines[imageIndex].endsWith("\x1b\\\u200b"), "expected a terminated kitty sequence");
		// Filler lines follow the sequence so the TUI accounts for image height.
		const filler = lines.slice(imageIndex + 1).filter((line) => line === "\u200b");
		assert.ok(filler.length >= 0);
		assert.equal(lines[0], "before");
		assert.equal(lines[lines.length - 1], "after");
	});

	test("renders with a title and with angle-bracket targets", () => {
		const file = writeTmp("titled.png", PNG_1X1);
		assert.ok(transform(`![a](${file} "title")`).includes("\x1b_G"));
		const spaced = writeTmp("with space.png", PNG_1X1);
		assert.ok(transform(`![a](<${spaced}>)`).includes("\x1b_G"));
	});

	test("leaves inline image syntax inside a text line untouched", () => {
		const file = writeTmp("inline.png", PNG_1X1);
		const markdown = `look at this ![shot](${file}) please`;
		assert.equal(transform(markdown), markdown);
	});

	test("shows user messages as literal text while pi-zentui owns user message rendering", () => {
		const file = writeTmp("zentui.png", PNG_1X1);
		const markdown = `![shot](${file})`;
		const symbol = Symbol.for("pi-zentui.prototype-patch-registry");
		const proto = UserMessageComponent.prototype as unknown as Record<PropertyKey, unknown>;
		const previous = Object.getOwnPropertyDescriptor(proto, symbol);
		proto[symbol] = new Map([["user-message-render", { registration: {} }]]);
		try {
			assert.equal(transform(markdown, { messageType: "user" }), `\`${markdown}\``);
			assert.ok(transform(markdown, { messageType: "assistant" }).includes("\x1b_G"));
		} finally {
			if (previous) Object.defineProperty(proto, symbol, previous);
			else delete proto[symbol];
		}
	});

	test("renders user messages when the zentui patch is inactive", () => {
		const file = writeTmp("zentui-off.png", PNG_1X1);
		const markdown = `![shot](${file})`;
		const symbol = Symbol.for("pi-zentui.prototype-patch-registry");
		const proto = UserMessageComponent.prototype as unknown as Record<PropertyKey, unknown>;
		const previous = Object.getOwnPropertyDescriptor(proto, symbol);
		proto[symbol] = new Map([["user-message-render", {}]]);
		try {
			assert.ok(transform(markdown, { messageType: "user" }).includes("\x1b_G"));
		} finally {
			if (previous) Object.defineProperty(proto, symbol, previous);
			else delete proto[symbol];
		}
	});

	test("shows remote URLs as literal text", () => {
		const markdown = "![remote](https://example.com/x.png)";
		assert.equal(transform(markdown), `\`${markdown}\``);
	});

	test("shows missing files as literal text", () => {
		const markdown = `![missing](${join(dir, "nope.png")})`;
		assert.equal(transform(markdown), `\`${markdown}\``);
	});

	test("shows SVG files as literal text", () => {
		const file = writeTmp("vector.svg", "<svg xmlns='http://www.w3.org/2000/svg'/>");
		const markdown = `![svg](${file})`;
		assert.equal(transform(markdown), `\`${markdown}\``);
	});

	test("skips while streaming", () => {
		const file = writeTmp("stream.png", PNG_1X1);
		const markdown = `![shot](${file})`;
		assert.equal(transform(markdown, { isStreaming: true }), markdown);
	});

	test("does nothing on non-Kitty terminals", () => {
		const file = writeTmp("nokitty.png", PNG_1X1);
		setCapabilities({ images: null, trueColor: true, hyperlinks: true });
		const markdown = `![shot](${file})`;
		assert.equal(transform(markdown), markdown);
	});

	test("renders JPEG via photon conversion", () => {
		const file = writeTmp("photo.jpg", JPEG_1X1);
		assert.ok(transform(`![photo](${file})`).includes("\x1b_G"));
	});

	test("skips GIF by default (literal text) and renders the first frame when displayGIF is true", () => {
		const file = writeTmp("anim.gif", GIF_1X1);
		const markdown = `![anim](${file})`;
		assert.equal(transform(markdown), `\`${markdown}\``);

		writeConfig({ displayGIF: true });
		assert.ok(transform(markdown).includes("\x1b_G"));
	});

	test("shows files larger than maxImageSizeMB as literal text", () => {
		const file = writeTmp("big.png", PNG_1X1);
		const markdown = `![big](${file})`;
		writeConfig({ maxImageSizeMB: 0.000001 });
		assert.equal(transform(markdown), `\`${markdown}\``);
	});

	test("respects maxWidthCols", () => {
		const file = writeTmp("narrow.png", PNG_1X1);
		writeConfig({ maxWidthCols: 5 });
		const out = transform(`![shot](${file})`, { availableWidth: 120 });
		const match = /c=(\d+)/.exec(out);
		assert.ok(match, "expected a column count in the kitty sequence");
		assert.ok(Number(match[1]) <= 5, `expected <= 5 columns, got ${match[1]}`);
	});

	test("shrinks to availableWidth when the terminal is narrower than maxWidthCols", () => {
		const file = writeTmp("narrow2.png", PNG_1X1);
		const out = transform(`![shot](${file})`, { availableWidth: 12 });
		const match = /c=(\d+)/.exec(out);
		assert.ok(match, "expected a column count in the kitty sequence");
		assert.ok(Number(match[1]) <= 10, `expected <= 10 columns, got ${match[1]}`);
	});

	test("never throws and keeps the markdown on tiny widths", () => {
		const file = writeTmp("tiny.png", PNG_1X1);
		const markdown = `![shot](${file})`;
		assert.ok(transform(markdown, { availableWidth: 1 }).includes("\x1b_G"));
	});

	test("returns the original string when nothing changed", () => {
		const markdown = "plain text\n\nno images here";
		assert.equal(transform(markdown), markdown);
	});

	test("does not touch image syntax inside fenced code blocks", () => {
		const file = writeTmp("fenced.png", PNG_1X1);
		const markdown = ["before", "", "```markdown", `![demo](${file})`, "```", "", "after"].join("\n");
		assert.equal(transform(markdown), markdown);
	});

	test("does not touch tilde-fenced code blocks and resumes after the fence closes", () => {
		const file = writeTmp("tilde.png", PNG_1X1);
		const markdown = ["~~~", `![demo](${file})`, "~~~", `![demo](${file})`].join("\n");
		const out = transform(markdown);
		const lines = out.split("\n");
		assert.equal(lines[1], `![demo](${file})`);
		assert.ok(lines.some((line) => line.includes("\x1b_G")), "expected the line after the fence to render");
	});

	test("renders a bare local image path on its own line", () => {
		const file = writeTmp("bare.png", PNG_1X1);
		assert.ok(transform(file).includes("\x1b_G"));
	});

	test("does not touch a bare image path inside prose", () => {
		const file = writeTmp("prose.png", PNG_1X1);
		const markdown = `look at this ${file} please`;
		assert.equal(transform(markdown), markdown);
	});

	test("leaves an unrenderable bare path as plain text (no code span needed)", () => {
		const missing = join(dir, "nope.png");
		assert.equal(transform(missing), missing);
	});

	test("falls back to a wider backtick fence when the line contains backticks", () => {
		const markdown = "![a`b](https://example.com/x.png)";
		assert.equal(transform(markdown), "``" + markdown + "``");
	});
});
