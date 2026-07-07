/*
Copyright 2015 Mozilla Foundation

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
*/

"use strict";
var storageAreaName = chrome.storage.sync ? "sync" : "local";
var storageArea = chrome.storage[storageAreaName];

Promise.all([
  new Promise(function getManagedPrefs(resolve) {
    if (!chrome.storage.managed) {
      resolve({});
      return;
    }
    // Get preferences as set by the system administrator.
    chrome.storage.managed.get(null, function (prefs) {
      if (chrome.runtime.lastError) { resolve({}); return; }
      // Managed storage may be disabled, e.g. in Opera.
      resolve(prefs || {});
    });
  }),
  new Promise(function getUserPrefs(resolve) {
    storageArea.get(null, function (prefs) {
      resolve(prefs || {});
    });
  }),
  new Promise(function getStorageSchema(resolve) {
    // Get the storage schema - a dictionary of preferences.
    var x = new XMLHttpRequest();
    var schema_location = chrome.runtime.getManifest().storage.managed_schema;
    x.open("get", chrome.runtime.getURL(schema_location));
    x.onload = function () {
      resolve((x.response && x.response.properties) || {});
    };
    x.onerror = x.onabort = function () { resolve({}); };
    x.responseType = "json";
    x.send();
  }),
])
  .then(function (values) {
    var managedPrefs = values[0];
    var userPrefs = values[1];
    var schema = values[2];
    console.assert(
      schema.spdfShortcuts &&
        schema.spdfShortcuts.default === JSON.stringify(SPDF_DEFAULT_SHORTCUTS),
      "spdfShortcuts default out of sync with preferences_schema.json"
    );
    function getPrefValue(prefName) {
      if (prefName in userPrefs) {
        return userPrefs[prefName];
      } else if (prefName in managedPrefs) {
        return managedPrefs[prefName];
      }
      return schema[prefName].default;
    }
    var prefNames = Object.keys(schema);
    var renderPreferenceFunctions = {};
    // Render options
    prefNames.forEach(function (prefName) {
      var prefSchema = schema[prefName];
      if (!prefSchema.title) {
        // Don't show preferences if the title is missing.
        return;
      }

      // A DOM element with a method renderPreference.
      var renderPreference;
      if (prefSchema.type === "boolean") {
        // Most prefs are booleans, render them in a generic way.
        renderPreference = renderBooleanPref(
          prefSchema.title,
          prefSchema.description,
          prefName
        );
      } else if (prefSchema.type === "integer" && prefSchema.enum) {
        // Most other prefs are integer-valued enumerations, render them in a
        // generic way too.
        // Unlike the renderBooleanPref branch, each preference handled by this
        // branch still needs its own template in options.html with
        // id="$prefName-template".
        renderPreference = renderEnumPref(prefSchema.title, prefName);
      } else if (prefName === "defaultZoomValue") {
        renderPreference = renderDefaultZoomValue(prefSchema.title);
      } else if (prefName === "highlightEditorColors") {
        renderPreference = renderHighlightEditorColors(prefSchema.title, prefSchema.default);
      } else if (prefName === "spdfShortcuts") {
        renderPreference = renderShortcuts(prefSchema.title);
      } else if (prefName === "spdfRecentMax") {
        renderPreference = renderRecentMax(prefSchema.title);
      } else {
        // Should NEVER be reached. Only happens if a new type of preference is
        // added to the storage manifest.
        console.error("Don't know how to handle " + prefName + "!");
        return;
      }

      renderPreference(getPrefValue(prefName));
      renderPreferenceFunctions[prefName] = renderPreference;
    });

    // Names of preferences that are displayed in the UI.
    var renderedPrefNames = Object.keys(renderPreferenceFunctions);

    // Reset button to restore default settings.
    document.getElementById("reset-button").onclick = function () {
      userPrefs = {};
      storageArea.remove(prefNames, function () {
        if (chrome.runtime.lastError) {
          console.error("Reset failed: " + chrome.runtime.lastError.message);
          storageArea.get(null, function (stored) {
            userPrefs = stored || {};
            renderedPrefNames.forEach(function (prefName) {
              renderPreferenceFunctions[prefName](getPrefValue(prefName));
            });
          });
          return;
        }
        // Viewer-managed keys outside the schema; clear alongside schema keys.
        storageArea.remove(["spdfMarkupColors", "spdfHighlightColor"]);
        renderedPrefNames.forEach(function (prefName) {
          renderPreferenceFunctions[prefName](getPrefValue(prefName));
        });
      });
    };

    // Automatically update the UI when the preferences were changed elsewhere.
    chrome.storage.onChanged.addListener(function (changes, areaName) {
      var prefs = null;
      if (areaName === storageAreaName) {
        prefs = userPrefs;
      } else if (areaName === "managed") {
        prefs = managedPrefs;
      }
      if (prefs) {
        renderedPrefNames.forEach(function (prefName) {
          var prefChanges = changes[prefName];
          if (prefChanges) {
            if ("newValue" in prefChanges) {
              prefs[prefName] = prefChanges.newValue;
            } else {
              // Otherwise the pref was deleted
              delete prefs[prefName];
            }
            renderPreferenceFunctions[prefName](getPrefValue(prefName));
          }
        });
      }
    });
  })
  .then(null, console.error.bind(console));

