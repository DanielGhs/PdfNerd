import { test, expect } from "../fixtures";
import { waitViewerReady, didViewerTakeOver } from "../helpers/viewer";

// DNR takeover matrix: every combination of Content-Type / Content-Disposition
// that the pdf-server exposes is tested here. The intended behaviour for each
// route is documented in tests/helpers/pdf-server.ts lines 70-77 and drives
// the assertions below — assertions are NOT weakened to force green.
//
// Some responses (attachment disposition, octet-stream without .pdf name) may
// cause the browser to trigger a download rather than a navigation, so
// page.goto() can throw a net::ERR_ABORTED or similar; we wrap those calls so
// a thrown navigation still results in a meaningful takeover assertion.
//
// getParentOrigin regression lock: a capture-group bug once made the background
// script respond `undefined` instead of the origin string, silently disabling
// the local-file embedding guard. We pin the response shape here so that class
// of regression is caught immediately.

test.describe("DNR takeover matrix", () => {
  test("plain application/pdf is taken over by the viewer", async ({
    page,
    extensionId,
    serviceWorker,
    pdfServer,
  }) => {
    // application/pdf + .pdf name: the DNR redirect rule must fire and our
    // viewer must render the document.
    await page.goto(pdfServer.url + "/pdf/plain.pdf");
    const tookOver = await didViewerTakeOver(page, extensionId);
    expect(tookOver).toBe(true);
  });

  test("octet-stream with .pdf filename is taken over by the viewer", async ({
    page,
    extensionId,
    serviceWorker,
    pdfServer,
  }) => {
    // application/octet-stream + .pdf suffix: the DNR rule matches on filename
    // extension even when the MIME type is generic. Should still redirect.
    await page.goto(pdfServer.url + "/pdf/octet.pdf");
    const tookOver = await didViewerTakeOver(page, extensionId);
    expect(tookOver).toBe(true);
  });

  test("attachment disposition pdf is taken over by the viewer", async ({
    page,
    extensionId,
    serviceWorker,
    pdfServer,
  }) => {
    // Content-Disposition: attachment causes Chrome to trigger a download for
    // the top-level navigation. The DNR redirect intercepts the request before
    // the response arrives, so our rule fires and the viewer takes over.
    // page.goto() may throw net::ERR_ABORTED if the browser aborts the
    // navigation after the redirect; catch that and still check the result.
    try {
      await page.goto(pdfServer.url + "/pdf/attach.pdf");
    } catch {
      // Navigation was aborted — check if the viewer loaded anyway via URL/eval.
    }
    const tookOver = await didViewerTakeOver(page, extensionId);
    expect(tookOver).toBe(true);
  });

  test("octet-stream with no .pdf extension and no disposition is NOT taken over", async ({
    page,
    extensionId,
    serviceWorker,
    pdfServer,
  }) => {
    // application/octet-stream + no .pdf extension + no disposition: the DNR
    // rule has no signal to act on, so the browser handles it as a generic
    // download. Our viewer must NOT intercept this.
    try {
      await page.goto(pdfServer.url + "/pdf/nodisp.bin");
    } catch {
      // Generic binary — browser may trigger a download and abort the navigation.
    }
    const tookOver = await didViewerTakeOver(page, extensionId);
    expect(tookOver).toBe(false);
  });
});

test.describe("getParentOrigin regression lock", () => {
  test("getParentOrigin from a top-level viewer tab returns the extension origin string", async ({
    page,
    extensionId,
    serviceWorker,
    viewerUrl,
    pdfServer,
  }) => {
    // The background script's getParentOrigin handler extracts the origin via
    // /^[^:]+:\/\/[^/]+/.exec(parentUrl) and responds with origin[0]. A
    // previous capture-group bug made the handler respond `undefined` (the
    // falsy case of the branch), silently disabling the local-file embedding
    // guard in chromecom.js. This test pins the response to the correct string.
    //
    // For a top-level viewer tab, sender.tab.url is the viewer's own URL
    // (chrome-extension://<id>/content/web/viewer.html?…), so the extracted
    // origin is "chrome-extension://<extensionId>".
    await page.goto(viewerUrl(pdfServer.pdfUrl));
    await waitViewerReady(page);

    const origin = await page.evaluate(
      () =>
        new Promise<string>((resolve, reject) => {
          (window as any).chrome.runtime.sendMessage(
            { action: "getParentOrigin" },
            (response: string) => {
              if ((window as any).chrome.runtime.lastError) {
                reject(new Error((window as any).chrome.runtime.lastError.message));
              } else {
                resolve(response);
              }
            },
          );
        }),
    );

    expect(origin).toBe(`chrome-extension://${extensionId}`);
  });
});
