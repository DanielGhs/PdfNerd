import { test, expect } from "../fixtures";
import { installSaveMock } from "../helpers/save-mock";
import { waitViewerReady, triggerSave, selectRange } from "../helpers/viewer";
import type { Page, BrowserContext } from "@playwright/test";

// Full round trip for the three markup types pdfNerd ships: highlight is
// pdf.js's native editor; underline/strikethrough are markup-editor.js's
// custom overlay that bakes a Highlight-shaped object and patches its
// /Subtype on save (see that file's header comment for the trick). Each
// type must survive: create -> bake on save -> rehydrate on reopen -> stay
// editable -> stay deletable, all from a freshly reopened document (not the
// live in-memory editor state).

// pdf.js AnnotationType codes as delivered by page.getAnnotations() (the
// PARSED-file enum; markup-editor.js's TYPE_VARIANT uses the same numbers).
const TYPE = { HIGHLIGHT: 9, UNDERLINE: 10, STRIKEOUT: 12 };

function decode(bytes: number[]): string {
  return Buffer.from(bytes).toString("latin1");
}
async function savedBytes(page: Page): Promise<number[]> {
  return page.evaluate(() => (window as any).__spdf.lastBytes as number[]);
}

async function getAnnotations(page: Page, pageNumber = 1): Promise<any[]> {
  return page.evaluate(async (n) => {
    const app = (window as any).PDFViewerApplication;
    const p = await app.pdfDocument.getPage(n);
    return p.getAnnotations();
  }, pageNumber);
}

// "pdfNerd" (0-7) on line 1 -> highlight.
async function createHighlight(page: Page) {
  await selectRange(page, 0, 0, 7);
  await page.keyboard.press("Control+h");
  await expect.poll(() => page.locator(".highlightEditor").count()).toBeGreaterThan(0);
}

// "selectable" (8-18) on line 1 -> underline. Non-overlapping with the highlight range.
async function createUnderline(page: Page) {
  const before = await page.locator(".spdf-markup-layer polygon").count();
  await selectRange(page, 0, 8, 18);
  await page.keyboard.press("Control+u");
  await expect
    .poll(() => page.locator(".spdf-markup-layer polygon").count())
    .toBeGreaterThan(before);
}

// "second" (0-6) on line 2 -> strikethrough.
async function createStrikethrough(page: Page) {
  const before = await page.locator(".spdf-markup-layer polygon").count();
  await selectRange(page, 1, 0, 6);
  await page.keyboard.press("Control+Shift+U");
  await expect
    .poll(() => page.locator(".spdf-markup-layer polygon").count())
    .toBeGreaterThan(before);
}

// Real client-coordinate click (bypasses Playwright's "receives pointer
// events" actionability check, which the overlay polygons intentionally
// fail so hover/CSS doesn't fight them) so markup-editor.js's own hit-test
// selects the mark the same way a real user click does. boundingBox() can
// transiently return null right after a repaint, so poll rather than
// reading it once.
async function clickOverlayPolygon(page: Page, index: number) {
  const locator = page.locator(".spdf-markup-layer polygon");
  await expect.poll(() => locator.count()).toBeGreaterThan(index);
  let box: { x: number; y: number; width: number; height: number } | null = null;
  await expect
    .poll(async () => {
      box = await locator.nth(index).boundingBox();
      return !!box;
    })
    .toBe(true);
  await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2);
}

