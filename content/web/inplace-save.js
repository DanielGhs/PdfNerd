/*
 * In-place save for pdfNerd.
 *
 * Overrides PDFViewerApplication.save() so that Ctrl+S (or the Save button):
 *   1. The FIRST save of a given PDF ever, prompts once via the File System
 *      Access API to choose the target file (the picker opens in the file's
 *      own folder when it is a well-known one, e.g. Downloads — "Replace" to
 *      overwrite in place). The chosen handle is persisted in IndexedDB,
 *      keyed by the PDF's original URL.
 *   2. Every later save — including new sessions, days later — reuses that
 *      handle: at most a browser permission prompt (no file browser). On
 *      Chrome/Edge 122+ the prompt offers "Allow on every visit", after which
 *      saves are fully silent forever.
 *   Contract: one picker per file ever; later saves are permission-tap or
 *   silent; cancel does nothing. Handles live in IndexedDB on-device only.
 *   For a local PDF, picking another name in that one dialog writes a copy
 *   and leaves the original untouched — the save still succeeds, but the
 *   toast says a copy was written, not an in-place save. Detection is by
 *   filename only: the API exposes no paths, and the picker empties the
 *   chosen file before we ever see it, so size is useless as a signal.
 *
 * The picker/permission is requested BEFORE the (async) PDF serialization so
 * the browser still sees a valid user gesture. If the File System Access API
 * is missing (e.g. embedded cross-origin frames where Chrome blocks it),
 * saving falls back to a download with a visible warning toast — a platform
 * limitation, not a bug. User cancel is always silent with no download.
 */
