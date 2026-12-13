/**
 * app-shim.js — lapisan kompatibilitas "chrome.*" untuk WebView Android.
 *
 * Mesin bot asli (engine.js, salinan sw.js) memakai API ekstensi:
 *   chrome.storage.local, chrome.tabs, chrome.scripting.executeScript,
 *   chrome.alarms, chrome.action, chrome.notifications, chrome.runtime.
 *
 * File ini meniru API tersebut di atas dua WebView:
 *   - tab PR (id 1) = halaman pr.social tempat kode ini berjalan
 *   - tab IG (id 2) = WebView Instagram, dikendalikan lewat jembatan AppBridge
 *
 * Shim ini juga menyediakan panel kontrol mengambang (di dalam shadow DOM
 * supaya tidak ikut terbaca oleh selektor DOM milik bot).
 */
(function () {
  'use strict';
  if (window.__PRBOT_SHIM__) return;
  window.__PRBOT_SHIM__ = true;

  var PR_ID = 1;
  var IG_ID = 2;
  var BRIDGE = window.AppBridge || null;
  // Versi mesin yang dibundel. Harus sama dengan "version" di manifest.json;
  // android/test/run-headless.mjs memeriksa kesamaan ini.
  var ENGINE_VERSION = '1.1.0';

  function native(fn, fallback) {
    try {
      if (!BRIDGE) return fallback;
      return fn(BRIDGE);
    } catch (e) {
      return fallback;
    }
  }

  // ─── console → logcat ────────────────────────────────────────────────────
  var rawConsoleLog = console.log.bind(console);
  console.log = function () {
    var parts = Array.prototype.slice.call(arguments).map(function (a) {
      try { return typeof a === 'string' ? a : JSON.stringify(a); } catch (e) { return String(a); }
    });
    rawConsoleLog.apply(console, arguments);
    native(function (b) { b.log(parts.join(' ')); });
  };

  // ─── chrome.storage.local (satu entri localStorage per kunci) ────────────
  // Versi lama menyimpan seluruh state di satu kunci "prbot.kv". Blob itu
  // cepat membesar lalu gagal ditulis tanpa pesan. Sekarang tiap kunci punya
  // entri sendiri, jadi satu data besar tidak menjatuhkan yang lain.
  var KV_PREFIX = 'prbot.k.';
  var LEGACY_KV_KEY = 'prbot.kv';
  var kv = {};
  var kvWarned = false;

  function kvKey(name) { return KV_PREFIX + name; }

  function kvWrite(name) {
    var key = kvKey(name);
    try {
      if (name in kv) localStorage.setItem(key, JSON.stringify(kv[name]));
      else localStorage.removeItem(key);
      return true;
    } catch (e) {
      if (kvTrim()) {
        try {
          if (name in kv) localStorage.setItem(key, JSON.stringify(kv[name]));
          return true;
        } catch (e2) {}
      }
      if (!kvWarned) {
        kvWarned = true;
        native(function (b) { b.toast('Penyimpanan penuh: sebagian data bot tidak tersimpan'); });
      }
      return false;
    }
  }

  // Buang data paling besar lebih dulu, bukan menyerah diam-diam.
  function kvTrim() {
    var changed = false;
    if (kv.devLogsByDate && typeof kv.devLogsByDate === 'object') {
      var days = Object.keys(kv.devLogsByDate).sort();
      while (days.length > 1) {
        delete kv.devLogsByDate[days.shift()];
        changed = true;
      }
      if (days.length === 1) {
        var arr = kv.devLogsByDate[days[0]];
        if (Array.isArray(arr) && arr.length > 40) {
          kv.devLogsByDate[days[0]] = arr.slice(-40);
          changed = true;
        }
      }
    }
    if (Array.isArray(kv.logs) && kv.logs.length > 20) {
      kv.logs = kv.logs.slice(0, 20);
      changed = true;
    }
    if (Array.isArray(kv.botTaskHistory) && kv.botTaskHistory.length > 200) {
      kv.botTaskHistory = kv.botTaskHistory.slice(-200);
      changed = true;
    }
    return changed;
  }

  function kvLoad() {
    // Pindahkan blob lama ke entri per kunci, lalu hapus blob-nya.
    try {
      var legacy = localStorage.getItem(LEGACY_KV_KEY);
      if (legacy) {
        var old = JSON.parse(legacy) || {};
        Object.keys(old).forEach(function (k) {
          kv[k] = old[k];
          try { localStorage.setItem(kvKey(k), JSON.stringify(old[k])); } catch (e) {}
        });
        localStorage.removeItem(LEGACY_KV_KEY);
      }
    } catch (e) {}
    try {
      for (var i = 0; i < localStorage.length; i++) {
        var full = localStorage.key(i);
        if (!full || full.indexOf(KV_PREFIX) !== 0) continue;
        var name = full.slice(KV_PREFIX.length);
        try { kv[name] = JSON.parse(localStorage.getItem(full)); } catch (e) {}
      }
    } catch (e) {}
  }
  kvLoad();

  var storageLocal = {
    get: function (keys) {
      return new Promise(function (resolve) {
        if (keys === null || keys === undefined) return resolve(Object.assign({}, kv));
        if (typeof keys === 'string') {
          var one = {};
          if (keys in kv) one[keys] = kv[keys];
          return resolve(one);
        }
        if (Array.isArray(keys)) {
          var list = {};
          keys.forEach(function (k) { if (k in kv) list[k] = kv[k]; });
          return resolve(list);
        }
        var out = {};
        Object.keys(keys).forEach(function (k) { out[k] = (k in kv) ? kv[k] : keys[k]; });
        resolve(out);
      });
    },
    set: function (obj) {
      return new Promise(function (resolve) {
        var keys = Object.keys(obj || {});
        keys.forEach(function (k) { kv[k] = obj[k]; });
        keys.forEach(kvWrite);
        resolve();
      });
    },
    remove: function (keys) {
      return new Promise(function (resolve) {
        var list = Array.isArray(keys) ? keys : [keys];
        list.forEach(function (k) { delete kv[k]; kvWrite(k); });
        resolve();
      });
    },
    clear: function () {
      return new Promise(function (resolve) {
        Object.keys(kv).forEach(function (k) { delete kv[k]; kvWrite(k); });
        resolve();
      });
    }
  };

  // ─── Jembatan eval ke tab Instagram ──────────────────────────────────────
  var igSeq = 0;
  var igPending = new Map();
  window.__onNativeResult = function (id, json) {
    var pending = igPending.get(String(id));
    if (!pending) return;
    igPending.delete(String(id));
    var parsed;
    try { parsed = JSON.parse(json); } catch (e) { parsed = { ok: false, e: 'hasil tidak valid' }; }
    if (parsed && parsed.ok) pending.resolve(parsed.v);
    else pending.reject(new Error((parsed && parsed.e) || 'error di tab Instagram'));
  };

  function igEval(code) {
    return new Promise(function (resolve, reject) {
      var id = String(++igSeq);
      igPending.set(id, { resolve: resolve, reject: reject });
      var sent = native(function (b) { b.igEval(String(code), id); return true; }, false);
      if (!sent) {
        igPending.delete(id);
        return reject(new Error('jembatan Instagram tidak tersedia'));
      }
      setTimeout(function () {
        if (igPending.has(id)) {
          igPending.delete(id);
          reject(new Error('timeout menunggu tab Instagram'));
        }
      }, 60000);
    });
  }

  // ─── Track status tab ───────────────────────────────────────────────────
  var igLoadedWaiters = [];
  var igState = { id: IG_ID, windowId: 1, url: 'about:blank', status: 'complete', active: false };
  var tabUpdatedListeners = [];

  // chrome.tabs.onUpdated versi nyata: mesin menunggu event ini di
  // waitForTabLoad(), jadi dulu tiap task menunggu timeout penuh.
  function emitTabUpdated(tabId, info) {
    var payload = info || {};
    tabUpdatedListeners.slice().forEach(function (fn) {
      try { fn(tabId, payload, { id: tabId }); } catch (e) {}
    });
  }

  window.__onIgLoaded = function (url) {
    if (url) igState.url = url;
    igState.status = 'complete';
    emitTabUpdated(IG_ID, { status: 'complete', url: igState.url });
    var waiters = igLoadedWaiters;
    igLoadedWaiters = [];
    waiters.forEach(function (fn) { try { fn(); } catch (e) {} });
  };

  // MainActivity memanggil ini saat tab Instagram mulai berpindah halaman.
  // Eval yang belum dijawab dibatalkan, supaya mesin tidak menggantung sampai
  // timeout 60 detik ketika halaman IG berganti di tengah aksi.
  window.__onIgNavigated = function (url) {
    if (url) igState.url = url;
    igState.status = 'loading';
    emitTabUpdated(IG_ID, { status: 'loading', url: igState.url });
    var pending = [];
    igPending.forEach(function (v) { pending.push(v); });
    igPending.clear();
    pending.forEach(function (p) {
      try { p.reject(new Error('halaman target berpindah')); } catch (e) {}
    });
  };

  function igLoad(url) {
    igState.url = url;
    igState.status = 'loading';
    emitTabUpdated(IG_ID, { status: 'loading', url: url });
    return new Promise(function (resolve) {
      igLoadedWaiters.push(resolve);
      native(function (b) { b.igLoad(url); });
      setTimeout(resolve, 35000);
    });
  }

  var prState = { id: PR_ID, windowId: 1, active: true, status: 'complete' };

  function prTabInfo(extra) {
    return Object.assign({}, prState, {
      url: location.href,
      status: prState.status,
      title: document.title || ''
    }, extra || {});
  }

  // Navigasi PR membongkar dokumen ini, jadi tidak ada event 'complete' yang
  // bisa dikirim dari sini. Status ditandai 'loading' supaya mesin tidak
  // menganggap halaman baru sudah siap.
  function prNavigate(url) {
    if (!url || url === location.href) return false;
    prState.status = 'loading';
    emitTabUpdated(PR_ID, { status: 'loading', url: url });
    setTimeout(function () { location.href = url; }, 30);
    // Kalau navigasi dibatalkan halaman (beforeunload), dokumen ini bertahan.
    // Status tidak boleh tertahan 'loading', kalau tidak tiap waitForTabLoad
    // menunggu timeout 15 detik.
    setTimeout(function () {
      if (location.href !== url) {
        prState.status = 'complete';
        emitTabUpdated(PR_ID, { status: 'complete', url: location.href });
      }
    }, 2500);
    return true;
  }

  // ─── chrome.tabs ─────────────────────────────────────────────────────────
  var tabsApi = {
    get: function (id) {
      return new Promise(function (resolve, reject) {
        if (id === PR_ID) return resolve(prTabInfo());
        if (id === IG_ID) return resolve(Object.assign({}, igState));
        reject(new Error('No tab with id: ' + id));
      });
    },
    query: function (info) {
      return new Promise(function (resolve) {
        var pattern = (info && info.url) ? String(info.url) : '';
        if (!pattern) return resolve([prTabInfo()]);
        var prefix = pattern.replace(/\*/g, '');
        if (location.href.indexOf(prefix) === 0 || prefix.indexOf('pr.social') >= 0) {
          return resolve([prTabInfo()]);
        }
        return resolve([Object.assign({}, igState)]);
      });
    },
    create: function (opts) {
      var url = (opts && opts.url) || 'about:blank';
      // Monitor/dashboard dibuka di tab pengguna, bukan tab target IG.
      if (/dashboard\.html/i.test(url)) {
        native(function (b) { b.openInUserTab(url); });
        return Promise.resolve({ id: 9001 });
      }
      // URL yang bukan pr.social (Instagram, TikTok, YouTube, dll.) dimuat di WebView eksternal (IG_ID)
      if (!/pr\.social/i.test(url)) {
        igLoad(url);
        if (opts && opts.active) native(function (b) { b.showTab(2); });
        return Promise.resolve({ id: IG_ID });
      }
      if (opts && opts.active) native(function (b) { b.showTab(1); });
      // Jangan muat ulang kalau halaman sudah di URL yang sama (mesin jadi
      // tidak terputus). Kalau memang pindah, status jadi 'loading'.
      prNavigate(url);
      return Promise.resolve({ id: PR_ID });
    },
    update: function (id, opts) {
      opts = opts || {};
      if (id === IG_ID || (opts.url && !/pr\.social/i.test(opts.url))) {
        var p = opts.url ? igLoad(opts.url) : Promise.resolve();
        if (opts.active) native(function (b) { b.showTab(2); });
        return p.then(function () { return Object.assign({}, igState); });
      }
      if (opts.active) native(function (b) { b.showTab(1); });
      prNavigate(opts.url);
      return Promise.resolve(prTabInfo({ url: opts.url || location.href }));
    },
    reload: function (id) {
      if (id === IG_ID) return igLoad(igState.url || 'https://www.instagram.com/');
      prState.status = 'loading';
      emitTabUpdated(PR_ID, { status: 'loading', url: location.href });
      setTimeout(function () { location.reload(); }, 30);
      return Promise.resolve();
    },
    remove: function (id) {
      if (id === IG_ID) {
        // Jangan memuat about:blank: sesi Instagram yang sudah login harus
        // tetap hidup. Tab ditandai tertutup, task berikutnya memuat URL baru.
        igState.url = 'about:blank';
        igState.status = 'complete';
        emitTabUpdated(IG_ID, { status: 'complete', url: 'about:blank' });
        var waiters = igLoadedWaiters;
        igLoadedWaiters = [];
        waiters.forEach(function (fn) { try { fn(); } catch (e) {} });
      }
      return Promise.resolve();
    },
    captureVisibleTab: function () {
      return Promise.resolve(native(function (b) { return b.igShot(); }, null));
    },
    onUpdated: {
      addListener: function (fn) { tabUpdatedListeners.push(fn); },
      removeListener: function (fn) {
        var i = tabUpdatedListeners.indexOf(fn);
        if (i >= 0) tabUpdatedListeners.splice(i, 1);
      }
    },
    onRemoved: { addListener: function () {} }
  };

  // ─── chrome.scripting.executeScript ──────────────────────────────────────
  var scriptingApi = {
    executeScript: function (details) {
      var tabId = details && details.target ? details.target.tabId : null;
      var func = details ? details.func : null;
      var args = (details && details.args) || [];
      if (typeof func !== 'function') return Promise.resolve([{ result: null }]);
      if (tabId === IG_ID) {
        var src = '(' + func.toString() + ')(' + args.map(function (a) {
          try { return JSON.stringify(a); } catch (e) { return 'null'; }
        }).join(',') + ')';
        return igEval(src).then(function (v) { return [{ result: v }]; });
      }
      return Promise.resolve()
        .then(function () { return func.apply(null, args); })
        .then(function (v) { return [{ result: v === undefined ? null : v }]; });
    }
  };

  // ─── chrome.alarms ───────────────────────────────────────────────────────
  var alarmTimers = new Map();
  var alarmListeners = [];
  function fireAlarm(name) {
    alarmTimers.delete(name);
    alarmListeners.forEach(function (fn) {
      try { fn({ name: name, scheduledTime: Date.now() }); } catch (e) {}
    });
  }
  var alarmsApi = {
    create: function (name, info) {
      if (!name) return;
      info = info || {};
      var prev = alarmTimers.get(name);
      if (prev) {
        if (prev.t) clearTimeout(prev.t);
        if (prev.i) clearInterval(prev.i);
      }
      var t = null;
      var i = null;
      var when = 0;
      if (info.when) {
        when = info.when;
        t = setTimeout(function () { fireAlarm(name); }, Math.max(0, info.when - Date.now()));
      } else if (info.delayInMinutes) {
        when = Date.now() + info.delayInMinutes * 60000;
        t = setTimeout(function () { fireAlarm(name); }, Math.max(0, info.delayInMinutes * 60000));
      }
      if (info.periodInMinutes) {
        i = setInterval(function () { fireAlarm(name); }, Math.max(20000, info.periodInMinutes * 60000));
      }
      alarmTimers.set(name, { t: t, i: i, when: when });
    },
    clear: function (name) {
      var prev = alarmTimers.get(name);
      if (prev) {
        if (prev.t) clearTimeout(prev.t);
        if (prev.i) clearInterval(prev.i);
        alarmTimers.delete(name);
      }
      return Promise.resolve(true);
    },
    get: function (name) {
      var prev = alarmTimers.get(name);
      return Promise.resolve(prev ? { name: name, scheduledTime: prev.when } : undefined);
    },
    onAlarm: { addListener: function (fn) { alarmListeners.push(fn); } }
  };

  // ─── chrome.action / notifications / windows / webRequest ────────────────
  var badgeText = '';
  function setBadge(text) {
    badgeText = text || '';
    if (panel) panel.setBadge(badgeText);
    native(function (b) { b.setStatus(badgeText ? ('Bot: ' + badgeText) : 'Siap'); });
  }

  var actionApi = {
    setBadgeText: function (o) { setBadge(o && o.text); return Promise.resolve(); },
    setBadgeBackgroundColor: function () { return Promise.resolve(); }
  };

  var notifClickedListeners = [];
  var notificationsApi = {
    create: function (id, opts) {
      var title = (opts && opts.title) || 'PR Bot';
      var msg = (opts && opts.message) || '';
      native(function (b) { b.toast(title + ': ' + msg); });
      if (panel) panel.pushLog({ time: new Date().toTimeString().slice(0, 8), level: 'warn', msg: title + ' — ' + msg });
      return id;
    },
    clear: function () { return Promise.resolve(true); },
    onClicked: { addListener: function (fn) { notifClickedListeners.push(fn); } }
  };

  var windowsApi = {
    update: function () { return Promise.resolve(); },
    getCurrent: function () { return Promise.resolve({ id: 1 }); }
  };

  // WebView tidak punya chrome.webRequest. MainActivity memasang hook di
  // WebView Instagram lalu meneruskan status HTTP-nya ke sini, sehingga
  // deteksi limit 403/429 tetap berjalan.
  var webRequestCompletedListeners = [];

  window.__onIgNet = function (status, url) {
    var code = parseInt(status, 10);
    if (!code) return;
    var details = { tabId: IG_ID, url: String(url || ''), statusCode: code, type: 'xmlhttprequest' };
    webRequestCompletedListeners.slice().forEach(function (fn) {
      try { fn(details); } catch (e) {}
    });
  };

  var webRequestApi = {
    onCompleted: {
      addListener: function (fn) { webRequestCompletedListeners.push(fn); },
      removeListener: function (fn) {
        var i = webRequestCompletedListeners.indexOf(fn);
        if (i >= 0) webRequestCompletedListeners.splice(i, 1);
      }
    }
  };

  // ─── chrome.runtime ──────────────────────────────────────────────────────
  var msgListeners = [];
  var runtimeApi = {
    id: 'prbot-android',
    getManifest: function () { return { version: ENGINE_VERSION }; },
    getURL: function (p) { return 'file:///android_asset/' + p; },
    sendMessage: function (msg, callback) {
      return new Promise(function (resolve) {
        var done = false;
        function finish(v) {
          if (done) return;
          done = true;
          resolve(v);
          if (typeof callback === 'function') callback(v);
        }
        var handled = false;
        msgListeners.slice().forEach(function (fn) {
          try {
            if (fn(msg, {}, finish) === true) handled = true;
          } catch (e) {}
        });
        // Kalau ada listener yang menjawab nanti (return true), tunggu
        // jawabannya. Batas 8 detik dulu memotong START_BOT dan cek update.
        if (!handled) return finish(undefined);
        setTimeout(function () { finish(undefined); }, 120000);
      });
    },
    onMessage: { addListener: function (fn) { msgListeners.push(fn); } },
    lastError: null
  };

  // ─── fetch cadangan untuk cek update ────────────────────────────────────
  // Di ekstensi, host_permissions melewati CORS. Di WebView fetch biasa bisa
  // ditolak CORS, jadi untuk host rilis tertentu kita minta isinya ke native.
  var FETCH_FALLBACK_HOSTS = ['rhythm.patihramadika.workers.dev'];
  var rawFetch = (typeof window.fetch === 'function') ? window.fetch.bind(window) : null;

  function fetchUrlOf(input) {
    if (typeof input === 'string') return input;
    if (input && typeof input.url === 'string') return input.url;
    return '';
  }

  function allowFetchFallback(url) {
    try {
      var u = new URL(url);
      if (u.protocol !== 'https:') return false;
      return FETCH_FALLBACK_HOSTS.indexOf(u.hostname.toLowerCase()) >= 0;
    } catch (e) {
      return false;
    }
  }

  if (rawFetch && typeof Response === 'function') {
    window.fetch = function (input, init) {
      var url = fetchUrlOf(input);
      return rawFetch(input, init).catch(function (err) {
        if (!allowFetchFallback(url)) throw err;
        var body = native(function (b) { return b.httpGet(url); }, null);
        if (!body) throw err;
        return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
      });
    };
  }

  var chromeApi = {
    __shim: true,
    storage: { local: storageLocal, sync: storageLocal, onChanged: { addListener: function () {} } },
    tabs: tabsApi,
    scripting: scriptingApi,
    alarms: alarmsApi,
    action: actionApi,
    notifications: notificationsApi,
    windows: windowsApi,
    webRequest: webRequestApi,
    runtime: runtimeApi
  };

  // Di WebView, window.chrome sudah ada dan bisa jadi tidak bisa ditimpa.
  // Skrip ini berjalan dalam mode strict, jadi penugasan biasa langsung
  // melempar galat dan mematikan seluruh shim tanpa pesan. Coba tiga cara.
  try {
    window.chrome = chromeApi;
  } catch (e) {}
  if (!window.chrome || window.chrome.__shim !== true) {
    try {
      Object.defineProperty(window, 'chrome', {
        value: chromeApi, writable: true, configurable: true
      });
    } catch (e) {
      try {
        var existing = window.chrome;
        if (existing && typeof existing === 'object') {
          Object.keys(chromeApi).forEach(function (k) {
            try { existing[k] = chromeApi[k]; } catch (e2) {}
          });
        }
      } catch (e3) {}
    }
  }

  // ═══ Panel kontrol (shadow DOM) ══════════════════════════════════════════
  var panel = null;

  function buildPanel() {
    if (panel) return panel;
    var host = document.createElement('div');
    host.id = 'prbot-panel-host';
    host.style.cssText = 'position:fixed;right:8px;bottom:8px;z-index:2147483647;width:280px;font-family:system-ui,sans-serif;';
    var root = host.attachShadow({ mode: 'open' });

    var style = document.createElement('style');
    style.textContent = [
      ':host{all:initial}',
      '.box{background:#0B1220ee;color:#E2E8F0;border:1px solid #1E293B;border-radius:12px;',
      'box-shadow:0 6px 24px #0008;font-size:12px;overflow:hidden;backdrop-filter:blur(6px)}',
      '.hd{display:flex;align-items:center;gap:6px;padding:8px 10px;background:#0F172A;cursor:pointer}',
      '.dot{width:8px;height:8px;border-radius:50%;background:#64748B;flex:none}',
      '.dot.run{background:#10B981;box-shadow:0 0 8px #10B981}',
      '.dot.pause{background:#F59E0B}',
      '.title{flex:1;font-weight:600;font-size:12px}',
      '.badge{font-size:10px;padding:1px 5px;border-radius:6px;background:#1E293B;color:#94A3B8}',
      '.bd{padding:8px 10px;max-height:44vh;overflow:auto}',
      '.row{display:flex;justify-content:space-between;gap:6px;padding:2px 0;color:#CBD5E1}',
      '.row b{color:#F1F5F9;font-weight:600}',
      '.btns{display:flex;gap:6px;margin:8px 0 6px}',
      '.mon{background:#1E293B}',
      'button{flex:1;border:0;border-radius:8px;padding:7px 0;font-size:12px;font-weight:600;color:#fff;cursor:pointer}',
      '.go{background:#0F766E}.go[disabled]{background:#334155;color:#94A3B8}',
      '.stop{background:#B91C1C}.stop[disabled]{background:#334155;color:#94A3B8}',
      '.cfg{display:flex;gap:6px;align-items:center;margin-top:4px}',
      '.cfg input{width:52px;background:#111C2E;border:1px solid #1E293B;color:#E2E8F0;border-radius:6px;',
      'padding:4px 6px;font-size:12px}',
      '.cfg span{color:#94A3B8;font-size:11px}',
      '.cfg button{flex:none;padding:5px 10px;background:#1E293B;font-size:11px}',
      '.log{margin-top:8px;border-top:1px solid #1E293B;padding-top:6px;max-height:110px;overflow:auto}',
      '.li{font-size:10.5px;line-height:1.45;color:#94A3B8;padding:1px 0;word-break:break-word}',
      '.li .t{color:#475569;margin-right:4px}',
      '.li.ok{color:#34D399}.li.err{color:#F87171}.li.warn{color:#FBBF24}',
      '.mini{font-size:10px;color:#64748B;margin-top:6px;text-align:center}',
      '.hide{display:none}'
    ].join('');
    root.appendChild(style);

    var box = document.createElement('div');
    box.className = 'box';
    box.innerHTML = [
      '<div class="hd"><span class="dot"></span><span class="title">PR Bot</span>',
      '<span class="badge">idle</span></div>',
      '<div class="bd">',
      '<div class="row"><span>Aksi</span><b class="taskCount">0</b></div>',
      '<div class="row"><span>Follow / jam</span><b class="fHour">0/0</b></div>',
      '<div class="row"><span>Follow / hari</span><b class="fDay">0/0</b></div>',
      '<div class="row statusLine"><span>Status</span><b class="phase">idle</b></div>',
      '<div class="btns"><button class="go">▶ Mulai</button><button class="stop">■ Stop</button><button class="mon">Monitor</button></div>',
      '<div class="cfg"><span>Jam</span><input class="inHour" type="number" min="1" max="20">',
      '<span>Hari</span><input class="inDay" type="number" min="50" max="200">',
      '<button class="save">Simpan</button></div>',
      '<div class="log"></div>',
      '<div class="mini">Bot berjalan di dalam app — jangan tutup app</div>',
      '</div>'
    ].join('');
    root.appendChild(box);

    (document.body || document.documentElement).appendChild(host);

    var $ = function (sel) { return box.querySelector(sel); };
    var body = $('.bd');
    var header = $('.hd');
    var dot = $('.dot');
    var badge = $('.badge');
    var logBox = $('.log');
    var goBtn = $('.go');
    var stopBtn = $('.stop');
    var inHour = $('.inHour');
    var inDay = $('.inDay');
    var collapsed = localStorage.getItem('prbot.panel.collapsed') === '1';

    function applyCollapse() {
      body.classList.toggle('hide', collapsed);
      localStorage.setItem('prbot.panel.collapsed', collapsed ? '1' : '0');
    }
    applyCollapse();
    header.addEventListener('click', function () {
      collapsed = !collapsed;
      applyCollapse();
    });
    // cegah klik panel menembus ke halaman
    ['click', 'mousedown', 'mouseup', 'touchstart'].forEach(function (evt) {
      box.addEventListener(evt, function (e) { e.stopPropagation(); }, true);
    });

    goBtn.addEventListener('click', function () {
      localStorage.setItem('prbot.autostart', '1');
      goBtn.disabled = true;
      runtimeApi.sendMessage({ type: 'START_BOT' });
      setTimeout(function () { goBtn.disabled = false; }, 1500);
    });
    stopBtn.addEventListener('click', function () {
      localStorage.setItem('prbot.autostart', '0');
      stopBtn.disabled = true;
      runtimeApi.sendMessage({ type: 'STOP_BOT' });
      setTimeout(function () { stopBtn.disabled = false; }, 1500);
    });
    var monBtn = $('.mon');
    if (monBtn) monBtn.addEventListener('click', function () {
      runtimeApi.sendMessage({ type: 'OPEN_DASHBOARD' });
    });
    $('.save').addEventListener('click', function () {
      var s = {
        maxPerHour: parseInt(inHour.value, 10) || 12,
        maxPerDay: parseInt(inDay.value, 10) || 100
      };
      runtimeApi.sendMessage({ type: 'SET_SETTINGS', settings: s }).then(function (r) {
        if (r && r.ok && panel) panel.pushLog({ time: nowHHMM(), level: 'info', msg: 'Kuota disimpan: ' + s.maxPerHour + '/jam, ' + s.maxPerDay + '/hari' });
      });
      loadSettings();
    });

    function nowHHMM() { return new Date().toTimeString().slice(0, 8); }

    function loadSettings() {
      runtimeApi.sendMessage({ type: 'GET_SETTINGS' }).then(function (r) {
        if (!r || !r.ok || !r.settings) return;
        inHour.value = r.settings.maxPerHour;
        inDay.value = r.settings.maxPerDay;
        inHour.max = r.absMax || 20;
        inDay.max = r.absMaxDay || 200;
        inDay.min = r.absMinDay || 50;
      });
    }
    setTimeout(loadSettings, 1500);

    var lastLogKey = '';

    panel = {
      render: function (s) {
        if (!s) return;
        var running = !!s.running;
        var paused = s.phase === 'paused';
        dot.className = 'dot' + (running ? (paused ? ' pause' : ' run') : '');
        badge.textContent = paused ? (s.pauseType === 'daily' ? '24 jam' : '1 jam') : (running ? 'aktif' : 'idle');
        $('.taskCount').textContent = String(s.taskCount || 0);
        $('.fHour').textContent = (s.followsThisHour || 0) + '/' + (s.maxPerHour || 0);
        $('.fDay').textContent = (s.followsToday || 0) + '/' + (s.maxPerDay || 0);
        $('.phase').textContent = paused
          ? 'jeda ' + (s.pauseType === 'daily' ? '24 jam' : '1 jam')
          : (running ? (s.phase || 'jalan') : 'idle');
        goBtn.disabled = running;
        stopBtn.disabled = !running;

        var logs = Array.isArray(s.logs) ? s.logs.slice(0, 8) : [];
        var key = logs.map(function (l) { return l.time + l.msg; }).join('|');
        if (key !== lastLogKey) {
          lastLogKey = key;
          logBox.innerHTML = '';
          logs.forEach(function (l) {
            var div = document.createElement('div');
            var lvl = l.level === 'success' ? 'ok' : (l.level === 'error' ? 'err' : (l.level === 'warn' ? 'warn' : ''));
            div.className = 'li ' + lvl;
            var t = document.createElement('span');
            t.className = 't';
            t.textContent = l.time || '';
            div.appendChild(t);
            div.appendChild(document.createTextNode(l.msg || ''));
            logBox.appendChild(div);
          });
        }
      },
      pushLog: function (entry) {
        var div = document.createElement('div');
        div.className = 'li';
        div.textContent = (entry.time || '') + ' ' + (entry.msg || '');
        logBox.insertBefore(div, logBox.firstChild);
      },
      setBadge: function (text) {
        if (text && badge) badge.textContent = text;
      }
    };
    return panel;
  }

  // ═══ Boot ════════════════════════════════════════════════════════════════
  var pollTimer = null;
  function startPolling() {
    if (pollTimer) return;
    var tick = function () {
      runtimeApi.sendMessage({ type: 'GET_STATE' }).then(function (r) {
        if (r && r.state && panel) panel.render(r.state);
      });
    };
    pollTimer = setInterval(tick, 1200);
    setTimeout(tick, 800);
  }

  window.__prbotBoot = function () {
    try {
      buildPanel();
      startPolling();
      native(function (b) { b.setStatus('Bot siap'); });
      // Jangan mulai otomatis dari halaman login: mesin hanya akan error.
      var onLoginPage = /^\/(login|signin|masuk|auth)/i.test(location.pathname || '');
      if (onLoginPage) {
        native(function (b) { b.setStatus('Silakan login ke PR.Social dulu'); });
        return;
      }
      // mulai otomatis kalau sebelumnya berjalan (mis. halaman baru dimuat ulang)
      if (localStorage.getItem('prbot.autostart') === '1') {
        setTimeout(function () {
          runtimeApi.sendMessage({ type: 'GET_STATE' }).then(function (r) {
            if (!r || !r.state || !r.state.running) {
              runtimeApi.sendMessage({ type: 'START_BOT' });
            }
          });
        }, 2500);
      }
    } catch (e) {
      native(function (b) { b.toast('Gagal memasang panel: ' + e.message); });
    }
  };

  window.__prbotCmd = function (cmd) {
    if (cmd === 'start') {
      localStorage.setItem('prbot.autostart', '1');
      runtimeApi.sendMessage({ type: 'START_BOT' });
    } else if (cmd === 'stop') {
      localStorage.setItem('prbot.autostart', '0');
      runtimeApi.sendMessage({ type: 'STOP_BOT' });
    }
    if (panel) {
      runtimeApi.sendMessage({ type: 'GET_STATE' }).then(function (r) {
        if (r && r.state) panel.render(r.state);
      });
    }
  };
})();
