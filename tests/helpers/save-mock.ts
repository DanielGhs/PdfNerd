import type { BrowserContext, Page } from "@playwright/test";

// Playwright can't drive the native File System Access "Save As" dialog, so we
// stub window.showSaveFilePicker before any page script runs (addInitScript runs
// before the viewer's classic <script> tags). Bytes written via createWritable()
// are captured on window.__spdf so specs can assert what was saved.
//
//   accept    -> picker returns a mock handle; writes succeed and are captured
//   abort     -> picker throws AbortError (models the user cancelling)
//   writeFail -> picker succeeds but createWritable() throws (models a moved /
//                deleted file or revoked permission -> download fallback path)
export type SaveMode = "accept" | "abort" | "writeFail";

export type SpdfProbe = {
  pickerCalls: number;
  writes: number[][]; // each write's bytes as a plain array (serialisable)
  lastBytes: number[] | null;
  lastPickerOpts: { suggestedName?: string; startIn?: string } | null;
};

export async function installSaveMock(context: BrowserContext, mode: SaveMode): Promise<void> {
  await context.addInitScript((cfgMode: SaveMode) => {
    const w = window as any;
    w.__spdf = {
      pickerCalls: 0,
      writes: [],
      lastBytes: null,
      lastPickerOpts: null,
      createWritableCalls: 0,
    };

    const makeWritable = () => ({
      async write(data: any) {
        const u8 =
          data instanceof Uint8Array
            ? data
            : new Uint8Array(data instanceof ArrayBuffer ? data : data.buffer || data);
        const arr = Array.from(u8) as number[];
        w.__spdf.writes.push(arr);
        w.__spdf.lastBytes = arr;
      },
      async close() {},
    });

    // Shared so the IDBObjectStore.get repair (below) can hand the same writable
    // behaviour to method-less handles read back from IndexedDB.
    w.__spdfMakeWritable = async () => {
      w.__spdf.createWritableCalls++;
      if (cfgMode === "writeFail") throw new DOMException("mock write failure", "NotAllowedError");
      return makeWritable();
    };

    // A class instance: data props are own/enumerable (structured-clone-safe into
    // IndexedDB) while permission/writable methods live on the prototype (ignored
    // by structured clone, so idbSet(handle) never throws DataCloneError).
    class MockHandle {
      name: string;
      kind = "file";
      __spdfMockHandle = true;
      constructor(name: string) {
        this.name = name;
      }
      async queryPermission() {
        return "granted";
      }
      async requestPermission() {
        return "granted";
      }
      async createWritable() {
        return w.__spdfMakeWritable();
      }
    }

    if (cfgMode === "abort") {
      w.showSaveFilePicker = async () => {
        w.__spdf.pickerCalls++;
        throw new DOMException("user aborted", "AbortError");
      };
    } else {
      w.showSaveFilePicker = async (opts: any) => {
        w.__spdf.pickerCalls++;
        w.__spdf.lastPickerOpts = {
          suggestedName: opts && opts.suggestedName,
          startIn: opts && opts.startIn,
        };
        return new MockHandle((opts && opts.suggestedName) || "document.pdf");
      };
    }

    // Cross-session reuse path: inplace-save.js reads the handle back from IDB and
    // calls queryPermission/createWritable on it. Structured clone dropped those
    // methods, so re-attach them for objects carrying our marker.
    const origGet = IDBObjectStore.prototype.get;
    IDBObjectStore.prototype.get = function (this: IDBObjectStore, ...args: any[]) {
      const req = origGet.apply(this, args as any);
      req.addEventListener("success", () => {
        const v: any = (req as any).result;
        if (v && v.__spdfMockHandle && typeof v.queryPermission !== "function") {
          v.queryPermission = async () => "granted";
          v.requestPermission = async () => "granted";
          v.createWritable = w.__spdfMakeWritable;
        }
      });
      return req;
    };
  }, mode);
}

// Seed the viewer's IndexedDB with a mock handle that always reports "denied"
// for queryPermission and requestPermission. Used by the denied-permission
// re-picker test: when inplace-save.js reads this handle and calls
// ensurePermission(), it sees "denied" and falls through to showSaveFilePicker
// for a fresh pick rather than trying to write. Mirrors the MockHandle class's
// structure (own/enumerable data props, methods re-attached via the IDBObjectStore
// .get patch already installed by installSaveMock).
export async function seedDeniedHandle(page: Page, pdfUrl: string): Promise<void> {
  await page.evaluate(
    ([k]: [string]) =>
      new Promise<void>((resolve, reject) => {
        // The denied handle carries the same marker so the IDBObjectStore.get
        // patch in installSaveMock re-attaches methods — but we override
        // queryPermission / requestPermission to return "denied" so that
        // ensurePermission() in inplace-save.js rejects it.
        const handle = {
          name: k.replace(/^.*\//, ""),
          kind: "file" as const,
          __spdfMockHandle: true,
          __spdfDenied: true,
        };
        const open = indexedDB.open("spdf-handles", 1);
        open.onupgradeneeded = () => {
          if (!open.result.objectStoreNames.contains("handles")) {
            open.result.createObjectStore("handles");
          }
        };
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const req = db.transaction("handles", "readwrite").objectStore("handles").put(handle, k);
          req.onsuccess = () => {
            db.close();
            resolve();
          };
          req.onerror = () => {
            db.close();
            reject(req.error);
          };
        };
      }),
    [pdfUrl] as [string],
  );

  // Override the IDBObjectStore.get patch so __spdfDenied handles get
  // "denied" permissions instead of "granted". The check below runs AFTER
  // installSaveMock's patch (which is already active) via an additional
  // success listener on the same request.
  await page.evaluate(() => {
    const w = window as any;
    const origGet = IDBObjectStore.prototype.get;
    IDBObjectStore.prototype.get = function (this: IDBObjectStore, ...args: any[]) {
      const req = origGet.apply(this, args as any);
      req.addEventListener("success", () => {
        const v: any = (req as any).result;
        if (v && v.__spdfDenied) {
          v.queryPermission = async () => "denied";
          v.requestPermission = async () => "denied";
          v.createWritable = w.__spdfMakeWritable;
        }
      });
      return req;
    };
  });
}

// Read the persisted handle for a given PDF URL straight out of the viewer's
// IndexedDB (db "spdf-handles", store "handles"). Returns null when absent.
export async function readIdbHandle(page: Page, key: string): Promise<any> {
  return page.evaluate(
    (k: string) =>
      new Promise((resolve, reject) => {
        const open = indexedDB.open("spdf-handles", 1);
        // Create the store if we happen to open first, so we never leave a
        // store-less v1 DB that would break inplace-save.js's own idbSet.
        open.onupgradeneeded = () => {
          if (!open.result.objectStoreNames.contains("handles")) {
            open.result.createObjectStore("handles");
          }
        };
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          if (!db.objectStoreNames.contains("handles")) {
            db.close();
            resolve(null);
            return;
          }
          const req = db.transaction("handles", "readonly").objectStore("handles").get(k);
          req.onsuccess = () => {
            db.close();
            resolve(req.result ?? null);
          };
          req.onerror = () => {
            db.close();
            reject(req.error);
          };
        };
      }),
    key,
  );
}