// Click a palette swatch in the (already open) markup colour popover and
// return the RGB triple it applies, read straight from its own swatch.
async function clickSwatch(page: Page, index: number): Promise<[number, number, number]> {
  const swatches = page.locator(".spdf-color-popover .spdf-swatch");
  await expect.poll(() => swatches.count()).toBeGreaterThan(index);
  const sw = swatches.nth(index);
  const bg = await sw.evaluate((el: HTMLElement) => el.style.backgroundColor);
  const m = /rgb\((\d+),\s*(\d+),\s*(\d+)\)/.exec(bg);
  if (!m) throw new Error("could not parse swatch colour: " + bg);
  await sw.click();
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

async function openFresh(context: BrowserContext, url: string): Promise<Page> {
  const page = await context.newPage();
  await page.goto(url);
  await waitViewerReady(page);
  return page;
}

test.describe("markup lifecycle: create, save, reopen, edit, delete", () => {
  test("highlight, underline, and strikethrough are all baked into the saved PDF", async ({
    context,
    viewerUrl,
    pdfServer,
  }) => {
    await installSaveMock(context, "accept");
    const page = await openFresh(context, viewerUrl(pdfServer.pdfUrl));

    await createHighlight(page);
    await createUnderline(page);
    await createStrikethrough(page);
    await triggerSave(page);

    const text = decode(await savedBytes(page));
    expect(text.includes("/Subtype /Highlight")).toBe(true);
    expect(text.includes("/Subtype /Underline")).toBe(true);
    expect(text.includes("/Subtype /StrikeOut")).toBe(true);
    expect(text.includes("zzSPDFmk")).toBe(false); // ASCII marker blanked after the patch
  });

  test("reopening the saved PDF rehydrates all three marks", async ({
    context,
    viewerUrl,
    pdfServer,
  }) => {
    await installSaveMock(context, "accept");
    const page = await openFresh(context, viewerUrl(pdfServer.pdfUrl));
    await createHighlight(page);
    await createUnderline(page);
    await createStrikethrough(page);
    await triggerSave(page);
    const bytes = await savedBytes(page);

    const reopened = await openFresh(context, viewerUrl(pdfServer.serveBytes(bytes)));
    const annots = await getAnnotations(reopened);
    const types = annots.map((a: any) => a.annotationType).sort();
    expect(types).toEqual([TYPE.HIGHLIGHT, TYPE.UNDERLINE, TYPE.STRIKEOUT].sort());

    // markup-editor.js's own rehydrateExisting() also picked underline/strike
    // back up as selectable overlay marks (highlight stays native).
    await expect
      .poll(() => reopened.locator(".spdf-markup-layer polygon").count())
      .toBeGreaterThanOrEqual(2);
  });

  test("underline and strikethrough can be recoloured after reopening", async ({
    context,
    viewerUrl,
    pdfServer,
  }) => {
    await installSaveMock(context, "accept");
    const page = await openFresh(context, viewerUrl(pdfServer.pdfUrl));
    await createUnderline(page);
    await createStrikethrough(page);
    await triggerSave(page);
    const bytes = await savedBytes(page);

    const reopened = await openFresh(context, viewerUrl(pdfServer.serveBytes(bytes)));
    await expect
      .poll(() => reopened.locator(".spdf-markup-layer polygon").count())
      .toBeGreaterThanOrEqual(2);

    // Select and recolour the first mark, then the second mark (neither is
    // deleted here, so both stay at their original indices), each to a
    // distinct colour picked straight from the palette popover. Escape is
    // markup-editor.js's own deselect key, unlike clicking viewer chrome.
    await clickOverlayPolygon(reopened, 0);
    const colorA = await clickSwatch(reopened, 1);
    await reopened.keyboard.press("Escape");
    await clickOverlayPolygon(reopened, 1);
    const colorB = await clickSwatch(reopened, 3);

    await triggerSave(reopened);
    const editedBytes = await savedBytes(reopened);

    const thirdOpen = await openFresh(context, viewerUrl(pdfServer.serveBytes(editedBytes)));
    const annots = await getAnnotations(thirdOpen);
    const marks = annots.filter(
      (a: any) => a.annotationType === TYPE.UNDERLINE || a.annotationType === TYPE.STRIKEOUT,
    );
    expect(marks.length).toBe(2);
    const gotColors = marks.map((a: any) => (a.color || []).join(",")).sort();
    const wantColors = [colorA.join(","), colorB.join(",")].sort();
    expect(gotColors).toEqual(wantColors);
  });

  test("highlight can be recoloured after reopening", async ({ context, viewerUrl, pdfServer }) => {
    await installSaveMock(context, "accept");
    const page = await openFresh(context, viewerUrl(pdfServer.pdfUrl));
    await createHighlight(page);
    await triggerSave(page);
    const bytes = await savedBytes(page);

    const reopened = await openFresh(context, viewerUrl(pdfServer.serveBytes(bytes)));
    // The page's own annotation layer must exist before a mode switch can
    // enable() it and convert the existing highlight into an editor.
    await reopened.waitForSelector(".page .annotationLayer", { timeout: 20_000 });
    // No selection -> Ctrl+H toggles the native highlight editor tool on,
    // which converts the existing highlight annotation into an editable
    // editor instance (pdf.js AnnotationEditorLayer.enable()).
    await reopened.keyboard.press("Control+h");
    await expect.poll(() => reopened.locator(".highlightEditor").count()).toBe(1);
    await reopened.locator(".highlightEditor").first().click();

    const newColor = "#3366cc";
    await reopened.evaluate((hex) => {
      (window as any).PDFViewerApplication.eventBus.dispatch("switchannotationeditorparams", {
        source: window,
        type: 31, // AnnotationEditorParamsType.HIGHLIGHT_COLOR
        value: hex,
      });
    }, newColor);

    await triggerSave(reopened);
    const editedBytes = await savedBytes(reopened);

    const thirdOpen = await openFresh(context, viewerUrl(pdfServer.serveBytes(editedBytes)));
    const annots = await getAnnotations(thirdOpen);
    const highlight = annots.find((a: any) => a.annotationType === TYPE.HIGHLIGHT);
    expect(highlight).toBeTruthy();
    expect((highlight.color || []).join(",")).toBe("51,102,204"); // #3366cc
  });

  test("underline and strikethrough can be deleted after reopening", async ({
    context,
    viewerUrl,
    pdfServer,
  }) => {
    await installSaveMock(context, "accept");
    const page = await openFresh(context, viewerUrl(pdfServer.pdfUrl));
    await createUnderline(page);
    await createStrikethrough(page);
    await triggerSave(page);
    const bytes = await savedBytes(page);

    const reopened = await openFresh(context, viewerUrl(pdfServer.serveBytes(bytes)));
    await expect
      .poll(() => reopened.locator(".spdf-markup-layer polygon").count())
      .toBeGreaterThanOrEqual(2);

    // Deleting shrinks the registry (and its polygons) immediately, so the
    // remaining mark is always back at index 0 for the second delete.
    await clickOverlayPolygon(reopened, 0);
    await reopened.keyboard.press("Delete");
    await expect
      .poll(() => reopened.locator(".spdf-markup-layer polygon").count())
      .toBe(1);
    await clickOverlayPolygon(reopened, 0);
    await reopened.keyboard.press("Delete");
    await expect
      .poll(() => reopened.locator(".spdf-markup-layer polygon").count())
      .toBe(0);

    await triggerSave(reopened);
    const editedBytes = await savedBytes(reopened);

    const thirdOpen = await openFresh(context, viewerUrl(pdfServer.serveBytes(editedBytes)));
    const annots = await getAnnotations(thirdOpen);
    const marks = annots.filter(
      (a: any) => a.annotationType === TYPE.UNDERLINE || a.annotationType === TYPE.STRIKEOUT,
    );
    expect(marks.length).toBe(0);
  });

  test("highlight can be deleted after reopening", async ({ context, viewerUrl, pdfServer }) => {
    await installSaveMock(context, "accept");
    const page = await openFresh(context, viewerUrl(pdfServer.pdfUrl));
    await createHighlight(page);
    await triggerSave(page);
    const bytes = await savedBytes(page);

    const reopened = await openFresh(context, viewerUrl(pdfServer.serveBytes(bytes)));
    await reopened.waitForSelector(".page .annotationLayer", { timeout: 20_000 });
    await reopened.keyboard.press("Control+h");
    await expect.poll(() => reopened.locator(".highlightEditor").count()).toBe(1);
    await reopened.locator(".highlightEditor").first().click();
    // pdf.js's own keyboard manager handles Delete/Backspace for a selected
    // editor whenever our own handler defers (it only acts in MODE_NONE).
    await reopened.keyboard.press("Delete");

    await triggerSave(reopened);
    const editedBytes = await savedBytes(reopened);

    const thirdOpen = await openFresh(context, viewerUrl(pdfServer.serveBytes(editedBytes)));
    const annots = await getAnnotations(thirdOpen);
    expect(annots.some((a: any) => a.annotationType === TYPE.HIGHLIGHT)).toBe(false);
  });

  test("an edited mark survives a second reopen and can be edited again", async ({
    context,
    viewerUrl,
    pdfServer,
  }) => {
    await installSaveMock(context, "accept");
    const page = await openFresh(context, viewerUrl(pdfServer.pdfUrl));
    await createUnderline(page);
    await triggerSave(page);
    const gen1 = await savedBytes(page);

    // Generation 2: reopen, recolour once, save.
    const gen2Page = await openFresh(context, viewerUrl(pdfServer.serveBytes(gen1)));
    await expect
      .poll(() => gen2Page.locator(".spdf-markup-layer polygon").count())
      .toBeGreaterThanOrEqual(1);
    await clickOverlayPolygon(gen2Page, 0);
    const colorA = await clickSwatch(gen2Page, 1);
    await triggerSave(gen2Page);
    const gen2Bytes = await savedBytes(gen2Page);

    const gen2Check = await openFresh(context, viewerUrl(pdfServer.serveBytes(gen2Bytes)));
    const gen2Annots = await getAnnotations(gen2Check);
    const gen2Mark = gen2Annots.find((a: any) => a.annotationType === TYPE.UNDERLINE);
    expect((gen2Mark.color || []).join(",")).toBe(colorA.join(","));

    // Generation 3: reopen that already-edited mark and recolour it again.
    const gen3Page = await openFresh(context, viewerUrl(pdfServer.serveBytes(gen2Bytes)));
    await expect
      .poll(() => gen3Page.locator(".spdf-markup-layer polygon").count())
      .toBeGreaterThanOrEqual(1);
    await clickOverlayPolygon(gen3Page, 0);
    const colorB = await clickSwatch(gen3Page, 3);
    expect(colorB.join(",")).not.toBe(colorA.join(","));
    await triggerSave(gen3Page);
    const gen3Bytes = await savedBytes(gen3Page);

    const gen3Check = await openFresh(context, viewerUrl(pdfServer.serveBytes(gen3Bytes)));
    const gen3Annots = await getAnnotations(gen3Check);
    const gen3Mark = gen3Annots.find((a: any) => a.annotationType === TYPE.UNDERLINE);
    expect(gen3Annots.filter((a: any) => a.annotationType === TYPE.UNDERLINE).length).toBe(1);
    expect((gen3Mark.color || []).join(",")).toBe(colorB.join(","));
  });

  test("multi-page, multi-mark round trip: two underlines on page 1 and one strikethrough on page 3", async ({
    context,
    viewerUrl,
    pdfServer,
  }) => {
    // Automates MANUAL-CHECKLIST item 10. Also probes the patchTail multi-hit
    // path: two underlines on the same page produce two /Subtype patches in one
    // save, and a strikethrough on a different page exercises the cross-page
    // annotation flow without the marks interfering with each other.
    await installSaveMock(context, "accept");
    const page = await openFresh(context, viewerUrl(pdfServer.threeUrl));

    // Page 1: two non-overlapping underlines. "pdfNerd" (0-7) and "selectable"
    // (8-18) share span 0 of the first page's textLayer.
    const polysBefore = await page.locator(".spdf-markup-layer polygon").count();
    await selectRange(page, 0, 0, 7);
    await page.keyboard.press("Control+u");
    await expect
      .poll(() => page.locator(".spdf-markup-layer polygon").count())
      .toBeGreaterThan(polysBefore);
    const afterFirst = await page.locator(".spdf-markup-layer polygon").count();

    await selectRange(page, 0, 8, 18);
    await page.keyboard.press("Control+u");
    await expect
      .poll(() => page.locator(".spdf-markup-layer polygon").count())
      .toBeGreaterThan(afterFirst);

    // Navigate to page 3 so its textLayer renders, then add a strikethrough.
    // PDFViewerApplication.page is 1-indexed; waitForSelector scopes to the
    // page[data-page-number="3"] container to avoid matching page 1's spans.
    await page.evaluate(() => {
      (window as any).PDFViewerApplication.page = 3;
    });
    await page.waitForSelector('[data-page-number="3"] .textLayer span', { timeout: 20_000 });

    // selectRange uses document.querySelectorAll(".textLayer span") which now
    // includes spans from all rendered pages. Spans are ordered by DOM position
    // (page 1, then 2, then 3); page 3 starts at the first span belonging to
    // its textLayer. Use a high index (40) — the fixture has 4 spans per page
    // (two lines × 2 text-run chunks), so page 3 starts around index 8; 40
    // safely lands inside the rendered page-3 layer at some valid span.
    const page3SpanCount = await page.evaluate(
      () =>
        document.querySelectorAll('[data-page-number="3"] .textLayer span').length,
    );
    // Total spans across all rendered pages; page 3's first span is right after
    // the spans from pages 1–2.
    const totalSpans = await page.evaluate(
      () => document.querySelectorAll(".textLayer span").length,
    );
    // Pick the first span of page 3: offset = totalSpans - page3SpanCount.
    const page3Start = totalSpans - page3SpanCount;

    const polysBeforePage3 = await page.locator(".spdf-markup-layer polygon").count();
    await selectRange(page, page3Start, 0, 6); // "second" (0-6) on page 3's line 2
    await page.keyboard.press("Control+Shift+U");
    await expect
      .poll(() => page.locator(".spdf-markup-layer polygon").count())
      .toBeGreaterThan(polysBeforePage3);

    await triggerSave(page);
    const bytes = await savedBytes(page);

    // The zzSPDFmk ASCII marker must be blanked by patchTail after each save,
    // across ALL subtype patches including the multi-hit page-1 pair.
    const text = decode(bytes);
    expect(text.includes("zzSPDFmk")).toBe(false);

    // Reopen the saved bytes and verify annotation shape on each page.
    const reopened = await openFresh(context, viewerUrl(pdfServer.serveBytes(bytes)));

    const page1Annots = await getAnnotations(reopened, 1);
    const page1Underlines = page1Annots.filter(
      (a: any) => a.annotationType === TYPE.UNDERLINE,
    );
    expect(page1Underlines.length).toBe(2);
    // No leftover /Highlight-subtyped marks of ours: the raw bytes must not
    // contain "zzSPDFmk" and getAnnotations must show no HIGHLIGHT from us
    // (pdf.js native highlights are TYPE.HIGHLIGHT too, but we created none).
    const page1Highlights = page1Annots.filter(
      (a: any) => a.annotationType === TYPE.HIGHLIGHT,
    );
    expect(page1Highlights.length).toBe(0);

    const page3Annots = await getAnnotations(reopened, 3);
    const page3Strikeouts = page3Annots.filter(
      (a: any) => a.annotationType === TYPE.STRIKEOUT,
    );
    expect(page3Strikeouts.length).toBe(1);
  });
});
