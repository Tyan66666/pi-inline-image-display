/**
 * pi-inline-image-display
 *
 * SPDX-License-Identifier: LicenseRef-MITNC-1.1
 * Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE
 *
 * Shows standalone Markdown image lines (`![alt](path/to/image.png)`) that
 * point at local image files as real inline images in pi's terminal UI.
 *
 * How it works:
 * - Registers a Markdown transformer (display-only: the session and the
 *   model context are never modified).
 * - Runs only on assistant/user/custom messages, only when the message is
 *   not streaming, and only on terminals using the Kitty graphics protocol
 *   (Ghostty, Kitty, WezTerm, ...).
 * - A line matching `![alt](local-path)` is replaced with a Kitty image
 *   sequence plus (rows - 1) invisible filler lines, so the TUI accounts
 *   for the image's height.
 * - PNG files are sent as-is. Other formats (JPEG/WebP/BMP, and GIF first
 *   frame when `displayGIF` is true) are converted to PNG synchronously with
 *   photon (bundled inside pi) because transformers must be synchronous.
 * - Any standalone image line that cannot be rendered (remote URL, unsupported
 *   type, missing file, file too large, GIF disabled, conversion failure) is
 *   wrapped in inline code so the full line stays visible. On non-Kitty
 *   terminals the extension does nothing at all.
 */

import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { type ExtensionAPI, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import {
	allocateImageId,
	getCapabilities,
	getCellDimensions,
	getImageDimensions,
	getPngDimensions,
	renderImage,
} from "@earendil-works/pi-tui";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

interface InlineImageConfig {
	displayGIF: boolean;
	maxImageSizeMB: number;
	maxWidthCols: number;
	promptHint: boolean;
}

const CONFIG_PATH = join(homedir(), ".pi", "agent", "inline-image-display.json");

/** Config file path; `PI_INLINE_IMAGE_DISPLAY_CONFIG` overrides it (handy for tests). */
function configPath(): string {
	return process.env.PI_INLINE_IMAGE_DISPLAY_CONFIG || CONFIG_PATH;
}

const DEFAULT_CONFIG: InlineImageConfig = {
	displayGIF: false,
	maxImageSizeMB: 5,
	maxWidthCols: 60,
	promptHint: true,
};

let configCache: { path: string; mtimeMs: number; size: number; config: InlineImageConfig } | undefined;

function positiveNumber(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function positiveInteger(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
}

/**
 * Read the config file, re-reading only when its mtime or size changes.
 * Missing or malformed config falls back to defaults.
 */
function loadConfig(path: string = CONFIG_PATH): InlineImageConfig {
	try {
		const stat = statSync(path);
		if (
			configCache &&
			configCache.path === path &&
			configCache.mtimeMs === stat.mtimeMs &&
			configCache.size === stat.size
		) {
			return configCache.config;
		}
		const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
		const config: InlineImageConfig = {
			displayGIF: typeof raw.displayGIF === "boolean" ? raw.displayGIF : DEFAULT_CONFIG.displayGIF,
			maxImageSizeMB: positiveNumber(raw.maxImageSizeMB, DEFAULT_CONFIG.maxImageSizeMB),
			maxWidthCols: positiveInteger(raw.maxWidthCols, DEFAULT_CONFIG.maxWidthCols),
			promptHint: typeof raw.promptHint === "boolean" ? raw.promptHint : DEFAULT_CONFIG.promptHint,
		};
		configCache = { path, mtimeMs: stat.mtimeMs, size: stat.size, config };
		return config;
	} catch {
		return DEFAULT_CONFIG;
	}
}

// ---------------------------------------------------------------------------
// Image format handling
// ---------------------------------------------------------------------------

const MIME_BY_EXTENSION: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".bmp": "image/bmp",
	".gif": "image/gif",
};

// ---------------------------------------------------------------------------
// Photon (synchronous decoder bundled with pi) for non-PNG formats
// ---------------------------------------------------------------------------

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type PhotonModule = any;

let photonTried = false;
let photonModule: PhotonModule | null = null;

/**
 * Find the directory of the installed pi package so we can require
 * `@silvia-odwyer/photon-node` from pi's own node_modules.
 *
 * Tried in order:
 * 1. Walk up from the real path of the running pi binary (argv[1] is often a
 *    bin symlink, so resolve it first).
 * 2. The global node_modules layout next to the node executable.
 */
function findPiPackageDir(): string | null {
	const starts: string[] = [];
	try {
		if (process.argv[1]) {
			starts.push(realpathSync(process.argv[1]));
			starts.push(resolve(process.argv[1]));
		}
	} catch {
		if (process.argv[1]) starts.push(resolve(process.argv[1]));
	}

	for (const start of starts) {
		let dir = dirname(start);
		for (let i = 0; i < 8; i++) {
			if (existsSync(join(dir, "node_modules", "@silvia-odwyer", "photon-node"))) {
				return dir;
			}
			const up = dirname(dir);
			if (up === dir) break;
			dir = up;
		}
	}

	const globalCandidate = join(
		dirname(process.execPath),
		"..",
		"lib",
		"node_modules",
		"@earendil-works",
		"pi-coding-agent",
	);
	if (existsSync(join(globalCandidate, "node_modules", "@silvia-odwyer", "photon-node"))) {
		return globalCandidate;
	}
	return null;
}

function loadPhoton(): PhotonModule | null {
	if (photonTried) return photonModule;
	photonTried = true;
	try {
		const piDir = findPiPackageDir();
		if (!piDir) return null;
		const requireFromPi = createRequire(join(piDir, "package.json"));
		photonModule = requireFromPi("@silvia-odwyer/photon-node") as PhotonModule;
	} catch {
		photonModule = null;
	}
	return photonModule;
}

/** Decode any photon-supported image (JPEG/WebP/BMP/GIF) to PNG base64 synchronously. */
function convertToPngBase64(photon: PhotonModule, bytes: Buffer): string | null {
	try {
		const image = photon.PhotonImage.new_from_byteslice(new Uint8Array(bytes));
		try {
			const pngBytes = image.get_bytes() as Uint8Array;
			return Buffer.from(pngBytes).toString("base64");
		} finally {
			try {
				image.free();
			} catch {
				// ignore
			}
		}
	} catch {
		return null;
	}
}

// ---------------------------------------------------------------------------
// Path resolution
// ---------------------------------------------------------------------------

/** Resolve the link target of a Markdown image to a local file path, or null if it is not local. */
function resolveLocalImagePath(rawTarget: string): string | null {
	let target = rawTarget.trim();
	if (target.startsWith("<") && target.endsWith(">")) {
		target = target.slice(1, -1).trim();
	}
	if (target.length === 0) return null;

	// URL schemes (http:, https:, data:, ...) are not handled; file: is allowed.
	const isWindowsDrive = /^[a-zA-Z]:[\\/]/.test(target);
	if (!isWindowsDrive && /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target)) {
		if (!/^file:/i.test(target)) return null;
		try {
			target = fileURLToPath(target);
		} catch {
			return null;
		}
	}

	if (target === "~") {
		target = homedir();
	} else if (target.startsWith("~/")) {
		target = join(homedir(), target.slice(2));
	}
	if (!isAbsolute(target)) {
		target = resolve(process.cwd(), target);
	}

	// Try the literal path first, then a percent-decoded variant
	// (`![a](/tmp/my%20shot.png)` is common Markdown for paths with spaces).
	if (existsSync(target)) return target;
	try {
		const decoded = decodeURIComponent(target);
		if (decoded !== target && existsSync(decoded)) return decoded;
	} catch {
		// ignore malformed escapes
	}
	return target;
}

