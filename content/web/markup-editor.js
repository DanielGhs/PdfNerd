/*
 * Custom markup editor for the pdfNerd extension.
 *
 * pdf.js can RENDER underline / strikethrough annotations but its bundled
 * build cannot CREATE them (upstream mozilla/pdf.js#18683 is still open).
 * This standalone file adds those two tools, mirroring the built-in
 * highlight tool: the user selects text, we compute text quads plus the exact
 * shape to draw, and on Ctrl+S we bake them into the PDF like highlights.
 *
 * The trick: pdf.js only writes editor types it understands, and for text
 * markup that means the Highlight path. So every markup we create is stored as
 * a Highlight (annotationType 9) whose /AP appearance stream is FILLED with our
 * own polygons (an underline bar or a strike bar) rather than a
 * box over the whole quad. The shape already looks right at that point. The
 * only thing still wrong is the /Subtype, which pdf.js hardcodes to /Highlight.
 * We tag each new markup with a per-variant marker in its /T (author) string,
 * then in a saveDocument() wrapper we find those markers in the freshly-written
 * tail, overwrite "/Subtype /Highlight" (19 bytes) in place with the correct
 * 19-byte subtype, and blank the marker. Equal byte length keeps every xref
 * offset valid.
 *
 * Reopening a saved file round-trips: on document load we scan each page's
 * annotations and pull underline / strikethrough marks — ours or
 * anyone's — back into the registry, so they stay selectable, restylable and
 * deletable. An untouched one keeps rendering via the page canvas (our overlay
 * only adds an invisible hit target); the first restyle hides the original
 * (annotationStorage noView) and hands drawing to the overlay, while a plain
 * object carrying the annotation's id makes pdf.js rewrite the ORIGINAL dict
 * in place on save (its /Subtype is already correct — no marker, no patch).
 * Deleting queues {deleted: true, id} the same way, which drops the ref from
 * the page's /Annots.
 *
 * Everything here is additive: no pdf.js editor instance is created, storage is
 * seeded with plain objects, and the live view is drawn on our own SVG overlay.
 */
