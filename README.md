# pi-inline-image-display

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red.svg)](https://github.com/the-shop/mitnc/blob/v1.1/LICENSE)

A [pi](https://github.com/earendil-works/pi-coding-agent) extension that renders standalone Markdown image lines pointing at local files as real inline images in the terminal.

Write this in a message (assistant or user):

```markdown
![screenshot](/tmp/shot.png)
```

and in terminals that support the Kitty graphics protocol (Ghostty, Kitty, WezTerm, …) the picture appears right there, instead of the alt text.

## What it does

- Registers a Markdown transformer, so it only affects **display**. The session file and the model context keep the original Markdown text.
- A line that is **only** an image — `![alt](path)`, `![alt](path "title")`, `![alt](<path with spaces>)` — is replaced with a Kitty image sequence plus invisible filler lines so the TUI accounts for the image's height.
- Images embedded inside a text line stay as text.
- Rendering happens only when:
  - the message is finished (skipped while streaming),
  - the terminal reports Kitty image support (`getCapabilities().images === "kitty"`),
  - the target is a local file (absolute, `~/…`, relative to cwd, or `file://`).
- Remote URLs (`http://`, `https://`), `data:` URIs and SVG files are not rendered.
- Rendered output is cached per file path + mtime + size, so repeated redraws do not re-decode the image.
- On terminals without Kitty graphics support the extension does nothing at all.
- Anything that cannot be rendered (GIF when `displayGIF` is false, SVG, missing/oversized files, remote URLs, conversion failures) falls back to showing the full original line as inline code — `![alt](path)` — because pi's Markdown renderer would otherwise collapse it to just the alt text.
- Optionally adds a short note to the system prompt so the model knows it can show a local image with a standalone image line (controlled by `promptHint`).

## Supported formats

| Format | Default | Notes |
| --- | --- | --- |
| PNG | ✅ | Sent as-is |
| JPEG / WebP / BMP | ✅ | Converted to PNG synchronously with photon (bundled inside pi) |
| GIF | ❌ | Set `"displayGIF": true` to render the first frame |
| SVG | ❌ | Not supported |

Transformers run synchronously, which is why non-PNG formats are decoded with the photon WASM module that ships inside pi rather than pi's async `convertToPng`.

## Configuration

Optional file at `~/.pi/agent/inline-image-display.json`:

```json
{
  "displayGIF": false,
  "maxImageSizeMB": 5,
  "maxWidthCols": 60,
  "promptHint": true
}
```

| Key | Default | Meaning |
| --- | --- | --- |
| `displayGIF` | `false` | Render the first frame of GIF files |
| `maxImageSizeMB` | `5` | Skip images larger than this (MB) |
| `maxWidthCols` | `60` | Maximum width in terminal columns; shrinks further on narrow windows |
| `promptHint` | `true` | Add a short system prompt note so the model knows standalone image lines render |

All keys are optional; invalid values fall back to the defaults. The file is re-read when its mtime or size changes, no restart needed.

## Install

From npm:

```bash
pi install npm:pi-inline-image-display
```

From a local checkout:

```bash
pi install /path/to/pi-inline-image-display
```

Or load it directly for one session:

```bash
pi -e /path/to/pi-inline-image-display/extensions/inline-image-display.ts
```

Or symlink the extension into your extensions directory:

```bash
ln -s /path/to/pi-inline-image-display/extensions/inline-image-display.ts ~/.pi/agent/extensions/inline-image-display.ts
```

### tmux

Inside tmux, pi does not detect Kitty support automatically. Force it:

```bash
PI_IMAGE_PROTOCOL=kitty pi
```

## Notes

- Images start at column 0, matching how pi's built-in tool images are drawn; text in messages is padded one column.
- Only standalone image lines are rendered. An image inline with prose, like `see ![x](/tmp/x.png)`, stays as Markdown text.
- This extension does not fetch remote images — no network I/O happens in the render path.
- **pi-zentui interaction:** when pi-zentui's user-message style is enabled (its default), user messages are left as plain Markdown text (standalone image lines show up as inline code) instead of images. pi-zentui re-renders user messages itself and strips all terminal control sequences (including the Kitty graphics protocol), so an image could not survive there; assistant and custom messages still render normally. To get images in user messages too, set `components.userMessages.enabled` to `false` in `~/.pi/agent/zentui.json` (you lose zentui's user-message frame).

## Development

```bash
node --test tests/*.test.ts
```

Requires Node.js >= 22.19.0 (tests run the TypeScript files directly).

## License

Licensed under the [MIT + No Capture License (MITNC-1.1)](LICENSE) — a source-available MIT-style license that excludes AI labs that capture public knowledge and then lock the public out. See [the-shop/mitnc](https://github.com/the-shop/mitnc) for details.
