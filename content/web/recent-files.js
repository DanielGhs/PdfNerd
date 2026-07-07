/*
 * Recent PDFs recorder for pdfNerd.
 *
 * When the viewer successfully loads a PDF in a top-level tab, remember
 * {url, name, ts} in chrome.storage.local under "spdfRecents" (newest first,
 * deduped by URL, trimmed to the user's cap). The toolbar popup
 * (popup/popup.html) lists these entries; clicking one reopens the PDF.
 *
 * The cap comes from the "spdfRecentMax" setting (options page; default 100,
 * 0 = don't record). The list never leaves the device: chrome.storage.local
 * only — deliberately NOT synced (file:// paths are machine-specific, and
 * privacy beats convenience).
 */
(function () {
  "use strict";

  var KEY_RECENTS = "spdfRecents";
  var KEY_MAX = "spdfRecentMax";
  var DEFAULT_MAX = 100; // keep in sync with preferences_schema.json spdfRecentMax default

  // Only record in the top-level viewer, never embedded frames.
  if (window.top !== window) {
    return;
  }

  var localStore =
    (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) ||
    null;
  var settingsStore =
    (typeof chrome !== "undefined" &&
      chrome.storage &&
      (chrome.storage.sync || chrome.storage.local)) ||
    null;
  if (!localStore) {
    return;
  }

  // Original URL of the PDF shown in this viewer. Captured at parse time:
  // chromecom.js (a deferred module, so it runs AFTER this classic script)
  // rewrites the address bar via history.replaceState and wipes the query
  // string. Mirrors chromecom's own parsing of both ?file= and ?DNR: forms.
  // Keep in sync with the master copy in inplace-save.js.
  var docUrl = (function () {
    var qs = location.search.slice(1);
    var m = /(?:^|&)file=([^&]*)/.exec(qs);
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
    var p = location.pathname.replace(/^\//, "");
    return /^(https?|file):/.test(p) ? p : "";
  })();

  // Only http(s)/file URLs can be reopened later; blob:/data: are ephemeral.
  if (!docUrl || !/^(https?|file):/i.test(docUrl)) {
    return;
  }

  // Sanitise a filename coming from pdf.js (_docFilename / URL).
  // Keep in sync with the master copy in inplace-save.js.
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

  function recordRecent(name) {
    // Read the cap from the settings store (sync-preferred, like all other
    // settings), then read-modify-write the list in local storage. A race
    // between two simultaneously opened viewers can at worst drop one entry.
    settingsStore.get(
      (function () {
        var defaults = {};
        defaults[KEY_MAX] = DEFAULT_MAX;
        return defaults;
      })(),
      function (capRes) {
        var cap =
          capRes && typeof capRes[KEY_MAX] === "number" && capRes[KEY_MAX] >= 0
            ? capRes[KEY_MAX]
            : DEFAULT_MAX;
        if (cap === 0) {
          return; // recents disabled
        }
        localStore.get(
          (function () {
            var defaults = {};
            defaults[KEY_RECENTS] = "[]";
            return defaults;
          })(),
          function (res) {
            var list;
            try {
              list = JSON.parse(res[KEY_RECENTS]);
            } catch (e) {
              list = [];
            }
            if (!Array.isArray(list)) {
              list = [];
            }
            // Dedupe: an existing entry for this URL moves to the top.
            list = list.filter(function (entry) {
              return entry && entry.url !== docUrl;
            });
            list.unshift({ url: docUrl, name: name, ts: Date.now() });
            if (list.length > cap) {
              list = list.slice(0, cap);
            }
            var out = {};
            out[KEY_RECENTS] = JSON.stringify(list);
            localStore.set(out);
          }
        );
      }
    );
  }

  var recorded = false;
  function onDocumentLoaded() {
    if (recorded) {
      return;
    }
    recorded = true;
    var app = window.PDFViewerApplication;
    // Prefer pdf.js's resolved filename (covers Content-Disposition names);
    // fall back to the URL itself.
    recordRecent(cleanFilename((app && app._docFilename) || docUrl));
  }

  (function waitForApp() {
    var app = window.PDFViewerApplication;
    if (app && app.initializedPromise) {
      app.initializedPromise.then(
        function () {
          // Record only PDFs that actually load — a 404/deleted file never
          // reaches "documentloaded" and stays out of the list.
          if (app.eventBus) {
            app.eventBus.on("documentloaded", onDocumentLoaded);
          }
          if (app.pdfDocument) {
            onDocumentLoaded(); // already loaded before we attached
          }
        },
        function () {
          /* viewer failed to initialize: record nothing */
        }
      );
    } else {
      setTimeout(waitForApp, 150);
    }
  })();
})();
