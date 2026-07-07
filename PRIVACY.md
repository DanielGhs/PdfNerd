# Privacy Policy — pdfNerd

_Last updated: July 6, 2026_

pdfNerd is built on a simple promise: **your PDFs and everything you do to them stay on your computer.**

## What we collect

**Nothing.** pdfNerd has no analytics, no telemetry, no accounts, no ads, and no tracking of any kind. There is no code in this extension that reports anything about you, your files, or your usage to us or to anyone else.

## What leaves your device

**Only the request to fetch the PDF you open** — the same network request any browser makes to load a document from the web. Local (`file://`) PDFs make no network request at all. pdfNerd makes no other outbound connections; there are none in the code.

## What is stored, and where

**Your settings** — saved with the browser's `chrome.storage` API, local to your browser:

- your highlight color palette,
- each tool's last-used color,
- your keyboard shortcut choices,
- how many recent PDFs to remember.

**Your recent PDFs.** So the toolbar popup can list them, the viewer keeps a list of the PDFs you open — for each one its address (web URL or local file path), its filename, and when you opened it. This list lives in `chrome.storage.local` **on this device only**; it is deliberately never synced and never transmitted. You control it: cap its length on the options page (default 100, 0 turns it off) or clear it there with one click.

**Saved-file handles.** When you pick where a PDF saves, the browser's reference to that file is kept in IndexedDB (database `spdf-handles`), keyed by the PDF's address, so later saves don't need a file dialog. Handles stay on this device, and a handle is cleared automatically if you revoke permission or the file disappears.

None of this is ever uploaded anywhere.

Your PDFs and annotations are **never** stored by pdfNerd. When you save, your annotations are written **only** into the PDF file you chose to save — nowhere else.

## Why pdfNerd asks for its permissions

Each permission exists for one concrete reason, and none of them is used to collect data:

- **Access to websites (`<all_urls>`)** — to detect and open PDFs served from any website, or opened as local files. pdfNerd reads only the PDFs you open, not the content of other pages.
- **`declarativeNetRequestWithHostAccess`** — to redirect PDF links to pdfNerd's viewer.
- **`webRequest`** — to preserve the referring-page header when fetching a PDF, so access-controlled PDFs load correctly.
- **`tabs`** — to open and update PDF tabs (routing a PDF into the viewer, reopening one from the Recent-PDFs popup), and to notice open PDF tabs so a pending extension update doesn't reload them and lose your unsaved annotations.
- **`webNavigation`** — to catch local `file://` PDFs that the network-rule redirect can't handle and route them to the viewer.
- **`storage`** — to save your settings and the recent-PDFs list (above), locally.

## Changes to this policy

If this policy ever changes, the "Last updated" date above will change with it, and the update will be part of the public repository's history.

## Contact

Questions? Contact **Khayrul Islam** — open an issue on the [GitHub repository](https://github.com/Khayrulbuet13/PdfNerd/issues), connect on [LinkedIn](https://www.linkedin.com/in/khayrulbuet13/), or email **khayrulbuet13@alum.lehigh.edu**.
