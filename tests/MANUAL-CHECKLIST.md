# pdfNerd — Manual QA checklist

These checks cover behaviour the automated suite **cannot** reach: native OS dialogs,
browser permission prompts, the `file://` access toggle, a real browser restart, live
embedded PDFs, and encrypted PDFs. Everything else is covered by `npm test`.

Run once on **Chrome** and once on **Edge** before a release. Load the unpacked
extension from the repo root (`chrome://extensions` → Developer mode → Load unpacked).

Legend: ☐ = to do, mark ✅ pass / ❌ fail with a note.

---

## 1. First save — native picker + Replace in place (local file)
_Contract: save-in-place spec, first save._
1. Open a local PDF (`file://…`) you can overwrite (e.g. in Downloads).
2. Make a highlight. Press **Ctrl+S**.
- ☐ Exactly **one** native Save dialog appears, name pre-filled, opened at the file's own folder.
- ☐ Choosing "Replace" overwrites the original — no `paper(1).pdf` copy is created.
- ☐ A green "Saved — …" toast shows.

## 2. `startIn` opens the file's own well-known folder
_Contract: `startIn` for Downloads/Desktop/Documents/Pictures/Music/Movies._
1. Repeat step 1 with the PDF in each well-known folder (at least Downloads and Documents).
- ☐ The first-save dialog opens **in that folder** (or its nearest well-known ancestor).

## 3. "Allow on every visit" → silent forever (Chrome/Edge 122+)
_Contract: later saves are at most a permission prompt; then silent forever._
1. After step 1, edit again and press **Ctrl+S**.
- ☐ At most a **permission prompt** appears (no file browser).
2. If the prompt offers **"Allow on every visit"**, choose it. Save again.
- ☐ Subsequent saves are **silent** (no prompt, no dialog), just the toast.

## 4. Silent save across a real browser restart
_Contract: the stored handle survives sessions._
1. After granting "every visit", **fully quit** and reopen the browser.
2. Reopen the same PDF, edit, **Ctrl+S**.
- ☐ Save is silent (or a single permission prompt at most) — **never** a file browser.

## 5. Revoked / moved / deleted file falls back cleanly
_Contract: hard failure → download + warning toast, handle purged._
1. Save once to establish the handle. Then move or delete the original file.
2. Edit and **Ctrl+S**.
- ☐ A **red** warning toast shows and a copy is **downloaded** instead.
- ☐ The next save re-opens the first-save picker (handle was purged).

## 6. `file://` PDFs open in the viewer
_Contract: PDFs open in our viewer for `file://`._
1. In `chrome://extensions` → pdfNerd → enable **"Allow access to file URLs"**.
2. Open a `file://…/x.pdf`.
- ☐ It opens in the pdfNerd viewer (not the browser's built-in one).
3. Disable the toggle, reopen.
- ☐ Behaviour matches the browser default (our viewer only takes over with permission).

## 7. Local file PDF makes zero network requests
_Contract: `file://` PDFs make no network request at all._
1. Open DevTools → Network. Open a `file://` PDF and use it (highlight, save).
- ☐ **No** network requests are issued (all assets are `chrome-extension://`, the PDF is local).

## 8. Embedded PDF on a live cross-origin page
_Contract: PDFs open in our viewer when embedded._
1. Visit a real page that embeds a PDF via `<embed>`/`<iframe>` (e.g. a PDF linked in a page).
- ☐ The embedded PDF renders in the pdfNerd viewer.
- ☐ In an embedded/cross-origin frame where in-place save isn't available, **Ctrl+S** downloads a copy with a warning toast (never a stray silent copy).

## 9. Encrypted PDF — markup still renders, save still works
_Contract: markup editor; the byte patch is skipped on encrypted PDFs (subtype stays Highlight, mark renders via /AP)._
1. Open a password-free but **encrypted** PDF (one that opens without a prompt).
2. Apply underline (**Ctrl+U** on a selection), then **Ctrl+S**.
- ☐ The underline is visible in the viewer.
- ☐ Save succeeds (the file is written; the mark renders when reopened, even if stored as a highlight).

## 10. Multi-page markups persist
_Contract: markups across pages._
1. On a multi-page PDF, add a markup on page 1 and another on a later page. Save. Reopen.
- ☐ Both markups reappear on their correct pages.

## 11. Cross-browser
- ☐ All of the above pass on **Chrome**.
- ☐ All of the above pass on **Edge**.

---

**Sign-off:** _tester ______  · Chrome build ______ · Edge build ______ · date _______