function importTemplate(id) {
  return document.importNode(document.getElementById(id).content, true);
}

// Helpers to create UI elements that display the preference, and return a
// function which updates the UI with the preference.

function renderBooleanPref(shortDescription, description, prefName) {
  var wrapper = importTemplate("checkbox-template");
  wrapper.title = description;

  var checkbox = wrapper.querySelector('input[type="checkbox"]');
  checkbox.onchange = function () {
    var pref = {};
    pref[prefName] = this.checked;
    storageArea.set(pref);
  };
  wrapper.querySelector("span").textContent = shortDescription;
  document.getElementById("settings-boxes").append(wrapper);

  function renderPreference(value) {
    checkbox.checked = value;
  }
  return renderPreference;
}

function renderEnumPref(shortDescription, prefName) {
  var wrapper = importTemplate(prefName + "-template");
  var select = wrapper.querySelector("select");
  select.onchange = function () {
    var pref = {};
    pref[prefName] = parseInt(this.value, 10);
    storageArea.set(pref);
  };
  wrapper.querySelector("span").textContent = shortDescription;
  document.getElementById("settings-boxes").append(wrapper);

  function renderPreference(value) {
    select.value = value;
  }
  return renderPreference;
}

function renderDefaultZoomValue(shortDescription) {
  var wrapper = importTemplate("defaultZoomValue-template");
  var select = wrapper.querySelector("select");
  select.onchange = function () {
    storageArea.set({
      defaultZoomValue: this.value,
    });
  };
  wrapper.querySelector("span").textContent = shortDescription;
  document.getElementById("settings-boxes").append(wrapper);

  function renderPreference(value) {
    value = value || "auto";
    select.value = value;
    var customOption = select.querySelector("option.custom-zoom");
    if (select.selectedIndex === -1 && value) {
      // Custom zoom percentage, e.g. set via managed preferences.
      // [zoom] or [zoom],[left],[top]
      customOption.text = value.indexOf(",") > 0 ? value : value + "%";
      customOption.value = value;
      customOption.hidden = false;
      customOption.selected = true;
    } else {
      customOption.hidden = true;
    }
  }
  return renderPreference;
}