// ---------------------------------------------------------------------------
// Rendered-image cache (keyed by path + mtime + size + mime)
// ---------------------------------------------------------------------------

interface RenderedImage {
	pngBase64: string;
	widthPx: number;
	heightPx: number;
	imageId: number;
}

const MAX_CACHE_ENTRIES = 16;
const renderCache = new Map<string, RenderedImage | null>();

function cacheRendered(key: string, value: RenderedImage | null): void {
	renderCache.delete(key);
	renderCache.set(key, value);
	while (renderCache.size > MAX_CACHE_ENTRIES) {
		const oldest = renderCache.keys().next().value;
		if (oldest === undefined) break;
		renderCache.delete(oldest);
	}
}

function buildRenderedImage(path: string, mimeType: string): RenderedImage | null {
	let bytes: Buffer;
	try {
		bytes = readFileSync(path);
	} catch {
		return null;
	}
	if (bytes.length === 0) return null;

	let pngBase64: string | null = null;
	if (mimeType === "image/png") {
		pngBase64 = bytes.toString("base64");
	} else {
		const photon = loadPhoton();
		if (!photon) return null;
		pngBase64 = convertToPngBase64(photon, bytes);
	}
	if (!pngBase64) return null;

	const dimensions = getPngDimensions(pngBase64) ?? getImageDimensions(pngBase64, "image/png");
	if (!dimensions || dimensions.widthPx <= 0 || dimensions.heightPx <= 0) return null;

	return {
		pngBase64,
		widthPx: dimensions.widthPx,
		heightPx: dimensions.heightPx,
		imageId: allocateImageId(),
	};
}

