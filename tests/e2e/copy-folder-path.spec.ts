import { test, expect } from "../fixtures";
import { waitViewerReady } from "../helpers/viewer";

// The toolbar "Copy Folder Path" button (inplace-save.js) extracts the Windows
// folder path of the wrapped file:/// URL and puts it on the clipboard.
test("Copy Folder Path button copies the Windows folder path and toasts", async ({
  context,
  pdfServer,
  viewerUrl,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const page = await context.newPage();
  await page.goto(viewerUrl(pdfServer.pdfUrl));
  await waitViewerReady(page);

  const btn = page.locator("#spdfCopyFolderPathButton");
  await expect(btn).toBeVisible();

  // Simulate the extension-wrapped local-file URL shape seen in the wild:
  //   extension://<id>/file:///C:/Users/.../<name>.pdf
  // (the real location.href is rewritten by chromecom; getWindowsFolderPath
  // searches for "file:///" anywhere in the string, so we override href via
  // defineGetter on a copy — simplest deterministic hook is to click with a
  // stubbed extraction source).
  await page.evaluate(() => {
    (window as any).__spdfTestHref =
      "extension://niagchckamabdaigfnpkbfhfjifilkne/file:///C:/Users/Daniel%20Ghoussoub/Documents/Accademia%20Alfonsiana/2026-2029%EF%BD%9CDottorato/Preparation%20phase/AI%20Tasks/Creative%20Conscience/Unified%20Report%20on%20Creative%20Conscience%20(claude+qwen).pdf";
  });

  // For the served http PDF there is no file:/// in the live URL, so the
  // button reports "no local folder path" — verify that guard first.
  await btn.click();
  await expect(page.locator("#__inplaceToast")).toContainText(
    "no local folder path",
  );

  // Now exercise the extraction + clipboard end-to-end by invoking the same
  // code path against the wrapped URL. The button's handler reads
  // window.location.href then falls back to docUrl; instead of forging either,
  // drive the documented contract directly: re-open the viewer pointed at a
  // file:/// URL through the ?file= parameter (docUrl fallback).
  const fileUrl =
    "file:///C:/Users/Daniel%20Ghoussoub/Documents/Accademia%20Alfonsiana/" +
    "2026-2029%EF%BD%9CDottorato/Preparation%20phase/AI%20Tasks/" +
    "Creative%20Conscience/Unified%20Report%20on%20Creative%20Conscience%20(claude+qwen).pdf";
  const page2 = await context.newPage();
  await page2.goto(viewerUrl(fileUrl)).catch(() => {});
  // The file does not exist on this machine, so the PDF load fails; the
  // toolbar and our classic script are still live. Wait for the patch marker.
  await page2
    .waitForFunction(
      () =>
        typeof (window as any).PDFViewerApplication?.downloadOrSave ===
          "function" &&
        String((window as any).PDFViewerApplication.downloadOrSave).includes(
          "app.save()",
        ),
      undefined,
      { timeout: 30_000 },
    )
    .catch(() => {});

  await page2.locator("#spdfCopyFolderPathButton").click();
  await expect(page2.locator("#__inplaceToast")).toContainText(
    "Folder path copied!",
  );
  const clip = await page2.evaluate(() => navigator.clipboard.readText());
  expect(clip).toBe(
    "C:\\Users\\Daniel Ghoussoub\\Documents\\Accademia Alfonsiana\\" +
      "2026-2029\uFF5CDottorato\\Preparation phase\\AI Tasks\\Creative Conscience\\",
  );
});
