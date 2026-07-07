/*
 * Recent PDFs popup for pdfNerd.
 *
 * Reads the list recorded by content/web/recent-files.js from
 * chrome.storage.local ("spdfRecents", JSON array of {url, name, ts},
 * newest first). Click -> open in the viewer; x -> remove one entry;
 * "Clear all" -> empty the list. If the cap setting ("spdfRecentMax")
 * is 0, recording is off and the popup says so.
 */
(function () {
  "use strict";

  var KEY_RECENTS = "spdfRecents";
  var KEY_MAX = "spdfRecentMax";
  var DEFAULT_MAX = 100; // keep in sync with preferences_schema.json spdfRecentMax default
  var VIEWER_URL = chrome.runtime.getURL("content/web/viewer.html");

  var listEl = document.getElementById("list");
  var emptyEl = document.getElementById("empty");
  var clearAllEl = document.getElementById("clearAll");

  var settingsStore = chrome.storage.sync || chrome.storage.local;

  function readList(callback) {
    var defaults = {};
    defaults[KEY_RECENTS] = "[]";
    chrome.storage.local.get(defaults, function (res) {
      var list;
      try {
        list = JSON.parse(res[KEY_RECENTS]);
      } catch (e) {
        list = [];
      }
      callback(Array.isArray(list) ? list : []);
    });
  }

  function writeList(list, callback) {
    var out = {};
    out[KEY_RECENTS] = JSON.stringify(list);
    chrome.storage.local.set(out, callback);
  }

  function relTime(ts) {
    var s = Math.round((Date.now() - ts) / 1000);
    if (!isFinite(s) || s < 0) {
      return "";
    }
    if (s < 60) {
      return "just now";
    }
    if (s < 3600) {
      return Math.floor(s / 60) + "m ago";
    }
    if (s < 86400) {
      return Math.floor(s / 3600) + "h ago";
    }
    return Math.floor(s / 86400) + "d ago";
  }

  // A short "where it lives" label: host+path for web PDFs, the containing
  // folder for local files.
  function originLabel(url) {
    try {
      var u = new URL(url);
      if (u.protocol === "file:") {
        var dir = decodeURIComponent(u.pathname).replace(/\/[^/]*$/, "");
        return dir || "/";
      }
      return u.host + u.pathname.replace(/\/[^/]*$/, "/");
    } catch (e) {
      return url;
    }
  }

  function openEntry(url) {
    chrome.tabs.create({
      // Same shape as getViewerURL() in pdfHandler.js.
      url: VIEWER_URL + "?file=" + encodeURIComponent(url),
    });
    window.close();
  }

  function removeEntry(url) {
    readList(function (list) {
      writeList(
        list.filter(function (entry) {
          return entry && entry.url !== url;
        }),
        render
      );
    });
  }

  function renderList(list) {
    listEl.textContent = "";
    if (!list.length) {
      emptyEl.hidden = false;
      return;
    }
    emptyEl.hidden = true;
    list.forEach(function (entry) {
      if (!entry || !entry.url) {
        return;
      }
      var item = document.createElement("div");
      item.className = "item";
      item.title = entry.url;

      var text = document.createElement("div");
      text.className = "itemText";
      var name = document.createElement("div");
      name.className = "itemName";
      name.textContent = entry.name || entry.url;
      var origin = document.createElement("div");
      origin.className = "itemOrigin";
      origin.textContent = originLabel(entry.url);
      text.appendChild(name);
      text.appendChild(origin);

      var time = document.createElement("div");
      time.className = "itemTime";
      time.textContent = entry.ts ? relTime(entry.ts) : "";

      var remove = document.createElement("button");
      remove.className = "itemRemove";
      remove.type = "button";
      remove.textContent = "×";
      remove.title = "Remove from list";
      remove.addEventListener("click", function (e) {
        e.stopPropagation();
        removeEntry(entry.url);
      });

      item.appendChild(text);
      item.appendChild(time);
      item.appendChild(remove);
      item.addEventListener("click", function () {
        openEntry(entry.url);
      });
      listEl.appendChild(item);
    });
  }

  function render() {
    readList(renderList);
  }

  clearAllEl.addEventListener("click", function () {
    writeList([], render);
  });

  (function init() {
    var defaults = {};
    defaults[KEY_MAX] = DEFAULT_MAX;
    settingsStore.get(defaults, function (res) {
      if (res && res[KEY_MAX] === 0) {
        emptyEl.textContent =
          "Recent PDFs are turned off. Set “Recent files to remember” above 0 in Options.";
        emptyEl.hidden = false;
        clearAllEl.hidden = true;
        return;
      }
      render();
    });
  })();
})();
