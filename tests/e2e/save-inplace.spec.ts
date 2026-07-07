import { test, expect } from "../fixtures";
import { installSaveMock, readIdbHandle, seedDeniedHandle } from "../helpers/save-mock";
import { waitViewerReady, triggerSave } from "../helpers/viewer";

// The save-in-place contract: one picker on first save + a persisted handle,
// silent reuse thereafter, cancel = nothing written. Cross-session reuse (no
// picker on a REAL browser restart) lives in session-persistence.spec.ts.
const pickerCalls = (p: any) => p.evaluate(() => (window as any).__spdf.pickerCalls);
const writeCount = (p: any) => p.evaluate(() => (window as any).__spdf.writes.length);

test.describe("Ctrl+S save-in-place", () => {
  test("first save shows the picker once and persists the handle", async ({
    context,
    viewerUrl,
    pdfServer,
  }) => {
    // This test drives the REAL Ctrl+S keybinding. All other tests in this
    // file use triggerSave() for determinism; this one is the keybinding
    // regression lock (see tests/helpers/viewer.ts: triggerSave comment).
    await installSaveMock(context, "accept");
    const page = await context.newPage();
    await page.goto(viewerUrl(pdfServer.pdfUrl));
    await waitViewerReady(page);

    // Click into the viewer canvas so the keyboard event lands on the page
    // and not on the browser chrome. viewer.html's #viewerContainer is the
    // reliable focus target; clicking it should not scroll or activate editors.
    await page.click("#viewerContainer");
    await page.keyboard.press("Control+s");
    // The save path is async (serialises the PDF, writes the file). Give it
    // a moment before asserting — consistent with the waitForTimeout in other
    // tests that use triggerSave.
    await page.waitForTimeout(200);

    expect(await pickerCalls(page)).toBe(1);
    expect(await writeCount(page)).toBe(1);
    const stored = await readIdbHandle(page, pdfServer.pdfUrl);
    expect(stored?.__spdfMockHandle).toBe(true); // handle persisted, keyed by the PDF URL
    await expect(page.locator("#__inplaceToast")).toContainText(/Saved/);
  });

  test("later saves reuse the handle without re-prompting", async ({
    context,
    viewerUrl,
    pdfServer,
  }) => {
    await installSaveMock(context, "accept");
    const page = await context.newPage();
    await page.goto(viewerUrl(pdfServer.pdfUrl));
    await waitViewerReady(page);

    await triggerSave(page);
    await triggerSave(page);
    await triggerSave(page);

    expect(await pickerCalls(page)).toBe(1); // still just the one, ever
    expect(await writeCount(page)).toBe(3);
  });

  test("cancel writes nothing and leaves no stray download", async ({
    context,
    viewerUrl,
    pdfServer,
  }) => {
    await installSaveMock(context, "abort");
    const page = await context.newPage();
    const downloads: string[] = [];
    page.on("download", (d) => {
      downloads.push(d.suggestedFilename());
      d.cancel().catch(() => {});
    });
    await page.goto(viewerUrl(pdfServer.pdfUrl));
    await waitViewerReady(page);

    await triggerSave(page);

    expect(await pickerCalls(page)).toBe(1);
    expect(await writeCount(page)).toBe(0);
    await page.waitForTimeout(300);
    expect(downloads).toEqual([]); // no stray copy
    expect(await page.locator("#__inplaceToast").count()).toBe(0); // silent
  });

  test("write failure downloads a copy, shows the warning toast, and purges the handle", async ({
    context,
    viewerUrl,
    pdfServer,
  }) => {
    // writeFail mode: showSaveFilePicker succeeds (pickerCalls = 1), the
    // handle is stored in IDB, then createWritable() throws NotAllowedError.
    // inplace-save.js catches the write error, calls forgetHandle() (IDB delete),
    // fires downloadManager.download() (triggers a "download" event), and shows
    // the red warning toast. The handle is purged so the next save re-picks.
    await installSaveMock(context, "writeFail");
    const page = await context.newPage();

    const downloads: string[] = [];
    page.on("download", (d) => {
      downloads.push(d.suggestedFilename());
      d.cancel().catch(() => {});
    });

    await page.goto(viewerUrl(pdfServer.pdfUrl));
    await waitViewerReady(page);

    await triggerSave(page);
    await page.waitForTimeout(300);

    // Picker was called once (the handle was obtained before the write was attempted).
    expect(await pickerCalls(page)).toBe(1);

    // createWritable was called once, then threw — no bytes were written.
    expect(
      await page.evaluate(() => (window as any).__spdf.createWritableCalls),
    ).toBe(1);
    expect(await writeCount(page)).toBe(0);

    // inplace-save.js falls back to downloadManager.download() on write failure.
    expect(downloads.length).toBeGreaterThan(0);

    // The warning toast appears with a red background and the failure text.
    const toast = page.locator("#__inplaceToast");
    await expect(toast).toContainText(/Couldn't write to the file/);
    // The toast background is red (#c62828 -> rgb(198, 40, 40)).
    await expect(toast).toHaveCSS("background-color", "rgb(198, 40, 40)");

    // forgetHandle() deleted the IDB record — the next save re-prompts.
    const storedAfter = await readIdbHandle(page, pdfServer.pdfUrl);
    expect(storedAfter).toBeNull();
  });

  test("denied-permission handle is rejected and a fresh pick succeeds", async ({
    context,
    viewerUrl,
    pdfServer,
  }) => {
    // Seed a stale IDB handle whose queryPermission/requestPermission return
    // "denied" before any save. inplace-save.js reads the stored handle, calls
    // ensurePermission() (queryPermission → "denied", requestPermission →
    // "denied"), then falls through to showSaveFilePicker for a fresh pick.
    // Net effect: pickerCalls === 1 (the re-pick), write succeeds, a new
    // handle is stored.
    await installSaveMock(context, "accept");

    const page = await context.newPage();
    await page.goto(viewerUrl(pdfServer.pdfUrl));
    await waitViewerReady(page);

    // Seed the denied handle AFTER the page is ready (so our IDB patch is
    // active) but BEFORE the save gesture.
    await seedDeniedHandle(page, pdfServer.pdfUrl);

    await triggerSave(page);
    await page.waitForTimeout(200);

    // The stale handle was denied, so a re-pick happened exactly once.
    expect(await pickerCalls(page)).toBe(1);
    // The write went through — one byte capture.
    expect(await writeCount(page)).toBe(1);

    // The fresh handle was stored (the denied handle was replaced).
    const storedAfter = await readIdbHandle(page, pdfServer.pdfUrl);
    expect(storedAfter?.__spdfMockHandle).toBe(true);
    // Confirm it is the granted mock (queryPermission would return "granted").
    expect(storedAfter?.queryPermission).toBeUndefined(); // methods stripped by structured clone
    // Success toast.
    await expect(page.locator("#__inplaceToast")).toContainText(/Saved/);
  });
});
