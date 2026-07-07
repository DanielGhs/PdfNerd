import { test, expect } from "../fixtures";

// Everything else in this suite depends on the extension actually taking
// over PDFs: the service worker boots, background.js registers the
// declarativeNetRequest redirect rules, and a served PDF renders in our
// viewer rather than Chrome's built-in one.
test("extension boots and a served PDF opens in the pdfNerd viewer", async ({
  extensionId,
  serviceWorker,
  context,
  viewerUrl,
  pdfServer,
}) => {
  expect(extensionId).toMatch(/^[a-p]{32}$/);

  const rules: any[] = await serviceWorker.evaluate(() =>
    (globalThis as any).chrome.declarativeNetRequest.getDynamicRules(),
  );
  expect(rules.length).toBeGreaterThan(0);

  const page = await context.newPage();
  await page.goto(viewerUrl(pdfServer.pdfUrl));
  await expect(page).toHaveTitle("pdfNerd");
  await page.waitForFunction(() => !!(window as any).PDFViewerApplication?.pdfDocument, undefined, {
    timeout: 30_000,
  });
});