function renderHighlightEditorColors(shortDescription, schemaDefault) {
  var wrapper = importTemplate("highlightEditorColors-template");
  var rowsContainer = wrapper.querySelector(".color-rows");
  var addBtn = wrapper.querySelector(".add-color-btn");
  wrapper.querySelector("span").textContent = shortDescription;
  document.getElementById("settings-boxes").append(wrapper);

  // Parse "name=hex,..." CSV into [{name, hex}], skipping malformed pairs.
  // Returns only non-_HCM pairs.
  function parsePairs(str) {
    var pairs = [];
    if (!str) {
      return pairs;
    }
    var parts = str.split(",");
    for (var i = 0; i < parts.length; i++) {
      var part = parts[i].trim();
      var eqIdx = part.indexOf("=");
      if (eqIdx < 1) {
        continue;
      }
      var name = part.slice(0, eqIdx).trim();
      var hex = part.slice(eqIdx + 1).trim();
      if (!name || !hex) {
        continue;
      }
      // Exclude _HCM twins — they are managed automatically.
      if (name.slice(-4) === "_HCM") {
        continue;
      }
      if (!/^#[0-9a-fA-F]{6}$/.test(hex)) {
        continue;
      }
      pairs.push({ name: name, hex: hex });
    }
    return pairs;
  }

  // Serialize current rows to the pref string: normal pairs + _HCM twins.
  function serializePairs() {
    var rows = rowsContainer.querySelectorAll(".color-row");
    var parts = [];
    var hcmParts = [];
    for (var i = 0; i < rows.length; i++) {
      var name = rows[i].dataset.pairName;
      var hex = rows[i].querySelector("input[type='text']").value;
      parts.push(name + "=" + hex);
      hcmParts.push(name + "_HCM=" + hex);
    }
    return parts.concat(hcmParts).join(",");
  }

  // Write to storage if all rows have valid hex.
  function maybeWrite() {
    var rows = rowsContainer.querySelectorAll(".color-row");
    for (var i = 0; i < rows.length; i++) {
      var hexInput = rows[i].querySelector("input[type='text']");
      if (!hexInput || !/^#[0-9a-fA-F]{6}$/.test(hexInput.value)) {
        return; // Don't write while any row is invalid.
      }
    }
    storageArea.set({ highlightEditorColors: serializePairs() });
  }

  // Build and append one row DOM element. Does NOT write to storage.
  function addRow(name, hex) {
    var row = document.createElement("div");
    row.className = "color-row";
    row.dataset.pairName = name;

    var colorInput = document.createElement("input");
    colorInput.type = "color";
    colorInput.value = hex;

    var textInput = document.createElement("input");
    textInput.type = "text";
    textInput.size = 8;
    textInput.value = hex;
    if (!/^#[0-9a-fA-F]{6}$/.test(hex)) {
      textInput.classList.add("invalid");
    }

    var removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.textContent = "×"; // ×

    // Sync color picker -> text input.
    colorInput.oninput = function () {
      textInput.value = colorInput.value;
      textInput.classList.remove("invalid");
      maybeWrite();
    };

    // Sync text input -> color picker; validate hex.
    textInput.oninput = function () {
      var val = textInput.value.trim();
      if (/^#[0-9a-fA-F]{6}$/.test(val)) {
        colorInput.value = val;
        textInput.classList.remove("invalid");
        maybeWrite();
      } else {
        textInput.classList.add("invalid");
      }
    };

    removeBtn.onclick = function () {
      // Enforce minimum of 1 row.
      if (rowsContainer.querySelectorAll(".color-row").length <= 1) {
        return;
      }
      row.parentNode.removeChild(row);
      maybeWrite();
    };

    row.appendChild(colorInput);
    row.appendChild(textInput);
    row.appendChild(removeBtn);
    rowsContainer.appendChild(row);
  }

  // Generate a "customN" name not already in use.
  function nextCustomName(existingNames) {
    var n = 1;
    while (true) {
      var candidate = "custom" + n;
      if (existingNames.indexOf(candidate) === -1) {
        return candidate;
      }
      n++;
    }
  }

  addBtn.onclick = function () {
    var rows = rowsContainer.querySelectorAll(".color-row");
    var existingNames = [];
    for (var i = 0; i < rows.length; i++) {
      existingNames.push(rows[i].dataset.pairName);
    }
    var name = nextCustomName(existingNames);
    addRow(name, "#FFCC66");
    maybeWrite();
  };

  function renderPreference(value) {
    // Suppress the echo of our own storage write: rebuilding the rows would
    // steal focus from the input (or the open color picker) being edited.
    if (rowsContainer.firstChild && value === serializePairs()) {
      return;
    }
    // Clear all existing rows (idempotent re-render).
    while (rowsContainer.firstChild) {
      rowsContainer.removeChild(rowsContainer.firstChild);
    }

    var pairs = parsePairs(value);
    // Fall back to schema default if nothing valid parsed.
    if (pairs.length === 0) {
      pairs = parsePairs(schemaDefault || "");
    }

    for (var i = 0; i < pairs.length; i++) {
      addRow(pairs[i].name, pairs[i].hex);
    }
  }

  return renderPreference;
}

