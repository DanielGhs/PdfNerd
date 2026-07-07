# pdfNerd

**Highlight, annotate, and save PDFs right in your browser.**

[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![Version](https://img.shields.io/badge/version-1.0.0-FFCC66.svg)](manifest.json)
[![No tracking](https://img.shields.io/badge/tracking-none-brightgreen.svg)](PRIVACY.md)

pdfNerd is a free Chrome/Edge extension that replaces the browser's built-in PDF viewer with one you can actually mark up — highlight in any color, underline, strike through, squiggle, drop a text note, draw with a pen, and press **Ctrl+S to save your changes back into the file itself**. Free forever. No ads, no accounts, no tracking.

![Highlighting, underlining, and striking through text in the "Attention Is All You Need" paper, then saving back into the file](docs/media/hero-highlight-save.gif)

*Select text, press the shortcut, keep reading — then `Ctrl+S` writes it all back into the file. (macOS shown: `⌘` = `Ctrl`.)*

---

## Why this exists

Chrome and Edge already open PDFs, but the built-in viewer barely lets you *do* anything. You can't choose your highlight color. You can't underline, strike through, or squiggle. You can't leave a text note or draw. And when you finally do mark something up, "saving" just drops **another copy** in your Downloads folder — `paper(1).pdf`, `paper(2).pdf`, and so on.

The browser PDF viewer isn't getting the love it deserves. **pdfNerd is that love.** It's a thin layer over Mozilla's [pdf.js](https://mozilla.github.io/pdf.js/) that adds the one workflow you actually want — highlight → annotate → save in place — and nothing you don't.

## What you can do

- **Highlight in any color.** Pick from a palette you control, or type any hex color you like.
- **Underline and strikethrough.** Saved as *real* PDF annotations — open the file anywhere and they're there, not just a picture painted on top.
- **Text boxes.** Drop a typed note anywhere on the page.
- **Pen / freehand draw.** Sketch directly on the PDF.
- **Fine control.** Thickness and opacity sliders for underline, strikethrough, and pen.
- **It all bakes into the PDF.** When you save, every mark becomes a real annotation in the file — reopen it later, here or in any PDF app, and your marks are still there and still deletable.
- **Recent PDFs.** The toolbar icon lists PDFs you've opened; click one to reopen it. The list stays on this device only — cap it or clear it in Options.

## Save in place — and why it asks permission once

Press **Ctrl+S** (or click Save) and pdfNerd writes your changes back into the **actual file** — no growing pile of copies.

- The **first save of a PDF ever** shows one file dialog. For a local file, pick the file itself and hit **Replace** — that's what makes it a true overwrite (pick a new name instead and you've made a copy; the toast will say so). For a web PDF, you choose where to keep it once.
- **Every save after that is silent** for the rest of the session — it just overwrites the same file.
- **Come back days later** and it's still at most a one-click permission prompt — never a file dialog again. On Chrome/Edge 122+ that prompt offers **"Allow on every visit"**, after which saves are silent forever.
- Cancel the dialog and **nothing happens** — no stray download.

![Pressing Ctrl+S: the one-time save dialog, then the "Saved" toast](docs/media/save-toast.gif)

*One `Ctrl+S`: point at the file once, and the green toast confirms it's written — into the file, not a copy.*

**Why the one prompt?** Chrome and Edge deliberately forbid *any* extension from silently overwriting files on your disk — that's a browser security rule, **not a pdfNerd limitation**. There's no way around it, and honestly there shouldn't be: you wouldn't want an extension rewriting your files without asking. So we ask once, you approve once, and from then on it just works.

(If a save ever fails — for example, an embedded PDF the browser won't let us write to — pdfNerd falls back to a normal download and shows a clear warning, so you never lose your work.)

## Recent PDFs

Click the pdfNerd toolbar icon and every PDF you've opened recently is right there — name, location, and when you last had it open. One click reopens it. The list lives only on your device (`chrome.storage.local`); the options page lets you cap how many are remembered (0 turns it off) or clear the list entirely.

![The Recent PDFs toolbar popup listing recently opened files](docs/media/recent-files.gif)

## Keyboard shortcuts

| Action | Shortcut | | Action | Shortcut |
|---|---|---|---|---|
| Highlight | `Ctrl+H` | | Pen (draw) | `Ctrl+D` |
| Underline | `Ctrl+U` | | Save in place | `Ctrl+S` |
| Strikethrough | `Ctrl+Shift+U` | | Print | `Ctrl+P` |
| Text box | `Ctrl+B` | | | |

_(On macOS, use `Cmd` in place of `Ctrl`.)_

### The idea behind the shortcuts

When you read a paper, you don't set out to "highlight." You read a line, it strikes you, and *then* you highlight it. The highlighting follows the reading — not the other way around.

So pdfNerd works the way you already read: **select the text, press `Ctrl+H`, and the highlight lands while your cursor returns to the page** so you keep going. No switching into a "highlight mode" and back out again — the tool comes to your selection. The three selection tools (highlight, underline, strikethrough) all behave this way. With nothing selected, the shortcut just toggles that tool on.

Every one of the five shortcuts is **remappable** from the options page, and your choices are remembered across sessions. (Combos the browser needs — save, print, find, tab and window keys, undo, clipboard — are off-limits, so remapping can never break them.)

## Your settings stick

Your highlight palette, each tool's last-used color, and your custom shortcuts are **saved and restored every session**. They live locally in your browser (`chrome.storage`) — nowhere else.

<p align="center"><img src="docs/media/options-page.gif" width="430" alt="The options page: highlight color palette, remappable keyboard shortcuts, and recent-files settings"></p>

## Privacy

pdfNerd makes **zero network calls** except fetching the PDF you open (the same request any browser makes). No accounts, no tracking, no analytics, no phone-home code. Your PDFs and your edits never leave your computer.

Full details in [PRIVACY.md](PRIVACY.md).

## Install

**From the Chrome Web Store** *(coming soon)* — <!-- STORE LINK: replace once published --> link will go here.

**From source (Chrome or Edge):**

1. Download or clone this repository.
2. Open `chrome://extensions` (or `edge://extensions`).
3. Turn on **Developer mode**.
4. Click **Load unpacked** and select the repository folder.
5. To annotate local files, open the extension's details and enable **Allow access to file URLs**.

Works on Chrome and Edge (Chromium), minimum Chrome version 103. On Chrome 103–127 the header-based DNR interception rules are not registered (responseHeaders condition unsupported); PDFs are caught instead by the content script detecting `document.contentType === "application/pdf"` — local files and PDFs served without Content-Type may not open automatically. Full DNR-based interception requires Chrome 128+.

---

## For developers

pdfNerd is a **thin skin over pdf.js** — vanilla JavaScript, Manifest V3, **no build step, no npm, no frameworks**. pdf.js does the heavy lifting; we add only what it lacks.

The stock pdf.js build lives in `content/build/*` and `content/web/viewer.*` and is **left untouched**. Our entire delta is a handful of small standalone files:

| File | What it adds |
|---|---|
| `content/web/inplace-save.js` | Ctrl+S / Save → write back into the file via the File System Access API |
| `content/web/markup-editor.js` | Underline / strikethrough tools, keyboard shortcuts, per-tool colors |
| `content/web/palette-editor.js` | The editable highlight color palette |
| `content/web/recent-files.js` | Records opened PDFs for the Recent-PDFs list (this device only) |
| `content/web/pdfnerd.css` | Styles for the above (a real `<link>` stylesheet — the viewer CSP drops inline `<style>`) |
| `popup/*` | The toolbar popup that lists recent PDFs |
| `options/*` | The settings page (shortcuts, colors, preferences) |
| `background.js` + `*.js` at root | PDF interception and routing so PDFs open in our viewer |

Underline/strikethrough are custom because **no pdf.js version can create them** (the bundled build only *renders* them; the upstream request [mozilla/pdf.js#18683](https://github.com/mozilla/pdf.js/issues/18683) is still open). We build them ourselves and bake them into the PDF on save, exactly like highlights.

### Keeping pdf.js upgradeable

When you swap in a newer pdf.js build, re-apply these touch points inside `content/`:

- `content/web/viewer.html` — our `<link rel="stylesheet" href="pdfnerd.css">`, the `<script>` tags for `inplace-save.js` / `recent-files.js` / `markup-editor.js` / `palette-editor.js`, and `<title>pdfNerd</title>`.
- Copy back our files: `inplace-save.js`, `recent-files.js`, `markup-editor.js`, `palette-editor.js`, `pdfnerd.css`.

Everything else in `content/build/*` and `content/web/viewer.*` is stock and can be replaced wholesale.

### Packaging for the store

The repo root **is** the unpacked extension, so the store zip is just the shipped files — never `zip -r .` (that would drag in `node_modules/`, `.git/`, tests, and docs). From the repo root:

```bash
zip -r pdfnerd.zip manifest.json background.js contentscript.js contentstyle.css \
  pdfHandler.js extension-router.js preserve-referer.js suppress-update.js \
  preferences_schema.json icon16.png icon48.png icon128.png options popup content
```

This is an include-list on purpose: a new dev-only file can never leak into the package. If you add a **shipped** file, add it here too.

## Contributing

pdfNerd is intentionally a **thin tool, not a platform.** The whole point is that it stays slim and just works. Before proposing a feature, check it against these rules:

- **Every feature must justify its existence.** When in doubt, leave it out.
- **Never patch compiled pdf.js** when a preference or a hook can do the job. Custom code lives in small standalone files.
- **One sanctioned custom editor:** the underline/strikethrough markup tools. No other new pdf.js editor types — every other need must be met by a pref or a hook.
- **No frameworks, no build step, no npm dependencies, no cloud services, no accounts, no AI features.**
- **Privacy is non-negotiable:** no network calls except fetching the PDF; no telemetry, even dead code.

To hack on it: load the folder unpacked (see [Install](#install) above) and reload the extension after edits. Found a bug? Open an issue on GitHub.

## License & credits

Licensed under the [Apache License 2.0](LICENSE).

Built on Mozilla's [pdf.js](https://github.com/mozilla/pdf.js). pdfNerd is a pdf.js derivative and keeps its licensing and attribution intact.

Accent color: gold `#FFCC66` — the default highlight.
