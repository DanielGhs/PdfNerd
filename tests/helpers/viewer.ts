import { expect, type Page } from "@playwright/test";

// Wait until pdf.js has a document loaded AND inplace-save.js has installed its
// override. Checking only `typeof app.save === "function"` is a trap: pdf.js's
// NATIVE save is already a function before our patch runs, so an early save would
// hit native download instead of our in-place logic (a real race, seen on the
// second page of a context). Our patch reroutes downloadOrSave/download to call
// `app.save()`, so we poll for that marker in the function source.
export async function waitViewerReady(page: Page): Promise<void> {
  await page.waitForFunction(
    () => {
      const app = (window as any).PDFViewerApplication;
      return !!(
        app &&
        app.pdfDocument &&
        typeof app.save === "function" &&
        typeof app.downloadOrSave === "function" &&
        String(app.downloadOrSave).includes("app.save()")
      );
    },
    undefined,
    { timeout: 30_000 },
  );
}

// Trigger a save deterministically (the same entry point Ctrl+S and the toolbar
// button reach). save-inplace.spec.ts "first save shows the picker once…" drives
// the real Ctrl+S keybinding; every other test uses this helper for determinism.
export async function triggerSave(page: Page): Promise<void> {
  await page.evaluate(() => (window as any).PDFViewerApplication.save());
  await page.waitForTimeout(50);
}

// Did OUR viewer take over this navigation? pdf.js renames the tab to the PDF's
// filename once loaded, so the "pdfNerd" title is only briefly true — instead we
// detect that the page settled on our extension origin with pdf.js live. Chrome's
// own built-in viewer (the not-taken-over case) stays on the http origin and has
// no PDFViewerApplication.
export async function didViewerTakeOver(page: Page, extensionId: string): Promise<boolean> {
  try {
    await expect
      .poll(
        async () => {
          if (!page.url().startsWith(`chrome-extension://${extensionId}/`)) return false;
          return page.evaluate(() => !!(window as any).PDFViewerApplication).catch(() => false);
        },
        { timeout: 9_000 },
      )
      .toBe(true);
    return true;
  } catch {
    return false;
  }
}

// Select a text range inside the viewer's textLayer by span index and character
// offsets. Used by markup specs to create highlights/underlines/strikethroughs
// without synthesising mouse events. Waits for the textLayer to exist first so
// callers don't need a separate waitForSelector before calling this.
//
// Unlike the session-persistence copy (which omitted the waitForSelector and was
// therefore fragile on the second page of a context), this version always gates
// on the layer being present before touching the DOM.
export async function selectRange(
  page: Page,
  spanIndex: number,
  startOffset: number,
  endOffset: number,
): Promise<void> {
  await page.waitForSelector(".textLayer span", { timeout: 20_000 });
  await page.evaluate(
    ({ spanIndex, startOffset, endOffset }) => {
      const spans = document.querySelectorAll(".textLayer span");
      const span = spans[Math.min(spanIndex, spans.length - 1)];
      const node = span.firstChild || span;
      const len = (node.textContent || "").length;
      const range = document.createRange();
      range.setStart(node, Math.min(startOffset, len));
      range.setEnd(node, Math.min(endOffset, len));
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
    },
    { spanIndex, startOffset, endOffset },
  );
}
