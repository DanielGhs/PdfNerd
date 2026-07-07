import { defineConfig } from "@playwright/test";

// Dev-only E2E config for the pdfNerd extension. The MV3 service worker only
// runs in headed Chromium (or --headless=new), so every project is headed and
// CI drives it under xvfb. Extensions require a persistent context, so the
// context is built by hand in tests/fixtures.ts rather than via `use`.
export default defineConfig({
  testDir: "./tests/e2e",
  fullyParallel: false, // each test boots its own persistent context + service worker (see tests/fixtures.ts); keep tests within a file serial, parallelism comes from workers across files
  workers: process.env.CI ? 2 : 4,
  retries: process.env.CI ? 1 : 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [["list"], ["html", { open: "never" }]],
  use: {
    trace: "on-first-retry",
    video: "retain-on-failure",
  },
});
