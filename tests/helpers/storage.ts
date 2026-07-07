import type { Page, Worker } from "@playwright/test";

// chrome.storage is reachable from any extension page or the service worker.
// These wrappers keep the specs readable and centralise the `globalThis.chrome`
// cast (chrome isn't typed in the Node/TS test context).
type Ctx = Page | Worker;
type Area = "sync" | "local" | "managed";

export async function storageGet(ctx: Ctx, area: Area, keys: string | string[]): Promise<any> {
  return (ctx as any).evaluate(
    ([a, k]: [Area, string | string[]]) =>
      new Promise((resolve) => (globalThis as any).chrome.storage[a].get(k, resolve)),
    [area, keys],
  );
}

export async function storageSet(
  ctx: Ctx,
  area: "sync" | "local",
  obj: Record<string, unknown>,
): Promise<void> {
  return (ctx as any).evaluate(
    ([a, o]: [string, Record<string, unknown>]) =>
      new Promise<void>((resolve) =>
        (globalThis as any).chrome.storage[a].set(o, () => resolve()),
      ),
    [area, obj],
  );
}
