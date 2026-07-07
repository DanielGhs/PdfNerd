/*
 * Highlight palette editor for pdfNerd.
 *
 * pdf.js builds the highlight colour dropdown from the `highlightEditorColors`
 * preference: a fixed row of swatches with no way to change them. This file
 * lets the user edit that palette from inside the viewer — recolour, add, or
 * remove colours by hex — right where they pick them.
 *
 * How it works (no pdf.js patching):
 *   - A MutationObserver spots each highlight colour dropdown pdf.js creates
 *     (div.dropdown with button[data-color] swatches) and appends an
 *     "Edit colours" button. Right-clicking a swatch opens the same editor.
 *   - The editor is our own panel (styled in pdfnerd.css). On Save we:
 *       1. persist the new palette to chrome.storage (with the _HCM twins
 *          pdf.js expects), so it is applied natively next time a PDF opens;
 *       2. rebuild the open dropdown's swatches live, each wired to pdf.js's
 *          public "switchannotationeditorparams" event so clicking one sets
 *          the highlight colour exactly as a built-in swatch would.
 *
 * Styling lives in pdfnerd.css (CSP forbids injected <style>); only dynamic
 * positioning uses element.style, which CSSOM exempts from CSP.
 */
(function () {
  "use strict";

  // AnnotationEditorParamsType.HIGHLIGHT_COLOR (pdf.mjs) — the param pdf.js
  // uses to set the current highlight colour.
  var HIGHLIGHT_COLOR = 31;

  var storage =
    (typeof chrome !== "undefined" &&
      chrome.storage &&
      (chrome.storage.sync || chrome.storage.local)) ||
    null;

  var appRef = null;
  var initialized = false;
  var panel = null; // { el, rows } while the editor is open.
  var onDocDown = null;
  var onKey = null;

  // --- Small helpers -------------------------------------------------------

  function isHex(s) {
    return /^#[0-9a-fA-F]{6}$/.test(s);
  }

  // Intentionally separate from inplace-save.js's toast: different element id,
  // higher z-index (100001 vs 100000), and success-only (no error background).
  function toast(msg) {
    try {
      var t = document.getElementById("__spdfToast");
      if (!t) {
        t = document.createElement("div");
        t.id = "__spdfToast";
        t.style.cssText =
          "position:fixed;z-index:100001;left:50%;bottom:28px;" +
          "transform:translateX(-50%);padding:10px 16px;border-radius:8px;" +
          "font:13px/1.4 system-ui,-apple-system,sans-serif;color:#fff;" +
          "background:#2e7d32;box-shadow:0 4px 14px rgba(0,0,0,.3);" +
          "pointer-events:none;opacity:0;transition:opacity .2s;max-width:80vw;";
        document.body.appendChild(t);
      }
      t.textContent = msg;
      t.style.opacity = "1";
      clearTimeout(t.__h);
      t.__h = setTimeout(function () {
        t.style.opacity = "0";
      }, 2400);
    } catch (e) {
      /* no-op */
    }
  }

  // Parse the "name=#RRGGBB,..." pref into [{name, hex}], dropping _HCM twins.
  function parsePalette(str) {
    var out = [];
    if (typeof str !== "string") {
      return out;
    }
    str.split(",").forEach(function (pair) {
      var eq = pair.indexOf("=");
      if (eq < 1) {
        return;
      }
      var name = pair.slice(0, eq).trim();
      var hex = pair.slice(eq + 1).trim();
      if (!name || /_HCM$/.test(name) || !isHex(hex)) {
        return;
      }
      out.push({ name: name, hex: hex.toUpperCase() });
    });
    return out;
  }

  // Serialize [{name, hex}] to the pref string: colours, then _HCM twins.
  function serializePalette(list) {
    var main = [];
    var hcm = [];
    list.forEach(function (it) {
      main.push(it.name + "=" + it.hex);
      hcm.push(it.name + "_HCM=" + it.hex);
    });
    return main.concat(hcm).join(",");
  }

  function currentPalette() {
    try {
      return parsePalette(
        window.PDFViewerApplicationOptions.get("highlightEditorColors")
      );
    } catch (e) {
      return [];
    }
  }

  // A name not already used (customN); never contains "=" or ",".
  function uniqueName(used) {
    var n = 1;
    while (used["custom" + n]) {
      n++;
    }
    return "custom" + n;
  }

  // Apply a colour through pdf.js's own event, exactly like a built-in swatch.
  function applyColor(hex) {
    try {
      appRef.eventBus.dispatch("switchannotationeditorparams", {
        source: window,
        type: HIGHLIGHT_COLOR,
        value: hex,
      });
    } catch (e) {
      /* highlight mode may be off; ignore */
    }
  }

  function persist(str) {
    try {
      window.PDFViewerApplicationOptions.set("highlightEditorColors", str);
    } catch (e) {
      /* best effort */
    }
    if (storage) {
      storage.set({ highlightEditorColors: str });
    }
  }

  // --- Live dropdown swatches ----------------------------------------------

  // Build a swatch button matching pdf.js's structure so viewer.css styles it,
  // wired to set the highlight colour on click.
  function makeSwatch(name, hex) {
    var b = document.createElement("button");
    b.type = "button";
    b.tabIndex = "0";
    b.setAttribute("role", "option");
    b.setAttribute("data-color", hex);
    b.title = name;
    var s = document.createElement("span");
    s.className = "swatch";
    s.style.backgroundColor = hex;
    b.appendChild(s);
    b.addEventListener("click", function (e) {
      e.stopPropagation();
      applyColor(hex);
    });
    return b;
  }

  // Replace the dropdown's swatches with the new palette (keeping our button).
  function rebuildDropdown(dropdown, list) {
    var swatches = dropdown.querySelectorAll("button[data-color]");
    for (var i = 0; i < swatches.length; i++) {
      swatches[i].remove();
    }
    var editBtn = dropdown.querySelector(".spdf-edit-colors");
    list.forEach(function (it) {
      dropdown.insertBefore(makeSwatch(it.name, it.hex), editBtn);
    });
  }

  // --- Editor panel --------------------------------------------------------

  function closePanel() {
    if (panel && panel.el && panel.el.parentNode) {
      panel.el.parentNode.removeChild(panel.el);
    }
    if (onDocDown) {
      document.removeEventListener("pointerdown", onDocDown, true);
      onDocDown = null;
    }
    if (onKey) {
      document.removeEventListener("keydown", onKey, true);
      onKey = null;
    }
    panel = null;
  }

  function collectUsedNames(rows) {
    var used = {};
    rows.querySelectorAll(".spdf-pe-row").forEach(function (row) {
      if (row._name) {
        used[row._name] = true;
      }
    });
    return used;
  }

  function addRow(rows, name, hex) {
    var row = document.createElement("div");
    row.className = "spdf-pe-row";
    row._name = name;

    var color = document.createElement("input");
    color.type = "color";
    color.value = isHex(hex) ? hex : "#FFCC66";

    var text = document.createElement("input");
    text.type = "text";
    text.value = hex;
    text.spellcheck = false;
    text.setAttribute("aria-label", "Hex colour");
    if (!isHex(hex)) {
      text.classList.add("spdf-invalid");
    }

    var rm = document.createElement("button");
    rm.type = "button";
    rm.className = "spdf-pe-remove";
    rm.textContent = "×"; // ×
    rm.title = "Remove colour";

    color.addEventListener("input", function () {
      text.value = color.value.toUpperCase();
      text.classList.remove("spdf-invalid");
    });
    text.addEventListener("input", function () {
      var v = text.value.trim();
      if (isHex(v)) {
        color.value = v;
        text.classList.remove("spdf-invalid");
      } else {
        text.classList.add("spdf-invalid");
      }
    });
    rm.addEventListener("click", function () {
      if (rows.querySelectorAll(".spdf-pe-row").length <= 1) {
        return; // keep at least one colour
      }
      row.remove();
    });

    row.appendChild(color);
    row.appendChild(text);
    row.appendChild(rm);
    rows.appendChild(row);
  }

  function doSave(rows, dropdown) {
    var list = [];
    var used = {};
    var invalid = false;
    rows.querySelectorAll(".spdf-pe-row").forEach(function (row) {
      var text = row.querySelector("input[type='text']");
      var v = text.value.trim().toUpperCase();
      if (!isHex(v)) {
        text.classList.add("spdf-invalid");
        invalid = true;
        return;
      }
      var name = (row._name || "").replace(/[=,]/g, "");
      if (!name || used[name]) {
        name = uniqueName(used);
        row._name = name;
      }
      used[name] = true;
      list.push({ name: name, hex: v });
    });

    if (invalid || !list.length) {
      return; // block save until every row is a valid hex
    }

    persist(serializePalette(list));
    rebuildDropdown(dropdown, list);
    applyColor(list[0].hex);
    toast("Highlight colors saved");
    closePanel();
  }

  function positionPanel(el, dropdown) {
    var r = dropdown.getBoundingClientRect();
    var top = r.top;
    var left = r.right + 8;
    el.style.visibility = "hidden";
    el.style.top = "0px";
    el.style.left = "0px";
    var pw = el.offsetWidth;
    var ph = el.offsetHeight;
    if (left + pw > window.innerWidth - 8) {
      left = r.left - pw - 8;
    }
    if (left < 8) {
      left = 8;
    }
    if (top + ph > window.innerHeight - 8) {
      top = Math.max(8, window.innerHeight - ph - 8);
    }
    el.style.top = top + "px";
    el.style.left = left + "px";
    el.style.visibility = "";
  }

  function openPanel(dropdown) {
    closePanel();

    var list = currentPalette();
    if (!list.length) {
      // Fall back to whatever swatches the dropdown currently shows.
      dropdown.querySelectorAll("button[data-color]").forEach(function (b) {
        var hex = (b.getAttribute("data-color") || "").toUpperCase();
        if (isHex(hex)) {
          list.push({ name: b.title || "color", hex: hex });
        }
      });
    }

    var el = document.createElement("div");
    el.className = "spdf-palette-editor";

    var h = document.createElement("h2");
    h.textContent = "Highlight colors";
    el.appendChild(h);

    var rows = document.createElement("div");
    rows.className = "spdf-pe-rows";
    el.appendChild(rows);

    if (list.length) {
      list.forEach(function (it) {
        addRow(rows, it.name, it.hex);
      });
    } else {
      addRow(rows, "custom1", "#FFCC66");
    }

    var add = document.createElement("button");
    add.type = "button";
    add.className = "spdf-pe-add";
    add.textContent = "+ Add color";
    add.addEventListener("click", function () {
      addRow(rows, uniqueName(collectUsedNames(rows)), "#FFCC66");
    });
    el.appendChild(add);

    var actions = document.createElement("div");
    actions.className = "spdf-pe-actions";
    var cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "spdf-pe-cancel";
    cancel.textContent = "Cancel";
    cancel.addEventListener("click", closePanel);
    var save = document.createElement("button");
    save.type = "button";
    save.className = "spdf-pe-save";
    save.textContent = "Save";
    save.addEventListener("click", function () {
      doSave(rows, dropdown);
    });
    actions.appendChild(cancel);
    actions.appendChild(save);
    el.appendChild(actions);

    document.body.appendChild(el);
    panel = { el: el, rows: rows };
    positionPanel(el, dropdown);

    onDocDown = function (e) {
      if (panel && !panel.el.contains(e.target)) {
        closePanel();
      }
    };
    onKey = function (e) {
      if (e.key === "Escape") {
        closePanel();
      }
    };
    // Defer so the click that opened the panel doesn't immediately close it.
    setTimeout(function () {
      document.addEventListener("pointerdown", onDocDown, true);
      document.addEventListener("keydown", onKey, true);
    }, 0);
  }

  // --- Dropdown augmentation -----------------------------------------------

  // A pencil icon as a real inline <svg> (Bootstrap "pencil"). Built in the DOM
  // rather than a CSS mask so it can't be defeated by a data-URI/mask quirk or
  // the CSP; it inherits the dropdown's icon colour via fill="currentColor".
  function pencilIcon() {
    var NS = "http://www.w3.org/2000/svg";
    var svg = document.createElementNS(NS, "svg");
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("width", "16");
    svg.setAttribute("height", "16");
    svg.setAttribute("fill", "currentColor");
    svg.setAttribute("aria-hidden", "true");
    var p = document.createElementNS(NS, "path");
    p.setAttribute(
      "d",
      "M12.146.146a.5.5 0 0 1 .708 0l3 3a.5.5 0 0 1 0 .708l-10 10a.5.5 0 0 1-.168.11l-5 2a.5.5 0 0 1-.65-.65l2-5a.5.5 0 0 1 .11-.168l10-10zM11.207 2.5 13.5 4.793 14.793 3.5 12.5 1.207 11.207 2.5zm1.586 3L10.5 3.207 4 9.707V10h.5a.5.5 0 0 1 .5.5v.5h.5a.5.5 0 0 1 .5.5v.5h.293l6.5-6.5zm-9.761 5.175-.106.106-1.528 3.821 3.821-1.528.106-.106A.5.5 0 0 1 5 12.5V12h-.5a.5.5 0 0 1-.5-.5V11h-.5a.5.5 0 0 1-.468-.325z"
    );
    svg.appendChild(p);
    return svg;
  }

  function augment(dropdown) {
    if (dropdown.dataset.spdfAug) {
      return;
    }
    dropdown.dataset.spdfAug = "1";

    var edit = document.createElement("button");
    edit.type = "button";
    edit.className = "spdf-edit-colors";
    edit.title = "Edit colors";
    edit.setAttribute("aria-label", "Edit colors"); // icon-only; label for a11y
    edit.appendChild(pencilIcon());
    edit.addEventListener("click", function (e) {
      e.preventDefault();
      e.stopPropagation();
      openPanel(dropdown);
    });
    dropdown.appendChild(edit);

    // Right-click a swatch to jump straight into the editor.
    dropdown.addEventListener(
      "contextmenu",
      function (e) {
        var b = e.target.closest ? e.target.closest("button[data-color]") : null;
        if (b) {
          e.preventDefault();
          e.stopPropagation();
          openPanel(dropdown);
        }
      },
      true
    );
  }

  function scan(root) {
    if (!root || root.nodeType !== 1) {
      return;
    }
    var drops = [];
    if (root.matches && root.matches("div.dropdown")) {
      drops.push(root);
    }
    if (root.querySelectorAll) {
      root.querySelectorAll("div.dropdown").forEach(function (d) {
        drops.push(d);
      });
    }
    drops.forEach(function (d) {
      if (d.querySelector("button[data-color]")) {
        augment(d);
      }
    });
  }

  function watch() {
    var obs = new MutationObserver(function (muts) {
      for (var i = 0; i < muts.length; i++) {
        var added = muts[i].addedNodes;
        for (var j = 0; j < added.length; j++) {
          scan(added[j]);
        }
      }
    });
    obs.observe(document.body, { childList: true, subtree: true });
    scan(document.body); // catch any dropdown already present
  }

  // --- Bootstrap -----------------------------------------------------------

  function init(app) {
    if (initialized || !app || !app.eventBus) {
      return;
    }
    initialized = true;
    appRef = app;
    watch();
    console.log("[palette] highlight colors are editable from the popup.");
  }

  (function waitForApp() {
    var app = window.PDFViewerApplication;
    if (app && app.initializedPromise) {
      app.initializedPromise.then(
        function () {
          init(app);
        },
        function () {
          init(app);
        }
      );
    }
    init(app);
    if (!initialized) {
      setTimeout(waitForApp, 150);
    }
  })();
})();