// ---------------------------------------------------------------------------
// Markdown image line rendering
// ---------------------------------------------------------------------------

/**
 * Standalone image line: `![alt](target)` or `![alt](target "title")`,
 * where target may be `<...>` to include spaces. The whole line must be the
 * image (inline images inside prose stay as text). Up to 3 leading spaces are
 * allowed; 4+ spaces would be an indented code block.
 */
const IMAGE_LINE_RE = /^ {0,3}!\[[^\]]*\]\(\s*(<[^>]+>|[^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)\s*$/;

/**
 * Bare local image path on its own line — this is what pi inserts when you
 * paste a screenshot from the clipboard (`/var/folders/.../pi-clipboard-*.png`).
 */
const IMAGE_PATH_LINE_RE = /^ {0,3}(<[^>]+>|\S+)\s*$/;

/** Cheap pre-check so ordinary text lines never touch the filesystem. */
const IMAGE_EXTENSION_RE = /\.(png|jpe?g|webp|bmp|gif)(?:\)|"|'|\s|>|$)/i;

/** Opening / closing line of a fenced code block. */
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

// Invisible zero-width space used as a filler line. Markdown collapses blank
// lines, so the extra rows needed for a multi-row Kitty image must be
// non-empty soft-break lines. ZWSP has visible width 0.
const FILLER_LINE = "\u200b";

// The Kitty escape sequence ends with ST (`ESC \`). Markdown treats a
// trailing backslash as a hard-break marker and strips it, which would leave
// the sequence unterminated. Appending a zero-width space after ST keeps the
// backslash intact without adding visible width.
const IMAGE_LINE_TERMINATOR = "\u200b";

function renderImageLines(rawTarget: string, availableWidth: number): string[] | null {
	const config = loadConfig(configPath());
	const path = resolveLocalImagePath(rawTarget);
	if (!path) return null;

	const ext = extname(path).toLowerCase();
	const mimeType = MIME_BY_EXTENSION[ext];
	if (!mimeType) return null;
	if (mimeType === "image/gif" && !config.displayGIF) return null;

	let stat;
	try {
		stat = statSync(path);
	} catch {
		return null;
	}
	if (!stat.isFile() || stat.size === 0) return null;
	if (stat.size > config.maxImageSizeMB * 1024 * 1024) return null;

	const key = `${path}\0${stat.mtimeMs}\0${stat.size}\0${mimeType}`;
	let entry = renderCache.get(key);
	if (entry === undefined) {
		entry = buildRenderedImage(path, mimeType);
		cacheRendered(key, entry);
	}
	if (!entry) return null;

	// Same sizing rule as pi-tui's Image component.
	const maxWidth = Math.max(1, Math.min(availableWidth - 2, config.maxWidthCols));
	const cell = getCellDimensions();
	const defaultMaxHeight = Math.max(1, Math.ceil((maxWidth * cell.widthPx) / cell.heightPx));

	const result = renderImage(
		entry.pngBase64,
		{ widthPx: entry.widthPx, heightPx: entry.heightPx },
		{
			maxWidthCells: maxWidth,
			maxHeightCells: defaultMaxHeight,
			imageId: entry.imageId,
			moveCursor: false,
		},
	);
	if (!result) return null;

	const lines = [`${result.sequence}${IMAGE_LINE_TERMINATOR}`];
	for (let i = 0; i < result.rows - 1; i++) {
		lines.push(FILLER_LINE);
	}
	return lines;
}

interface TransformContext {
	messageType: string;
	isStreaming: boolean;
	availableWidth: number;
}

// pi-zentui replaces UserMessageComponent.prototype.render with its own framed
// renderer and sanitizes every control sequence (including the Kitty graphics
// APC) out of user messages. When that override is active, a transformed user
// message would lose its image sequence but keep the invisible filler rows,
// showing an empty box. Detect it so user messages stay plain Markdown text.
const ZENTUI_PATCH_REGISTRY = Symbol.for("pi-zentui.prototype-patch-registry");

export function isUserMessageRendererOverridden(): boolean {
	try {
		const proto = UserMessageComponent.prototype as unknown as Record<PropertyKey, unknown>;
		const registry = proto[ZENTUI_PATCH_REGISTRY];
		if (!(registry instanceof Map)) return false;
		const record = registry.get("user-message-render") as { registration?: unknown } | undefined;
		return Boolean(record?.registration);
	} catch {
		return false;
	}
}

/**
 * Wrap a Markdown image line in an inline code span so it renders as its
 * literal text. pi's Markdown renderer has no image token handling: a bare
 * `![alt](path)` line collapses to just `alt`, hiding the path from the user.
 */
function literalImageLine(line: string): string {
	const runs = line.match(/`+/g);
	const longest = runs ? Math.max(...runs.map((run) => run.length)) : 0;
	const fence = "`".repeat(longest + 1);
	const pad = line.startsWith("`") || line.endsWith("`") ? " " : "";
	return `${fence}${pad}${line}${pad}${fence}`;
}

function transformMarkdown(markdown: string, context: TransformContext): string {
	// Non-Kitty terminals: do nothing at all, not even the literal-code fallback.
	if (getCapabilities().images !== "kitty") return markdown;
	if (!markdown.includes("![") && !/\.(png|jpe?g|webp|bmp|gif)\b/i.test(markdown)) return markdown;
	if (context.isStreaming) return markdown;

	const canRender = !(context.messageType === "user" && isUserMessageRendererOverridden());

	const lines = markdown.split("\n");
	let changed = false;
	const out: string[] = [];
	// Fenced code blocks are verbatim: a sample `![alt](path)` inside ```
	// must stay text, not be replaced by a Kitty escape sequence.
	let fence: { char: string; length: number } | null = null;
	for (const line of lines) {
		const fenceMatch = FENCE_RE.exec(line);
		if (fence) {
			out.push(line);
			if (
				fenceMatch &&
				fenceMatch[1][0] === fence.char &&
				fenceMatch[1].length >= fence.length &&
				fenceMatch[2].trim() === ""
			) {
				fence = null;
			}
			continue;
		}
		if (fenceMatch && (fenceMatch[1][0] === "~" || !fenceMatch[2].includes("`"))) {
			fence = { char: fenceMatch[1][0], length: fenceMatch[1].length };
			out.push(line);
			continue;
		}

		const imageMatch = IMAGE_LINE_RE.exec(line);
		let target: string | null = imageMatch ? imageMatch[1] : null;
		if (!target) {
			const pathMatch = IMAGE_PATH_LINE_RE.exec(line);
			if (pathMatch && IMAGE_EXTENSION_RE.test(pathMatch[1])) {
				target = pathMatch[1];
			}
		}
		if (!target) {
			out.push(line);
			continue;
		}
		const rendered = canRender ? renderImageLines(target, context.availableWidth) : null;
		if (!rendered) {
			// Fallback: keep the line visible. A bare path already renders as
			// text; Markdown image syntax would collapse to its alt text, so
			// wrap it in inline code to show the full line (alt + path).
			if (imageMatch) {
				out.push(literalImageLine(line));
				changed = true;
			} else {
				out.push(line);
			}
			continue;
		}
		changed = true;
		out.push(...rendered);
	}
	return changed ? out.join("\n") : markdown;
}

// ---------------------------------------------------------------------------
// System prompt hint
// ---------------------------------------------------------------------------

const INLINE_IMAGE_SECTION_NAME = "inline_images";

/**
 * Prompt section telling the model how to make an image show up: a standalone
 * Markdown image line (or bare local path) is rendered by the transformer.
 */
export function inlineImagePromptSection(): string {
	return (
		"Local image files are rendered inline in the user's terminal when they appear as a standalone line: " +
		"`![alt](/path/to/image.png)` on its own line, or a bare local path on its own line. " +
		"Supported formats: png, jpg, webp, bmp. " +
		"Use this to show the user an existing local image file; keep the line out of sentences and code fences."
	);
}

/** Add or remove the prompt section: only on Kitty terminals, and only when enabled in config. */
export function applyInlineImagePromptSection(options: { sections: Record<string, string> }): void {
	if (getCapabilities().images !== "kitty" || !loadConfig(configPath()).promptHint) {
		delete options.sections[INLINE_IMAGE_SECTION_NAME];
		return;
	}
	options.sections[INLINE_IMAGE_SECTION_NAME] = inlineImagePromptSection();
}

// ---------------------------------------------------------------------------
// Extension entry point
// ---------------------------------------------------------------------------

export default function inlineImageDisplay(pi: ExtensionAPI): void {
	pi.on("before_agent_start", (event) => {
		applyInlineImagePromptSection(event.systemPromptOptions);
	});

	pi.registerMarkdownTransformer(
		(markdown, context) => {
			try {
				return transformMarkdown(markdown, context);
			} catch {
				return markdown;
			}
		},
		{ messageTypes: ["user", "assistant", "custom"] },
	);
}

// Exported for tests.
export {
	transformMarkdown,
	loadConfig,
	resolveLocalImagePath,
	CONFIG_PATH,
	DEFAULT_CONFIG,
};
