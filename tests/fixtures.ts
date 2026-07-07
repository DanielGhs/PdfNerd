import {
  test as base,
  expect,
  chromium,
  type BrowserContext,
  type Worker,
  type Page,
} from "@playwright/test";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import { startPdfServer, type PdfServer } from "./helpers/pdf-server";

// Repo root == the unpacked extension (tests/ lives one level down).
const EXT_PATH = path.resolve(__dirname, "..");

type WorkerFixtures = {
  pdfServer: PdfServer;
};

type TestFixtures = {
  context: BrowserContext;
  serviceWorker: Worker;
  extensionId: string;
  page: Page;
  viewerUrl: (fileUrl: string) => string;
};

export const test = base.extend<TestFixtures, WorkerFixtures>({
  // One local PDF server per worker (started once, reused across that worker's tests).
  pdfServer: [
    async ({}, use) => {
      const server = await startPdfServer();
      await use(server);
      await server.close();
    },
    { scope: "worker" },
  ],

  // MV3 extensions require a persistent context and headed Chromium. A fresh temp
  // profile per test isolates IndexedDB (spdf-handles) and chrome.storage so the
  // save-spec and recents tests never leak into each other.
  context: async ({}, use) => {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pdfnerd-e2e-"));
    const context = await chromium.launchPersistentContext(userDataDir, {
      headless: false,
      args: [
        `--disable-extensions-except=${EXT_PATH}`,
        `--load-extension=${EXT_PATH}`,
        "--no-first-run",
        "--no-default-browser-check",
      ],
    });
    await use(context);
    await context.close();
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  },

  // The background service worker. Also gates on background.js having registered
  // its declarativeNetRequest rules, so tests never race the cold start.
  serviceWorker: async ({ context }, use) => {
    let [sw] = context.serviceWorkers();
    if (!sw) sw = await context.waitForEvent("serviceworker");
    await expect
      .poll(
        () =>
          sw.evaluate(
            async () =>
              (await (globalThis as any).chrome.declarativeNetRequest.getDynamicRules())
                .length,
          ),
        { timeout: 15_000, message: "background.js never registered DNR rules" },
      )
      .toBeGreaterThan(0);
    await use(sw);
  },

  extensionId: async ({ serviceWorker }, use) => {
    await use(new URL(serviceWorker.url()).host);
  },

  page: async ({ context }, use) => {
    const page = context.pages()[0] ?? (await context.newPage());
    await use(page);
  },

  viewerUrl: async ({ extensionId }, use) => {
    await use(
      (fileUrl: string) =>
        `chrome-extension://${extensionId}/content/web/viewer.html?file=${encodeURIComponent(
          fileUrl,
        )}`,
    );
  },
});

export { expect };
