/*
 * Highlights panel for pdfNerd.
 *
 * A toggleable right-hand sidebar that lists every text highlight in the PDF as
 * a hierarchical, foldable outline:
 *
 *   Level 1  - bold, no indent, folder-like (collapses the Level 2-4 items that
 *              follow it, up to the next Level 1)
 *   Level 2-4 - indented one step per level
 *
 * How the level is stored
 * -----------------------
 * The level lives in the PDF annotation /Subj ("Subject") entry as "Level N".
 * A highlight without a (valid) subject is Level 1.
 *
 * pdf.js neither exposes nor writes /Subj for highlights, so this feature needs
 * the two tiny patches in content/build/pdf.worker.mjs (marked "pdfNerd"):
 *   1. HighlightAnnotation constructor: data.subject = decoded /Subj
 *   2. HighlightAnnotation.createNewDict: writes /Subj when the serialized
 *      annotation carries a `subject` field.
 *
 * How the level is saved
 * ----------------------
 * Level changes are held in `state.pending` (annotation id / editor id ->
 * level). They are injected only while a save is running:
 *   - highlights created in this session are pdf.js editors; we wrap each
 *     editor's serialize() so the serialized object carries `subject`;
 *   - highlights already in the file get a short-lived id-carrier in
 *     annotationStorage (the same mechanism markup-editor.js uses): pdf.js
 *     then rewrites the ORIGINAL annotation object in place, preserving its
 *     /T, /Contents, /C, /AP, ... and only changing /Subj and /M.
 * The carriers are removed again right after saveDocument() so they never reach
 * render or print paths. A level change then triggers pdfNerd's own
 * PDFViewerApplication.save() (what Ctrl+S runs, see inplace-save.js).
 *
 * Everything is additive and defensive: if the panel markup is missing the
 * script logs a warning and does nothing.
 */
