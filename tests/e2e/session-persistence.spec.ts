import { test, expect, chromium, type BrowserContext, type Worker } from "@playwright/test";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import { startPdfServer, type PdfServer } from "../helpers/pdf-server";
import { installSaveMock } from "../helpers/save-mock";
import { waitViewerReady, triggerSave, selectRange } from "../helpers/viewer";
import { storageGet, storageSet } from "../helpers/storage";

// Unlike every other spec (which gets a fresh temp profile per test via
// tests/fixtures.ts), these two tests manage their OWN persistent profile so
// they can close the browser entirely and relaunch it against the SAME
// userDataDir — a real simulation of "quit and reopen the browser", which is
// the only way to honestly test that a save handle / setting survives a
// session boundary rather than just a new tab in the same session.
//
// Caveat: Chrome's real native "Allow on every visit" permission prompt
// cannot be driven by Playwright. The save mock's queryPermission() always
// resolves "granted", so this proves pdfNerd's side of the contract (handle
// stored, permission re-checked, reused silently on a grant) — the raw
// browser permission-prompt UX is covered by tests/MANUAL-CHECKLIST.md.

const EXT_PATH = path.resolve(__dirname, "..", "..");

async function launchExtension(userDataDir: string): Promise<{
  context: BrowserContext;
  serviceWorker: Worker;
  extensionId: string;
}> {
  const context = await chromium.launchPersistentContext(userDataDir, {
    headless: false,
    args: [
      `--disable-extensions-except=${EXT_PATH}`,
      `--load-extension=${EXT_PATH}`,
      "--no-first-run",
      "--no-default-browser-check",
    ],
  });
  let sw = context.serviceWorkers()[0];
  if (!sw) sw = await context.waitForEvent("serviceworker");
  await expect
    .poll(
      () =>
        sw.evaluate(
          async () =>
            (await (globalThis as any).chrome.declarativeNetRequest.getDynamicRules()).length,
        ),
      { timeout: 15_000, message: "background.js never registered DNR rules" },
    )
    .toBeGreaterThan(0);
  return { context, serviceWorker: sw, extensionId: new URL(sw.url()).host };
}

function viewerUrlFor(extensionId: string, fileUrl: string): string {
  return `chrome-extension://${extensionId}/content/web/viewer.html?file=${encodeURIComponent(fileUrl)}`;
}

test.describe("persistence across a simulated browser restart", () => {
  let userDataDir: string;
  let pdfServer: PdfServer;

  test.beforeAll(async () => {
    pdfServer = await startPdfServer();
  });
  test.afterAll(async () => {
    await pdfServer.close();
  });
  test.beforeEach(() => {
    userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pdfnerd-restart-"));
  });
  test.afterEach(() => {
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  });

  test("a save handle persists across a restart and saves with zero re-prompt", async () => {
    const s1 = await launchExtension(userDataDir);
    await installSaveMock(s1.context, "accept");
    const page1 = await s1.context.newPage();
    await page1.goto(viewerUrlFor(s1.extensionId, pdfServer.pdfUrl));
    await waitViewerReady(page1);
    await triggerSave(page1);
    expect(await page1.evaluate(() => (window as any).__spdf.pickerCalls)).toBe(1);
    await s1.context.close();

    const s2 = await launchExtension(userDataDir);
    await installSaveMock(s2.context, "accept");
    const page2 = await s2.context.newPage();
    await page2.goto(viewerUrlFor(s2.extensionId, pdfServer.pdfUrl));
    await waitViewerReady(page2);
    await triggerSave(page2);
    // Handle read back from IndexedDB (real, on-disk across the restart) and
    // permission re-granted -> no picker at all this time.
    expect(await page2.evaluate(() => (window as any).__spdf.pickerCalls)).toBe(0);
    expect(await page2.evaluate(() => (window as any).__spdf.writes.length)).toBe(1);
    await s2.context.close();
  });

  test("highlight colour, markup colour, and a remapped shortcut survive a restart", async () => {
    const HIGHLIGHT_HEX = "#112233"; // -> [17, 34, 51]
    const UNDERLINE_HEX = "#445566"; // -> [68, 85, 102]
    const REMAPPED_TEXTBOX = "Ctrl+Alt+B"; // default is Ctrl+B

    const s1 = await launchExtension(userDataDir);
    await storageSet(s1.serviceWorker, "sync", {
      spdfHighlightColor: HIGHLIGHT_HEX,
      spdfMarkupColors: JSON.stringify({ underline: UNDERLINE_HEX }),
      spdfShortcuts: JSON.stringify({ textbox: REMAPPED_TEXTBOX }),
    });
    await s1.context.close();

    const s2 = await launchExtension(userDataDir);
    // Confirm the values themselves survived the restart in chrome.storage.
    const stored = await storageGet(s2.serviceWorker, "sync", [
      "spdfHighlightColor",
      "spdfMarkupColors",
      "spdfShortcuts",
    ]);
    expect(stored.spdfHighlightColor).toBe(HIGHLIGHT_HEX);
    expect(JSON.parse(stored.spdfMarkupColors).underline).toBe(UNDERLINE_HEX);
    expect(JSON.parse(stored.spdfShortcuts).textbox).toBe(REMAPPED_TEXTBOX);

    // Confirm the viewer actually APPLIES them on a fresh load, not just that
    // storage kept the bytes.
    await installSaveMock(s2.context, "accept");
    const page = await s2.context.newPage();
    await page.goto(viewerUrlFor(s2.extensionId, pdfServer.pdfUrl));
    await waitViewerReady(page);

    // The old default textbox shortcut (Ctrl+B) must no longer fire...
    await page.keyboard.press("Control+b");
    expect(
      await page.evaluate(() => (window as any).PDFViewerApplication.pdfViewer.annotationEditorMode),
    ).toBe(0); // MODE_NONE

    // ...only the remapped one does.
    await page.keyboard.press("Control+Alt+b");
    await expect
      .poll(() =>
        page.evaluate(() => (window as any).PDFViewerApplication.pdfViewer.annotationEditorMode),
      )
      .toBe(3); // MODE_FREETEXT
    await page.keyboard.press("Control+Alt+b"); // toggle back off before markup tests below

    // Highlight created from the persisted default colour.
    await page.waitForSelector(".textLayer span", { timeout: 20_000 });
    await selectRange(page, 0, 0, 7); // "pdfNerd"
    await page.keyboard.press("Control+h");
    await expect.poll(() => page.locator(".highlightEditor").count()).toBeGreaterThan(0);

    // Underline created from the persisted per-tool colour.
    await selectRange(page, 0, 8, 18); // "selectable"
    await page.keyboard.press("Control+u");
    await expect.poll(() => page.locator(".spdf-markup-layer polygon").count()).toBeGreaterThan(0);

    await triggerSave(page);
    const bytes = await page.evaluate(() => (window as any).__spdf.lastBytes as number[]);

    const reopened = await s2.context.newPage();
    await reopened.goto(viewerUrlFor(s2.extensionId, pdfServer.serveBytes(bytes)));
    await waitViewerReady(reopened);
    const annots = await reopened.evaluate(async () => {
      const app = (window as any).PDFViewerApplication;
      const p = await app.pdfDocument.getPage(1);
      return p.getAnnotations();
    });
    const highlight = annots.find((a: any) => a.annotationType === 9);
    const underline = annots.find((a: any) => a.annotationType === 10);
    expect((highlight?.color || []).join(",")).toBe("17,34,51");
    expect((underline?.color || []).join(",")).toBe("68,85,102");

    await s2.context.close();
  });
});