// --- Keyboard shortcut editor (spdfShortcuts) -----------------------------
// The action list, default map, and combo format below MUST stay in sync with
// content/web/markup-editor.js (the viewer side that reads spdfShortcuts).

var SPDF_ACTIONS = [
  { key: "highlight", label: "Highlight" },
  { key: "underline", label: "Underline" },
  { key: "strikethrough", label: "Strikethrough" },
  { key: "textbox", label: "Text box" },
  { key: "pen", label: "Pen" },
];

var SPDF_DEFAULT_SHORTCUTS = {
  highlight: "Ctrl+H",
  underline: "Ctrl+U",
  strikethrough: "Ctrl+Shift+U",
  textbox: "Ctrl+B",
  pen: "Ctrl+D",
};

// Combos the browser reserves (can't be overridden) or that we keep for
// Save/Print/Find/Undo/clipboard — refused so users don't break core keys.
var SPDF_RESERVED = {
  "Ctrl+T": 1, "Ctrl+N": 1, "Ctrl+W": 1,
  "Ctrl+Shift+T": 1, "Ctrl+Shift+N": 1, "Ctrl+Shift+W": 1,
  "Ctrl+S": 1, "Ctrl+P": 1, "Ctrl+F": 1, "Ctrl+Z": 1,
  "Ctrl+C": 1, "Ctrl+V": 1, "Ctrl+X": 1, "Ctrl+A": 1,
  "Ctrl+R": 1, "Ctrl+Shift+R": 1, "Ctrl+L": 1,
  "Ctrl+Shift+I": 1, "Ctrl+Shift+J": 1, "Ctrl+Shift+C": 1,
};

// Canonical combo string: [Ctrl+][Alt+][Shift+]KEY. Ctrl covers Cmd. Returns
// null for a bare modifier keypress (wait for the real key).
function spdfComboFromEvent(e) {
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

function spdfLabelFor(action) {
  for (var i = 0; i < SPDF_ACTIONS.length; i++) {
    if (SPDF_ACTIONS[i].key === action) {
      return SPDF_ACTIONS[i].label;
    }
  }
  return action;
}

function renderShortcuts(shortDescription) {
  var wrapper = importTemplate("spdfShortcuts-template");
  var rowsContainer = wrapper.querySelector(".shortcut-rows");
  var errorEl = wrapper.querySelector(".shortcut-error");
  wrapper.querySelector("span").textContent = shortDescription;
  document.getElementById("settings-boxes").append(wrapper);

  var current = {}; // action -> combo string
  var recording = null; // { action, keyEl } while capturing a chord

  // Parse the stored JSON, filling any missing action from the defaults.
  function parseMap(value) {
    var obj = null;
    try {
      obj = JSON.parse(value);
    } catch (e) {
      obj = null;
    }
    var map = {};
    for (var i = 0; i < SPDF_ACTIONS.length; i++) {
      var a = SPDF_ACTIONS[i].key;
      map[a] =
        obj && typeof obj[a] === "string" && obj[a]
          ? obj[a]
          : SPDF_DEFAULT_SHORTCUTS[a];
    }
    return map;
  }

  function showError(msg) {
    errorEl.textContent = msg || "";
  }

  function stopRecording() {
    if (recording) {
      recording.keyEl.classList.remove("recording");
      recording.keyEl.textContent = current[recording.action];
      recording = null;
    }
  }

  function persist() {
    storageArea.set({ spdfShortcuts: JSON.stringify(current) });
  }

  // While recording, the next chord becomes the binding (or is rejected).
  document.addEventListener(
    "keydown",
    function (e) {
      if (!recording) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") {
        showError("");
        stopRecording();
        return;
      }
      var combo = spdfComboFromEvent(e);
      if (!combo) {
        return; // still waiting for a non-modifier key
      }
      if (!/(^|\+)(Ctrl|Alt)(\+|$)/.test(combo)) {
        showError(combo + " — a shortcut must include Ctrl (Cmd) or Alt.");
        return;
      }
      if (SPDF_RESERVED[combo]) {
        showError(
          combo + " is reserved (browser tab keys, save, print, find, undo or clipboard)."
        );
        return;
      }
      for (var i = 0; i < SPDF_ACTIONS.length; i++) {
        var other = SPDF_ACTIONS[i].key;
        if (other !== recording.action && current[other] === combo) {
          showError(combo + " is already used by " + spdfLabelFor(other) + ".");
          return;
        }
      }
      current[recording.action] = combo;
      showError("");
      stopRecording();
      render();
      persist();
    },
    true
  );

  function render() {
    stopRecording();
    while (rowsContainer.firstChild) {
      rowsContainer.removeChild(rowsContainer.firstChild);
    }
    SPDF_ACTIONS.forEach(function (a) {
      var row = document.createElement("div");
      row.className = "shortcut-row";

      var name = document.createElement("span");
      name.className = "shortcut-name";
      name.textContent = a.label;

      var keyEl = document.createElement("button");
      keyEl.type = "button";
      keyEl.className = "shortcut-key";
      keyEl.textContent = current[a.key];
      keyEl.title = "Click, then press a new combination";
      keyEl.addEventListener("click", function () {
        var wasRecording = recording && recording.action === a.key;
        stopRecording();
        showError("");
        if (wasRecording) {
          return; // second click cancels
        }
        recording = { action: a.key, keyEl: keyEl };
        keyEl.classList.add("recording");
        keyEl.textContent = "Press keys…";
      });

      var reset = document.createElement("button");
      reset.type = "button";
      reset.className = "shortcut-reset";
      reset.textContent = "Reset";
      reset.title = "Reset to default";
      reset.addEventListener("click", function () {
        current[a.key] = SPDF_DEFAULT_SHORTCUTS[a.key];
        showError("");
        render();
        persist();
      });

      row.appendChild(name);
      row.appendChild(keyEl);
      row.appendChild(reset);
      rowsContainer.appendChild(row);
    });
  }

  function renderPreference(value) {
    // Suppress the echo of our own storage write (would drop a recording).
    // Don't suppress while recording — an external reset must always land.
    if (rowsContainer.firstChild && value === JSON.stringify(current) && recording === null) {
      return;
    }
    current = parseMap(value);
    render();
  }
  return renderPreference;
}