(function () {
  "use strict";

  // --- Constants -----------------------------------------------------------

  var VARIANTS = ["underline", "strikethrough"];

  // Each markup carries a per-variant marker in its /T (author) field so the
  // save patch can find our objects and pick the right subtype. It used to be
  // the opacity value, but opacity is now user-controlled, so it moved here.
  // The marker is ASCII, so it appears verbatim in the saved bytes; the patch
  // blanks it afterwards. (On an encrypted PDF the string is encrypted and the
  // marker can't be found — the mark still renders via its /AP; only /Subtype
  // stays Highlight, exactly like the object-stream fallback.)
  var MARK_PREFIX = "zzSPDFmk";
  var MARK_TAG = { underline: "U", strikethrough: "S" };
  var TAG_VARIANT = { U: "underline", S: "strikethrough" };

  // 19-byte replacements for "/Subtype /Highlight" (also 19 bytes).
  var SUBTYPE_REPLACEMENT = {
    underline: "/Subtype /Underline",
    strikethrough: "/Subtype /StrikeOut",
  };
  var HIGHLIGHT_SUBTYPE = "/Subtype /Highlight";

  // pdf.js annotation-editor mode codes (AnnotationEditorType).
  var MODE_NONE = 0;
  var MODE_FREETEXT = 3;
  var MODE_HIGHLIGHT = 9;
  var MODE_INK = 15;

  // AnnotationEditorParamsType.HIGHLIGHT_COLOR (pdf.mjs): sets the default
  // highlight colour via the "switchannotationeditorparams" event.
  var HIGHLIGHT_COLOR = 31;

  // Configurable annotation actions and their default bindings. This list, the
  // defaults, and comboSig() below MUST stay in sync with options/options.js.
  var ACTIONS = [
    "highlight",
    "underline",
    "strikethrough",
    "textbox",
    "pen",
  ];
  var DEFAULT_SHORTCUTS = {
    highlight: "Ctrl+H",
    underline: "Ctrl+U",
    strikethrough: "Ctrl+Shift+U",
    textbox: "Ctrl+B",
    pen: "Ctrl+D",
  };

  // chrome.storage keys we own (invisible to pdf.js — it reads only its own).
  var KEY_SHORTCUTS = "spdfShortcuts";
  var KEY_MARKUP_COLORS = "spdfMarkupColors";
  var KEY_HIGHLIGHT_COLOR = "spdfHighlightColor";
  var storage =
    (typeof chrome !== "undefined" &&
      chrome.storage &&
      (chrome.storage.sync || chrome.storage.local)) ||
    null;

  // pdf.js's annotationStorage serializes any key starting with
  // "pdfjs_internal_editor_" as an editor entry on save; the "spdf_" suffix
  // keeps our keys distinct from pdf.js's own.
  var STORAGE_PREFIX = "pdfjs_internal_editor_spdf_";
  var LAYER_CLASS = "spdf-markup-layer";

  // --- State ---------------------------------------------------------------

  var initialized = false;
  var appRef = null;

  // storageKey -> { pageIndex, variant, color, thickness, opacity,
  //                 quadPoints, outlines, rect }
  var registry = new Map();
  // Stack of { op: "create"|"delete", key, entry } for our own undo.
  var undoStack = [];
  var counter = 0;

  var currentVariant = null; // null = markup mode off.
  var markupColors = {}; // variant -> [r, g, b]; per-tool, loaded from storage.
  var markupThickness = 1; // multiplier of the auto line thickness (0.5-3).
  var markupOpacity = 1; // 0.15-1.
  var selectedKey = null;

  // action -> combo string, plus its reverse (combo -> action) for lookups.
  var shortcuts = {};
  var sigToAction = {};
  var highlightColorHex = null; // persisted default highlight colour "#RRGGBB".
  var highlightColorApplied = false; // gate: seed pdf.js default once per doc.

  var suppressModeSync = false; // guard so our own mode dispatch doesn't recurse.
  var originalLen = -1; // cached byte length of the pristine PDF.
  var warnedSubtype = false; // gate so the save warning logs at most once.

  // --- Small helpers -------------------------------------------------------

  function hexToRgb(hex) {
    var m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
    if (!m) {
      return null;
    }
    var n = parseInt(m[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }

  function rgbToCss(rgb) {
    return "rgb(" + rgb[0] + "," + rgb[1] + "," + rgb[2] + ")";
  }

  function rgbToHex(rgb) {
    function h(c) {
      var s = (c & 255).toString(16);
      return s.length === 1 ? "0" + s : s;
    }
    return ("#" + h(rgb[0]) + h(rgb[1]) + h(rgb[2])).toUpperCase();
  }

  // Parse the highlightEditorColors pref ("name=#RRGGBB,...") into swatches,
  // dropping the high-contrast (_HCM) duplicates.
  function paletteColors() {
    var out = [];
    try {
      var raw = window.PDFViewerApplicationOptions.get("highlightEditorColors");
      if (typeof raw !== "string") {
        return out;
      }
      raw.split(",").forEach(function (pair) {
        var eq = pair.indexOf("=");
        if (eq < 0) {
          return;
        }
        var name = pair.slice(0, eq).trim();
        if (/_HCM$/.test(name)) {
          return;
        }
        var rgb = hexToRgb(pair.slice(eq + 1));
        if (rgb) {
          out.push(rgb);
        }
      });
    } catch (e) {
      /* no-op */
    }
    return out;
  }

  // --- Settings: shortcuts + persisted colours -----------------------------

  // Canonical combo string: [Ctrl+][Alt+][Shift+]KEY. Ctrl covers Cmd. Returns
  // null for a bare modifier press. MUST match options/options.js.
  function comboSig(e) {
    var k = e.key;
    if (k === "Control" || k === "Shift" || k === "Alt" || k === "Meta") {
      return null;
    }
    var parts = [];
    if (e.ctrlKey || e.metaKey) {
      parts.push("Ctrl");
    }
    if (e.altKey) {
      parts.push("Alt");
    }
    if (e.shiftKey) {
      parts.push("Shift");
    }
    if (k === " ") {
      k = "Space";
    } else if (k.length === 1) {
      k = k.toUpperCase();
    }
    parts.push(k);
    return parts.join("+");
  }

  function actionForSig(sig) {
    return sig && sigToAction[sig] ? sigToAction[sig] : null;
  }

  // Rebuild the action/combo maps from a stored JSON string, filling any
  // missing action from the defaults.
  function applyShortcuts(jsonStr) {
    var obj = null;
    try {
      obj = JSON.parse(jsonStr);
    } catch (e) {
      obj = null;
    }
    var map = {};
    var rev = {};
    for (var i = 0; i < ACTIONS.length; i++) {
      var a = ACTIONS[i];
      var combo =
        obj && typeof obj[a] === "string" && obj[a]
          ? obj[a]
          : DEFAULT_SHORTCUTS[a];
      map[a] = combo;
      rev[combo] = a;
    }
    shortcuts = map;
    sigToAction = rev;
    refreshToolbarTooltips();
  }

  // Keep the markup toolbar button tooltips showing their current binding.
  function refreshToolbarTooltips() {
    var labels = {
      underline: "Underline",
      strikethrough: "Strikethrough",
    };
    VARIANTS.forEach(function (v) {
      var btn = buttons[v];
      if (!btn) {
        return;
      }
      var title =
        labels[v] + " (" + (shortcuts[v] || DEFAULT_SHORTCUTS[v]) + ")";
      btn.title = title;
      btn.setAttribute("aria-label", title);
    });
  }

  function applyMarkupColors(jsonStr) {
    var obj = null;
    try {
      obj = JSON.parse(jsonStr);
    } catch (e) {
      obj = null;
    }
    if (!obj) {
      return;
    }
    VARIANTS.forEach(function (v) {
      if (typeof obj[v] === "string") {
        var rgb = hexToRgb(obj[v]);
        if (rgb) {
          markupColors[v] = rgb;
        }
      }
    });
    reflectSwatches();
  }

  function persistMarkupColors() {
    if (!storage) {
      return;
    }
    var obj = {};
    VARIANTS.forEach(function (v) {
      if (markupColors[v]) {
        obj[v] = rgbToHex(markupColors[v]);
      }
    });
    storage.set({ spdfMarkupColors: JSON.stringify(obj) });
  }

  // Push a default highlight colour into pdf.js (no-ops if the editor layer
  // isn't live yet; we also retry on pagerendered and before each highlight).
  function applyHighlightColor(hex) {
    if (!hex || !appRef) {
      return;
    }
    try {
      appRef.eventBus.dispatch("switchannotationeditorparams", {
        source: window,
        type: HIGHLIGHT_COLOR,
        value: hex,
      });
    } catch (e) {
      /* editor not ready; ignore */
    }
  }

  function loadSettings() {
    if (!storage) {
      return;
    }
    storage.get(
      [KEY_SHORTCUTS, KEY_MARKUP_COLORS, KEY_HIGHLIGHT_COLOR],
      function (res) {
        if (!res) {
          return;
        }
        if (typeof res[KEY_SHORTCUTS] === "string") {
          applyShortcuts(res[KEY_SHORTCUTS]);
        }
        if (typeof res[KEY_MARKUP_COLORS] === "string") {
          applyMarkupColors(res[KEY_MARKUP_COLORS]);
        }
        var hc = res[KEY_HIGHLIGHT_COLOR];
        if (typeof hc === "string" && /^#[0-9a-fA-F]{6}$/.test(hc)) {
          highlightColorHex = hc.toUpperCase();
          applyHighlightColor(highlightColorHex); // best effort; retried on render
        }
      }
    );
    if (chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener(function (changes) {
        // Shortcuts are edited on the options page -> apply live. Colours are
        // authored in the viewer, so they need no cross-surface sync here.
        var ch = changes[KEY_SHORTCUTS];
        if (ch) {
          // A string newValue = edited; missing = reset -> back to defaults.
          applyShortcuts(
            typeof ch.newValue === "string"
              ? ch.newValue
              : JSON.stringify(DEFAULT_SHORTCUTS)
          );
        }
      });
    }
  }

  // A non-collapsed text selection sitting in a page's text layer.
  function hasTextSelection() {
    var sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      return false;
    }
    var a = sel.anchorNode;
    var el = a && a.nodeType === 1 ? a : a && a.parentElement;
    return !!(el && el.closest && el.closest(".textLayer"));
  }

  // pdf.js's highlightSelection() switches the viewer into HIGHLIGHT mode to
  // create the mark, which leaves the highlight tool selected. When the
  // shortcut was fired from normal mode we bounce straight back to normal so no
  // tool stays active. The mark is created as the mode-changed event fires, so
  // we wait for that, then drop to NONE on the next tick (after creation).
  var returnToNoneArmed = false;

  function onModeChangedForReturn(evt) {
    if (evt && evt.mode === MODE_HIGHLIGHT) {
      disarmReturnToNone();
      setTimeout(function () {
        if (currentPdfMode() === MODE_HIGHLIGHT) {
          dispatchMode(MODE_NONE);
        }
      }, 0);
    }
  }

  function armReturnToNone() {
    if (returnToNoneArmed || !appRef) {
      return;
    }
    returnToNoneArmed = true;
    appRef.eventBus.on("annotationeditormodechanged", onModeChangedForReturn);
    // Safety net: stop listening if the expected mode change never arrives.
    setTimeout(disarmReturnToNone, 1500);
  }

  function disarmReturnToNone() {
    if (!returnToNoneArmed) {
      return;
    }
    returnToNoneArmed = false;
    appRef.eventBus.off("annotationeditormodechanged", onModeChangedForReturn);
  }

  // Turn the current selection into a native pdf.js highlight (editable), using
  // the persisted highlight colour. Falls back to toggling the tool.
  function highlightCurrentSelection() {
    if (currentVariant) {
      setVariant(null);
    }
    var uiManager = null;
    try {
      var lp = appRef.pdfViewer && appRef.pdfViewer._layerProperties;
      uiManager = lp && lp.annotationEditorUIManager;
    } catch (e) {
      uiManager = null;
    }
    if (!uiManager || typeof uiManager.highlightSelection !== "function") {
      togglePdfEditor(MODE_HIGHLIGHT);
      return;
    }
    if (highlightColorHex) {
      applyHighlightColor(highlightColorHex);
    }
    // Only auto-return when we start from normal mode — if the user is already
    // in highlight mode (e.g. via the toolbar) leave them there.
    if (currentPdfMode() === MODE_NONE) {
      armReturnToNone();
    }
    try {
      uiManager.highlightSelection("");
    } catch (e) {
      disarmReturnToNone();
      togglePdfEditor(MODE_HIGHLIGHT);
    }
  }

  // --- Styles --------------------------------------------------------------
  // All markup styling (button icons, the SVG overlay layer, the colour
  // popover) lives in the sibling stylesheet pdfnerd.css, loaded from
  // viewer.html via <link>. It CANNOT be an injected <style>: the viewer's
  // Content-Security-Policy is `style-src 'self'` with no 'unsafe-inline', so
  // a <style> element's inline text is silently dropped by Chrome (the symptom
  // was icon-less grey buttons and an invisible, unsized overlay). A same-
  // origin <link> stylesheet is allowed; CSSOM .style writes (used below for
  // popover positioning) are exempt from CSP too.

  // --- Toolbar -------------------------------------------------------------

  function makeButton(id, tooltip) {
    var wrap = document.createElement("div");
    wrap.className = "toolbarButtonWithContainer";

    var btn = document.createElement("button");
    btn.id = id;
    btn.className = "toolbarButton";
    btn.type = "button";
    btn.tabIndex = 0;
    btn.title = tooltip;
    btn.setAttribute("aria-label", tooltip);
    btn.setAttribute("aria-checked", "false");
    // A hidden span keeps the same DOM shape as pdf.js's buttons.
    btn.appendChild(document.createElement("span"));

    wrap.appendChild(btn);
    return { wrap: wrap, btn: btn };
  }

  var buttons = {}; // variant -> button element.

  function injectToolbar(attempt) {
    var host = document.getElementById("editorModeButtons");
    var inkBlock = document.getElementById("editorInk");
    if (!host || !inkBlock) {
      // The toolbar may not be in the DOM yet; retry briefly.
      if ((attempt || 0) < 40) {
        setTimeout(function () {
          injectToolbar((attempt || 0) + 1);
        }, 150);
      }
      return;
    }
    if (document.getElementById("spdfUnderlineButton")) {
      return;
    }

    var u = makeButton("spdfUnderlineButton", "Underline");
    var s = makeButton("spdfStrikeButton", "Strikethrough");

    host.insertBefore(u.wrap, inkBlock);
    host.insertBefore(s.wrap, inkBlock);

    buttons.underline = u.btn;
    buttons.strikethrough = s.btn;

    u.btn.addEventListener("click", function () {
      toggleVariant("underline");
    });
    s.btn.addEventListener("click", function () {
      toggleVariant("strikethrough");
    });

    buildColorPopover();
    refreshToolbarTooltips();
  }

  function reflectButtons() {
    VARIANTS.forEach(function (v) {
      var btn = buttons[v];
      if (!btn) {
        return;
      }
      var on = currentVariant === v;
      btn.classList.toggle("toggled", on);
      btn.setAttribute("aria-checked", on ? "true" : "false");
    });
  }

  // --- Colour / thickness / opacity popover --------------------------------

  var popover = null;
  var swatchRow = null;
  var thicknessSlider = null;
  var opacitySlider = null;

  function buildColorPopover() {
    popover = document.createElement("div");
    popover.className = "spdf-color-popover";

    swatchRow = document.createElement("div");
    swatchRow.className = "spdf-swatch-row";
    popover.appendChild(swatchRow);

    var sliders = document.createElement("div");
    sliders.className = "spdf-slider-rows";
    thicknessSlider = makeSlider(
      "Thickness",
      0.5,
      3,
      0.1,
      markupThickness,
      function (v) {
        // Only move the session default when a tool is active; when restyling a
        // selected mark with no tool on, leave the default untouched.
        if (currentVariant) {
          markupThickness = v;
        }
        applyToSelected("thickness", v);
      }
    );
    opacitySlider = makeSlider("Opacity", 0.15, 1, 0.05, markupOpacity, function (
      v
    ) {
      if (currentVariant) {
        markupOpacity = v;
      }
      applyToSelected("opacity", v);
    });
    sliders.appendChild(thicknessSlider.row);
    sliders.appendChild(opacitySlider.row);
    popover.appendChild(sliders);

    // Anchored under the toolbar inside #outerContainer so it inherits the
    // viewer theme; it overlays the page area.
    (document.getElementById("outerContainer") || document.body).appendChild(
      popover
    );
  }

  // One slider builder, reused for thickness and opacity.
  function makeSlider(label, min, max, step, value, onInput) {
    var row = document.createElement("label");
    row.className = "spdf-slider";
    var span = document.createElement("span");
    span.className = "spdf-slider-label";
    span.textContent = label;
    var input = document.createElement("input");
    input.type = "range";
    input.min = String(min);
    input.max = String(max);
    input.step = String(step);
    input.value = String(value);
    input.addEventListener("input", function () {
      onInput(parseFloat(input.value));
    });
    row.appendChild(span);
    row.appendChild(input);
    return { row: row, input: input };
  }

  // Apply a slider change to the selected mark (if any). The caller also sets
  // the session default so new marks inherit it.
  function applyToSelected(field, v) {
    if (!selectedKey) {
      return;
    }
    var entry = registry.get(selectedKey);
    if (!entry) {
      return;
    }
    entry[field] = v;
    if (field === "thickness") {
      entry.outlines = outlinesFor(entry.variant, entry.quadPoints, v);
    }
    touchExisting(entry);
    appRef.pdfDocument.annotationStorage.setValue(selectedKey, carrierFor(entry));
    repaintPage(entry.pageIndex);
  }

  // Show either the selected mark's values or the session defaults.
  function syncSliders() {
    if (!thicknessSlider) {
      return;
    }
    var entry = selectedKey ? registry.get(selectedKey) : null;
    thicknessSlider.input.value = String(entry ? entry.thickness : markupThickness);
    opacitySlider.input.value = String(entry ? entry.opacity : markupOpacity);
  }

  // Per-tool markup colour, defaulting lazily to the first palette swatch so
  // the user's custom palette (loaded asynchronously) wins over the built-in.
  function currentColor(variant) {
    var v = variant || currentVariant || "underline";
    if (!markupColors[v]) {
      var pal = paletteColors();
      markupColors[v] = pal.length ? pal[0].slice() : [255, 204, 102];
    }
    return markupColors[v];
  }

  function rebuildSwatches() {
    if (!swatchRow) {
      return;
    }
    while (swatchRow.firstChild) {
      swatchRow.removeChild(swatchRow.firstChild);
    }
    paletteColors().forEach(function (rgb) {
      var sw = document.createElement("button");
      sw.type = "button";
      sw.className = "spdf-swatch";
      sw.style.backgroundColor = rgbToCss(rgb);
      sw.setAttribute("aria-label", "Set markup colour");
      sw.addEventListener("click", function () {
        if (currentVariant) {
          markupColors[currentVariant] = rgb.slice();
          persistMarkupColors();
        }
        reflectSwatches();
        recolorSelected(rgb);
      });
      sw.__rgb = rgb;
      swatchRow.appendChild(sw);
    });
    currentColor(currentVariant); // resolve the default so its swatch gets the ring.
    reflectSwatches();
  }

  function reflectSwatches() {
    if (!swatchRow) {
      return;
    }
    var mc = currentVariant ? markupColors[currentVariant] : null;
    Array.prototype.forEach.call(
      swatchRow.querySelectorAll(".spdf-swatch"),
      function (sw) {
        var same =
          mc &&
          sw.__rgb[0] === mc[0] &&
          sw.__rgb[1] === mc[1] &&
          sw.__rgb[2] === mc[2];
        sw.classList.toggle("spdf-active", !!same);
      }
    );
  }

  // Bounding rect (client coords) of the selected mark's outlines on its page,
  // for anchoring the inline toolbar. Mirrors the viewport mapping in hitTest.
  function selectedMarkClientRect() {
    var entry = selectedKey ? registry.get(selectedKey) : null;
    if (!entry) {
      return null;
    }
    var pageView = appRef.pdfViewer.getPageView(entry.pageIndex);
    if (!pageView || !pageView.div) {
      return null;
    }
    var vp = pageView.viewport;
    var layer = pageView.div.querySelector("." + LAYER_CLASS);
    var base = (layer || pageView.div).getBoundingClientRect();
    var rx = base.width / vp.width;
    var ry = base.height / vp.height;
    var minX = Infinity;
    var minY = Infinity;
    var maxX = -Infinity;
    var maxY = -Infinity;
    entry.outlines.forEach(function (outline) {
      for (var i = 0; i < outline.length; i += 2) {
        var vpt = vp.convertToViewportPoint(outline[i], outline[i + 1]);
        if (vpt[0] < minX) minX = vpt[0];
        if (vpt[0] > maxX) maxX = vpt[0];
        if (vpt[1] < minY) minY = vpt[1];
        if (vpt[1] > maxY) maxY = vpt[1];
      }
    });
    if (!isFinite(minX)) {
      return null;
    }
    return {
      left: base.left + minX * rx,
      top: base.top + minY * ry,
      right: base.left + maxX * rx,
      bottom: base.top + maxY * ry,
    };
  }

  function positionPopover() {
    if (!popover) {
      return;
    }
    // Inline-toolbar mode: anchor under the selected mark (like pdf.js's
    // highlight toolbar). Otherwise sit under the active tool button.
    var markRect = selectedMarkClientRect();
    if (markRect) {
      var pw = popover.offsetWidth || 240;
      popover.style.top = markRect.bottom + 6 + "px";
      popover.style.left =
        Math.min(Math.max(8, markRect.left), window.innerWidth - pw - 8) + "px";
      return;
    }
    var anchor = buttons[currentVariant] || buttons.underline;
    if (!anchor) {
      return;
    }
    var r = anchor.getBoundingClientRect();
    popover.style.top = r.bottom + 6 + "px";
    // Right-align to the anchor so it stays under the tool cluster.
    popover.style.left = Math.max(8, r.left - 8) + "px";
  }

  // rAF-throttled reposition so the popover tracks its anchor as the page
  // scrolls or the window resizes.
  var repositionRaf = 0;
  function repositionPopover() {
    if (repositionRaf) {
      return;
    }
    repositionRaf = requestAnimationFrame(function () {
      repositionRaf = 0;
      if (popover && popover.classList.contains("spdf-open")) {
        positionPopover();
      }
    });
  }

  function showPopover(show) {
    if (!popover) {
      return;
    }
    if (show) {
      rebuildSwatches();
      syncSliders();
      positionPopover();
      popover.classList.add("spdf-open");
    } else {
      popover.classList.remove("spdf-open");
    }
  }

  // --- Mode toggling -------------------------------------------------------

  function currentPdfMode() {
    try {
      var m = appRef.pdfViewer.annotationEditorMode;
      return typeof m === "number" ? m : MODE_NONE;
    } catch (e) {
      return MODE_NONE;
    }
  }

  function dispatchMode(mode) {
    appRef.eventBus.dispatch("switchannotationeditormode", {
      source: window,
      mode: mode,
    });
  }

  // Toggle a pdf.js built-in editor (highlight / text / ink) from a keyboard
  // shortcut, turning our markup mode off first.
  function togglePdfEditor(mode) {
    if (currentVariant) {
      setVariant(null);
    }
    dispatchMode(currentPdfMode() === mode ? MODE_NONE : mode);
  }

  function setVariant(variant) {
    if (variant === currentVariant) {
      return;
    }
    currentVariant = variant;
    if (variant) {
      // Activating a tool starts fresh so the palette shows the tool's defaults.
      selectKey(null);
      // Markup and pdf.js editors are mutually exclusive: drop pdf.js's mode.
      if (currentPdfMode() !== MODE_NONE) {
        suppressModeSync = true;
        dispatchMode(MODE_NONE);
        suppressModeSync = false;
      }
    }
    // Toggling the tool off keeps any selected mark editable — its inline
    // toolbar stays open, so the popover follows the selection.
    reflectButtons();
    showPopover(!!variant || !!selectedKey);
  }

  function toggleVariant(variant) {
    setVariant(currentVariant === variant ? null : variant);
  }

  // --- Keyboard ------------------------------------------------------------

  function isTypingTarget(el) {
    if (!el) {
      return false;
    }
    var tag = el.tagName;
    return (
      tag === "INPUT" ||
      tag === "TEXTAREA" ||
      tag === "SELECT" ||
      el.isContentEditable
    );
  }

  function onKeyDown(e) {
    if (isTypingTarget(document.activeElement)) {
      return;
    }

    // Selection editing keys work whenever we own the page (no pdf.js editor
    // active) — whether or not a markup tool is toggled on. This is what makes a
    // placed mark behave like a highlight: click to select, then Delete/Escape.
    if (currentPdfMode() === MODE_NONE) {
      if (e.key === "Escape") {
        if (selectedKey) {
          selectKey(null);
          showPopover(!!currentVariant);
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        if (currentVariant) {
          setVariant(null);
          e.preventDefault();
          e.stopPropagation();
          return;
        }
      } else if (e.key === "Delete" || e.key === "Backspace") {
        if (selectedKey) {
          deleteMarkup(selectedKey);
          showPopover(!!currentVariant);
          e.preventDefault();
          e.stopPropagation();
          return;
        }
      }
    }

    // Our undo: only swallow Ctrl+Z when we have something to undo and no pdf.js
    // editor is active; otherwise leave it for pdf.js. (Undo is not remappable.)
    if (
      (e.ctrlKey || e.metaKey) &&
      !e.altKey &&
      !e.shiftKey &&
      e.key.toLowerCase() === "z" &&
      undoStack.length &&
      currentPdfMode() === MODE_NONE
    ) {
      undo();
      e.preventDefault();
      e.stopPropagation();
      return;
    }

    var action = actionForSig(comboSig(e));
    if (!action) {
      return; // leave Ctrl+S, Ctrl+P and everything else untouched.
    }
    e.preventDefault();
    e.stopPropagation();

    if (action === "highlight") {
      if (hasTextSelection()) {
        highlightCurrentSelection();
      } else {
        if (highlightColorHex) {
          applyHighlightColor(highlightColorHex);
        }
        togglePdfEditor(MODE_HIGHLIGHT);
      }
    } else if (action === "underline" || action === "strikethrough") {
      // Selection first: apply this style to it. Otherwise toggle the tool so
      // the toolbar + mouse-drag flow still works.
      if (hasTextSelection()) {
        createMarkupsFromSelection(action);
      } else {
        toggleVariant(action);
      }
    } else if (action === "textbox") {
      togglePdfEditor(MODE_FREETEXT);
    } else if (action === "pen") {
      togglePdfEditor(MODE_INK);
    }
  }

  // --- Selection -> markup -------------------------------------------------

  function pageIndexFromRect(r, range) {
    var cx = (r.left + r.right) / 2;
    var cy = (r.top + r.bottom) / 2;
    var el = document.elementFromPoint(cx, cy);
    var page = el && el.closest ? el.closest(".page") : null;
    if (!page && range) {
      var start = range.startContainer;
      var node = start.nodeType === 1 ? start : start.parentElement;
      page = node && node.closest ? node.closest(".page") : null;
    }
    if (!page) {
      return -1;
    }
    var n = parseInt(page.dataset.pageNumber, 10);
    return isNaN(n) ? -1 : n - 1;
  }

  // Descender clearance for the underline, as a fraction of the line-box
  // height: how far below the glyph box the stroke's top edge sits. The
  // selection box bottom (getClientRects) is the font's full descent, already
  // a touch below most real descenders, so a small extra gap drops the line
  // clear of g/j/p/q/y — emulating CSS text-underline-position:under. The
  // stroke then hangs down into the top of the inter-line gap, leaving the
  // rest as breathing room to the line below. Bump this for more clearance.
  var UNDERLINE_GAP = 0.05;
  // Strikethrough sits at 3/7 of the box height up from the bottom — the
  // x-height centre, the MuPDF/PDFBox convention.
  var STRIKE_POS = 3 / 7;

  // Build one variant's outline polygon for a single text box. `t` is the
  // absolute stroke weight in PDF units — computed once per mark by
  // markThickness() so every line of a multi-line selection gets the same
  // weight.
  function buildOutline(variant, x0, x1, yBot, yTop, t) {
    var h = yTop - yBot;
    if (variant === "underline") {
      // Top edge just below the glyph box; the band hangs downward by t.
      var yu = yBot - UNDERLINE_GAP * h;
      return [x0, yu - t, x1, yu - t, x1, yu, x0, yu];
    }
    // strikethrough: a band centred on the x-height midline.
    var ys = yBot + STRIKE_POS * h;
    var half = t / 2;
    return [x0, ys - half, x1, ys - half, x1, ys + half, x0, ys + half];
  }

  // One stroke weight for a whole mark: the median box height (robust against
  // an odd-sized first-line rect or a stray superscript) at the reference
  // weight height/16 (MuPDF; PDFBox uses a similar fixed 1.5pt), floored so
  // tiny text keeps a visible line, scaled by the user's thickness multiplier.
  function markThickness(heights, multiplier) {
    if (!heights.length) {
      return 0.75 * multiplier;
    }
    var sorted = heights.slice().sort(function (a, b) {
      return a - b;
    });
    var mid = Math.floor(sorted.length / 2);
    var median =
      sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    return Math.max(0.75, median / 16) * multiplier;
  }

  // Rebuild every outline for a mark from its stored quad points, so a
  // thickness change can be re-applied to an existing mark. Our quad order is
  // x0,yTop, x1,yTop, x0,yBot, x1,yBot per box (see buildPageEntry).
  function outlinesFor(variant, quadPoints, thickness) {
    var heights = [];
    for (var i = 0; i + 7 < quadPoints.length; i += 8) {
      heights.push(quadPoints[i + 1] - quadPoints[i + 5]);
    }
    var t = markThickness(heights, thickness);
    var outlines = [];
    for (var j = 0; j + 7 < quadPoints.length; j += 8) {
      outlines.push(
        buildOutline(
          variant,
          quadPoints[j],
          quadPoints[j + 2],
          quadPoints[j + 5],
          quadPoints[j + 1],
          t
        )
      );
    }
    return outlines;
  }

  function createMarkupsFromSelection(variantOverride) {
    var sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      return;
    }
    var anchor = sel.anchorNode;
    var anchorEl = anchor && anchor.nodeType === 1 ? anchor : anchor && anchor.parentElement;
    if (!anchorEl || !anchorEl.closest || !anchorEl.closest(".textLayer")) {
      return;
    }

    // Group client rects by page index.
    var byPage = new Map(); // pageIndex -> [rect, ...]
    for (var ri = 0; ri < sel.rangeCount; ri++) {
      var range = sel.getRangeAt(ri);
      var rects = range.getClientRects();
      for (var i = 0; i < rects.length; i++) {
        var r = rects[i];
        if (r.width <= 0 || r.height <= 0) {
          continue;
        }
        var pi = pageIndexFromRect(r, range);
        if (pi < 0) {
          continue;
        }
        if (!byPage.has(pi)) {
          byPage.set(pi, []);
        }
        byPage.get(pi).push(r);
      }
    }
    if (byPage.size === 0) {
      return;
    }

    var variant = variantOverride || currentVariant;
    if (!variant) {
      return;
    }
    var touched = [];
    byPage.forEach(function (rects, pageIndex) {
      var entry = buildPageEntry(pageIndex, variant, rects);
      if (entry) {
        commitEntry(entry);
        touched.push(pageIndex);
      }
    });

    sel.removeAllRanges();
    touched.forEach(repaintPage);
  }

  // Collapse a selection's client rects into per-line boxes. getClientRects()
  // returns one rect per text-layer span fragment, and their heights vary
  // within a line (the first fragment of a selection especially), which used
  // to give each fragment its own stroke weight and a ragged, double-drawn
  // band. Bucket rects that overlap vertically by at least half the smaller
  // height (same visual line), then merge horizontal neighbours — keeping
  // runs split across a wide gap (a column gutter) apart.
  function mergeLineRects(rects) {
    var lines = [];
    rects.forEach(function (r) {
      for (var i = 0; i < lines.length; i++) {
        var line = lines[i];
        var overlap =
          Math.min(line.bottom, r.bottom) - Math.max(line.top, r.top);
        if (overlap >= Math.min(line.bottom - line.top, r.height) / 2) {
          line.top = Math.min(line.top, r.top);
          line.bottom = Math.max(line.bottom, r.bottom);
          line.rects.push(r);
          return;
        }
      }
      lines.push({ top: r.top, bottom: r.bottom, rects: [r] });
    });

    var boxes = [];
    lines.forEach(function (line) {
      var h = line.bottom - line.top;
      line.rects.sort(function (a, b) {
        return a.left - b.left;
      });
      var run = null;
      line.rects.forEach(function (r) {
        if (run && r.left - run.right <= h) {
          run.right = Math.max(run.right, r.right);
          run.top = Math.min(run.top, r.top);
          run.bottom = Math.max(run.bottom, r.bottom);
        } else {
          run = { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
          boxes.push(run);
        }
      });
    });
    return boxes;
  }

  function buildPageEntry(pageIndex, variant, rects) {
    var pageView = appRef.pdfViewer.getPageView(pageIndex);
    if (!pageView || !pageView.textLayer || !pageView.textLayer.div) {
      return null;
    }
    var pageBox = pageView.textLayer.div.getBoundingClientRect();

    var quads = []; // flat Float32 quad points.
    var minX = Infinity;
    var minY = Infinity;
    var maxX = -Infinity;
    var maxY = -Infinity;

    mergeLineRects(rects).forEach(function (r) {
      var p1 = pageView.getPagePoint(r.left - pageBox.left, r.top - pageBox.top);
      var p2 = pageView.getPagePoint(
        r.right - pageBox.left,
        r.bottom - pageBox.top
      );
      var x0 = Math.min(p1[0], p2[0]);
      var x1 = Math.max(p1[0], p2[0]);
      var yBot = Math.min(p1[1], p2[1]);
      var yTop = Math.max(p1[1], p2[1]);

      // pdf.js quad order: top-left, top-right, bottom-left, bottom-right.
      quads.push(x0, yTop, x1, yTop, x0, yBot, x1, yBot);

      if (x0 < minX) minX = x0;
      if (x1 > maxX) maxX = x1;
      if (yBot < minY) minY = yBot;
      if (yTop > maxY) maxY = yTop;
    });

    if (!isFinite(minX)) {
      return null;
    }
    var quadPoints = Float32Array.from(quads);
    var pad = 2;
    return {
      pageIndex: pageIndex,
      variant: variant,
      color: currentColor(variant).slice(),
      thickness: markupThickness,
      opacity: markupOpacity,
      quadPoints: quadPoints,
      outlines: outlinesFor(variant, quadPoints, markupThickness),
      rect: [minX - pad, minY - pad, maxX + pad, maxY + pad],
    };
  }

  // The appearance stream is clipped to /Rect (it becomes the /AP BBox), so
  // the carrier's rect must cover the outlines too: a cranked-up thickness
  // slider can push a stroke outside the original quad box.
  function rectFor(entry) {
    var minX = Infinity;
    var minY = Infinity;
    var maxX = -Infinity;
    var maxY = -Infinity;
    function feed(x, y) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    var q = entry.quadPoints;
    for (var i = 0; i + 1 < q.length; i += 2) {
      feed(q[i], q[i + 1]);
    }
    entry.outlines.forEach(function (o) {
      for (var j = 0; j + 1 < o.length; j += 2) {
        feed(o[j], o[j + 1]);
      }
    });
    var pad = 2;
    return [minX - pad, minY - pad, maxX + pad, maxY + pad];
  }

  // Turn an entry into an annotationStorage carrier object. For a NEW mark,
  // `user` carries our save marker (written to /T, then blanked by the patch)
  // so patchTail can fix /Subtype. For a mark already baked into the file
  // (entry.existing = its annotation id) we set `id` instead: pdf.js then
  // rewrites the ORIGINAL object in place — its /Subtype is already correct
  // (createNewDict uses setIfNotExists), so no marker and no patch. The
  // built-in `thickness` field is pdf.js's highlight thickness (unused for
  // text markup — our thickness is baked into `outlines`).
  function carrierFor(entry) {
    var carrier = {
      annotationType: MODE_HIGHLIGHT,
      pageIndex: entry.pageIndex,
      rect: rectFor(entry),
      rotation: 0,
      structTreeParentId: null,
      popupRef: "",
      deleted: false,
      id: entry.existing || null,
      thickness: 1,
      color: entry.color.slice(),
      opacity: entry.opacity,
      quadPoints: entry.quadPoints,
      outlines: entry.outlines,
    };
    if (!entry.existing) {
      carrier.user = MARK_PREFIX + MARK_TAG[entry.variant];
    }
    return carrier;
  }

  function commitEntry(entry) {
    var key = STORAGE_PREFIX + counter++;
    appRef.pdfDocument.annotationStorage.setValue(key, carrierFor(entry));
    registry.set(key, entry);
    undoStack.push({ op: "create", key: key, entry: entry });
  }

  // --- Delete / recolor / undo --------------------------------------------

  // Live-hide (or unhide) an annotation baked into the file: at render time
  // pdf.js's mustBeViewed() consults annotationStorage[id].noView, and
  // refresh() makes the visible pages re-render with fresh operator lists.
  function hideExisting(annotationId, hide) {
    var store = appRef.pdfDocument.annotationStorage;
    if (hide) {
      store.setValue(annotationId, { noView: true, noPrint: true });
    } else {
      store.remove(annotationId);
    }
    try {
      appRef.pdfViewer.refresh();
    } catch (e) {
      /* the next zoom/scroll re-render picks it up */
    }
  }

  // First restyle of a file-baked mark: hide the canvas-painted original and
  // take over drawing it; the id-carrier rewrites the object on save.
  function touchExisting(entry) {
    if (!entry.existing || entry.touched) {
      return;
    }
    entry.touched = true;
    hideExisting(entry.existing, true);
  }

  function deleteMarkup(key) {
    var entry = registry.get(key);
    if (!entry) {
      return;
    }
    if (entry.existing) {
      // A mark loaded from the file: queue a real deletion for the next save
      // (drops the ref from the page's /Annots) and hide the canvas-painted
      // original right away. Reusing the entry's key means this replaces any
      // pending restyle carrier for the same mark.
      appRef.pdfDocument.annotationStorage.setValue(key, {
        deleted: true,
        id: entry.existing,
        pageIndex: entry.pageIndex,
        popupRef: null,
      });
      if (!entry.touched) {
        hideExisting(entry.existing, true);
      }
    } else {
      appRef.pdfDocument.annotationStorage.remove(key);
    }
    registry.delete(key);
    if (selectedKey === key) {
      selectedKey = null;
    }
    undoStack.push({ op: "delete", key: key, entry: entry });
    repaintPage(entry.pageIndex);
  }

  function recolorSelected(rgb) {
    if (!selectedKey) {
      return;
    }
    var entry = registry.get(selectedKey);
    if (!entry) {
      return;
    }
    entry.color = rgb.slice();
    touchExisting(entry);
    appRef.pdfDocument.annotationStorage.setValue(selectedKey, carrierFor(entry));
    repaintPage(entry.pageIndex);
  }

  function undo() {
    var op = undoStack.pop();
    if (!op) {
      return;
    }
    if (op.op === "create") {
      // Undo a creation -> remove it (without re-pushing to the stack).
      appRef.pdfDocument.annotationStorage.remove(op.key);
      registry.delete(op.key);
      if (selectedKey === op.key) {
        selectKey(null);
      }
    } else if (op.entry.existing) {
      // Undo deleting a file-baked mark: drop the deletion tombstone. A
      // restyled mark gets its carrier back (original stays hidden, we draw
      // it); a pristine one just unhides the canvas-painted original.
      if (op.entry.touched) {
        appRef.pdfDocument.annotationStorage.setValue(
          op.key,
          carrierFor(op.entry)
        );
      } else {
        appRef.pdfDocument.annotationStorage.remove(op.key);
        hideExisting(op.entry.existing, false);
      }
      registry.set(op.key, op.entry);
    } else {
      // Undo a deletion -> re-create it under its original key.
      appRef.pdfDocument.annotationStorage.setValue(op.key, carrierFor(op.entry));
      registry.set(op.key, op.entry);
    }
    repaintPage(op.entry.pageIndex);
  }

  // --- Selection of an existing markup ------------------------------------

  function selectKey(key) {
    if (selectedKey === key) {
      return;
    }
    var prev = selectedKey;
    selectedKey = key;
    if (prev !== null) {
      var prevEntry = registry.get(prev);
      if (prevEntry) {
        repaintPage(prevEntry.pageIndex);
      }
    }
    if (key !== null) {
      var entry = registry.get(key);
      if (entry) {
        repaintPage(entry.pageIndex);
      }
    }
    // Reflect the (de)selected mark's thickness/opacity in the sliders.
    if (popover && popover.classList.contains("spdf-open")) {
      syncSliders();
    }
  }

  // --- Overlay -------------------------------------------------------------

  var SVG_NS = "http://www.w3.org/2000/svg";

  function repaintPage(pageIndex) {
    var pageView = appRef.pdfViewer.getPageView(pageIndex);
    if (!pageView || !pageView.div) {
      return;
    }
    var host = pageView.div;

    var svg = host.querySelector("." + LAYER_CLASS);
    if (!svg) {
      svg = document.createElementNS(SVG_NS, "svg");
      // className is read-only on SVG elements; use setAttribute.
      svg.setAttribute("class", LAYER_CLASS);
      svg.setAttribute("preserveAspectRatio", "none");
      host.appendChild(svg);
    }
    var vp = pageView.viewport;
    svg.setAttribute("viewBox", "0 0 " + vp.width + " " + vp.height);

    while (svg.firstChild) {
      svg.removeChild(svg.firstChild);
    }

    registry.forEach(function (entry, key) {
      if (entry.pageIndex !== pageIndex) {
        return;
      }
      var css = rgbToCss(entry.color);
      // A mark already baked into the file is painted by pdf.js on the page
      // canvas itself — our polygon is only an invisible hit/selection target
      // until the user restyles it (then the original is hidden and we draw).
      var fillOpacity =
        entry.existing && !entry.touched ? 0 : entry.opacity;
      entry.outlines.forEach(function (outline) {
        var pts = [];
        for (var i = 0; i < outline.length; i += 2) {
          var vpt = vp.convertToViewportPoint(outline[i], outline[i + 1]);
          pts.push(vpt[0] + "," + vpt[1]);
        }
        var poly = document.createElementNS(SVG_NS, "polygon");
        poly.setAttribute("points", pts.join(" "));
        poly.setAttribute("fill", css);
        poly.setAttribute("fill-opacity", String(fillOpacity));
        poly.setAttribute("data-spdf-key", key);
        if (key === selectedKey) {
          poly.setAttribute("class", "spdf-selected");
        }
        svg.appendChild(poly);
      });
    });
  }

  function repaintAll() {
    var pages = new Set();
    registry.forEach(function (entry) {
      pages.add(entry.pageIndex);
    });
    pages.forEach(repaintPage);
  }

  // Even-odd ray-cast point-in-polygon test over a flat [x0,y0,x1,y1,...] array
  // of points, all in the SVG overlay's viewBox (viewport) coordinate space.
  function pointInPolygon(pts, x, y) {
    var inside = false;
    var n = pts.length;
    for (var i = 0, j = n - 2; i < n; j = i, i += 2) {
      var xi = pts[i];
      var yi = pts[i + 1];
      var xj = pts[j];
      var yj = pts[j + 1];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) {
        inside = !inside;
      }
    }
    return inside;
  }

  // Page index under a client point, or -1. Mirrors pageIndexFromRect.
  function pageIndexFromPoint(clientX, clientY) {
    var el = document.elementFromPoint(clientX, clientY);
    var page = el && el.closest ? el.closest(".page") : null;
    if (!page) {
      return -1;
    }
    var n = parseInt(page.dataset.pageNumber, 10);
    return isNaN(n) ? -1 : n - 1;
  }

  // Which markup on `pageIndex` sits under a client point, or null. Marks are
  // drawn on the SVG overlay in viewport units (see repaintPage), so we map the
  // client point into that space and hit-test the same geometry we paint. The
  // text-box quads are the primary hit target (a comfortable click area, like a
  // highlight); the thin outlines are a fallback for a click on the stroke.
  // Last match wins, mirroring paint order for overlapping marks.
  function hitTest(pageIndex, clientX, clientY) {
    var pageView = appRef.pdfViewer.getPageView(pageIndex);
    if (!pageView || !pageView.div) {
      return null;
    }
    var vp = pageView.viewport;
    var layer = pageView.div.querySelector("." + LAYER_CLASS);
    var rect = (layer || pageView.div).getBoundingClientRect();
    if (!rect.width || !rect.height) {
      return null;
    }
    var sx = (clientX - rect.left) * (vp.width / rect.width);
    var sy = (clientY - rect.top) * (vp.height / rect.height);

    function toViewport(flat) {
      var pts = [];
      for (var k = 0; k < flat.length; k += 2) {
        var vpt = vp.convertToViewportPoint(flat[k], flat[k + 1]);
        pts.push(vpt[0], vpt[1]);
      }
      return pts;
    }

    var found = null;
    registry.forEach(function (entry, key) {
      if (entry.pageIndex !== pageIndex) {
        return;
      }
      var q = entry.quadPoints;
      for (var i = 0; i + 7 < q.length; i += 8) {
        // Stored per box as TL,TR,BL,BR; ring order is TL,TR,BR,BL.
        var ring = [
          q[i], q[i + 1], q[i + 2], q[i + 3],
          q[i + 6], q[i + 7], q[i + 4], q[i + 5],
        ];
        if (pointInPolygon(toViewport(ring), sx, sy)) {
          found = key;
          return;
        }
      }
      for (var o = 0; o < entry.outlines.length; o++) {
        if (pointInPolygon(toViewport(entry.outlines[o]), sx, sy)) {
          found = key;
          return;
        }
      }
    });
    return found;
  }

  // Throttled hover feedback: show a pointer cursor when the mouse is over a
  // mark (polygons are pointer-events:none, so :hover can't do this in CSS).
  var hoverRaf = 0;
  function onHoverMove(e) {
    if (registry.size === 0 || currentPdfMode() !== MODE_NONE) {
      document.body.classList.remove("spdf-hover-mark");
      return;
    }
    if (hoverRaf) {
      return;
    }
    var cx = e.clientX;
    var cy = e.clientY;
    hoverRaf = requestAnimationFrame(function () {
      hoverRaf = 0;
      var pageIndex = pageIndexFromPoint(cx, cy);
      var hit = pageIndex >= 0 && !!hitTest(pageIndex, cx, cy);
      document.body.classList.toggle("spdf-hover-mark", hit);
    });
  }

  // Click anywhere selects the markup under the pointer (opening its inline
  // toolbar) or clears the selection. Works whether or not a markup tool is
  // active — but never while a pdf.js editor owns the page, and never mid text
  // selection (so drag-select, copy, and creation-on-pointerup are untouched).
  function onOverlayClick(e) {
    if (currentPdfMode() !== MODE_NONE) {
      return;
    }
    if (hasTextSelection()) {
      return;
    }
    var pageIndex = pageIndexFromPoint(e.clientX, e.clientY);
    var key = pageIndex < 0 ? null : hitTest(pageIndex, e.clientX, e.clientY);
    if (key) {
      selectKey(key);
      showPopover(true);
    } else {
      selectKey(null);
      showPopover(!!currentVariant);
    }
  }

  // --- Existing marks: rehydrate from the file ------------------------------

  // pdf.js AnnotationType codes of the parsed (already saved) annotations —
  // not the same enum as the MODE_* editor types above.
  var TYPE_VARIANT = { 10: "underline", 12: "strikethrough" };

  // getAnnotations() delivers quad points as one flat Float32Array in the
  // same TL,TR,BL,BR-per-box order buildPageEntry produces (the parser
  // normalises them like that; see getQuadPoints in pdf.js).
  function rehydratePage(pageIndex, annots) {
    var added = false;
    annots.forEach(function (a) {
      var variant = TYPE_VARIANT[a.annotationType];
      if (!variant || !a.id || !a.quadPoints || a.quadPoints.length < 8) {
        return;
      }
      var quads = Float32Array.from(a.quadPoints);
      var entry = {
        pageIndex: pageIndex,
        variant: variant,
        color: a.color
          ? [a.color[0], a.color[1], a.color[2]]
          : [255, 204, 102],
        thickness: 1,
        opacity: typeof a.opacity === "number" && a.opacity > 0 ? a.opacity : 1,
        quadPoints: quads,
        outlines: outlinesFor(variant, quads, 1),
        rect: a.rect
          ? [a.rect[0], a.rect[1], a.rect[2], a.rect[3]]
          : null,
        existing: a.id,
        touched: false,
      };
      registry.set(STORAGE_PREFIX + counter++, entry);
      added = true;
    });
    if (added) {
      repaintPage(pageIndex);
    }
  }

  // Walk every page once per document and pull underline / strikethrough
  // annotations — whoever created them — into the registry, so a
  // reopened file's marks are selectable, restylable and deletable exactly
  // like freshly made ones. Sequential on purpose (one worker round-trip at
  // a time), bailing out if another document loads mid-scan. Single-flight
  // per document: attach() and documentloaded can both request it.
  var rehydratedFor = null;

  function rehydrateExisting() {
    var pdfDoc = appRef.pdfDocument;
    if (
      !pdfDoc ||
      typeof pdfDoc.getPage !== "function" ||
      rehydratedFor === pdfDoc
    ) {
      return;
    }
    rehydratedFor = pdfDoc;
    var pageIndex = 0;
    (function next() {
      if (appRef.pdfDocument !== pdfDoc || pageIndex >= pdfDoc.numPages) {
        return;
      }
      var current = pageIndex++;
      pdfDoc
        .getPage(current + 1)
        .then(function (page) {
          return page.getAnnotations();
        })
        .then(function (annots) {
          if (appRef.pdfDocument === pdfDoc) {
            rehydratePage(current, annots);
          }
          next();
        })
        .catch(function () {
          next();
        });
    })();
  }

  // --- Save integration ----------------------------------------------------

  // True when at least one mark will be serialised into the save tail as a
  // NEW object carrying our /T marker. Marks rehydrated from the file don't
  // count: untouched ones add nothing to the save, and restyled/deleted ones
  // rewrite or drop their ORIGINAL object, whose /Subtype is already correct.
  function hasNewMarks() {
    var found = false;
    registry.forEach(function (entry) {
      if (!entry.existing) {
        found = true;
      }
    });
    return found;
  }

  // Latin-1 lets us treat bytes 1:1 as code points, so string offsets map
  // directly back onto Uint8Array indices.
  function patchTail(bytes) {
    if (!hasNewMarks()) {
      return bytes;
    }
    if (originalLen < 0 || originalLen > bytes.length) {
      return bytes;
    }

    var decoder = new TextDecoder("latin1");
    var tail = decoder.decode(bytes.subarray(originalLen));

    // Gate: the tail must actually be the newly-appended highlight objects.
    if (tail.indexOf(" obj") < 0 || tail.indexOf(HIGHLIGHT_SUBTYPE) < 0) {
      if (!warnedSubtype) {
        console.warn(
          "[markup] save tail not recognised; markup subtypes left as Highlight."
        );
        warnedSubtype = true;
      }
      return bytes;
    }

    // Work on a copy so we never mutate an array pdf.js may still reference.
    var out = bytes.slice();

    // Scan the appended tail for our markers. Each marker is MARK_PREFIX + a
    // one-char variant tag, written into the object's /T string.
    var from = 0;
    while (true) {
      var hit = tail.indexOf(MARK_PREFIX, from);
      if (hit < 0) {
        break;
      }
      from = hit + MARK_PREFIX.length;

      var variant = TAG_VARIANT[tail.charAt(hit + MARK_PREFIX.length)];
      if (!variant) {
        continue;
      }
      var replacement = SUBTYPE_REPLACEMENT[variant];
      if (replacement.length !== 19) {
        continue; // guard: must be byte-for-byte swappable.
      }

      // Find the object dict enclosing this marker. Walk backwards through
      // " obj" occurrences validating each as a real header (preceded by
      // "gen obj-number obj"), to avoid latching onto a stale token in
      // an earlier object's stream that happens to contain " obj".
      var objStart = -1;
      var searchFrom = hit;
      while (searchFrom >= 0) {
        var candidate = tail.lastIndexOf(" obj", searchFrom);
        if (candidate < 0) {
          break;
        }
        // A real object header has the form "<obj-num> <gen-num> obj"; check
        // the 20 bytes before " obj" for that pattern.
        var headerSlice = tail.slice(Math.max(0, candidate - 20), candidate + 4);
        if (/\d+\s+\d+\s+obj$/.test(headerSlice)) {
          objStart = candidate;
          break;
        }
        searchFrom = candidate - 1;
      }
      var objEnd = tail.indexOf("endobj", hit);
      if (objStart < 0 || objEnd < 0) {
        continue;
      }
      var subOff = tail.slice(objStart, objEnd).indexOf(HIGHLIGHT_SUBTYPE);
      if (subOff < 0) {
        continue;
      }

      // Overwrite the 19 subtype bytes in place.
      var at = originalLen + objStart + subOff;
      for (var b = 0; b < 19; b++) {
        out[at + b] = replacement.charCodeAt(b);
      }
      // Blank our marker so it doesn't linger as the annotation author.
      var markAt = originalLen + hit;
      for (var m = 0; m <= MARK_PREFIX.length; m++) {
        out[markAt + m] = 0x20;
      }
    }

    return out;
  }

  function wrapSave() {
    var pdfDoc = appRef.pdfDocument;
    if (!pdfDoc || pdfDoc.__spdfSaveWrapped) {
      return;
    }
    pdfDoc.__spdfSaveWrapped = true;

    var original = pdfDoc.saveDocument.bind(pdfDoc);
    pdfDoc.saveDocument = async function () {
      var bytes = await original();
      if (!hasNewMarks()) {
        return bytes;
      }
      if (originalLen < 0) {
        try {
          originalLen = (await pdfDoc.getData()).byteLength;
        } catch (e) {
          originalLen = -1;
        }
      }
      try {
        return patchTail(bytes);
      } catch (e) {
        // On any unexpected failure, save the un-patched bytes: the markup
        // still looks right (its /AP draws the shape); only /Subtype stays
        // Highlight. patchTail already emits the one gate warning it needs.
        return bytes;
      }
    };
  }

  // --- Event wiring --------------------------------------------------------

  function onModeChanged(evt) {
    if (suppressModeSync) {
      return;
    }
    // A pdf.js editor turned on -> leave our markup mode. Unlike toggling the
    // tool off, this also drops any selected mark: the pdf.js editor owns the
    // page now, so our inline toolbar must not linger over it.
    if (evt && evt.mode !== MODE_NONE && currentVariant) {
      currentVariant = null;
      selectKey(null);
      reflectButtons();
      showPopover(false);
    }
  }

  function attach(app) {
    appRef = app;

    // Seed default shortcuts synchronously so keys work before storage loads;
    // loadSettings() then overrides from chrome.storage (and watches changes).
    applyShortcuts(JSON.stringify(DEFAULT_SHORTCUTS));
    loadSettings();

    injectToolbar(0);

    app.eventBus.on("annotationeditormodechanged", onModeChanged);
    app.eventBus.on("pagerendered", function (evt) {
      // pdf.js wipes page children on (re-)render/zoom; redraw our overlay.
      repaintPage(evt.pageNumber - 1);
      // Seed the persisted default highlight colour once the editor layer is
      // live (pdf.js ignores the param before its editor types register).
      if (!highlightColorApplied && highlightColorHex) {
        highlightColorApplied = true;
        applyHighlightColor(highlightColorHex);
      }
    });
    // Remember the highlight colour the user picks (pdf.js dropdown or ours).
    app.eventBus.on("switchannotationeditorparams", function (evt) {
      if (!evt || evt.type !== HIGHLIGHT_COLOR || typeof evt.value !== "string") {
        return;
      }
      var hex = evt.value.toUpperCase();
      if (!/^#[0-9A-F]{6}$/.test(hex) || hex === highlightColorHex) {
        return;
      }
      highlightColorHex = hex;
      if (storage) {
        storage.set({ spdfHighlightColor: hex });
      }
    });
    app.eventBus.on("documentloaded", function () {
      // A (re)loaded document starts from a clean slate: any markups belong
      // to the previous document, and its byte length no longer applies.
      registry.clear();
      undoStack.length = 0;
      selectedKey = null;
      originalLen = -1;
      warnedSubtype = false;
      highlightColorApplied = false; // re-seed the highlight colour per doc.
      wrapSave();
      rehydrateExisting();
    });
    if (app.pdfDocument) {
      // Document already loaded before we attached.
      wrapSave();
      rehydrateExisting();
    }

    window.addEventListener("keydown", onKeyDown, true);

    var container = document.getElementById("viewerContainer") || document.body;
    container.addEventListener("pointerup", function () {
      if (!currentVariant) {
        return;
      }
      // Let the selection settle before reading it.
      setTimeout(createMarkupsFromSelection, 0);
    });
    container.addEventListener("click", onOverlayClick, true);
    container.addEventListener("pointermove", onHoverMove, true);
    // Keep the popover glued to its anchor (selected mark or toolbar) as the
    // page scrolls or the window resizes.
    container.addEventListener("scroll", repositionPopover, true);
    window.addEventListener("resize", repositionPopover);

    console.log(
      "[markup] enabled — annotation shortcuts are customizable in options."
    );
  }

  // --- Bootstrap -----------------------------------------------------------

  function init(app) {
    // The app global appears before its eventBus does; wait for a usable app.
    if (initialized || !app || !app.eventBus) {
      return;
    }
    initialized = true;
    attach(app);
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
    init(app); // eager init; no-ops until the eventBus exists.
    if (!initialized) {
      setTimeout(waitForApp, 150);
    }
  })();
})();