(function () {
  "use strict";

  // Session-scoped writable handle for the PDF currently open in this tab.
  let fileHandle = null;
  let patched = false;

  // Original URL of the PDF shown in this viewer. Captured at parse time:
  // chromecom.js (a deferred module, so it runs AFTER this classic script)
  // rewrites the address bar via history.replaceState and wipes the query
  // string. Mirrors chromecom's own parsing of both ?file= and ?DNR: forms.
  // Master copy — recent-files.js carries a synced duplicate (classic scripts, no modules).
  const docUrl = (function () {
    const qs = location.search.slice(1);
    const m = /(?:^|&)file=([^&]*)/.exec(qs);
    if (m) {
      try {
        return decodeURIComponent(m[1]);
      } catch (e) {
        /* fall through */
      }
    }
    if (qs.lastIndexOf("DNR:", 0) === 0) {
      return qs.slice(4);
    }
    // Post-rewrite fallback: pathname is "/<originalUrl>".
    const p = location.pathname.replace(/^\//, "");
    return /^(https?|file):/.test(p) ? p : "";
  })();

  // Only http(s)/file URLs identify a re-openable document worth remembering;
  // blob:/data:/filesystem:/drive: are ephemeral.
  const docUrlPersistable =
    !!docUrl && !/^(blob|data|filesystem|drive):/i.test(docUrl);

  // --- Tiny promise-wrapped IndexedDB key-value store for file handles. ---
  // FileSystemFileHandle is structured-cloneable, so it stores directly.
  // Persisting it (and re-calling requestPermission() on a user gesture) is
  // what makes Chrome/Edge 122+ offer the "Allow on every visit" prompt.
  const IDB_DB = "spdf-handles";
  const IDB_STORE = "handles";

  function idbRequest(mode, run) {
    return new Promise(function (resolve, reject) {
      const open = indexedDB.open(IDB_DB, 1);
      open.onupgradeneeded = function () {
        open.result.createObjectStore(IDB_STORE);
      };
      open.onerror = function () {
        reject(open.error);
      };
      open.onsuccess = function () {
        const db = open.result;
        const req = run(db.transaction(IDB_STORE, mode).objectStore(IDB_STORE));
        req.onsuccess = function () {
          db.close();
          resolve(req.result);
        };
        req.onerror = function () {
          db.close();
          reject(req.error);
        };
      };
    });
  }

  function idbGet(key) {
    return idbRequest("readonly", function (store) {
      return store.get(key);
    });
  }

  function idbSet(key, value) {
    return idbRequest("readwrite", function (store) {
      return store.put(value, key);
    });
  }

  function idbDel(key) {
    return idbRequest("readwrite", function (store) {
      return store.delete(key);
    });
  }

  // Forget the persisted handle for this PDF (revoked permission, moved or
  // deleted file). Best-effort: IDB failure just means a picker next time.
  function forgetHandle() {
    fileHandle = null;
    if (docUrlPersistable) {
      idbDel(docUrl).catch(function () {
        /* no-op */
      });
    }
  }

  // Map a file:// URL to a well-known-directory token for the picker's
  // startIn option, so the first-save dialog opens as close to the file's own
  // folder as the API allows. The browser only accepts these named folders —
  // never arbitrary paths — so for a file nested deeper (Documents/papers/…)
  // the picker starts at the nearest well-known ancestor and the user still
  // has to descend to the file itself.
  function wellKnownDirFor(url) {
    if (!url || url.lastIndexOf("file:", 0) !== 0) {
      return undefined;
    }
    let path;
    try {
      path = decodeURIComponent(new URL(url).pathname);
    } catch (e) {
      return undefined;
    }
    const parts = path.replace(/\\/g, "/").split("/").filter(Boolean);
    if (parts.length < 2) {
      return undefined;
    }
    const MAP = {
      downloads: "downloads",
      desktop: "desktop",
      documents: "documents",
      pictures: "pictures",
      music: "music",
      videos: "videos",
      movies: "videos", // macOS "Movies" -> File System Access "videos"
    };
    // Deepest well-known ancestor wins (parts[parts.length - 1] is the file).
    for (let i = parts.length - 2; i >= 0; i--) {
      const dir = MAP[parts[i].toLowerCase()];
      if (dir) {
        return dir;
      }
    }
    return undefined;
  }

  function toast(msg, ok) {
    try {
      let t = document.getElementById("__inplaceToast");
      if (!t) {
        t = document.createElement("div");
        t.id = "__inplaceToast";
        t.style.cssText =
          "position:fixed;z-index:100000;left:50%;bottom:28px;" +
          "transform:translateX(-50%);padding:10px 16px;border-radius:8px;" +
          "font:13px/1.4 system-ui,-apple-system,sans-serif;color:#fff;" +
          "box-shadow:0 4px 14px rgba(0,0,0,.3);pointer-events:none;" +
          "opacity:0;transition:opacity .2s;max-width:80vw;";
        document.body.appendChild(t);
      }
      t.textContent = msg;
      t.style.background = ok === false ? "#c62828" : "#2e7d32";
      t.style.opacity = "1";
      clearTimeout(t.__h);
      t.__h = setTimeout(function () {
        t.style.opacity = "0";
      }, 2400);
    } catch (e) {
      /* no-op */
    }
  }

  async function ensurePermission(handle) {
    const opts = { mode: "readwrite" };
    if ((await handle.queryPermission(opts)) === "granted") {
      return true;
    }
    return (await handle.requestPermission(opts)) === "granted";
  }

  // Sanitise a filename coming from pdf.js (_docFilename / URL) before passing
  // it to the picker or the download manager.
  // Master copy — recent-files.js carries a synced duplicate (classic scripts, no modules).
  function cleanFilename(name) {
    if (!name) {
      return "document.pdf";
    }
    try {
      name = decodeURIComponent(name);
    } catch (e) {
      /* leave as-is if decoding fails */
    }
    // Strip query string and fragment.
    name = name.replace(/[?#].*$/, "");
    // Strip any leading path separators (both slash styles).
    name = name.replace(/^.*[/\\]/, "");
    // Ensure .pdf extension (case-insensitive).
    if (!/\.pdf$/i.test(name)) {
      name = name ? name + ".pdf" : "document.pdf";
    }
    return name || "document.pdf";
  }

  function patch(app) {
    if (patched || !app) {
      return;
    }
    patched = true;

    // Original download, kept for our own hard-failure fallback (we route
    // app.download to save() below, so calling this.download() would recurse).
    const nativeDownload =
      typeof app.download === "function" ? app.download.bind(app) : null;

    app.save = async function () {
      if (!this.downloadManager || this._saveInProgress) {
        return;
      }

      // --- Step 1: obtain a writable handle while the user gesture is fresh ---
      let useInPlace = false;
      let pickedNewCopy = false;
      let fileAccessStage = "checking file access";
      if (typeof window.showSaveFilePicker === "function") {
        try {
          if (fileHandle) {
            // Already have the handle this session: just re-verify access.
            fileAccessStage = "checking the current file permission";
            if (!(await ensurePermission(fileHandle))) {
              forgetHandle(); // lost permission -> fall back to download
            }
          } else {
            // Try a handle persisted by a previous session. ensurePermission()
            // runs on the Ctrl+S gesture, so Chrome/Edge 122+ can offer "Allow
            // on every visit" (silent saves forever).
            if (docUrlPersistable) {
              let stored = null;
              fileAccessStage = "loading the remembered file handle";
              try {
                stored = await idbGet(docUrl);
              } catch (e) {
                /* IDB unavailable -> behave like a first save */
              }
              if (stored) {
                fileAccessStage = "checking the remembered file permission";
                if (await ensurePermission(stored)) {
                  fileHandle = stored;
                } else {
                  forgetHandle(); // denied/revoked -> re-pick below
                }
              }
            }
            // Still nothing: the one unavoidable picker. Opens at the file's
            // nearest well-known ancestor folder.
            if (!fileHandle) {
              const startIn = wellKnownDirFor(docUrl);
              fileAccessStage = "opening the Save As picker";
              fileHandle = await window.showSaveFilePicker({
                suggestedName: cleanFilename(this._docFilename),
                ...(startIn ? { startIn } : {}),
                types: [
                  {
                    description: "PDF file",
                    accept: { "application/pdf": [".pdf"] },
                  },
                ],
              });
              if (fileHandle && docUrlPersistable) {
                // Remember for future sessions: next time it's a permission
                // prompt (or nothing), never a file browser.
                try {
                  await idbSet(docUrl, fileHandle);
                } catch (e) {
                  /* best effort */
                }
              }
              // Guardrail: for a local PDF, saving in place only happens when
              // the user picks the original file in the dialog. A different
              // name means a copy was written somewhere else and the original
              // is untouched — say so in the toast instead of implying an
              // in-place save. The name is the ONLY usable signal: the API
              // never exposes paths, and per spec showSaveFilePicker truncates
              // the chosen file to 0 bytes before returning the handle, so a
              // pre-write size check would flag EVERY save (even a genuine
              // "Replace" of the original) as a new copy.
              if (fileHandle && docUrl.lastIndexOf("file:", 0) === 0) {
                pickedNewCopy =
                  fileHandle.name !== cleanFilename(this._docFilename);
              }
            }
          }
          useInPlace = !!fileHandle;
        } catch (e) {
          if (e && e.name === "AbortError") {
            // User cancelled the picker: do nothing (no stray download).
            return;
          }
          // File access setup failed (permission, picker, or remembered handle):
          // fall through to the download path and report the precise failing step.
          console.warn(
            "[in-place save] " + fileAccessStage + " failed, downloading:",
            e
          );
          useInPlace = false;
        }
      }

      // --- Step 2: serialize the PDF (bakes in highlights/text/ink) & write ---
      this._saveInProgress = true;
      try {
        await this.pdfScriptingManager.dispatchWillSave();
        const annotationStorage = this.pdfDocument.annotationStorage;
        const hasAnnotationEdits = !!(
          annotationStorage && annotationStorage.size > 0
        );
        const hasPendingPanelChanges =
          this.pdfDocument.__spdfHasPendingLevelChanges === true;
        const data =
          hasAnnotationEdits || hasPendingPanelChanges
            ? await this.pdfDocument.saveDocument()
            : await this.pdfDocument.getData();

        if (useInPlace && fileHandle) {
          let writeStage = "checking file write permission";
          let writable = null;
          try {
            if (!(await ensurePermission(fileHandle))) {
              throw new Error("write permission not granted");
            }
            writeStage = "creating the writable file stream";
            writable = await fileHandle.createWritable();
            writeStage = "writing PDF data";
            await writable.write(data);
            writeStage = "committing the file";
            await writable.close();
            writable = null;
            if (pickedNewCopy) {
              toast(
                "Saved as a new file: " +
                  fileHandle.name +
                  " \u2014 the original is unchanged.",
                false
              );
            } else {
              toast(
                "Saved \u2014 " + (fileHandle.name || cleanFilename(this._docFilename))
              );
            }
          } catch (werr) {
            if (writable) {
              try {
                await writable.abort();
              } catch (abortError) {
                console.warn(
                  "[in-place save] could not abort the failed write stream:",
                  abortError
                );
              }
            }
            console.error(
              "[in-place save] " + writeStage + " failed, downloading:",
              werr
            );
            // The file may have moved, become locked, or lost write access:
            // forget the handle so a later save can request a fresh one.
            forgetHandle();
            this.downloadManager.download(
              data,
              this._downloadUrl,
              cleanFilename(this._docFilename || (fileHandle && fileHandle.name))
            );
            toast("Couldn't write to the file \u2014 downloaded a copy instead.", false);
          }
        } else {
          // useInPlace is false: the API is absent (e.g. embedded cross-origin
          // frame), the picker errored, or write permission was lost. All of
          // these are fallback downloads - warn visibly (cancel never gets here).
          this.downloadManager.download(
            data,
            this._downloadUrl,
            cleanFilename(this._docFilename || (fileHandle && fileHandle.name))
          );
          toast(
            "In-place saving isn't available here \u2014 downloaded a copy instead.",
            false
          );
        }
      } catch (reason) {
        console.error("[in-place save] error while saving:", reason);
        try {
          if (nativeDownload) {
            await nativeDownload();
          }
        } catch (e) {
          /* no-op */
        }
      } finally {
        await this.pdfScriptingManager.dispatchDidSave();
        this._saveInProgress = false;
      }
    };

    // Route BOTH of pdf.js's save paths to ours. Native downloadOrSave() \u2014 bound
    // to Ctrl+S / the toolbar Save button at init, BEFORE this patch runs, so
    // overriding it alone never intercepts them \u2014 sends saves with no baked
    // annotations (annotationStorage.size === 0) to download(), producing a
    // stray copy, and only size > 0 to save(). Overriding download() too makes
    // every save land in place. downloadOrSave stays overridden for any live
    // caller (e.g. the "SaveAs" command).
    app.download = function () { return app.save(); };
    app.downloadOrSave = function () { return app.save(); };

    setupCopyFolderPathButton();

    console.log(
      "[in-place save] enabled \u2014 Ctrl+S writes directly to the chosen file."
    );
  }

  /* --- "Copy Folder Path" toolbar button --------------------------------- *
   * Browsers cannot preset the Save dialog's directory, so instead we put
   * the PDF's own Windows folder path on the clipboard for pasting into the
   * dialog's "Folder:" field.
   */

  // The viewer wraps the local file URL, e.g.
  //   extension://<id>/file:///C:/Users/Daniel%20Ghoussoub/.../report.pdf
  // (after chromecom's rewriteUrlClosure it may also appear as
  //   extension://<id>/file:///... , i.e. without the query string).
  // Extraction steps, per spec:
  //   1. find "file:///" and keep everything from there on,
  //   2. drop the filename (everything after the last "/"),
  //   3. decodeURIComponent() — mandatory: %20 spaces, %EF%BD%9C full-width ｜,
  //   4. "/" -> "\",
  //   5. strip the leading "file:///" so the result starts with "C:\".
  // Returns null when the document is not a local file (http/blob/data...).
  function getWindowsFolderPath(url) {
    const href = url === undefined ? window.location.href : url;
    const idx = href.indexOf("file:///");
    if (idx === -1) {
      return null;
    }
    let path = href.slice(idx); // file:///C:/.../name.pdf
    const lastSlash = path.lastIndexOf("/");
    if (lastSlash === -1) {
      return null;
    }
    path = path.slice(0, lastSlash + 1); // keep the trailing "/" (folder only)
    try {
      path = decodeURIComponent(path);
    } catch (e) {
      /* malformed escape sequence — use the raw form */
    }
    path = path.replace(/\//g, "\\"); // Windows separators
    // Clean start: drop the "file:\" prefix (formed after the separator swap)
    // so the result begins with "C:\". The regex also guards against a plain
    // "file:///" still being present, whichever order is used.
    path = path.replace(/^file:(\\|\/)+(?=[A-Za-z]:)/, "");
    return path || null;
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text);
    }
    // Fallback for contexts without the async clipboard API.
    return new Promise(function (resolve, reject) {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.cssText = "position:fixed;top:-100px;opacity:0;";
      document.body.appendChild(ta);
      ta.select();
      let ok = false;
      try {
        ok = document.execCommand("copy");
      } catch (e) {
        /* no-op */
      }
      ta.remove();
      ok ? resolve() : reject(new Error("execCommand copy failed"));
    });
  }

  function setupCopyFolderPathButton() {
    const btn = document.getElementById("spdfCopyFolderPathButton");
    if (!btn || btn.__spdfBound) {
      return;
    }
    btn.__spdfBound = true;
    btn.addEventListener("click", function () {
      // Prefer the live address bar (it carries the wrapped file:/// URL);
      // fall back to the original document URL captured at parse time.
      let folder = getWindowsFolderPath(window.location.href);
      if (folder === null) {
        folder = getWindowsFolderPath(docUrl);
      }
      if (folder === null) {
        toast("This PDF has no local folder path to copy.", false);
        return;
      }
      copyText(folder).then(
        function () {
          toast(
            "Folder path copied! Paste it (Ctrl+V) in the Save dialog.",
            true
          );
        },
        function () {
          toast("Couldn't copy the folder path to the clipboard.", false);
        }
      );
    });
  }

  (function waitForApp() {
    const app = window.PDFViewerApplication;
    if (app) {
      if (app.initializedPromise) {
        app.initializedPromise.then(
          function () {
            patch(app);
          },
          function () {
            patch(app);
          }
        );
      }
      patch(app); // also patch eagerly
    } else {
      setTimeout(waitForApp, 150);
    }
  })();
})();