(function () {
  "use strict";

  // --- Configuration -------------------------------------------------------

  const MIN_LEVEL = 1;
  const MAX_LEVEL = 4;
  const SUBJECT_PREFIX = "Level ";
  // Highest level that gets a fold arrow. 1 = only Level 1 folds (the spec).
  // Raise it (e.g. 3) to make deeper levels foldable as well.
  const FOLDABLE_MAX_LEVEL = 1;
  // Save through pdfNerd's in-place save as soon as a level is changed.
  const AUTO_SAVE_ON_LEVEL_CHANGE = false;
  const SAVE_DEBOUNCE_MS = 350;
  const RENDER_DEBOUNCE_MS = 60;
  const MAX_LABEL_CHARS = 2000;
  const FLASH_PAGE_WAIT_MS = 1200;
  const SCROLL_CONTEXT_PT = 80; // PDF units of context shown above the target.
  const OPEN_PREF_KEY = "spdfHighlightsPanelOpen";

  const LEVEL_RE = new RegExp(
    "^\\s*level\\s*([" + MIN_LEVEL + "-" + MAX_LEVEL + "])\\s*$",
    "i"
  );

  // pdf.js AnnotationType.HIGHLIGHT (parsed annotations, not the editor enum).
  const ANNOT_TYPE_HIGHLIGHT = 9;
  // RenderingStates.FINISHED in pdf.js.
  const RENDER_FINISHED = 3;
  // Keys starting with this are serialized by pdf.js as editor entries. The
  // suffix keeps ours apart from markup-editor.js ("..._spdf_") and pdf.js.
  const CARRIER_PREFIX = "pdfjs_internal_editor_spdf_lvl_";

  // --- State ---------------------------------------------------------------

  const state = {
    app: null,
    pdfDoc: null,
    loadToken: 0,
    // annotation id -> item, for highlights already in the file.
    fileItems: new Map(),
    // storage key -> item, for highlights created in this session.
    editorItems: new Map(),
    // storage key -> live pdf.js HighlightEditor instance.
    editors: new Map(),
    // annotation id | editor key -> level changed in this session.
    pending: new Map(),
    collapsed: new Set(),
    expanded: new Set(),
    copied: new Set(),
    copyTimers: new Map(),
    textCache: new Map(), // pageIndex -> Promise<text items>
    byId: new Map(), // id -> item (current render)
    rowEls: new Map(), // id -> <li> (current render)
    foldableIds: [],
    activeId: null,
    // A complete preorder of highlight IDs when the user has manually sorted.
    customOrder: [],
    orderStorageKey: null,
    draggedId: null,
    dropTargetId: null,
    dropPosition: null,
    renderTimer: null,
    saveTimer: null,
    saving: false,
    saveAgain: false,
  };

  const els = {};
  let initialized = false;

  // --- Per-document manual ordering ----------------------------------------

  function getOrderStorageKey(pdfDoc) {
    let identity = "";

    // PDF.js fingerprints identify the document independently of viewer
    // navigation (page/zoom fragments) and are preferred over the viewer URL.
    try {
      const fingerprints = pdfDoc && pdfDoc.fingerprints;
      if (Array.isArray(fingerprints) && fingerprints[0]) {
        identity = "fingerprint:" + String(fingerprints[0]);
      }
    } catch (e) {
      /* fall back to the document URL */
    }

    if (!identity) {
      let documentUrl = state.app && state.app.url;
      if (typeof documentUrl !== "string" || !documentUrl) {
        try {
          const viewerUrl = new URL(window.location.href);
          documentUrl = viewerUrl.searchParams.get("file") || viewerUrl.href;
        } catch (e) {
          documentUrl = window.location.href;
        }
      }

      try {
        const parsed = new URL(documentUrl, window.location.href);
        parsed.hash = "";
        identity = "url:" + parsed.href;
      } catch (e) {
        identity = "url:" + String(documentUrl).split("#")[0];
      }
    }

    return identity
      ? "spdfHighlightsOrder:" + encodeURIComponent(identity)
      : null;
  }

  function loadCustomOrder(pdfDoc) {
    state.customOrder = [];
    state.orderStorageKey = getOrderStorageKey(pdfDoc);
    if (!state.orderStorageKey) {
      return;
    }

    try {
      const stored = localStorage.getItem(state.orderStorageKey);
      if (!stored) {
        return;
      }
      const parsed = JSON.parse(stored);
      if (Array.isArray(parsed)) {
        const seen = new Set();
        state.customOrder = parsed.filter(function (id) {
          if (typeof id !== "string" || !id || seen.has(id)) {
            return false;
          }
          seen.add(id);
          return true;
        });
      }
    } catch (e) {
      // Storage may be disabled or contain malformed data; use auto order.
      state.customOrder = [];
    }
  }

  function saveCustomOrder() {
    if (!state.orderStorageKey) {
      return false;
    }
    try {
      localStorage.setItem(
        state.orderStorageKey,
        JSON.stringify(state.customOrder)
      );
      return true;
    } catch (e) {
      console.warn("[highlights] could not save manual order:", e);
      return false;
    }
  }

  // --- Pure helpers (also exported for tests) ------------------------------

  function clampLevel(n) {
    n = Math.round(Number(n));
    if (!Number.isFinite(n)) {
      return MIN_LEVEL;
    }
    return Math.min(MAX_LEVEL, Math.max(MIN_LEVEL, n));
  }

  // "Level 3" -> 3. Anything else (missing, empty, free text) -> Level 1.
  function parseLevel(subject) {
    if (typeof subject !== "string") {
      return MIN_LEVEL;
    }
    // Only "Level 1".."Level 4" count; anything else (e.g. "Level 9") is not
    // one of ours and falls back to Level 1.
    const m = LEVEL_RE.exec(subject);
    return m ? +m[1] : MIN_LEVEL;
  }

  function formatSubject(level) {
    return SUBJECT_PREFIX + clampLevel(level);
  }

  // Top-left-most corner of the highlight, in PDF user space (y grows upward).
  function geometryOf(quads, rect) {
    let left = Infinity;
    let top = -Infinity;
    if (quads && quads.length >= 8) {
      for (let i = 0; i + 1 < quads.length; i += 2) {
        left = Math.min(left, quads[i]);
        top = Math.max(top, quads[i + 1]);
      }
    } else if (rect) {
      left = rect[0];
      top = rect[3];
    }
    return { left: left, top: top };
  }

  function sortItemsMultiColumn(items) {
    const pages = new Map();
    items.forEach(item => {
      if (!pages.has(item.pageIndex)) pages.set(item.pageIndex, []);
      pages.get(item.pageIndex).push(item);
    });

    const sorted = [];

    pages.forEach((pageItems) => {
      if (pageItems.length === 0) return;

      let minX = Infinity, maxX = -Infinity;
      pageItems.forEach(item => {
        minX = Math.min(minX, item.left);
        maxX = Math.max(maxX, item.left + (item.rect ? item.rect[2] - item.rect[0] : 0));
      });
      const pageWidth = maxX - minX;
      const columnThreshold = minX + (pageWidth * 0.45);

      pageItems.forEach(item => {
        item._col = item.left > columnThreshold ? 1 : 0;
      });

      pageItems.sort((a, b) => {
        if (a._col !== b._col) return a._col - b._col;
        const la = Math.round(a.top / 5);
        const lb = Math.round(b.top / 5);
        if (la !== lb) return lb - la;
        return a.left - b.left;
      });

      pageItems.forEach(item => delete item._col);
      sorted.push(...pageItems);
    });

    return sorted;
  }

  // Flat, sorted items -> nested tree. A node's children are the items after
  // it with a strictly higher level number, up to the next item whose level is
  // <= its own. So Level 1 owns every Level 2-4 item up to the next Level 1.
  // An L1 followed directly by an L3 nests the L3 under the L1 (no phantom L2).
  function buildTree(sortedItems) {
    const root = { level: 0, item: null, children: [] };
    const stack = [root];
    sortedItems.forEach(function (item) {
      while (stack[stack.length - 1].level >= item.level) {
        stack.pop();
      }
      const node = { level: item.level, item: item, children: [] };
      stack[stack.length - 1].children.push(node);
      stack.push(node);
    });
    return root.children;
  }

  // One axis-aligned box per quad (8 numbers each), or the rect as fallback.
  function quadBoxes(quads, rect) {
    const boxes = [];
    if (quads && quads.length >= 8) {
      for (let q = 0; q + 7 < quads.length; q += 8) {
        const xs = [quads[q], quads[q + 2], quads[q + 4], quads[q + 6]];
        const ys = [quads[q + 1], quads[q + 3], quads[q + 5], quads[q + 7]];
        boxes.push([
          Math.min.apply(null, xs),
          Math.min.apply(null, ys),
          Math.max.apply(null, xs),
          Math.max.apply(null, ys),
        ]);
      }
    } else if (rect) {
      boxes.push([rect[0], rect[1], rect[2], rect[3]]);
    }
    return boxes;
  }

  // Approximate the highlighted text: for every quad (one text line) take the
  // text items whose vertical middle lies inside it, then cut each item to the
  // horizontally covered fraction of its characters.
  function deduplicateText(str) {
    if (!str) return "";

    // Handle duplicated phrases glued together by quotation marks.
    str = str.replace(/(["“])([^"”]+)["”]\s*\2(["”])/g, "$1$2$3");

    // 1. Normalize whitespace
    str = str.replace(/\s+/g, " ").trim();

    // 2. Remove duplicate punctuation (e.g. "; ;" -> ";")
    str = str.replace(/([^\w\s])\s+\1/g, "$1");

    // Remove unnecessary spaces before punctuation.
    str = str.replace(/\s+([,;:.!?])/g, "$1");

    // 3. Remove repeated word sequences (phrases), ignoring punctuation
    // at token boundaries while preserving the second copy's formatting.
    function comparisonToken(token) {
      return token.replace(/^[^\p{L}\p{N}_]+|[^\p{L}\p{N}_]+$/gu, "");
    }

    let words = str.split(" ");
    let i = 0;
    while (i < words.length) {
      let matched = false;

      // Look ahead up to 15 words to find a duplicated phrase.
      for (let len = 15; len >= 1; len--) {
        if (i + 2 * len <= words.length) {
          let samePhrase = true;
          let hasWord = false;

          for (let offset = 0; offset < len; offset++) {
            const first = comparisonToken(words[i + offset]);
            const second = comparisonToken(words[i + len + offset]);

            if (first !== second) {
              samePhrase = false;
              break;
            }
            if (first.length > 0) {
              hasWord = true;
            }
          }

          if (samePhrase && hasWord) {
            // Keep the second copy's punctuation: punctuation on the first
            // copy can be an overlap boundary rather than sentence punctuation.
            for (let offset = 0; offset < len; offset++) {
              words[i + offset] = words[i + len + offset];
            }
            words.splice(i + len, len);
            matched = true;
            break;
          }
        }
      }
      if (!matched) i++;
    }
    return words.join(" ");
  }

  function extractText(textItems, quads) {
    const lines = [];
    quadBoxes(quads, null).forEach(function (box) {
      const x0 = box[0];
      const y0 = box[1];
      const x1 = box[2];
      const y1 = box[3];
      const parts = [];
      textItems.forEach(function (it) {
        const t = it.transform;
        const w = it.width;
        if (!t || !w || !it.str) {
          return;
        }
        const h = it.height || Math.abs(t[3]) || 0;
        const midY = t[5] + h * 0.35; // text sits on the baseline.
        if (midY < y0 - 1 || midY > y1 + 1) {
          return;
        }
        const ix0 = t[4];
        const ox0 = Math.max(ix0, x0);
        const ox1 = Math.min(ix0 + w, x1);
        if (ox1 - ox0 <= 0.5) {
          return;
        }
        const len = it.str.length;
        const s = Math.round(((ox0 - ix0) / w) * len);
        const e = Math.round(((ox1 - ix0) / w) * len);
        parts.push({ x: ix0, s: it.str.slice(s, e) });
      });
      parts.sort(function (a, b) {
        return a.x - b.x;
      });
      lines.push(
        parts
          .map(function (p) {
            return p.s;
          })
          .join("")
      );
    });
    let rawText = lines.join(" ").replace(/\s+/g, " ").trim();
    return deduplicateText(rawText);
  }

  function cssColor(c) {
    if (typeof c === "string") {
      return c;
    }
    if (c && c.length >= 3) {
      return "rgb(" + c[0] + "," + c[1] + "," + c[2] + ")";
    }
    return "#ffd400";
  }

  function shorten(s) {
    return s.length > MAX_LABEL_CHARS
      ? s.slice(0, MAX_LABEL_CHARS - 1).trimEnd() + "\u2026"
      : s;
  }

  // --- pdf.js integration: page text, editors, storage ---------------------

  function getPageTextItems(pageIndex) {
    let p = state.textCache.get(pageIndex);
    if (!p) {
      const pdfDoc = state.pdfDoc;
      p = pdfDoc
        .getPage(pageIndex + 1)
        .then(function (page) {
          return page.getTextContent();
        })
        .then(function (tc) {
          return tc.items.filter(function (i) {
            return typeof i.str === "string" && i.str;
          });
        });
      state.textCache.set(pageIndex, p);
    }
    return p;
  }

  function fillText(item) {
    getPageTextItems(item.pageIndex).then(
      function (textItems) {
        item.text = extractText(textItems, item.quads);
        scheduleRender();
      },
      function () {
        /* leave the placeholder label */
      }
    );
  }

  function isHighlightEditor(v) {
    return !!(
      v &&
      typeof v === "object" &&
      typeof v.serialize === "function" &&
      v.constructor &&
      v.constructor._type === "highlight"
    );
  }

  // Make a live editor's serialization carry its Subject. Existing-file
  // editors serialize to null until something changed; for those the save
  // wrapper below adds an id-carrier instead.
  function patchEditor(editor) {
    if (editor.__spdfLevelPatched) {
      return;
    }
    editor.__spdfLevelPatched = true;
    const original = editor.serialize;
    editor.serialize = function () {
      const out = original.apply(this, arguments);
      if (out && !out.deleted && out.quadPoints) {
        const level = state.pending.get(this.annotationElementId || this.id);
        if (level) {
          out.subject = formatSubject(level);
        }
      }
      return out;
    };
  }

  function hookStorage(store) {
    if (!store || store.__spdfLevelHooked) {
      return;
    }
    store.__spdfLevelHooked = true;
    const setValue = store.setValue.bind(store);
    const remove = store.remove.bind(store);
    store.setValue = function (key, value) {
      const r = setValue(key, value);
      if (isHighlightEditor(value)) {
        state.editors.set(key, value);
        patchEditor(value);
        scheduleRender();
      }
      return r;
    };
    store.remove = function (key) {
      const r = remove(key);
      if (state.editors.delete(key)) {
        scheduleRender();
      }
      return r;
    };
  }

  function editorForAnnotation(id) {
    let found = null;
    state.editors.forEach(function (e) {
      if (e.annotationElementId === id) {
        found = e;
      }
    });
    return found;
  }

  function deletedExistingIds() {
    const ids = new Set();
    state.editors.forEach(function (e) {
      if (e.annotationElementId && e.deleted) {
        ids.add(e.annotationElementId);
      }
    });
    return ids;
  }

  // While saveDocument() runs, give every level-changed highlight that is
  // already in the file an id-carrier so pdf.js rewrites it with /Subj.
  function wrapSaveDocument(pdfDoc) {
    if (pdfDoc.__spdfLevelSaveWrapped) {
      return;
    }
    pdfDoc.__spdfLevelSaveWrapped = true;
    const original = pdfDoc.saveDocument.bind(pdfDoc);
    pdfDoc.saveDocument = async function () {
      const store = pdfDoc.annotationStorage;
      const added = [];
      try {
        state.pending.forEach(function (level, id) {
          const item = state.fileItems.get(id);
          if (!item) {
            return; // session-created highlight: serialize() patch handles it
          }
          const editor = editorForAnnotation(id);
          if (editor) {
            let willSerialize = false;
            try {
              willSerialize = editor.serialize(false) !== null;
            } catch (e) {
              /* treat as not serializing */
            }
            if (willSerialize) {
              return; // changed/deleted editor entry already covers this id
            }
          }
          const key = CARRIER_PREFIX + id;
          store.setValue(key, {
            annotationType: 9, // AnnotationEditorType.HIGHLIGHT
            pageIndex: item.pageIndex,
            id: id,
            deleted: false,
            popupRef: null,
            rect: item.rect.slice(),
            quadPoints: item.quads.slice(),
            subject: formatSubject(level),
          });
          added.push(key);
        });
        return await original();
      } finally {
        added.forEach(function (key) {
          try {
            store.remove(key);
          } catch (e) {
            /* best effort */
          }
        });
      }
    };
  }

  // --- Collecting highlights -----------------------------------------------

  async function loadFileHighlights(pdfDoc) {
    const token = ++state.loadToken;
    for (let n = 1; n <= pdfDoc.numPages; n++) {
      if (state.pdfDoc !== pdfDoc || token !== state.loadToken) {
        return;
      }
      try {
        const page = await pdfDoc.getPage(n);
        const annots = await page.getAnnotations();
        let added = false;
        annots.forEach(function (a) {
          if (
            a.annotationType !== ANNOT_TYPE_HIGHLIGHT ||
            !a.id ||
            !a.quadPoints ||
            a.quadPoints.length < 8
          ) {
            return;
          }
          const quads = Array.from(a.quadPoints);
          const rect = a.rect ? Array.from(a.rect) : null;
          const g = geometryOf(quads, rect);
          const item = {
            id: a.id,
            source: "file",
            pageIndex: n - 1,
            quads: quads,
            rect: rect || [g.left, g.top, g.left, g.top],
            left: g.left,
            top: g.top,
            color: a.color,
            level: parseLevel(a.subject),
            text: "",
          };
          // A level changed in this session wins over the file's value (the
          // document object still holds the pre-save bytes).
          if (state.pending.has(item.id)) {
            item.level = state.pending.get(item.id);
          }
          state.fileItems.set(item.id, item);
          fillText(item);
          added = true;
        });
        if (added) {
          scheduleRender();
        }
      } catch (e) {
        /* skip an unreadable page */
      }
    }
    scheduleRender();
  }

  function itemFromEditor(key, editor) {
    let s = null;
    try {
      s = editor.serialize(false);
    } catch (e) {
      return null;
    }
    // Free-hand highlights have no quad points and no /Subj support: skip.
    if (!s || s.deleted || !s.quadPoints || s.quadPoints.length < 8) {
      return null;
    }
    const quads = Array.from(s.quadPoints);
    const rect = s.rect ? Array.from(s.rect) : null;
    const g = geometryOf(quads, rect);
    return {
      id: key,
      source: "editor",
      pageIndex: s.pageIndex,
      quads: quads,
      rect: rect || [g.left, g.top, g.left, g.top],
      left: g.left,
      top: g.top,
      color: editor.color || s.color,
      level: state.pending.get(key) || MIN_LEVEL,
      text: "",
    };
  }

  function syncEditors() {
    const seen = new Set();
    state.editors.forEach(function (editor, key) {
      if (editor.annotationElementId) {
        return; // a file highlight: listed via fileItems
      }
      let empty = false;
      try {
        empty = typeof editor.isEmpty === "function" && editor.isEmpty();
      } catch (e) {
        empty = true;
      }
      if (editor.deleted || empty) {
        return;
      }
      if (!state.editorItems.has(key)) {
        const item = itemFromEditor(key, editor);
        if (!item) {
          return;
        }
        state.editorItems.set(key, item);
        fillText(item);
      }
      seen.add(key);
    });
    Array.from(state.editorItems.keys()).forEach(function (key) {
      if (!seen.has(key)) {
        state.editorItems.delete(key);
      }
    });
  }

  function collectItems() {
    syncEditors();
    const deleted = deletedExistingIds();
    const items = [];
    state.fileItems.forEach(function (item) {
      if (!deleted.has(item.id)) {
        // Keep the swatch in sync if the colour was changed through pdf.js.
        const e = editorForAnnotation(item.id);
        if (e && typeof e.color === "string") {
          item.color = e.color;
        }
        items.push(item);
      }
    });
    state.editorItems.forEach(function (item) {
      items.push(item);
    });
    const automaticOrder = sortItemsMultiColumn(items);
    if (!state.customOrder.length) {
      return automaticOrder;
    }

    const byId = new Map();
    automaticOrder.forEach(function (item) {
      byId.set(item.id, item);
    });

    const ordered = [];
    const seen = new Set();

    // Existing IDs follow the user's saved preorder. Keep IDs that are not
    // currently present: loadFileHighlights() discovers annotations page by
    // page, so a temporarily absent ID may belong to a page not loaded yet.
    // Genuinely new items retain their automatic multi-column order at the end.
    state.customOrder.forEach(function (id) {
      const item = byId.get(id);
      if (item && !seen.has(id)) {
        ordered.push(item);
        seen.add(id);
      }
    });
    automaticOrder.forEach(function (item) {
      if (!seen.has(item.id)) {
        ordered.push(item);
      }
    });

    return ordered;
  }

  // --- Rendering -----------------------------------------------------------

  function scheduleRender() {
    if (state.renderTimer) {
      return;
    }
    state.renderTimer = setTimeout(function () {
      state.renderTimer = null;
      render();
    }, RENDER_DEBOUNCE_MS);
  }

  function label(item) {
    return item.text
      ? shorten(item.text)
      : "(highlight on page " + (item.pageIndex + 1) + ")";
  }

  function renderNode(node) {
    const item = node.item;
    const li = document.createElement("li");
    li.className = "spdf-hl spdf-l" + item.level;
    li.setAttribute("role", "treeitem");
    li.setAttribute("aria-level", String(item.level));
    li.dataset.spdfId = item.id;
    li.draggable = true;
    state.rowEls.set(item.id, li);

    const foldable = item.level <= FOLDABLE_MAX_LEVEL && node.children.length > 0;
    const collapsed = foldable && state.collapsed.has(item.id);
    if (foldable) {
      state.foldableIds.push(item.id);
      li.classList.add("spdf-foldable");
      li.setAttribute("aria-expanded", collapsed ? "false" : "true");
    }
    if (collapsed) {
      li.classList.add("spdf-collapsed");
    }
    if (state.activeId === item.id) {
      li.classList.add("spdf-active");
    }

    const row = document.createElement("div");
    row.className = "spdf-row";

    const dragHandle = document.createElement("span");
    dragHandle.className = "spdf-drag-handle";
    dragHandle.textContent = "⠿";
    dragHandle.title = "Drag to reorder";
    dragHandle.setAttribute("aria-hidden", "true");
    dragHandle.draggable = true;
    row.appendChild(dragHandle);

    if (foldable) {
      const fold = document.createElement("button");
      fold.type = "button";
      fold.className = "spdf-fold";
      fold.title = collapsed ? "Expand" : "Collapse";
      fold.setAttribute("aria-label", fold.title);
      row.appendChild(fold);
    } else {
      const spacer = document.createElement("span");
      spacer.className = "spdf-fold-spacer";
      row.appendChild(spacer);
    }

    const swatch = document.createElement("span");
    swatch.className = "spdf-swatch";
    swatch.style.backgroundColor = cssColor(item.color);
    row.appendChild(swatch);

    const text = document.createElement("button");
    text.type = "button";
    text.className = "spdf-text";
    text.textContent = label(item);
    text.title =
      (item.text || label(item)) + "\n(page " + (item.pageIndex + 1) + ")";
    const isExpanded = state.expanded.has(item.id);
    if (isExpanded) {
      text.classList.add("spdf-expanded");
    }
    row.appendChild(text);

    if (item.text && item.text.length > 50) {
      const expandToggle = document.createElement("button");
      expandToggle.type = "button";
      expandToggle.className = "spdf-expand-toggle";
      expandToggle.textContent = isExpanded ? "><" : "<>";
      expandToggle.title = isExpanded ? "Collapse highlight text" : "Expand highlight text";
      expandToggle.setAttribute("aria-label", expandToggle.title);
      expandToggle.setAttribute("aria-expanded", isExpanded ? "true" : "false");
      row.appendChild(expandToggle);
    }

    const page = document.createElement("span");
    page.className = "spdf-page";
    page.textContent = "p." + (item.pageIndex + 1);
    row.appendChild(page);

    const select = document.createElement("select");
    select.className = "spdf-level";
    select.title = "Level";
    select.setAttribute("aria-label", "Level");
    for (let l = MIN_LEVEL; l <= MAX_LEVEL; l++) {
      const o = document.createElement("option");
      o.value = String(l);
      o.textContent = "L" + l;
      select.appendChild(o);
    }
    select.value = String(item.level);
    row.appendChild(select);

    const copyToggle = document.createElement("button");
    copyToggle.type = "button";
    copyToggle.className = "spdf-copy-toggle";
    const isCopied = state.copied.has(item.id);
    copyToggle.textContent = isCopied ? "✓" : "o";
    copyToggle.title = isCopied ? "Copied" : "Copy highlight text";
    copyToggle.setAttribute("aria-label", copyToggle.title);
    copyToggle.setAttribute("aria-live", "polite");
    row.appendChild(copyToggle);

    li.appendChild(row);

    if (node.children.length) {
      const ul = document.createElement("ul");
      ul.className = "spdf-children";
      ul.setAttribute("role", "group");
      node.children.forEach(function (child) {
        ul.appendChild(renderNode(child));
      });
      li.appendChild(ul);
    }
    return li;
  }

  function captureFocus() {
    const a = document.activeElement;
    if (!a || !els.list || !els.list.contains(a)) {
      return null;
    }
    const li = a.closest(".spdf-hl");
    if (!li) {
      return null;
    }
    const cls = ["spdf-fold", "spdf-text", "spdf-level"].find(function (c) {
      return a.classList.contains(c);
    });
    return cls ? { id: li.dataset.spdfId, cls: cls } : null;
  }

  function restoreFocus(info) {
    if (!info) {
      return;
    }
    const li = state.rowEls.get(info.id);
    const target = li && li.querySelector(":scope > .spdf-row ." + info.cls);
    if (target) {
      target.focus({ preventScroll: true });
    }
  }

  function render() {
    if (!els.list) {
      return;
    }
    const items = collectItems();
    const tree = buildTree(items);

    const scrollTop = els.listWrap.scrollTop;
    const focus = captureFocus();

    state.byId = new Map();
    items.forEach(function (it) {
      state.byId.set(it.id, it);
    });
    state.rowEls = new Map();
    state.foldableIds = [];

    els.list.textContent = "";
    const frag = document.createDocumentFragment();
    tree.forEach(function (node) {
      frag.appendChild(renderNode(node));
    });
    els.list.appendChild(frag);

    els.count.textContent = items.length ? String(items.length) : "";
    els.empty.hidden = items.length > 0;
    els.listWrap.scrollTop = scrollTop;
    restoreFocus(focus);
  }

  // --- Interactions --------------------------------------------------------

  function copyHighlightText(id, item, button) {
    const text = typeof item.text === "string" ? item.text : "";

    const previousTimer = state.copyTimers.get(id);
    if (previousTimer) {
      clearTimeout(previousTimer);
    }

    // Show immediate optimistic feedback; revert if the clipboard write fails.
    state.copied.add(id);
    button.textContent = "✓";
    button.title = "Copied";
    button.setAttribute("aria-label", button.title);

    const timer = setTimeout(function () {
      state.copyTimers.delete(id);
      state.copied.delete(id);
      const row = state.rowEls.get(id);
      const currentButton = row && row.querySelector(".spdf-copy-toggle");
      if (currentButton) {
        currentButton.textContent = "o";
        currentButton.title = "Copy highlight text";
        currentButton.setAttribute("aria-label", currentButton.title);
      }
    }, 1800);
    state.copyTimers.set(id, timer);

    let writePromise;
    try {
      if (!navigator.clipboard || typeof navigator.clipboard.writeText !== "function") {
        throw new Error("Clipboard API is unavailable in this context.");
      }
      writePromise = navigator.clipboard.writeText(text);
    } catch (error) {
      handleCopyFailure(id, error);
      return;
    }

    Promise.resolve(writePromise).catch(function (error) {
      handleCopyFailure(id, error);
    });
  }

  function handleCopyFailure(id, error) {
    console.warn("[highlights] clipboard copy failed:", error);
    const timer = state.copyTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      state.copyTimers.delete(id);
    }
    state.copied.delete(id);
    const row = state.rowEls.get(id);
    const button = row && row.querySelector(".spdf-copy-toggle");
    if (button) {
      button.textContent = "o";
      button.title = "Copy failed";
      button.setAttribute("aria-label", button.title);
    }
  }

  function setLevel(item, level) {
    level = clampLevel(level);
    if (item.level === level) {
      return;
    }
    item.level = level;
    state.pending.set(item.id, level); // in-memory Subject, applied on save
    if (state.pdfDoc) {
      state.pdfDoc.__spdfHasPendingLevelChanges = true;
    }
    render();
    requestSave();
  }

  function requestSave() {
    if (!AUTO_SAVE_ON_LEVEL_CHANGE) {
      return;
    }
    clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(runSave, SAVE_DEBOUNCE_MS);
  }

  // Calls pdfNerd's patched save (the Ctrl+S path in inplace-save.js). Changes
  // that arrive mid-save queue exactly one follow-up save.
  async function runSave() {
    const app = state.app;
    if (!app || !app.pdfDocument || typeof app.save !== "function") {
      return;
    }
    if (state.saving) {
      state.saveAgain = true;
      return;
    }
    state.saving = true;
    try {
      await app.save();
    } catch (e) {
      console.warn("[highlights] save failed:", e);
    } finally {
      state.saving = false;
      if (state.saveAgain) {
        state.saveAgain = false;
        requestSave();
      }
    }
  }

  function whenPageRendered(pageView, pageNumber, cb) {
    if (pageView.renderingState === RENDER_FINISHED) {
      cb();
      return;
    }
    const bus = state.app.eventBus;
    let done = false;
    let timer = null;
    const onRendered = function (evt) {
      if (evt.pageNumber === pageNumber) {
        finish();
      }
    };
    function finish() {
      if (done) {
        return;
      }
      done = true;
      clearTimeout(timer);
      bus.off("pagerendered", onRendered);
      cb();
    }
    bus.on("pagerendered", onRendered);
    timer = setTimeout(finish, FLASH_PAGE_WAIT_MS);
  }

  function flash(item) {
    const pageView = state.app.pdfViewer.getPageView(item.pageIndex);
    if (!pageView || !pageView.div) {
      return;
    }
    whenPageRendered(pageView, item.pageIndex + 1, function () {
      document.querySelectorAll(".spdf-flash").forEach(function (el) {
        el.remove();
      });
      const vp = pageView.viewport;
      quadBoxes(item.quads, item.rect).forEach(function (b) {
        // PDF.js 6.1 PageViewport exposes point conversion, not the removed
        // convertToViewportRectangle() helper. Transform opposite corners;
        // the viewer's page rotations are right angles, so these define the box.
        const p1 = vp.convertToViewportPoint(b[0], b[1]);
        const p2 = vp.convertToViewportPoint(b[2], b[3]);
        const r = [p1[0], p1[1], p2[0], p2[1]];
        const el = document.createElement("div");
        el.className = "spdf-flash";
        el.style.left = Math.min(r[0], r[2]) + "px";
        el.style.top = Math.min(r[1], r[3]) + "px";
        el.style.width = Math.abs(r[2] - r[0]) + "px";
        el.style.height = Math.abs(r[3] - r[1]) + "px";
        el.addEventListener("animationend", function () {
          el.remove();
        });
        // Safety net when animations are disabled or never fire.
        setTimeout(function () {
          el.remove();
        }, 3000);
        pageView.div.appendChild(el);
      });
    });
  }

  function goTo(item) {
    const app = state.app;
    if (!app || !app.pdfLinkService) {
      return;
    }
    state.activeId = item.id;
    app.pdfLinkService.goToXY(
      item.pageIndex + 1,
      Math.max(0, item.left - 40),
      item.top + SCROLL_CONTEXT_PT,
      { allowNegativeOffset: true }
    );
    flash(item);
    els.list.querySelectorAll(".spdf-active").forEach(function (el) {
      el.classList.remove("spdf-active");
    });
    const li = state.rowEls.get(item.id);
    if (li) {
      li.classList.add("spdf-active");
    }
  }

  // Return every item in the rendered tree in preorder. This gives drag/drop
  // a complete order, including any newly-created items not yet persisted.
  function flattenRenderedIds(listElement) {
    const ids = [];

    function visit(list) {
      Array.from(list.children).forEach(function (li) {
        if (!li.classList || !li.classList.contains("spdf-hl")) {
          return;
        }
        if (li.dataset.spdfId) {
          ids.push(li.dataset.spdfId);
        }
        const childList = Array.from(li.children).find(function (child) {
          return child.classList && child.classList.contains("spdf-children");
        });
        if (childList) {
          visit(childList);
        }
      });
    }

    visit(listElement);
    return ids;
  }

  function getSubtreeIds(li) {
    if (!li) {
      return [];
    }
    return [li].concat(
      Array.from(li.querySelectorAll(".spdf-hl"))
    ).map(function (node) {
      return node.dataset.spdfId;
    }).filter(Boolean);
  }

  function clearDropIndicators() {
    if (!els.list) {
      return;
    }
    els.list.querySelectorAll(
      ".spdf-drag-over-top, .spdf-drag-over-bottom, .spdf-drag-into"
    ).forEach(function (li) {
      li.classList.remove(
        "spdf-drag-over-top",
        "spdf-drag-over-bottom",
        "spdf-drag-into"
      );
    });
    state.dropTargetId = null;
    state.dropPosition = null;
  }

  function clearDragState() {
    if (els.list) {
      els.list.querySelectorAll(".spdf-dragging")
        .forEach(function (li) {
          li.classList.remove("spdf-dragging");
        });
    }
    clearDropIndicators();
    state.draggedId = null;
  }

  function onListDragStart(evt) {
    const handle = evt.target && evt.target.closest
      ? evt.target.closest(".spdf-drag-handle")
      : null;
    if (!handle) {
      // The <li> is draggable for native drag support, but dragging must
      // begin on the handle so the other row controls remain usable.
      evt.preventDefault();
      return;
    }

    const li = handle.closest(".spdf-hl");
    if (!li || !li.dataset.spdfId) {
      evt.preventDefault();
      return;
    }

    clearDragState();
    state.draggedId = li.dataset.spdfId;
    li.classList.add("spdf-dragging");

    if (evt.dataTransfer) {
      try {
        evt.dataTransfer.effectAllowed = "move";
        evt.dataTransfer.setData("text/plain", state.draggedId);
      } catch (e) {
        /* browser drag may still proceed without custom data */
      }
    }
  }

  // A dragged item may be placed beside another item of the same level,
  // or inside an item exactly one level above it. This supports moving L2
  // between L1 sections, L3 between L2 sections, and L4 between L3 sections
  // without changing the dragged item's own level.
  function getDropMode(sourceLi, targetLi) {
    if (
      !sourceLi ||
      !targetLi ||
      sourceLi === targetLi ||
      sourceLi.contains(targetLi)
    ) {
      return null;
    }

    const sourceItem = state.byId.get(sourceLi.dataset.spdfId);
    const targetItem = state.byId.get(targetLi.dataset.spdfId);
    if (!sourceItem || !targetItem) {
      return null;
    }

    if (targetItem.level === sourceItem.level) {
      return "sibling";
    }
    if (targetItem.level === sourceItem.level - 1) {
      return "child";
    }
    return null;
  }

  // Given a flat preorder and a node's level, return the index immediately
  // after its complete subtree. This is evaluated after removing the dragged
  // subtree, so moving an item out of its current parent remains safe.
  function subtreeEndIndex(ids, startIndex, rootLevel) {
    let index = startIndex + 1;
    while (index < ids.length) {
      const item = state.byId.get(ids[index]);
      if (!item || item.level <= rootLevel) {
        break;
      }
      index++;
    }
    return index;
  }

  function onListDragOver(evt) {
    if (!state.draggedId) {
      return;
    }

    const targetLi = evt.target && evt.target.closest
      ? evt.target.closest(".spdf-hl")
      : null;
    const sourceLi = state.rowEls.get(state.draggedId);
    const mode = getDropMode(sourceLi, targetLi);

    if (!mode) {
      clearDropIndicators();
      return;
    }

    evt.preventDefault();
    clearDropIndicators();

    if (mode === "child") {
      // Dropping onto the immediately-higher level makes it the new parent.
      targetLi.classList.add("spdf-drag-into");
      state.dropPosition = "into";
    } else {
      const rect = targetLi.getBoundingClientRect();
      const position = evt.clientY < rect.top + rect.height / 2
        ? "top"
        : "bottom";
      targetLi.classList.add(
        position === "top" ? "spdf-drag-over-top" : "spdf-drag-over-bottom"
      );
      state.dropPosition = position;
    }

    state.dropTargetId = targetLi.dataset.spdfId;
    if (evt.dataTransfer) {
      evt.dataTransfer.dropEffect = "move";
    }
  }

  function onListDrop(evt) {
    if (!state.draggedId) {
      return;
    }

    const targetLi = evt.target && evt.target.closest
      ? evt.target.closest(".spdf-hl")
      : null;
    const sourceLi = state.rowEls.get(state.draggedId);
    const mode = getDropMode(sourceLi, targetLi);

    if (!mode) {
      clearDragState();
      return;
    }

    evt.preventDefault();

    const movingIds = getSubtreeIds(sourceLi);
    const movingSet = new Set(movingIds);
    const currentOrder = flattenRenderedIds(els.list);
    const remaining = currentOrder.filter(function (id) {
      return !movingSet.has(id);
    });

    const targetId = targetLi.dataset.spdfId;
    const targetItem = state.byId.get(targetId);
    const targetIndex = remaining.indexOf(targetId);

    if (
      !movingIds.length ||
      !targetItem ||
      targetIndex < 0
    ) {
      clearDragState();
      return;
    }

    let insertionIndex;
    if (mode === "child") {
      // Append as the final direct child of the destination parent.
      insertionIndex = subtreeEndIndex(
        remaining,
        targetIndex,
        targetItem.level
      );
    } else if (evt.clientY < targetLi.getBoundingClientRect().top +
                            targetLi.getBoundingClientRect().height / 2) {
      // Insert before the target and all of its descendants.
      insertionIndex = targetIndex;
    } else {
      // Insert after the target's entire subtree, not between parent/children.
      insertionIndex = subtreeEndIndex(
        remaining,
        targetIndex,
        targetItem.level
      );
    }

    const nextOrder = remaining.slice();
    nextOrder.splice.apply(nextOrder, [insertionIndex, 0].concat(movingIds));

    const unchanged = nextOrder.length === currentOrder.length &&
      nextOrder.every(function (id, index) {
        return id === currentOrder[index];
      });

    if (!unchanged) {
      // The complete subtree remains a contiguous preorder block. Inserting
      // it beside a same-level node changes its parent to that node's parent;
      // inserting it on the immediately-higher node appends it as that node's
      // final child. buildTree() therefore reconstructs the intended hierarchy.
      state.customOrder = nextOrder;
      saveCustomOrder();
    }

    clearDragState();
    if (!unchanged) {
      render();
    }
  }

  function onListDragEnd() {
    clearDragState();
  }

  function onListClick(evt) {
    const li = evt.target.closest && evt.target.closest(".spdf-hl");
    if (!li) {
      return;
    }
    const id = li.dataset.spdfId;
    const copyToggle = evt.target.closest(".spdf-copy-toggle");
    if (copyToggle) {
      const item = state.byId.get(id);
      if (item) {
        copyHighlightText(id, item, copyToggle);
      }
      return;
    }
    const expandToggle = evt.target.closest(".spdf-expand-toggle");
    if (expandToggle) {
      const text = li.querySelector(":scope > .spdf-row .spdf-text");
      if (text) {
        const expanded = text.classList.toggle("spdf-expanded");
        if (expanded) {
          state.expanded.add(id);
        } else {
          state.expanded.delete(id);
        }
        expandToggle.textContent = expanded ? "><" : "<>";
        expandToggle.title = expanded ? "Collapse highlight text" : "Expand highlight text";
        expandToggle.setAttribute("aria-label", expandToggle.title);
        expandToggle.setAttribute("aria-expanded", expanded ? "true" : "false");
      }
      return;
    }
    if (evt.target.closest(".spdf-fold")) {
      if (state.collapsed.has(id)) {
        state.collapsed.delete(id);
      } else {
        state.collapsed.add(id);
      }
      render();
      return;
    }
    if (evt.target.closest(".spdf-text")) {
      const item = state.byId.get(id);
      if (item) {
        goTo(item);
      }
    }
  }

  function onListChange(evt) {
    const select = evt.target;
    if (!select.classList || !select.classList.contains("spdf-level")) {
      return;
    }
    const li = select.closest(".spdf-hl");
    const item = li && state.byId.get(li.dataset.spdfId);
    if (item) {
      setLevel(item, select.value);
    }
  }

  // --- Panel open/close ----------------------------------------------------

  function isOpen() {
    return document
      .getElementById("outerContainer")
      .classList.contains("spdfPanelOpen");
  }

  function setOpen(open) {
    document
      .getElementById("outerContainer")
      .classList.toggle("spdfPanelOpen", !!open);
    els.toggle.setAttribute("aria-expanded", open ? "true" : "false");
    try {
      localStorage.setItem(OPEN_PREF_KEY, open ? "1" : "0");
    } catch (e) {
      /* storage unavailable */
    }
    if (open) {
      render();
    }
    // The viewer container changed width: let pdf.js re-fit the pages.
    setTimeout(function () {
      window.dispatchEvent(new Event("resize"));
    }, 0);
  }

  function readOpenPref() {
    try {
      return localStorage.getItem(OPEN_PREF_KEY) === "1";
    } catch (e) {
      return false;
    }
  }

  // --- Document lifecycle --------------------------------------------------

  function onDocumentLoaded() {
    const pdfDoc = state.app.pdfDocument;
    if (!pdfDoc || state.pdfDoc === pdfDoc) {
      return;
    }
    state.pdfDoc = pdfDoc;
    pdfDoc.__spdfHasPendingLevelChanges = false;
    state.fileItems.clear();
    state.editorItems.clear();
    state.editors.clear();
    state.pending.clear();
    state.collapsed.clear();
    state.expanded.clear();
    state.copied.clear();
    state.copyTimers.forEach(function (timer) {
      clearTimeout(timer);
    });
    state.copyTimers.clear();
    state.textCache.clear();
    state.activeId = null;
    loadCustomOrder(pdfDoc);
    hookStorage(pdfDoc.annotationStorage);
    wrapSaveDocument(pdfDoc);
    loadFileHighlights(pdfDoc);
    render();
  }

  function attach(app) {
    state.app = app;
    els.panel = document.getElementById("spdfHighlightsPanel");
    els.toggle = document.getElementById("spdfHighlightsToggle");
    els.listWrap = document.getElementById("spdfHighlightsListWrap");
    els.list = document.getElementById("spdfHighlightsList");
    els.empty = document.getElementById("spdfHighlightsEmpty");
    els.count = document.getElementById("spdfHighlightsCount");
    els.close = document.getElementById("spdfHighlightsClose");
    els.collapseAll = document.getElementById("spdfHighlightsCollapseAll");
    els.expandAll = document.getElementById("spdfHighlightsExpandAll");
    if (!els.panel || !els.toggle || !els.list || !els.listWrap) {
      console.warn("[highlights] panel markup missing from viewer.html");
      return;
    }

    els.toggle.addEventListener("click", function () {
      setOpen(!isOpen());
    });
    if (els.close) {
      els.close.addEventListener("click", function () {
        setOpen(false);
        els.toggle.focus();
      });
    }
    if (els.collapseAll) {
      els.collapseAll.addEventListener("click", function () {
        state.foldableIds.forEach(function (id) {
          state.collapsed.add(id);
        });
        render();
      });
    }
    if (els.expandAll) {
      els.expandAll.addEventListener("click", function () {
        state.collapsed.clear();
        render();
      });
    }
    els.list.addEventListener("click", onListClick);
    els.list.addEventListener("change", onListChange);
    els.list.addEventListener("dragstart", onListDragStart);
    els.list.addEventListener("dragover", onListDragOver);
    els.list.addEventListener("drop", onListDrop);
    els.list.addEventListener("dragend", onListDragEnd);

    const bus = app.eventBus;
    bus.on("documentloaded", onDocumentLoaded);
    // A highlight created, deleted or restyled through pdf.js's own editor.
    ["annotationeditorstateschanged", "annotationeditorlayerrendered"].forEach(
      function (name) {
        bus.on(name, scheduleRender);
      }
    );
    if (app.pdfDocument) {
      onDocumentLoaded();
    }
    setOpen(readOpenPref());

    window.spdfHighlightsPanel = {
      toggle: function () {
        setOpen(!isOpen());
      },
      refresh: render,
      parseLevel: parseLevel,
      formatSubject: formatSubject,
      buildTree: buildTree,
      sortItemsMultiColumn: sortItemsMultiColumn,
      extractText: extractText,
    };
    console.log("[highlights] panel enabled");
  }

  // --- Bootstrap (same pattern as markup-editor.js) ------------------------

  function init(app) {
    if (initialized || !app || !app.eventBus) {
      return;
    }
    initialized = true;
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", function () {
        attach(app);
      });
    } else {
      attach(app);
    }
  }

  (function waitForApp() {
    const app = window.PDFViewerApplication;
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