// --- Recent PDFs cap (spdfRecentMax) ---------------------------------------
// The cap is a normal synced setting; the list itself ("spdfRecents") lives in
// chrome.storage.local only (machine-specific file:// paths, privacy) and is
// written by content/web/recent-files.js, shown by popup/popup.js.

// Read spdfRecents from local storage, parse it, and pass an array to cb.
// Mirrors popup.js readList — no cross-file sharing (no modules).
function readRecentList(cb) {
  chrome.storage.local.get({ spdfRecents: "[]" }, function (res) {
    var list;
    try {
      list = JSON.parse(res.spdfRecents);
    } catch (e) {
      list = [];
    }
    cb(Array.isArray(list) ? list : []);
  });
}

function renderRecentMax(shortDescription) {
  var wrapper = importTemplate("spdfRecentMax-template");
  var input = wrapper.querySelector("input[type='number']");
  var clearBtn = wrapper.querySelector(".clear-recents-btn");
  wrapper.querySelector("span").textContent = shortDescription;
  document.getElementById("settings-boxes").append(wrapper);

  input.onchange = function () {
    var val = parseInt(input.value, 10);
    if (isNaN(val) || val < 0) {
      val = 0;
    }
    if (val > 500) {
      val = 500;
    }
    input.value = val;
    storageArea.set({ spdfRecentMax: val });
    // Trim the stored list right away when the cap shrinks (0 keeps the list,
    // it just stops recording — re-enabling brings it back).
    if (val > 0) {
      readRecentList(function (list) {
        if (list.length > val) {
          chrome.storage.local.set({
            spdfRecents: JSON.stringify(list.slice(0, val)),
          });
        }
      });
    }
  };

  clearBtn.onclick = function () {
    chrome.storage.local.set({ spdfRecents: "[]" });
  };

  function renderPreference(value) {
    input.value =
      typeof value === "number" && value >= 0 ? Math.min(value, 500) : 100;
  }
  return renderPreference;
}
