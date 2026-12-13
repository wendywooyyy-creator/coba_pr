/**
 * PR.Social IG Follow Bot — Service Worker (sw.js)
 * Otak utama ekstensi: mengelola state mesin, timer, rate limiting,
 * komunikasi antar tab, dan lifecycle bot.
 *
 * ALUR BOT:
 * idle → clicking_start → waiting_link → opening_instagram → waiting_follow
 *      → returning_prsocial → clicking_check → idle (loop)
 *
 * BATAS AMAN: Max 21 follow per jam (default, bisa diatur user), delay 6–10 detik.
 */

// ─── Platform tugas ──────────────────────────────────────────────────────────
// Satu halaman /tasks memuat semua network. Tiap kartu menyebut platformnya.
const PLATFORM_LABEL = { instagram: 'Instagram', tiktok: 'TikTok', youtube: 'YouTube' };
const PLATFORM_KEYS  = ['instagram', 'tiktok', 'youtube'];
const PLATFORM_RANK  = { instagram: 0, tiktok: 1, youtube: 2 };

/** Host situs target per platform. */
function platformHost(p) {
  if (p === 'tiktok') return 'tiktok.com';
  if (p === 'youtube') return 'youtube.com';
  return 'instagram.com';
}

/** URL login per platform, dipakai saat sesi belum tersimpan. */
function platformLoginUrl(p) {
  if (p === 'tiktok') return 'https://www.tiktok.com/login';
  if (p === 'youtube') return 'https://accounts.google.com/signin';
  return 'https://www.instagram.com/accounts/login/';
}

/** True bila platform ini sudah punya sesi/akun login tersimpan. */
function hasSavedLogin(p) {
  const host = platformHost(p);
  try {
    if (window.AppBridge && typeof window.AppBridge.hasLogin === 'function') {
      return !!window.AppBridge.hasLogin(host);
    }
  } catch (e) {}
  // Di ekstensi Chrome / lingkungan tanpa jembatan: anggap sudah login.
  return true;
}

/** Catat kapan terakhir meminta login per platform, agar tidak spam. */
const sessionPromptAt = {};
function shouldPromptLogin(p) {
  const last = sessionPromptAt[p] || 0;
  return (now() - last) > 5 * 60 * 1000;
}

/** Tebak platform dari teks bebas. Hanya satu platform per teks. */
function detectPlatformFromText(raw) {
  const t = String(raw || '').toLowerCase();
  const hits = [];
  if (/instagram|\big\b/.test(t)) hits.push('instagram');
  if (/tiktok/.test(t)) hits.push('tiktok');
  if (/youtube|youtu\.be/.test(t)) hits.push('youtube');
  return hits.length === 1 ? hits[0] : null;
}

/** Tebak platform dari URL target. */
function platformFromUrl(raw) {
  try {
    const u = new URL(String(raw || '').trim());
    const h = u.hostname.toLowerCase();
    if (/(?:^|\.)tiktok\.com$/.test(h)) return 'tiktok';
    if (/(?:^|\.)youtube\.com$/.test(h) || /(?:^|\.)youtu\.be$/.test(h)) return 'youtube';
    if (/(?:^|\.)instagram\.com$/.test(h)) return 'instagram';
    return null;
  } catch {
    return null;
  }
}

// ─── Konstanta ───────────────────────────────────────────────────────────────
// Semua network (Instagram, TikTok, YouTube) tampil di /tasks tanpa filter net.
const PR_TASKS_URL        = 'https://pr.social/tasks';
const PR_MY_TASKS_URL     = 'https://pr.social/my-tasks';
const STORE               = chrome.storage.local;
const get                 = async (k) => (await STORE.get(k))[k];
const put                 = (o) => STORE.set(o);
const now                 = () => Date.now();

// Auto-check update via web rilis resmi Rhythm
const UPDATE_MANIFEST_URL = 'https://rhythm.patihramadika.workers.dev/version.json';
const UPDATE_CHECK_ALARM  = 'check_extension_update';
const UPDATE_CHECK_MIN    = 360; // cek otomatis setiap 6 jam
const UPDATE_MIN_GAP_MS   = 5 * 60 * 1000;

// Delay antar siklus task & jeda natural (ms)
const DELAY_MIN            = 10000;
const DELAY_MAX            = 18000;
const PACE_MAX_MS          = 10 * 60 * 1000;   // batas atas jeda pacing
// Batas maksimum absolut & default
const ABS_MAX_PER_HOUR     = 20;
const DEFAULT_MAX_PER_HOUR = 12;
const ABS_MIN_PER_DAY      = 50;
const ABS_MAX_PER_DAY      = 200;
const DEFAULT_MAX_PER_DAY  = 100;
// Jendela waktu dalam ms
const HOUR_MS              = 3600000;
const DAY_MS               = 86400000;
// Delay darurat saat "Taken" atau kosong task (ms)
const RETRY_TAKEN_MS       = 3000;
// Timeout maksimum tunggu tab load & DOM siap (ms)
const IG_LOAD_TIMEOUT      = 20000;
const DOM_WAIT_TIMEOUT     = 15000;

// Setting aktif dari storage (dimuat saat boot)
let userMaxPerHour   = DEFAULT_MAX_PER_HOUR;
let userMaxPerDay    = DEFAULT_MAX_PER_DAY;
let minRewardEnabled = false;
let minRewardValue   = 0.0019;

/** Normalisasi dan validasi silang: harian wajib 50-200 & tidak boleh < per jam */
function normalizeQuotaSettings(rawHour, rawDay) {
  const currentHour = typeof countFollowsThisHour === 'function' ? countFollowsThisHour() : 0;
  const currentDay  = typeof countFollowsToday === 'function' ? countFollowsToday() : 0;

  // Batas minimal per jam tidak boleh di bawah 1 atau di bawah progress jam berjalan
  const minHour = Math.max(1, currentHour);
  const hour    = Math.min(ABS_MAX_PER_HOUR, Math.max(minHour, Math.round(Number(rawHour) || DEFAULT_MAX_PER_HOUR)));

  // Batas minimal per hari tidak boleh di bawah ABS_MIN_PER_DAY (50), progress hari ini, atau batas per jam
  const minDay  = Math.max(ABS_MIN_PER_DAY, currentDay, hour);
  let day       = Math.min(ABS_MAX_PER_DAY, Math.max(minDay, Math.round(Number(rawDay) || DEFAULT_MAX_PER_DAY)));
  if (day < hour) day = Math.max(minDay, hour);
  return { hour, day };
}

let followEnabled     = true;
let likeEnabled       = true;
let commentEnabled    = true;
let likeMaxPerHour    = 12;
let likeMaxPerDay     = 100;
let commentMaxPerHour = 6;
let commentMaxPerDay  = 50;

function clampSimpleQuota(rawH, rawD, defH, defD) {
  const h = Math.min(20, Math.max(1, Math.round(Number(rawH) || defH)));
  const d = Math.min(200, Math.max(h, Math.round(Number(rawD) || defD)));
  return { h, d };
}

/** Muat setting user dari storage */
async function loadSettings() {
  const saved = await get('settings');
  if (!saved) return;
  const q = normalizeQuotaSettings(
    saved.maxPerHour ?? userMaxPerHour,
    saved.maxPerDay ?? userMaxPerDay
  );
  userMaxPerHour = q.hour;
  userMaxPerDay  = q.day;

  if (typeof saved.followEnabled === 'boolean') followEnabled = saved.followEnabled;
  if (typeof saved.likeEnabled === 'boolean') likeEnabled = saved.likeEnabled;
  if (typeof saved.commentEnabled === 'boolean') commentEnabled = saved.commentEnabled;
  if (!followEnabled && !likeEnabled && !commentEnabled) followEnabled = true;

  const lq = clampSimpleQuota(saved.likeMaxPerHour, saved.likeMaxPerDay, 12, 100);
  likeMaxPerHour = lq.h;
  likeMaxPerDay  = lq.d;
  const cq = clampSimpleQuota(saved.commentMaxPerHour, saved.commentMaxPerDay, 6, 50);
  commentMaxPerHour = cq.h;
  commentMaxPerDay  = cq.d;

  if (typeof saved.minRewardEnabled === 'boolean') {
    minRewardEnabled = saved.minRewardEnabled;
  }
  if (typeof saved.minRewardValue === 'number' && Number.isFinite(saved.minRewardValue) && saved.minRewardValue >= 0) {
    minRewardValue = Number(saved.minRewardValue.toFixed(4));
  }

  // Penarikan otomatis (wallet PR.Social)
  const we = await get('withdrawEnabled');
  if (typeof we === 'boolean') STATE.withdrawEnabled = we;
  const wm = await get('withdrawMin');
  if (typeof wm === 'number' && Number.isFinite(wm) && wm >= 0.01) {
    STATE.withdrawMin = Number(wm.toFixed(4));
  }
}

/** Simpan setting user ke storage */
async function saveSettings(settings) {
  const isLocked = STATE.running || STATE.phase === 'paused';

  let nextHour = userMaxPerHour;
  let nextDay  = userMaxPerDay;

  // Jika bot tidak sedang berjalan / jeda, baru izinkan perbarui batas kuota
  if (!isLocked) {
    const q = normalizeQuotaSettings(
      settings.maxPerHour !== undefined ? settings.maxPerHour : userMaxPerHour,
      settings.maxPerDay  !== undefined ? settings.maxPerDay  : userMaxPerDay
    );
    nextHour = q.hour;
    nextDay  = q.day;

    const nf = settings.followEnabled !== undefined ? !!settings.followEnabled : followEnabled;
    const nl = settings.likeEnabled !== undefined ? !!settings.likeEnabled : likeEnabled;
    const nc = settings.commentEnabled !== undefined ? !!settings.commentEnabled : commentEnabled;
    if (nf || nl || nc) {
      followEnabled = nf;
      likeEnabled = nl;
      commentEnabled = nc;
    }

    const lq = clampSimpleQuota(
      settings.likeMaxPerHour !== undefined ? settings.likeMaxPerHour : likeMaxPerHour,
      settings.likeMaxPerDay !== undefined ? settings.likeMaxPerDay : likeMaxPerDay,
      12, 100
    );
    likeMaxPerHour = lq.h;
    likeMaxPerDay  = lq.d;

    const cq = clampSimpleQuota(
      settings.commentMaxPerHour !== undefined ? settings.commentMaxPerHour : commentMaxPerHour,
      settings.commentMaxPerDay !== undefined ? settings.commentMaxPerDay : commentMaxPerDay,
      6, 50
    );
    commentMaxPerHour = cq.h;
    commentMaxPerDay  = cq.d;
  }

  userMaxPerHour = nextHour;
  userMaxPerDay  = nextDay;

  if (settings.minRewardEnabled !== undefined) {
    minRewardEnabled = !!settings.minRewardEnabled;
  }
  if (settings.minRewardValue !== undefined) {
    const parsed = parseFloat(settings.minRewardValue);
    if (Number.isFinite(parsed) && parsed >= 0) {
      minRewardValue = Number(parsed.toFixed(4));
    }
  }

  if (settings.withdrawEnabled !== undefined) {
    STATE.withdrawEnabled = !!settings.withdrawEnabled;
  }
  if (settings.withdrawMin !== undefined) {
    const parsed = parseFloat(settings.withdrawMin);
    if (Number.isFinite(parsed) && parsed >= 0.01) {
      STATE.withdrawMin = Number(parsed.toFixed(4));
    }
  }
  const next = {
    maxPerHour: userMaxPerHour,
    maxPerDay: userMaxPerDay,
    followEnabled,
    likeEnabled,
    commentEnabled,
    likeMaxPerHour,
    likeMaxPerDay,
    commentMaxPerHour,
    commentMaxPerDay,
    minRewardEnabled,
    minRewardValue,
    withdrawEnabled: STATE.withdrawEnabled,
    withdrawMin: STATE.withdrawMin,
  };
  await put({ settings: next, withdrawEnabled: STATE.withdrawEnabled, withdrawMin: STATE.withdrawMin });

  // Jika user menaikkan batas Follow per jam melebihi pemakaian saat ini saat bot berhenti, buka cooldown hourly_cap
  if (!isLocked && STATE.followCooldownReason === 'hourly_cap' && countFollowsThisHour() < userMaxPerHour) {
    STATE.igFollowLimitUntil = 0;
    STATE.followCooldownReason = null;
    await put({ followCooldownUntil: 0, followCooldownReason: null }).catch(() => {});
  }

  // Jika sedang pause tapi batas baru sudah memungkinkan lanjut, langsung resume
  if (STATE.running && STATE.phase === 'paused' && canFollow()) {
    await resumeFromPause('Kuota dinaikkan oleh pengguna — melanjutkan bot...');
  } else {
    broadcastState();
  }
  return next;
}

// ─── State Mesin ─────────────────────────────────────────────────────────────
/**
 * state: {
 *   running: boolean,
 *   phase: 'idle' | 'clicking_start' | 'waiting_link' | 'opening_instagram'
 *        | 'waiting_follow' | 'returning_prsocial' | 'clicking_check' | 'paused',
 *   prTabId: number | null,
 *   igTabId: number | null,
 *   followTimestamps: number[],  // rekam waktu setiap follow untuk rate-limit
 *   taskCount: number,           // total follow berhasil sesi ini
 *   errorCount: number,
 *   lastError: string,
 *   lastAction: string,
 *   startedAt: number,
 *   cancelledByUser: boolean,
 * }
 */
let STATE = {
  running: false,
  phase: 'idle',
  prTabId: null,
  igTabId: null,
  followTimestamps: [],
  earningHistory: [],    // [{ at: number, micro: number }] (1 micro = $0.0001)
  earnedSessionMicro: 0,
  earnedTotalMicro: 0,
  prTodayUsd: null,
  taskCount: 0,
  errorCount: 0,
  lastError: '',
  lastAction: '',
  logs: [],
  startedAt: 0,
  pauseType: null,     // 'hourly' | 'daily' | null
  pauseUntil: 0,       // epoch ms target lanjut otomatis
  waitUntilTs: 0,      // epoch ms target selesai jeda sementara (pacing/backoff)
  waitReason: '',      // keterangan kenapa jeda sementara terjadi
  igFollowLimitUntil: 0, // cooldown limit khusus follow (65 menit)
  followCooldownReason: null, // 'hourly_cap' | 'ig_warning' | null
  recheck: {
    active: false,
    done: 0,
    total: 0,
    currentUser: '',
    summary: '',
  },
  botTaskHistory: [],  // [{ username, igLink, at, rechecked }]
  cancelledByUser: false,
  // Ringkasan dashboard PR.Social (dibaca dari halaman, bukan angka karangan)
  worker: null,
  // Penarikan otomatis (wallet PR.Social)
  withdrawEnabled: false,
  withdrawMin: 0.1,
  lastWithdrawAt: 0,
  lastWithdrawResult: '', // { balanceUsd, todayUsd, todayTasks, onReviewUsd, onReviewTasks, paidUsd, paidCount, restricted, restrictedText, scannedAt }
};

// ─── Helpers ─────────────────────────────────────────────────────────────────
const randDelay = (min = DELAY_MIN, max = DELAY_MAX) =>
  Math.floor(min + Math.random() * (max - min));

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function sleepAlive(ms, id, reason = '') {
  const end = Date.now() + ms;
  if (reason && ms >= 3000) {
    STATE.waitUntilTs = end;
    STATE.waitReason = reason;
    broadcastState();
  }
  try {
    while (Date.now() < end && alive(id)) await sleep(Math.min(1000, end - Date.now()));
  } finally {
    if (STATE.waitUntilTs === end) {
      STATE.waitUntilTs = 0;
      STATE.waitReason = '';
      broadcastState();
    }
  }
}

const MONITOR_PUSH_URL = 'http://127.0.0.1:8787/api/push';
let pushTimer = null;
let monitorPushEnabled = false;
let monitorToken = '';

function pushToLocalMonitor(snapshot) {
  if (!monitorPushEnabled) return;
  if (pushTimer) clearTimeout(pushTimer);
  pushTimer = setTimeout(() => {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 500);
    const headers = { 'Content-Type': 'application/json' };
    if (monitorToken) headers['X-Monitor-Token'] = monitorToken;
    fetch(MONITOR_PUSH_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify(snapshot),
      signal: ac.signal,
    }).catch(() => {}).finally(() => clearTimeout(t));
  }, 150);
}

function classifyLogLevel(msg) {
  const m = msg.toLowerCase();
  if (m.includes('limit instagram') || m.includes('gagal') || m.includes('error')) return 'error';
  if (m.includes('follow berhasil') || m.includes('terkonfirmasi') || m.includes('selesai. melanjutkan')) return 'success';
  if (m.includes('pause') || m.includes('jeda') || m.includes('taken') || m.includes('membatalkan')) return 'warn';
  return 'info';
}

const MAX_DEV_LOG_DAYS = 14;
const MAX_DEV_LOGS_PER_DAY = 500;
let devLogsByDate = {}; // { "YYYY-MM-DD": [{ time, level, msg }] }
let saveLogsTimer = null;

function getLocalDateKey(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function pruneDevLogs(map) {
  const keys = Object.keys(map || {}).sort();
  if (keys.length > MAX_DEV_LOG_DAYS) {
    for (const oldKey of keys.slice(0, keys.length - MAX_DEV_LOG_DAYS)) {
      delete map[oldKey];
    }
  }
  return map;
}

function scheduleSaveLogs() {
  if (saveLogsTimer) clearTimeout(saveLogsTimer);
  saveLogsTimer = setTimeout(() => {
    saveLogsTimer = null;
    pruneDevLogs(devLogsByDate);
    put({ logs: STATE.logs, devLogsByDate }).catch(() => {});
  }, 800);
}

function log(msg, level = 'info') {
  const d = new Date();
  const ts = d.toTimeString().slice(0, 8);
  const dateKey = getLocalDateKey(d);
  const entry = {
    time: ts,
    level,
    msg,
  };
  console.log(`[IGBot][${dateKey} ${ts}] ${msg}`);

  // Semua log (termasuk error teknis) selalu masuk ke Log Developer per tanggal
  if (!Array.isArray(devLogsByDate[dateKey])) devLogsByDate[dateKey] = [];
  devLogsByDate[dateKey].unshift(entry);
  if (devLogsByDate[dateKey].length > MAX_DEV_LOGS_PER_DAY) {
    devLogsByDate[dateKey].length = MAX_DEV_LOGS_PER_DAY;
  }

  // Error teknis cukup di Log Developer, jangan mengotori Log Aktivitas tugas
  if (level !== 'error') {
    STATE.lastAction = msg;
    STATE.logs.unshift(entry);
    if (STATE.logs.length > 80) STATE.logs.length = 80;
  }

  scheduleSaveLogs();
  broadcastState();
}

let saveEngineTimer = null;

function extractEngineState() {
  return {
    running: STATE.running,
    phase: STATE.phase,
    taskCount: STATE.taskCount,
    errorCount: STATE.errorCount,
    startedAt: STATE.startedAt,
    pauseType: STATE.pauseType,
    pauseUntil: STATE.pauseUntil,
    igFollowLimitUntil: STATE.igFollowLimitUntil,
    earnedSessionMicro: STATE.earnedSessionMicro,
    prTabId: STATE.prTabId,
    igTabId: STATE.igTabId,
    recheck: STATE.recheck,
    lastError: STATE.lastError,
    lastIgActionAt,
    lastIgActionType,
    nextReadyByType,
  };
}

function scheduleSaveEngineState() {
  if (saveEngineTimer) clearTimeout(saveEngineTimer);
  saveEngineTimer = setTimeout(() => {
    saveEngineTimer = null;
    put({ engineState: extractEngineState(), botState: sanitizedState() }).catch(() => {});
  }, 500);
}

function broadcastState() {
  const snap = sanitizedState();
  scheduleSaveEngineState();
  chrome.runtime.sendMessage({ type: 'STATE_UPDATE', state: snap }).catch(() => {});
  pushToLocalMonitor(snap);
}

function getStartOfTodayMs() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function getEarnedTodayMicro() {
  const startOfDay = getStartOfTodayMs();
  return (STATE.earningHistory || [])
    .filter(item => item.at >= startOfDay)
    .reduce((sum, item) => sum + (item.micro || 0), 0);
}

function recordEarning(micro) {
  if (!micro || micro <= 0) return;
  STATE.earnedSessionMicro = (STATE.earnedSessionMicro || 0) + micro;
  STATE.earnedTotalMicro   = (STATE.earnedTotalMicro || 0) + micro;
  if (!Array.isArray(STATE.earningHistory)) STATE.earningHistory = [];
  STATE.earningHistory.push({ at: now(), micro });

  // Simpan maksimal riwayat 7 hari agar storage ringan dan cepat
  const cutoff = now() - 7 * DAY_MS;
  STATE.earningHistory = STATE.earningHistory.filter(e => e.at >= cutoff);

  put({
    earningHistory: STATE.earningHistory,
    earnedTotalMicro: STATE.earnedTotalMicro,
  }).catch(() => {});
}

// ─── Pengecekan Update Ekstensi (GitHub Pages version.json) ──────────────────
let updateState = {
  manifestUrl: UPDATE_MANIFEST_URL,
  currentVersion: chrome.runtime.getManifest().version || '1.0.0',
  latestVersion: null,
  hasUpdate: false,
  changelog: [],
  downloadUrl: '',
  pageUrl: '',
  releasedAt: '',
  lastCheckedAt: 0,
  lastError: '',
  dismissedVersion: '',
  lastNotifiedVersion: '',
};
let updateCheckInFlight = null;

function compareVersions(a, b) {
  const pa = String(a || '').replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b || '').replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}

function sanitizeHttpUrl(raw, base = UPDATE_MANIFEST_URL) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || /^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^https?:/i.test(trimmed)) return '';
  try {
    const resolved = new URL(trimmed, /^https?:/i.test(base) ? base : undefined);
    return resolved.protocol === 'https:' || resolved.protocol === 'http:' ? resolved.toString() : '';
  } catch {
    return '';
  }
}

function extractChangelogItems(data) {
  const localized = data?.notes?.id || data?.notes?.en || null;
  const rawList = localized?.changes ?? data?.changelog ?? data?.changes ?? data?.notes;
  if (Array.isArray(rawList)) {
    const items = rawList
      .map(item => (typeof item === 'string' ? item : (item?.text || item?.title || '')))
      .map(s => String(s).trim())
      .filter(Boolean)
      .slice(0, 6);
    if (items.length > 0) return items;
  } else if (typeof rawList === 'string') {
    const items = rawList
      .split(/\r?\n/)
      .map(s => s.replace(/^[-*•]\s*/, '').trim())
      .filter(Boolean)
      .slice(0, 6);
    if (items.length > 0) return items;
  }
  const summary = typeof localized?.summary === 'string' ? localized.summary.trim() : '';
  return summary ? [summary] : [];
}

function normalizeUpdateState(raw) {
  const cur = chrome.runtime.getManifest().version || '1.0.0';
  const sameOrigin = raw?.manifestUrl === UPDATE_MANIFEST_URL;
  const latest = sameOrigin && raw?.latestVersion ? String(raw.latestVersion).trim() : null;
  const hasUpdate = Boolean(latest && compareVersions(latest, cur) > 0);
  return {
    manifestUrl: UPDATE_MANIFEST_URL,
    currentVersion: cur,
    latestVersion: latest,
    hasUpdate,
    changelog: sameOrigin && Array.isArray(raw?.changelog) ? raw.changelog.map(String).slice(0, 6) : [],
    downloadUrl: sameOrigin ? sanitizeHttpUrl(raw?.downloadUrl) : '',
    pageUrl: sameOrigin ? sanitizeHttpUrl(raw?.pageUrl) : '',
    releasedAt: sameOrigin && typeof raw?.releasedAt === 'string' ? raw.releasedAt.trim() : '',
    lastCheckedAt: sameOrigin ? (Number(raw?.lastCheckedAt) || 0) : 0,
    lastError: sameOrigin && typeof raw?.lastError === 'string' ? raw.lastError : '',
    dismissedVersion: hasUpdate && raw?.dismissedVersion === latest ? latest : '',
    lastNotifiedVersion: sameOrigin && typeof raw?.lastNotifiedVersion === 'string' ? raw.lastNotifiedVersion : '',
  };
}

async function syncExtensionBadge() {
  try {
    if (!STATE.running && STATE.lastError && /limit|try again later/i.test(STATE.lastError)) {
      await chrome.action.setBadgeText({ text: 'LIMIT' });
      await chrome.action.setBadgeBackgroundColor({ color: '#ef4444' });
      return;
    }
    if (STATE.running && STATE.phase === 'paused') {
      await chrome.action.setBadgeText({ text: STATE.pauseType === 'daily' ? '24H' : '1H' });
      await chrome.action.setBadgeBackgroundColor({ color: '#f59e0b' });
      return;
    }
    if (updateState.hasUpdate) {
      await chrome.action.setBadgeText({ text: 'NEW' });
      await chrome.action.setBadgeBackgroundColor({ color: '#0F766E' });
      return;
    }
    await chrome.action.setBadgeText({ text: '' });
  } catch {}
}

async function checkForUpdates(force = false) {
  const cur = chrome.runtime.getManifest().version || '1.0.0';
  updateState.currentVersion = cur;

  if (!force && updateState.lastCheckedAt && (now() - updateState.lastCheckedAt) < UPDATE_MIN_GAP_MS) {
    return updateState;
  }
  if (updateCheckInFlight) return updateCheckInFlight;

  updateCheckInFlight = (async () => {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 10000);
    try {
      const res = await fetch(UPDATE_MANIFEST_URL, { cache: 'no-store', signal: ac.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();

      const latest = String(data?.version || '').trim();
      if (!latest) throw new Error('Format version.json tidak memiliki field version');

      const changelog = extractChangelogItems(data);
      const isReady = data?.ready !== false;
      const hasUpdate = isReady && compareVersions(latest, cur) > 0;
      const downloadUrl = sanitizeHttpUrl(data.downloadUrl || data.download_url || data.zipUrl || data.downloadPageUrl || data.url || '');
      const pageUrl = sanitizeHttpUrl(data.changelogUrl || data.downloadPageUrl || data.pageUrl || data.changelog_url || data.releaseUrl || '');
      const releasedAt = String(data.updatedAt || data.releasedAt || data.released_at || data.date || '').trim();

      updateState = {
        manifestUrl: UPDATE_MANIFEST_URL,
        currentVersion: cur,
        latestVersion: latest,
        hasUpdate,
        changelog,
        downloadUrl,
        pageUrl,
        releasedAt,
        lastCheckedAt: now(),
        lastError: '',
        dismissedVersion: !force && hasUpdate && updateState.dismissedVersion === latest ? latest : '',
        lastNotifiedVersion: updateState.lastNotifiedVersion || '',
      };

      if (hasUpdate && updateState.lastNotifiedVersion !== latest) {
        updateState.lastNotifiedVersion = latest;
        const summary = changelog.length > 0 ? changelog[0] : 'Versi baru tersedia di halaman unduh.';
        try {
          chrome.notifications.create(`pr_ig_update_${latest}`, {
            type: 'basic',
            iconUrl: chrome.runtime.getURL('icons/icon128.png'),
            title: `Rhythm v${latest} tersedia!`,
            message: `${summary}\nKlik notifikasi ini untuk membuka halaman unduh.`,
            priority: 1,
          });
        } catch {}
        log(`Update ekstensi tersedia: v${latest} (terpasang v${cur}).`);
      } else if (force && !hasUpdate) {
        log(`Ekstensi sudah versi terbaru (v${cur}).`);
      }

      await put({ updateState }).catch(() => {});
      await syncExtensionBadge();
      broadcastState();
      return updateState;
    } catch (e) {
      updateState.lastCheckedAt = now();
      updateState.lastError = e?.name === 'AbortError' ? 'Timeout cek update' : (e?.message || 'Gagal cek update');
      await put({ updateState }).catch(() => {});
      if (force) broadcastState();
      return updateState;
    } finally {
      clearTimeout(timer);
      updateCheckInFlight = null;
    }
  })();

  return updateCheckInFlight;
}

if (chrome.notifications?.onClicked) {
  chrome.notifications.onClicked.addListener((notificationId) => {
    if (!notificationId || !notificationId.startsWith('pr_ig_update_')) return;
    const target = sanitizeHttpUrl(updateState.pageUrl) || sanitizeHttpUrl(updateState.downloadUrl);
    if (target) {
      chrome.tabs.create({ url: target }).catch(() => {});
    }
    chrome.notifications.clear(notificationId).catch(() => {});
  });
}

function syncExpiredFollowCooldown() {
  if ((STATE.igFollowLimitUntil || 0) > 0 && now() >= STATE.igFollowLimitUntil) {
    STATE.igFollowLimitUntil = 0;
    STATE.followCooldownReason = null;
    put({ followCooldownUntil: 0, followCooldownReason: null }).catch(() => {});
    log('Cooldown Follow selesai. Task Follow aktif kembali.');
  }
}

function isHourlyFollowCapActive() {
  return (
    ((STATE.igFollowLimitUntil || 0) > now() && STATE.followCooldownReason === 'hourly_cap') ||
    (STATE.running && STATE.phase === 'paused' && STATE.pauseType === 'hourly')
  );
}

function getDisplayFollowHour() {
  const raw = countFollowsThisHour();
  return isHourlyFollowCapActive() ? Math.max(raw, userMaxPerHour) : raw;
}

function sanitizedState() {
  syncExpiredFollowCooldown();
  const displayFollowHour = getDisplayFollowHour();
  return {
    running:          STATE.running,
    phase:            STATE.phase,
    taskCount:        STATE.taskCount,
    errorCount:       STATE.errorCount,
    earnedSession:    Number(((STATE.earnedSessionMicro || 0) / 10000).toFixed(4)),
    earnedToday:      Number((getEarnedTodayMicro() / 10000).toFixed(4)),
    earnedTotal:      Number(((STATE.earnedTotalMicro || 0) / 10000).toFixed(4)),
    prTodayUsd:       STATE.prTodayUsd,
    lastError:        STATE.lastError,
    lastAction:       STATE.lastAction,
    logs:             STATE.logs.slice(0, 80),
    startedAt:        STATE.startedAt,
    pauseType:        STATE.pauseType,
    pauseUntil:       STATE.pauseUntil,
    waitUntilTs:      STATE.waitUntilTs || 0,
    waitReason:       STATE.waitReason || '',
    igFollowLimitUntil: STATE.igFollowLimitUntil || 0,
    followCooldownUntil: STATE.igFollowLimitUntil || 0,
    followCooldownReason: STATE.followCooldownReason || null,
    isFollowLimited:  (STATE.igFollowLimitUntil || 0) > now(),
    recheck:          STATE.recheck || { active: false, done: 0, total: 0, currentUser: '', summary: '' },
    worker:           STATE.worker || null,
    withdrawEnabled:  STATE.withdrawEnabled,
    withdrawMin:      STATE.withdrawMin,
    lastWithdrawAt:   STATE.lastWithdrawAt,
    lastWithdrawResult: STATE.lastWithdrawResult,
    followsThisHour:  displayFollowHour,
    followsToday:     countFollowsToday(),
    maxPerHour:       userMaxPerHour,
    maxPerDay:        userMaxPerDay,
    followEnabled,
    likeEnabled,
    commentEnabled,
    likeMaxPerHour,
    likeMaxPerDay,
    commentMaxPerHour,
    commentMaxPerDay,
    quota: {
      follow: {
        enabled: followEnabled,
        hour: displayFollowHour,
        hourMax: userMaxPerHour,
        day: countFollowsToday(),
        dayMax: userMaxPerDay,
        nextReadyAt: Math.max(nextReadyByType.follow || 0, STATE.igFollowLimitUntil || 0),
      },
      like: {
        enabled: likeEnabled,
        hour: countTypeActions('like', HOUR_MS),
        hourMax: likeMaxPerHour,
        day: countTypeActions('like', DAY_MS),
        dayMax: likeMaxPerDay,
        nextReadyAt: nextReadyByType.like || 0,
      },
      comment: {
        enabled: commentEnabled,
        hour: countTypeActions('comment', HOUR_MS),
        hourMax: commentMaxPerHour,
        day: countTypeActions('comment', DAY_MS),
        dayMax: commentMaxPerDay,
        nextReadyAt: nextReadyByType.comment || 0,
      },
    },
    absMax:           ABS_MAX_PER_HOUR,
    absMinDay:        ABS_MIN_PER_DAY,
    absMaxDay:        ABS_MAX_PER_DAY,
    minRewardEnabled: minRewardEnabled,
    minRewardValue:   minRewardValue,
    update:           {
      currentVersion:   updateState.currentVersion,
      latestVersion:    updateState.latestVersion,
      hasUpdate:        updateState.hasUpdate,
      changelog:        updateState.changelog,
      downloadUrl:      updateState.downloadUrl,
      pageUrl:          updateState.pageUrl,
      releasedAt:       updateState.releasedAt,
      lastCheckedAt:    updateState.lastCheckedAt,
      lastError:        updateState.lastError,
      dismissedVersion: updateState.dismissedVersion,
    },
  };
}

// ─── Rate Limiting & Cooldown Presisi (1 Jam & 24 Jam) ────────────────────────
function pruneFollowTimestamps() {
  const dayCutoff = now() - DAY_MS;
  STATE.followTimestamps = (STATE.followTimestamps || []).filter(t => t > dayCutoff);
}

function countFollowsThisHour() {
  pruneFollowTimestamps();
  const hourCutoff = now() - HOUR_MS;
  return STATE.followTimestamps.filter(t => t > hourCutoff).length;
}

function countFollowsToday() {
  pruneFollowTimestamps();
  return STATE.followTimestamps.length;
}

let igActionTimestamps = []; // [{ t, type }]

function pruneIgActionTimestamps() {
  const cutoff = now() - DAY_MS;
  igActionTimestamps = igActionTimestamps.filter(item => item && item.t >= cutoff);
}

function countIgActionsThisHour() {
  const cutoff = now() - HOUR_MS;
  return igActionTimestamps.filter(item => item.t >= cutoff).length;
}

function countIgActionsToday() {
  pruneIgActionTimestamps();
  return igActionTimestamps.length;
}

function countTypeActions(type, windowMs) {
  const cutoff = now() - windowMs;
  return igActionTimestamps.filter(item => item && item.type === type && item.t >= cutoff).length;
}

function recordIgAction(type) {
  igActionTimestamps.push({ t: now(), type });
  pruneIgActionTimestamps();
  put({ igActionHistory: igActionTimestamps }).catch(() => {});
}

function setFollowCooldown(reason) {
  const until = now() + 65 * 60 * 1000;
  STATE.igFollowLimitUntil = until;
  STATE.followCooldownReason = reason;
  put({ followCooldownUntil: until, followCooldownReason: reason }).catch(() => {});
  chrome.alarms.create('resume-follow', { when: until });
  log(`Cooldown Follow dimulai (${reason}): 65 menit.`);
  broadcastState();
}

function getAllowedTypes() {
  syncExpiredFollowCooldown();
  const fHour = countFollowsThisHour();
  const fDay  = countFollowsToday();
  const lHour = countTypeActions('like', HOUR_MS);
  const lDay  = countTypeActions('like', DAY_MS);
  const cHour = countTypeActions('comment', HOUR_MS);
  const cDay  = countTypeActions('comment', DAY_MS);
  const wHour = countTypeActions('watch', HOUR_MS);
  const wDay  = countTypeActions('watch', DAY_MS);

  return {
    follow:  followEnabled && fHour < userMaxPerHour && fDay < userMaxPerDay && now() >= (STATE.igFollowLimitUntil || 0),
    like:    likeEnabled && lHour < likeMaxPerHour && lDay < likeMaxPerDay,
    comment: commentEnabled && cHour < commentMaxPerHour && cDay < commentMaxPerDay,
    // Watch memakai batas yang sama dengan like (aksi ringan, tanpa klik).
    watch:   wHour < likeMaxPerHour && wDay < likeMaxPerDay,
  };
}

function getQuotaLimitType() {
  const allowed = getAllowedTypes();
  if (allowed.follow || allowed.like || allowed.comment) return null;

  const activeDailyBlocked = [];
  if (followEnabled)  activeDailyBlocked.push(countFollowsToday() >= userMaxPerDay);
  if (likeEnabled)    activeDailyBlocked.push(countTypeActions('like', DAY_MS) >= likeMaxPerDay);
  if (commentEnabled) activeDailyBlocked.push(countTypeActions('comment', DAY_MS) >= commentMaxPerDay);

  return activeDailyBlocked.length > 0 && activeDailyBlocked.every(Boolean) ? 'daily' : 'hourly';
}

function canFollow() {
  return getQuotaLimitType() === null;
}

function recordFollow() {
  STATE.followTimestamps.push(now());
  pruneFollowTimestamps();
  put({ followHistory: STATE.followTimestamps }).catch(() => {});
}

function extractIgUsername(url) {
  if (!url) return '';
  try {
    const clean = url.startsWith('http') ? url : 'https://' + url;
    const u = new URL(clean);
    const parts = u.pathname.split('/').filter(Boolean);
    if (!parts.length) return '';
    const first = parts[0].toLowerCase().replace(/^@/, '');
    if (['p', 'reel', 'reels', 'stories', 'explore', 'accounts', 'direct'].includes(first)) return '';
    return first;
  } catch {
    return '';
  }
}

function recordBotTask(igLink) {
  const username = extractIgUsername(igLink);
  if (!username) return;
  if (!Array.isArray(STATE.botTaskHistory)) STATE.botTaskHistory = [];
  const cutoff = now() - DAY_MS;
  STATE.botTaskHistory = STATE.botTaskHistory
    .filter(t => t && t.at >= cutoff && t.username !== username);
  STATE.botTaskHistory.unshift({ username, igLink, at: now(), rechecked: false });
  if (STATE.botTaskHistory.length > 200) STATE.botTaskHistory.length = 200;
  put({ botTaskHistory: STATE.botTaskHistory }).catch(() => {});
}

/** Masuk ke mode jeda persisten berbasis wall-clock timestamp + Chrome Alarm */
async function enterCooldownPause(type) {
  const durationMs = type === 'daily' ? DAY_MS + 1500 : HOUR_MS + 5 * 60 * 1000 + 1500;
  const targetMs   = now() + durationMs;

  STATE.phase      = 'paused';
  STATE.pauseType  = type;
  STATE.pauseUntil = targetMs;
  runId++;

  // Tutup tab IG kalau masih terbuka saat istirahat
  if (STATE.igTabId) {
    try { await chrome.tabs.remove(STATE.igTabId); } catch {}
    STATE.igTabId = null;
  }

  const label = type === 'daily'
    ? 'Semua tipe task aktif mencapai batas harian. Pause hitung mundur 24 jam.'
    : 'Semua tipe task aktif mencapai batas per jam. Pause hitung mundur 1 jam.';
  log(label);

  try {
    await chrome.action.setBadgeText({ text: type === 'daily' ? '24H' : '1H' });
    await chrome.action.setBadgeBackgroundColor({ color: '#f59e0b' });
  } catch {}

  await chrome.alarms.clear('resume_pause');
  chrome.alarms.create('resume_pause', { when: targetMs });

  await put({ botState: sanitizedState() });
  broadcastState();

  // Saat jeda 1 jam, periksa ulang task bot di PR.Social My Tasks
  if (type === 'hourly') {
    runHourlyRecheck().catch(e => log(`Recheck error: ${e.message}`));
  }
}

/** Bangun dari mode pause tepat waktu & lanjutkan loop */
async function resumeFromPause(customMsg = '') {
  if (!STATE.running) return;
  await chrome.alarms.clear('resume_pause');
  STATE.pauseType  = null;
  STATE.pauseUntil = 0;
  STATE.waitUntilTs = 0;
  STATE.waitReason = '';
  STATE.recheck    = { active: false, done: 0, total: 0, currentUser: '', summary: '' };
  STATE.phase      = 'idle';
  pruneFollowTimestamps();
  syncExtensionBadge();

  log(customMsg || 'Hitung mundur jeda selesai. Melanjutkan bot otomatis...');
  await put({ botState: sanitizedState() });
  broadcastState();
  loopSafe(++runId);
}

// ─── Tab & Network Resilience ─────────────────────────────────────────────────
async function waitForOnline(id = runId) {
  const isOffline = () => typeof navigator !== 'undefined' && navigator.onLine === false;
  if (!isOffline()) return true;

  const MAX_ATTEMPTS = 5;
  const ATTEMPT_MS = 30000;
  STATE.phase = 'reconnecting';
  log('Koneksi internet terputus. Memulai percobaan sambung ulang (1/5)...', 'warn');

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (!alive(id)) return false;
    const reason = `Koneksi terputus — mencoba ulang (${attempt}/${MAX_ATTEMPTS})`;
    STATE.waitUntilTs = Date.now() + ATTEMPT_MS;
    STATE.waitReason = reason;
    log(`Sinyal hilang: percobaan ${attempt}/${MAX_ATTEMPTS} (menunggu 30 detik)...`, 'warn');
    broadcastState();

    const deadline = Date.now() + ATTEMPT_MS;
    while (Date.now() < deadline && alive(id)) {
      if (!isOffline()) {
        STATE.waitUntilTs = 0;
        STATE.waitReason = '';
        STATE.phase = 'idle';
        log('Koneksi internet kembali! Mengunjungi halaman PR.Social...', 'success');
        try {
          const prId = await ensurePrTab();
          await chrome.tabs.update(prId, { url: PR_TASKS_URL });
          await waitForTabLoad(prId, 15000);
        } catch {}
        broadcastState();
        return true;
      }
      await sleep(1000);
    }
  }

  STATE.waitUntilTs = 0;
  STATE.waitReason = '';
  if (alive(id)) {
    STATE.lastError = 'Koneksi internet terputus setelah 5 percobaan (5/5). Bot dihentikan.';
    log(STATE.lastError, 'error');
    await stopBot('network_lost');
  }
  return false;
}

async function waitUntil(fn, timeoutMs = DOM_WAIT_TIMEOUT, intervalMs = 400, id = runId) {
  const deadline = now() + timeoutMs;
  while (alive(id)) {
    const res = await fn();
    if (res) return res;
    if (now() >= deadline) return null;
    await sleep(intervalMs);
  }
  return null;
}

async function isTabErrorPage(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    const u = tab?.url || '';
    return u.startsWith('chrome-error://') || u.startsWith('edge-error://');
  } catch {
    return false;
  }
}

/** Ambil screenshot tab Instagram menggunakan captureVisibleTab */
async function captureInstagramTab(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tab) return null;
    await chrome.windows.update(tab.windowId, { focused: true });
    await chrome.tabs.update(tabId, { active: true });
    await sleep(700);
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, {
      format: 'jpeg',
      quality: 85,
    });
    return dataUrl;
  } catch (e) {
    log(`Gagal mengambil screenshot IG: ${e.message}`);
    return null;
  }
}

async function ensurePrTab() {
  if (STATE.prTabId) {
    try {
      const tab = await chrome.tabs.get(STATE.prTabId);
      if (tab && tab.url && tab.url.startsWith('https://pr.social')) {
        return STATE.prTabId;
      }
    } catch {}
  }
  // Buka tab baru PR.Social
  const tab = await chrome.tabs.create({ url: PR_TASKS_URL, active: false });
  STATE.prTabId = tab.id;
  await waitForTabLoad(STATE.prTabId, 18000);
  await sleep(1200);
  return STATE.prTabId;
}

function waitForTabLoad(tabId, timeout = 20000) {
  return new Promise(async (resolve) => {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab?.status === 'complete') return resolve('complete');
    } catch {}

    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      resolve('timeout');
    }, timeout);
    function listener(id, info) {
      if (id === tabId && info.status === 'complete') {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve('complete');
      }
    }
    chrome.tabs.onUpdated.addListener(listener);
  });
}

// ─── Eksekusi Script di Tab ───────────────────────────────────────────────────
async function runInTab(tabId, func, args = []) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func,
      args,
    });
    return results?.[0]?.result ?? null;
  } catch (e) {
    log(`runInTab error: ${e.message}`);
    return null;
  }
}

// ─── Mesin Utama Bot ──────────────────────────────────────────────────────────
let loopRunning = false;
let runId = 0;
let lastIgActionAt = 0;
let lastIgActionType = null;
let nextReadyByType = { follow: 0, like: 0, comment: 0, watch: 0 };
const alive = (id) => STATE.running && id === runId;
let inProgressRetryUrl = '';
let inProgressRetryCount = 0;
let consecutiveErrors = 0;
let idleBackoffStep = 0;
let filterWarnedThisSession = false;
let quotaBypassCount = 0;
let altTypeCycle = 0;
let lastCooldownNoticeAt = 0;
let forceRotateFilter = false;
let lastPickedCardSig = '';
let lastProcessedPlatform = '';
const TRAP_SKIP_TTL_MS = 10 * 60 * 1000;
const trapCardSkips    = new Map(); // cardSig -> { count, until }
const skippedIgLinks   = new Map(); // normIgKey -> until
const trapActionFailures = new Map(); // key -> { count, until }
const BACKOFF_STEPS_MS = [5000, 15000, 45000, 120000, 300000];

function normalizeIgLinkKey(raw) {
  if (!raw || typeof raw !== 'string') return '';
  try {
    const clean = /^https?:\/\//i.test(raw.trim()) ? raw.trim() : 'https://' + raw.trim();
    const u = new URL(clean);
    const host = u.hostname.toLowerCase();
    // Kunci untuk TikTok & YouTube: cukup host + path, tanpa query pelacak.
    if (/(?:^|\.)tiktok\.com$/.test(host)) {
      const segs = u.pathname.split('/').filter(Boolean);
      return segs.length === 0 ? '' : 'tiktok:' + segs.join('/');
    }
    if (/(?:^|\.)youtube\.com$/.test(host) || /(?:^|\.)youtu\.be$/.test(host)) {
      if (/(?:^|\.)youtu\.be$/.test(host)) {
        const segs = u.pathname.split('/').filter(Boolean);
        return segs.length === 0 ? '' : 'youtube:video/' + segs[0];
      }
      if (u.pathname === '/watch') return 'youtube:video/' + (u.searchParams.get('v') || '');
      const segs = u.pathname.split('/').filter(Boolean);
      return segs.length === 0 ? '' : 'youtube:' + segs.join('/');
    }
    if (!/(?:^|\.)instagram\.com$/i.test(host)) return '';
    const segs = u.pathname.split('/').filter(Boolean);
    if (segs.length === 0) return '';
    const first = segs[0].toLowerCase();
    const reserved = ['accounts', 'explore', 'direct', 'legal', 'about', 'privacy', 'terms', 'developer', 'directory', 'lite', 'nametag', 'session', 'emails', 'qr'];
    if (reserved.includes(first)) return '';
    if (['p', 'reel', 'reels', 'tv'].includes(first)) {
      if (segs.length < 2 || segs[1].length < 2) return '';
      return `${first}/${segs[1]}`;
    }
    return `user/${first}`;
  } catch {
    return '';
  }
}

function pruneTrapSkips() {
  const t = now();
  for (const [k, v] of trapCardSkips.entries()) {
    if (!v || v.until <= t || v.count <= 0) trapCardSkips.delete(k);
  }
  for (const [k, until] of skippedIgLinks.entries()) {
    if (!until || until <= t) skippedIgLinks.delete(k);
  }
  for (const [k, v] of trapActionFailures.entries()) {
    if (!v || v.until <= t) trapActionFailures.delete(k);
  }
}

function getActiveCardSkipCounts() {
  pruneTrapSkips();
  const out = {};
  for (const [k, v] of trapCardSkips.entries()) {
    if (v && v.count > 0) out[k] = v.count;
  }
  return out;
}

function recordTrapCardSkip(cardSig, reason = '') {
  if (!cardSig) return;
  pruneTrapSkips();
  const prev = trapCardSkips.get(cardSig);
  const nextCount = Math.min(8, (prev?.count || 0) + 1);
  trapCardSkips.set(cardSig, { count: nextCount, until: now() + TRAP_SKIP_TTL_MS });
  log(`Skip sementara task jebakan/kosong${reason ? ` (${reason})` : ''} [lewati #${nextCount}].`);
}

function markBrokenIgLink(rawUrl) {
  const key = normalizeIgLinkKey(rawUrl);
  if (!key) return '';
  pruneTrapSkips();
  skippedIgLinks.set(key, now() + TRAP_SKIP_TTL_MS);
  return key;
}

function isIgLinkSkipped(rawUrl) {
  const key = normalizeIgLinkKey(rawUrl);
  if (!key) return false;
  pruneTrapSkips();
  return skippedIgLinks.has(key);
}

function recordActionFailureForCard(cardSig, igLink, immediate = false) {
  pruneTrapSkips();
  const igKey = normalizeIgLinkKey(igLink);
  if (immediate && igKey) {
    skippedIgLinks.set(igKey, now() + TRAP_SKIP_TTL_MS);
  }
  if (!cardSig) return;
  if (immediate) {
    recordTrapCardSkip(cardSig, 'target IG tidak ditemukan/rusak');
    return;
  }
  const prev = trapActionFailures.get(cardSig);
  const count = (prev?.count || 0) + 1;
  trapActionFailures.set(cardSig, { count, until: now() + TRAP_SKIP_TTL_MS });
  if (count >= 2) {
    trapActionFailures.delete(cardSig);
    if (igKey) skippedIgLinks.set(igKey, now() + TRAP_SKIP_TTL_MS);
    recordTrapCardSkip(cardSig, 'gagal aksi IG berulang');
  }
}

function nextBackoffMs() {
  const base = BACKOFF_STEPS_MS[Math.min(idleBackoffStep, BACKOFF_STEPS_MS.length - 1)];
  if (idleBackoffStep < BACKOFF_STEPS_MS.length - 1) idleBackoffStep++;
  const jitter = base * (0.1 + Math.random() * 0.1);
  return Math.round(base + jitter);
}

function resetBackoff() {
  idleBackoffStep = 0;
}

async function startBot() {
  if (STATE.running) return;
  const myId = ++runId;
  STATE.running            = true;
  STATE.phase              = 'idle';
  STATE.taskCount          = 0;
  STATE.earnedSessionMicro = 0;
  STATE.errorCount         = 0;
  STATE.lastError          = '';
  STATE.pauseType     = null;
  STATE.pauseUntil    = 0;
  STATE.recheck       = { active: false, done: 0, total: 0, currentUser: '', summary: '' };
  STATE.startedAt     = now();
  STATE.cancelledByUser = false;
  consecutiveErrors = 0;
  resetBackoff();
  filterWarnedThisSession = false;
  quotaBypassCount = 0;
  lastCooldownNoticeAt = 0;
  forceRotateFilter = false;
  lastPickedCardSig = '';
  nextReadyByType = { follow: 0, like: 0, comment: 0, watch: 0 };
  await chrome.alarms.clear('resume_pause');
  syncExtensionBadge();
  log('Bot dimulai. Membuka tab PR.Social...');
  broadcastState();
  await put({ botState: sanitizedState() });
  loopSafe(myId);
}

async function stopBot(reason = 'manual') {
  runId++;
  STATE.running = false;
  STATE.phase   = 'idle';
  STATE.pauseType  = null;
  STATE.pauseUntil = 0;
  STATE.waitUntilTs = 0;
  STATE.waitReason = '';
  STATE.recheck    = { active: false, done: 0, total: 0, currentUser: '', summary: '' };
  STATE.cancelledByUser = true;
  await chrome.alarms.clear('resume_pause');
  if (reason !== 'ig_limit') {
    syncExtensionBadge();
  }
  log(`Bot dihentikan (${reason}).`);
  // Tutup tab Instagram kalau masih terbuka (kecuali saat kena limit agar user bisa lihat)
  if (STATE.igTabId && reason !== 'ig_limit') {
    try { await chrome.tabs.remove(STATE.igTabId); } catch {}
    STATE.igTabId = null;
  }
  broadcastState();
  await put({ botState: sanitizedState() });
}

const loopSafe = (id = ++runId) =>
  loop(id).catch(async (e) => {
    log(`Error loop: ${e.message}`);
    STATE.errorCount++;
    consecutiveErrors++;
    STATE.lastError = e.message;
    STATE.phase     = 'idle';
    broadcastState();
    if (consecutiveErrors >= 5) {
      STATE.lastError = `Bot dihentikan otomatis setelah ${consecutiveErrors} error beruntun: ${e.message}`;
      try {
        chrome.notifications.create('pr_ig_too_many_errors', {
          type: 'basic',
          iconUrl: chrome.runtime.getURL('icons/icon128.png'),
          title: 'PR.Social Bot Berhenti',
          message: STATE.lastError,
          priority: 2,
        });
      } catch {}
      await stopBot('too_many_errors');
      return;
    }
    if (alive(id)) {
      await sleep(5000);
      if (alive(id)) loopSafe(id);
    }
  });

async function loop(id = runId) {
  if (!alive(id) || loopRunning) return;
  loopRunning = true;
  try {
    while (alive(id)) {
      let didIgActionThisCycle = false;

      // ── 0. Cek kuota per jam & per hari ───────────────────────────────
      // Jika sudah dalam jadwal pause & belum waktunya, keluar dari loop agar alarm membangunkan
      if (STATE.phase === 'paused' && STATE.pauseUntil > now()) {
        return;
      }
      const limitType = getQuotaLimitType();
      if (limitType) {
        let hasPending = false;
        if (quotaBypassCount < 1 && STATE.prTabId) {
          try {
            const tab = await chrome.tabs.get(STATE.prTabId);
            if (tab?.url?.startsWith('https://pr.social')) {
              hasPending = !!(await runInTab(STATE.prTabId, hasInProgressTask));
            }
          } catch {}
        }
        if (hasPending) {
          quotaBypassCount++;
          log('Kuota penuh, tetapi ada task in-progress. Menyelesaikannya dulu sebelum jeda.');
        } else {
          quotaBypassCount = 0;
          await enterCooldownPause(limitType);
          return;
        }
      } else {
        quotaBypassCount = 0;
      }

      // ── 0b. Pastikan sinyal internet aktif ─────────────────────────────
      await waitForOnline(id);
      if (!alive(id)) break;

      // Status kuota & pacing per tipe (Follow, Like, Comment)
      if (followEnabled && countFollowsThisHour() >= userMaxPerHour && now() >= (STATE.igFollowLimitUntil || 0)) {
        setFollowCooldown('hourly_cap');
        if (!recheckRunning) {
          await runHourlyRecheck(true).catch(e => log(`Recheck error: ${e.message}`));
          if (!alive(id)) break;
        }
      }

      const allowed = getAllowedTypes();
      if (followEnabled && now() < (STATE.igFollowLimitUntil || 0)) {
        if ((now() - lastCooldownNoticeAt) >= 180000) {
          lastCooldownNoticeAt = now();
          const remMinutes = Math.max(1, Math.ceil(((STATE.igFollowLimitUntil || 0) - now()) / 60000));
          log(`Follow IG sedang cooldown (${remMinutes}m tersisa). Memantau Like/Komen yang aktif...`);
        }
      }

      // Jika Follow masih punya kuota aktif tapi sedang dalam jeda singkat antar-follow (10-18 detik),
      // tunggu jeda singkatnya langsung tanpa salah-log "Follow sedang cooldown" atau reload dropdown Likes.
      if (allowed.follow && (nextReadyByType.follow || 0) > now()) {
        const followWaitMs = Math.min(DELAY_MAX, nextReadyByType.follow - now());
        if (followWaitMs > 500) {
          await sleepAlive(followWaitMs, id, 'Jeda antar task Follow IG');
          if (!alive(id)) break;
          continue;
        }
      }

      const readyNow = {
        follow:  allowed.follow  && now() >= (nextReadyByType.follow  || 0),
        like:    allowed.like    && now() >= (nextReadyByType.like    || 0),
        comment: allowed.comment && now() >= (nextReadyByType.comment || 0),
        watch:   allowed.watch   && now() >= (nextReadyByType.watch   || 0),
      };

      if (!readyNow.follow && !readyNow.like && !readyNow.comment && !readyNow.watch) {
        const waits = ['follow', 'like', 'comment', 'watch']
          .filter(k => allowed[k])
          .map(k => Math.max(0, (nextReadyByType[k] || 0) - now()));
        const minWait = waits.length > 0 ? Math.min(...waits) : randDelay(DELAY_MIN, DELAY_MAX);
        if (minWait > 1000) {
          log(`Jeda antar aksi: ${Math.round(minWait / 1000)} detik.`);
          await sleepAlive(minWait, id, 'Jeda antar aksi IG');
          if (!alive(id)) break;
          continue;
        }
      }

      // ── 1. Pastikan tab PR.Social tersedia ────────────────────────────
      STATE.phase = 'clicking_start';
      log('Memeriksa halaman task PR.Social...');
      const prTabId = await ensurePrTab();
      if (!alive(id)) break;

      // Ringkasan akun (saldo, task direview, sudah dibayar, status dibatasi)
      if (!STATE.worker || now() - (STATE.worker.scannedAt || 0) > 10 * 60000) {
        const snap = await runInTab(prTabId, readWorkerSnapshot);
        if (snap) {
          STATE.worker = { ...snap, scannedAt: now() };
          broadcastState();
          if (STATE.worker.restricted) {
            log('PR.Social menandai akun ini DIBATASI. Task & penarikan dijeda.', 'warn');
          }
        }
      }

      // Penarikan otomatis wallet PR.Social (minimal saldo)
      if (STATE.withdrawEnabled && STATE.worker && typeof STATE.worker.balanceUsd === 'number'
          && STATE.worker.balanceUsd >= STATE.withdrawMin
          && now() - (STATE.lastWithdrawAt || 0) > 60 * 60000) {
        log('Saldo ' + STATE.worker.balanceUsd.toFixed(4) + ' >= batas penarikan ' + STATE.withdrawMin.toFixed(4) + '. Mencoba penarikan...', 'info');
        const urls = ['https://pr.social/wallet', 'https://pr.social/withdraw', 'https://pr.social/payouts'];
        let done = false;
        for (const url of urls) {
          if (done || !alive(id)) break;
          try {
            const tab = await chrome.tabs.create({ url, active: false });
            await sleep(5000);
            if (!alive(id)) { try { await chrome.tabs.remove(tab.id); } catch {} break; }
            const results = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: tryWithdraw }).catch(() => null);
            const r = results && results[0] ? results[0].result : null;
            try { await chrome.tabs.remove(tab.id); } catch {}
            STATE.lastWithdrawAt = now();
            STATE.lastWithdrawResult = r ? (r.ok ? 'ok' : r.message) : 'tidak ada hasil';
            await put({ lastWithdrawAt: STATE.lastWithdrawAt, lastWithdrawResult: STATE.lastWithdrawResult }).catch(() => {});
            log('Penarikan: ' + (r ? r.message + (r.balance != null ? ' (saldo ' + r.balance + ')' : '') : 'tidak ada hasil'));
            if (r && r.ok) { done = true; }
          } catch (e) {
            log('Penarikan gagal: ' + (e && e.message ? e.message : e), 'warn');
          }
        }
        if (!done) {
          log('Penarikan belum berhasil. Periksa menu Wallet di PR.Social atau atur batas penarikan.', 'warn');
        }
        broadcastState();
      }

      if (await isTabErrorPage(prTabId)) {
        STATE.lastAction = 'Koneksi lambat / halaman gagal dimuat';
        log('Koneksi lambat / tab PR.Social gagal dimuat. Mencoba muat ulang...', 'warn');
        const onlineOk = await waitForOnline(id);
        if (!onlineOk || !alive(id)) break;
        try { await chrome.tabs.reload(prTabId); } catch {}
        await waitForTabLoad(prTabId, 18000);
        await sleep(1200);
        if (!alive(id)) break;
      }

      // Pastikan URL di tasks?net=instagram dan filter sesuai status limit follow
      const prTabInfo = await chrome.tabs.get(prTabId).catch(() => null);
      if (prTabInfo && !String(prTabInfo.url || '').includes('/tasks')) {
        await chrome.tabs.update(prTabId, { url: PR_TASKS_URL });
        await waitForTabLoad(prTabId, 15000);
        await sleep(1200);
        if (!alive(id)) break;
      }

      const shouldRotateFilter = forceRotateFilter;
      forceRotateFilter = false;
      const filterRes = await runInTab(prTabId, applyFilter, [false, readyNow, altTypeCycle, shouldRotateFilter]);
      if (filterRes === 'no_allowed_tasks') {
        altTypeCycle++;
        const hasPending = await runInTab(prTabId, hasInProgressTask);
        if (!hasPending) {
          if ((STATE.igFollowLimitUntil || 0) > now()) {
            const remMin = Math.max(1, Math.ceil((STATE.igFollowLimitUntil - now()) / 60000));
            log(`Follow sedang cooldown (${remMin}m tersisa) & belum ada task Like/Komen di dropdown Type. Memantau berkala...`);
          } else {
            log('Task yang diizinkan belum tersedia di dropdown Type. Memantau berkala...');
          }
          await sleepAlive(randDelay(8000, 12000), id, 'Menunggu task Like/Komen muncul');
          if (!alive(id)) break;
          try { await chrome.tabs.reload(prTabId); } catch {}
          await waitForTabLoad(prTabId, 15000);
          await sleep(800);
          continue;
        }
      } else if (filterRes === 'no_dropdown' || filterRes === 'option_missing') {
        if (!filterWarnedThisSession) {
          filterWarnedThisSession = true;
          log(`Filter dropdown Type dilewati (${filterRes}).`);
        }
      } else if (filterRes && String(filterRes).startsWith('error')) {
        log(`Peringatan filter PR.Social (${filterRes}), memuat ulang halaman...`);
        try { await chrome.tabs.update(prTabId, { url: PR_TASKS_URL }); } catch {}
        await waitForTabLoad(prTabId, 15000);
        await sleep(1200);
        if (!alive(id)) break;
      } else if (filterRes === 'changed') {
        await sleep(800);
        if (!alive(id)) break;
      }
      await sleep(randDelay(800, 1400));
      if (!alive(id)) break;

      let igLink = null;
      let currentPlatform = 'instagram'; // 'instagram' | 'tiktok' | 'youtube'
      let currentRewardUsd = 0;
      let currentTaskType = 'follow'; // 'follow' | 'like' | 'comment' | 'watch'
      let currentNeedsProof = false;
      let currentCommentText = null;
      let resumedExisting = false;

      // ── 1b. Cek apakah ada task in-progress sebelumnya ────────────────
      const existingCheck = await runInTab(prTabId, checkAndOpenExistingTask);
      if (existingCheck === 'clicked_open' || existingCheck === 'already_open') {
        log('Terdeteksi task in-progress. Membuka detail task...');
        const panelInfo = existingCheck === 'clicked_open'
          ? await waitUntil(async () => {
              const info = await runInTab(prTabId, inspectActivePanel);
              return info?.hasActiveTask ? info : null;
            }, 12000, 400)
          : await runInTab(prTabId, inspectActivePanel);
        if (!alive(id)) break;

        if (panelInfo?.hasActiveTask) {
          const panelIgKey = normalizeIgLinkKey(panelInfo.igLink);
          if (panelInfo.platform && panelInfo.igLink && panelIgKey && !isIgLinkSkipped(panelInfo.igLink)) {
            // Batalkan hanya jika tipe dinonaktifkan user atau follow sedang diblokir IG
            const t = panelInfo.taskType;
            const disabledByUser = (t === 'follow' && !followEnabled) || (t === 'like' && !likeEnabled) || (t === 'comment' && !commentEnabled);
            const followBlocked = t === 'follow' && now() < (STATE.igFollowLimitUntil || 0);
            if (disabledByUser || followBlocked) {
              log(`Tipe task in-progress (${t}) sedang dibatasi/nonaktif, membatalkan task...`);
              await runInTab(prTabId, cancelCurrentTask);
              await sleep(randDelay(1500, 2500));
              continue;
            } else if (allowed[t] === false) {
              log(`Kuota ${t} penuh, tetap menyelesaikan task in-progress (maks +1 aksi).`);
            }

            if (inProgressRetryUrl === panelInfo.igLink) {
              inProgressRetryCount++;
              if (inProgressRetryCount >= 2) {
                log(`Task in-progress (${panelInfo.igLink}) macet berulang. Membatalkan & skip task...`);
                markBrokenIgLink(panelInfo.igLink);
                if (lastPickedCardSig) recordTrapCardSkip(lastPickedCardSig, 'in-progress macet berulang');
                await runInTab(prTabId, cancelCurrentTask);
                inProgressRetryUrl = '';
                inProgressRetryCount = 0;
                await sleep(randDelay(2000, 3000));
                continue;
              }
            } else {
              inProgressRetryUrl = panelInfo.igLink;
              inProgressRetryCount = 1;
            }

            currentTaskType = panelInfo.taskType || 'follow';
            currentPlatform = panelInfo.platform || 'instagram';
            currentNeedsProof = !!panelInfo.needsProof;
            currentRewardUsd = panelInfo.rewardUsd || 0;
            igLink = panelInfo.igLink;
            try {
              const h = new URL(igLink).hostname.toLowerCase();
              if (/(?:^|.)tiktok.com$/.test(h)) currentPlatform = 'tiktok';
              else if (/(?:^|.)youtube.com$/.test(h) || /(?:^|.)youtu.be$/.test(h)) currentPlatform = 'youtube';
              else if (/(?:^|.)instagram.com$/.test(h)) currentPlatform = 'instagram';
            } catch (e) {}
            log(`Melanjutkan task in-progress: ${currentTaskType.toUpperCase()} ${PLATFORM_LABEL[currentPlatform] || ''} ${currentNeedsProof ? '(dengan bukti)' : ''}...`);
            resumedExisting = true;
          } else {
            const why = !panelInfo.platform
              ? 'platform task tidak dikenali'
              : isIgLinkSkipped(panelInfo.igLink)
                ? 'link bermasalah sebelumnya'
                : 'link target kosong/tidak valid';
            log(`Task aktif (${why}) → membatalkan & skip task...`);
            if (lastPickedCardSig) recordTrapCardSkip(lastPickedCardSig, why);
            await runInTab(prTabId, cancelCurrentTask);
            await sleep(randDelay(1500, 2500));
            continue;
          }
        }
      }

      let currentCardSig = '';

      // ── 2. Jika tidak ada task in-progress, pilih & klik Start task terbaik ─
      if (!resumedExisting) {
        const pickRes = await runInTab(prTabId, selectBestTaskInList, [minRewardEnabled, minRewardValue, readyNow, getActiveCardSkipCounts()]);

        if (pickRes?.status === 'has_in_progress') {
          log('Masih ada task in-progress, memeriksa...');
          await sleep(1000);
          continue;
        }

        if (pickRes?.status === 'skipped_all') {
          altTypeCycle++;
          forceRotateFilter = true;
          const activeChoices = ['follow', 'like', 'comment'].filter(k => readyNow[k]).length;
          const waitMs = activeChoices > 1 ? 1000 : nextBackoffMs();
          log(`Semua task (${pickRes.skippedCount || 1}) pada tipe ini sementara dilewati (kosong/jebakan). Beralih tipe${activeChoices > 1 ? ' segera' : ` dalam ${Math.round(waitMs / 1000)} detik`}...`);
          await sleepAlive(waitMs, id, 'Melewati task jebakan, cek tipe lain');
          if (!alive(id)) break;
          continue;
        }

        if (pickRes?.status === 'below_min') {
          altTypeCycle++;
          forceRotateFilter = true;
          const waitMs = nextBackoffMs();
          log(`Reward tertinggi $${pickRes.highest.toFixed(4)} < min $${minRewardValue.toFixed(4)}. Refresh halaman dalam ${Math.round(waitMs / 1000)} detik...`);
          await sleep(waitMs);
          if (!alive(id)) break;
          try { await chrome.tabs.reload(prTabId); } catch {}
          await waitForTabLoad(prTabId, 15000);
          await sleep(1000);
          continue;
        }

        if (pickRes?.status === 'selected') {
          currentRewardUsd = pickRes.reward || 0;
          currentTaskType = pickRes.taskType || 'follow';
          currentPlatform = pickRes.platform || 'instagram';
          currentCardSig = pickRes.cardSig || '';
          lastPickedCardSig = currentCardSig;
          log(`Memilih task ${currentTaskType.toUpperCase()} ${PLATFORM_LABEL[currentPlatform] || ''} dengan reward $${pickRes.reward.toFixed(4)}...`);
          await sleep(randDelay(650, 950));
          if (!alive(id)) break;
        } else {
          lastPickedCardSig = '';
        }

        const startResult = await runInTab(prTabId, startSelectedPanelTask, [minRewardEnabled, minRewardValue, readyNow, pickRes?.taskType || null, pickRes?.platform || null]);

        if (startResult?.status === 'no_slots_trap') {
          if (currentCardSig) recordTrapCardSkip(currentCardSig, startResult.reason || 'no_comment_texts_left');
          altTypeCycle++;
          forceRotateFilter = true;
          log('Task jebakan terdeteksi ("No comment texts left" / tombol Next task). Melewati & pindah tipe...');
          await sleepAlive(1000, id, 'Melewati task komentar kosong ke tipe lain');
          if (!alive(id)) break;
          continue;
        }

        if (!startResult || startResult === 'none' || startResult.status === 'none') {
          if (currentCardSig) {
            recordTrapCardSkip(currentCardSig, 'panel Start tidak ditemukan / kosong');
            await sleepAlive(1500, id, 'Melewati task kosong ke task berikutnya');
            if (!alive(id)) break;
            continue;
          }
          altTypeCycle++;
          forceRotateFilter = true;
          const waitMs = nextBackoffMs();
          log('Tidak ada task (Instagram/TikTok/YouTube) yang diizinkan tersedia. Refresh halaman dalam ' + Math.round(waitMs / 1000) + ' detik...');
          await sleepAlive(waitMs, id, 'Tidak ada task tersedia, menunggu refresh');
          if (!alive(id)) break;
          try { await chrome.tabs.reload(prTabId); } catch {}
          await waitForTabLoad(prTabId, 15000);
          await sleep(1000);
          continue;
        }

        if (startResult === 'has_in_progress' || startResult.status === 'has_in_progress') {
          log('Muncul "You have another task in progress" — membuka task aktif...');
          await sleep(1000);
          continue;
        }

        if (startResult === 'taken' || startResult.status === 'taken') {
          resetBackoff();
          if (currentCardSig) {
            const prevFail = trapActionFailures.get(`taken:${currentCardSig}`);
            const tCount = (prevFail?.count || 0) + 1;
            if (tCount >= 3) {
              trapActionFailures.delete(`taken:${currentCardSig}`);
              recordTrapCardSkip(currentCardSig, 'Taken berulang 3x pada task yang sama');
            } else {
              trapActionFailures.set(`taken:${currentCardSig}`, { count: tCount, until: now() + TRAP_SKIP_TTL_MS });
            }
          }
          log('Task diambil orang lain (Taken). Mencoba task berikutnya...');
          await sleep(randDelay(3000, 5000));
          continue;
        }

        if (startResult === 'skip_follow_limited' || startResult.status === 'skip_follow_limited') {
          altTypeCycle++;
          forceRotateFilter = true;
          const waitMs = randDelay(3000, 5000);
          log(`Task dilewati: tipe (${startResult?.taskType || 'unknown'}) sedang tidak diizinkan (cooldown/kuota/nonaktif). Mencari lagi dalam ${Math.round(waitMs / 1000)} detik...`);
          await sleepAlive(waitMs, id, 'Mencari tipe task lain');
          if (!alive(id)) break;
          continue;
        }

        if (startResult === 'skip_non_ig' || startResult.status === 'skip_non_ig' ||
            startResult === 'skip_non_supported' || startResult.status === 'skip_non_supported' ||
            startResult === 'below_min' || startResult.status === 'below_min') {
          if ((startResult === 'skip_non_ig' || startResult.status === 'skip_non_ig' ||
               startResult === 'skip_non_supported' || startResult.status === 'skip_non_supported') && currentCardSig) {
            recordTrapCardSkip(currentCardSig, 'panel platform tidak dikenali / kosong');
            await sleepAlive(1200, id, 'Melewati task platform tak dikenal / kosong');
            if (!alive(id)) break;
            continue;
          }
          const waitMs = nextBackoffMs();
          log(`Task dilewati (${startResult.status || startResult}). Menunggu ${Math.round(waitMs / 1000)} detik...`);
          await sleepAlive(waitMs, id, startResult.status === 'below_min' ? 'Reward di bawah batas minimal' : 'Task non-IG dilewati');
          if (!alive(id)) break;
          continue;
        }

        resetBackoff();
        consecutiveErrors = 0;

        if (startResult.taskType) currentTaskType = startResult.taskType;
        // Platform mengikuti link target di panel (paling andal), agar popup sesuai task yang dikerjakan.
        if (startResult.platform) {
          currentPlatform = startResult.platform;
        }
        if (typeof startResult.needsProof === 'boolean') currentNeedsProof = startResult.needsProof;
        if (startResult.reward) currentRewardUsd = startResult.reward;

        log('Task berhasil diambil. Menunggu panel detail terbuka...');
        STATE.phase = 'waiting_link';

        const detailReady = await waitUntil(async () => {
          const link = await runInTab(prTabId, getTaskTargetLink, [currentPlatform]);
          if (link) return { igLink: link, needsProof: await runInTab(prTabId, checkNeedsProof) };
          return null;
        }, DOM_WAIT_TIMEOUT, 400);

        if (!alive(id)) break;
        await sleep(randDelay(700, 1200));
        if (!alive(id)) break;

        igLink = detailReady?.igLink ?? await runInTab(prTabId, getTaskTargetLink, [currentPlatform]);
        // Keselamatan: platform ikut host link target, bukan teks kartu.
        try {
          const h = new URL(igLink).hostname.toLowerCase();
          if (/(?:^|.)tiktok.com$/.test(h)) currentPlatform = 'tiktok';
          else if (/(?:^|.)youtube.com$/.test(h) || /(?:^|.)youtu.be$/.test(h)) currentPlatform = 'youtube';
          else if (/(?:^|.)instagram.com$/.test(h)) currentPlatform = 'instagram';
        } catch (e) {}
        if (typeof detailReady?.needsProof === 'boolean') currentNeedsProof = detailReady.needsProof;

        const igLinkKey = normalizeIgLinkKey(igLink);
        if (!igLink || !igLinkKey) {
          if (currentCardSig) recordTrapCardSkip(currentCardSig, 'link target kosong/tidak valid');
          log('Link target tidak ditemukan / kosong → membatalkan & skip task...');
          await runInTab(prTabId, cancelCurrentTask);
          await sleep(randDelay(1500, 2500));
          continue;
        }
        if (isIgLinkSkipped(igLink)) {
          if (currentCardSig) recordTrapCardSkip(currentCardSig, 'link bermasalah sebelumnya');
          log('Link bermasalah sebelumnya → membatalkan & skip task...');
          await runInTab(prTabId, cancelCurrentTask);
          await sleep(randDelay(1200, 2000));
          continue;
        }
      }

      // Ambil teks komentar jika task adalah Comment
      if (currentTaskType === 'comment') {
        currentCommentText = await runInTab(prTabId, getCommentTemplateText);
        log(`Teks komentar: "${currentCommentText || '(default komen)'}"`);
      }

      log(`Link ${PLATFORM_LABEL[currentPlatform] || 'target'} siap (${currentTaskType.toUpperCase()}${currentNeedsProof ? ' + Bukti Foto' : ''}): ${igLink}`);

      // ── 3b. Cek sesi login tersimpan untuk platform ini ──────────────────
      // Jika belum ada sesi/akun tersimpan, tampilkan halaman login dulu agar
      // pengguna bisa login sekali. Task ini dibatalkan; diproses lagi nanti
      // setelah sesi tersimpan.
      if (!hasSavedLogin(currentPlatform)) {
        STATE.lastError = `Login ${PLATFORM_LABEL[currentPlatform] || currentPlatform} diperlukan`;
        log(`Belum ada sesi login ${PLATFORM_LABEL[currentPlatform] || currentPlatform}. Menampilkan halaman login dulu...`, 'warn');
        if (shouldPromptLogin(currentPlatform)) {
          sessionPromptAt[currentPlatform] = now();
          try { await chrome.tabs.create({ url: platformLoginUrl(currentPlatform), active: true }); } catch (e) {}
        }
        await runInTab(prTabId, cancelCurrentTask);
        await sleep(randDelay(DELAY_MIN, DELAY_MAX));
        continue;
      }

      // ── 4. Buka tab Instagram (dibungkus try/finally agar tidak bocor) ──
      STATE.phase = 'opening_instagram';
      let igTab;
      let screenshotDataUrl = null;
      let shouldContinueLoop = false;
      try {
        try {
          igTab = await chrome.tabs.create({ url: igLink, active: true });
          STATE.igTabId = igTab.id;
        } catch (e) {
          log(`Gagal buka tab IG: ${e.message}`);
          await sleep(2500);
          shouldContinueLoop = true;
        }
        if (shouldContinueLoop) continue;

      await chrome.tabs.update(STATE.igTabId, { active: true });
      const loadStatus = await waitForTabLoad(STATE.igTabId, IG_LOAD_TIMEOUT);
      if (loadStatus === 'timeout') {
        log(`Koneksi lambat: halaman ${PLATFORM_LABEL[currentPlatform] || ''} lambat dimuat (timeout).`, 'warn');
      }
      log(`Tab ${PLATFORM_LABEL[currentPlatform] || ''} dimuat (${loadStatus}). Menunggu tombol aksi siap...`);

      if (await isTabErrorPage(STATE.igTabId)) {
        log('Halaman target gagal dimuat (error page). Reload maksimal 1x...');
        await waitForOnline(id);
        if (!alive(id)) break;
        await sleep(randDelay(1500, 3000));
        try { await chrome.tabs.reload(STATE.igTabId); } catch {}
        await waitForTabLoad(STATE.igTabId, IG_LOAD_TIMEOUT);
        if (await isTabErrorPage(STATE.igTabId)) {
          log('Tab target masih error page setelah reload 1x. Membatalkan task...', 'error');
          STATE.errorCount++;
          STATE.lastError = 'Tab target error page setelah reload 1x.';
          await chrome.tabs.update(prTabId, { active: true });
          await runInTab(prTabId, cancelCurrentTask);
          await sleep(randDelay(DELAY_MIN, DELAY_MAX));
          continue;
        }
      }

      let igErrCount = 0;
      let igReady = await waitUntil(async () => {
        if (await isTabErrorPage(STATE.igTabId)) {
          igErrCount++;
          if (igErrCount >= 3) return 'error_page';
          return null;
        }
        return checkTargetReady(STATE.igTabId, currentPlatform);
      }, DOM_WAIT_TIMEOUT, 400, id);

      if (igReady === 'error_page') {
        log('Circuit breaker: tab target error page 3x berturut-turut. Membatalkan task...', 'error');
        STATE.errorCount++;
        STATE.lastError = 'Tab target error page 3x berturut-turut.';
        await chrome.tabs.update(prTabId, { active: true });
        await runInTab(prTabId, cancelCurrentTask);
        await sleep(randDelay(DELAY_MIN, DELAY_MAX));
        continue;
      }
      if (!igReady && alive(id)) {
        log('Aksi target belum muncul (sinyal lambat). Reload tab 1x...');
        await waitForOnline(id);
        if (!alive(id)) break;
        try { await chrome.tabs.reload(STATE.igTabId); } catch {}
        await waitForTabLoad(STATE.igTabId, IG_LOAD_TIMEOUT);
        igReady = await waitUntil(
          () => checkTargetReady(STATE.igTabId, currentPlatform),
          DOM_WAIT_TIMEOUT,
          400
        );
      }
      if (!alive(id)) break;

      if (!igReady) {
        let diag = '';
        try {
          diag = await runInTab(STATE.igTabId, () => {
            const u = location.href || '';
            const t = (document.title || '').slice(0, 80);
            const b = (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 160);
            return `${u} | ${t} | ${b}`;
          });
        } catch {}
        log(`Instagram tidak siap. Diagnostik: ${diag}`, 'warn');
        log('Target tidak siap setelah reload. Membatalkan task di PR.Social...', 'warn');
        STATE.errorCount++;
        STATE.lastError = 'Target tidak siap';
        await chrome.tabs.update(prTabId, { active: true });
        await runInTab(prTabId, cancelCurrentTask);
        await sleep(randDelay(DELAY_MIN, DELAY_MAX));
        continue;
      }

      if (igReady === 'login_required') {
        log('Instagram meminta login. Buka tab Instagram, login, lalu tekan Mulai lagi.', 'error');
        STATE.lastError = 'Login Instagram diperlukan';
        await chrome.tabs.update(prTabId, { active: true });
        await runInTab(prTabId, cancelCurrentTask);
        await sleep(randDelay(DELAY_MIN, DELAY_MAX));
        continue;
      }

      if (igReady === 'limit') {
        if (currentPlatform === 'instagram') {
          await handleInstagramLimit(prTabId, 'Peringatan limit Instagram');
          break;
        }
        // Limit TikTok/YouTube tidak perlu menghentikan seluruh bot.
        const platName = PLATFORM_LABEL[currentPlatform] || currentPlatform;
        log(`Limit ${platName} terdeteksi — task dibatalkan, istirahat 20–30 menit.`, 'warn');
        STATE.errorCount++;
        STATE.lastError = `Limit ${platName}`;
        try { await runInTab(prTabId, cancelCurrentTask); } catch {}
        await sleepAlive(randDelay(20 * 60000, 30 * 60000), id, `Jeda karena limit ${platName}`);
        if (!alive(id)) break;
        continue;
      }

      // Jeda natural sebelum aksi
      await sleep(randDelay(1500, 2500));

      // ── 5. Jalankan Aksi di Instagram (Follow, Like, atau Comment) ──────
      if (!alive(id)) break;
      STATE.phase = 'waiting_follow';

      const platLabel = PLATFORM_LABEL[currentPlatform] || '';
      let actionResult = null;

      if (currentTaskType === 'watch') {
        // Task Watch: cukup tonton beberapa detik, tanpa klik.
        const dwell = randDelay(12000, 20000);
        log(`Menonton video ${platLabel} selama ${Math.round(dwell / 1000)} detik...`);
        await sleepAlive(dwell, id, 'Menonton video');
        actionResult = alive(id) ? 'watched' : null;
      } else if (currentTaskType === 'like' && currentPlatform === 'instagram') {
        actionResult = await runInTab(STATE.igTabId, clickLikeButton);
        log(`Hasil klik Like: ${actionResult}`);
        if (actionResult === 'rate_limited') {
          await handleInstagramLimit(prTabId, 'Like diblokir IG');
          break;
        }
      } else if (currentTaskType === 'comment' && currentPlatform === 'instagram') {
        const commRes = await runInTab(STATE.igTabId, submitComment, [currentCommentText]);
        if (commRes && typeof commRes === 'object') {
          if (Array.isArray(commRes.logs)) commRes.logs.forEach(l => log(l));
          actionResult = commRes.status;
        } else {
          actionResult = commRes;
        }
        log(`Hasil kirim Komentar: ${actionResult}`);
        if (actionResult === 'rate_limited') {
          await handleInstagramLimit(prTabId, 'Komentar diblokir IG');
          break;
        }
      } else if (currentTaskType === 'follow' && currentPlatform === 'instagram') {
        actionResult = await runInTab(STATE.igTabId, clickFollowButton);
        log(`Hasil klik Follow: ${actionResult}`);
        if (actionResult === 'rate_limited') {
          await handleInstagramLimit(prTabId, 'Peringatan limit Instagram saat Follow');
          break;
        }
      } else {
        // TikTok & YouTube: satu fungsi menangani follow/subscribe, like, komentar.
        if (currentTaskType === 'comment') {
          await runInTab(STATE.igTabId, function (t) { window.__prCommentText = t; }, [currentCommentText || '']);
        }
        actionResult = await runInTab(STATE.igTabId, actionFnFor(currentPlatform, currentTaskType), [currentTaskType]);
        log(`Hasil aksi ${currentTaskType} ${platLabel}: ${actionResult}`);
        if (actionResult === 'rate_limited') {
          log(`Limit ${platLabel} terdeteksi — berhenti dari task ini, jeda 10–15 menit.`, 'warn');
          STATE.errorCount++;
          STATE.lastError = `Limit ${platLabel}`;
          await runInTab(prTabId, cancelCurrentTask);
          await sleepAlive(randDelay(10 * 60000, 15 * 60000), id, `Jeda karena limit ${platLabel}`);
          if (!alive(id)) break;
          continue;
        }
      }

      // Catat kuota saat aksi DIKIRIM (termasuk unconfirmed; 'already' tidak dihitung ke kuota)
      if (actionResult === 'followed' || actionResult === 'follow_unconfirmed') {
        recordFollow();
        recordIgAction('follow');
        lastIgActionAt = now();
        lastIgActionType = 'follow';
        const fGap = randDelay(DELAY_MIN, DELAY_MAX);
        nextReadyByType.follow = lastIgActionAt + fGap;
        didIgActionThisCycle = true;
      } else if (actionResult === 'liked' || actionResult === 'liked_unconfirmed') {
        recordIgAction('like');
        lastIgActionAt = now();
        lastIgActionType = 'like';
        // Like & Komen tidak perlu delay pacing panjang agar tidak kehabisan slot
        nextReadyByType.like = 0;
        didIgActionThisCycle = true;
      } else if (actionResult === 'commented' || actionResult === 'comment_unconfirmed') {
        recordIgAction('comment');
        lastIgActionAt = now();
        lastIgActionType = 'comment';
        nextReadyByType.comment = 0;
        didIgActionThisCycle = true;
      } else if (actionResult === 'watched') {
        recordIgAction('watch');
        lastIgActionAt = now();
        lastIgActionType = 'watch';
        nextReadyByType.watch = 0;
        didIgActionThisCycle = true;
      }

      const isNewSuccess = actionResult === 'followed' || actionResult === 'liked' || actionResult === 'commented' || actionResult === 'watched';
      const isAlready    = actionResult === 'already';
      const isSentUnconfirmed = actionResult === 'follow_unconfirmed' || actionResult === 'liked_unconfirmed' || actionResult === 'comment_unconfirmed';

      if (isNewSuccess) {
        recordBotTask(igLink);
        STATE.taskCount++;
        STATE.lastError = '';
        log(`${currentTaskType.toUpperCase()} berhasil (total: ${STATE.taskCount}, follow jam ini: ${countFollowsThisHour()})`);
      } else if (isAlready) {
        recordBotTask(igLink);
        STATE.lastError = '';
        log('Akun sudah diikuti sebelumnya (already), lanjut verifikasi PR.Social.');
      } else if (isSentUnconfirmed) {
        recordBotTask(igLink);
        STATE.lastError = '';
        log(`Aksi ${currentTaskType} terkirim tapi belum terkonfirmasi di UI ${PLATFORM_LABEL[currentPlatform] || ''}, lanjut verifikasi PR.Social.`);
      } else {
        STATE.errorCount++;
        STATE.lastError = `Aksi ${currentTaskType} gagal: ${actionResult}`;
        log(`Aksi ${currentTaskType} gagal (${actionResult}), membatalkan task di PR.Social...`);
        recordActionFailureForCard(
          currentCardSig || lastPickedCardSig,
          igLink,
          /not_found|unavailable|broken/i.test(String(actionResult || ''))
        );
        try { await chrome.tabs.remove(STATE.igTabId); } catch {}
        STATE.igTabId = null;
        await chrome.tabs.update(prTabId, { active: true });
        await sleep(1200);
        if (!alive(id)) break;
        await runInTab(prTabId, cancelCurrentTask);
        await sleep(randDelay(DELAY_MIN, DELAY_MAX));
        continue;
      }

      // ── 6. Ambil screenshot asli jika diperlukan, lalu tutup tab Instagram ──
      let screenshotRes = null;
      if (currentNeedsProof) {
        if (!isNewSuccess) {
          log('Aksi IG tidak terverifikasi untuk screenshot, membatalkan task...');
          await chrome.tabs.update(prTabId, { active: true });
          await runInTab(prTabId, cancelCurrentTask);
          await sleep(randDelay(DELAY_MIN, DELAY_MAX));
          continue;
        }
        log('Mengambil screenshot bukti aksi di Instagram...');
        await sleep(1000);
        screenshotRes = await captureInstagramTab(STATE.igTabId);
        if (!screenshotRes?.dataUrl) {
          log('Screenshot asli tidak bisa diambil, task dilewati', 'warn');
          await chrome.tabs.update(prTabId, { active: true });
          await runInTab(prTabId, cancelCurrentTask);
          await sleep(randDelay(DELAY_MIN, DELAY_MAX));
          continue;
        }
        screenshotDataUrl = screenshotRes.dataUrl;
        log(`Screenshot asli siap (${screenshotRes.sizeKb} KB).`);
      }

      STATE.phase = 'returning_prsocial';
      await sleep(currentTaskType === 'follow' ? randDelay(1200, 2000) : 600);
      if (!alive(id)) break;
      } finally {
        if (STATE.igTabId && STATE.running) {
          try { await chrome.tabs.remove(STATE.igTabId); } catch {}
          STATE.igTabId = null;
        }
      }

      // Aktifkan tab PR.Social
      await chrome.tabs.update(prTabId, { active: true });
      await sleep(currentTaskType === 'follow' ? randDelay(1000, 1800) : 600);
      if (!alive(id)) break;

      // ── 7. Unggah screenshot (jika ada) & klik Check di PR.Social ──────
      STATE.phase = 'clicking_check';

      if (currentNeedsProof && screenshotDataUrl) {
        log('Mengunggah screenshot bukti ke PR.Social...');
        const uploadRes = await runInTab(prTabId, uploadScreenshotToPrSocial, [screenshotDataUrl]);
        log(`Hasil unggah bukti: ${uploadRes?.status || uploadRes?.reason || 'selesai'}`);
        await sleep(1200);
      }

      // Backup: jika currentRewardUsd masih 0, ambil langsung dari panel aktif
      if (!currentRewardUsd || currentRewardUsd <= 0) {
        const panelSnapshot = await runInTab(prTabId, inspectActivePanel);
        if (panelSnapshot?.rewardUsd > 0) currentRewardUsd = panelSnapshot.rewardUsd;
      }

      const beforeBalance = await runInTab(prTabId, readPrSocialTodayBalance);
      if (beforeBalance !== null) STATE.prTodayUsd = beforeBalance;

      log('Klik verifikasi / "Check" di PR.Social...');
      const checkResult = await waitUntil(async () => {
        const res = await runInTab(prTabId, clickCheckMyFollow);
        return res === 'not_found' ? null : res;
      }, 5000, 400) || 'not_found';
      log(`Hasil check: ${checkResult}`);

      // Tombol Check tidak ditemukan: task tidak bisa diselesaikan dari sini.
      // Batalkan supaya slot task tidak macet di PR.Social.
      if (checkResult === 'not_found' || String(checkResult).startsWith('error:')) {
        STATE.errorCount++;
        STATE.lastError = 'Tombol Check tidak ditemukan';
        log('Tombol Check tidak ditemukan. Membatalkan task di PR.Social...', 'warn');
        inProgressRetryUrl = '';
        inProgressRetryCount = 0;
        await chrome.tabs.update(prTabId, { active: true });
        await runInTab(prTabId, cancelCurrentTask);
        await sleep(randDelay(DELAY_MIN, DELAY_MAX));
        continue;
      }

      if (checkResult === 'clicked' || checkResult === 'already_confirmed') {
        let finishStatus = checkResult === 'already_confirmed' ? 'confirmed' : null;
        let afterBalance = null;
        if (finishStatus !== 'confirmed') {
          const checkDeadline = now() + 10000;
          while (alive(id) && now() < checkDeadline) {
            finishStatus = await runInTab(prTabId, isCheckFinished);
            afterBalance = await runInTab(prTabId, readPrSocialTodayBalance);
            if (afterBalance !== null) STATE.prTodayUsd = afterBalance;
            if (finishStatus === 'confirmed' || (beforeBalance !== null && afterBalance !== null && afterBalance > beforeBalance)) {
              break;
            }
            await sleep(500);
          }
        } else {
          await sleep(500);
          afterBalance = await runInTab(prTabId, readPrSocialTodayBalance);
          if (afterBalance !== null) STATE.prTodayUsd = afterBalance;
        }

        const rejected = await runInTab(prTabId, isCheckRejected);
        const balanceIncreased = beforeBalance !== null && afterBalance !== null && afterBalance > beforeBalance;
        const isConfirmed = finishStatus === 'confirmed' || balanceIncreased;

        if (isConfirmed && !rejected) {
          inProgressRetryUrl = '';
          inProgressRetryCount = 0;
          STATE.lastError = '';
          let earnedMicro = currentRewardUsd > 0 ? Math.round(currentRewardUsd * 10000) : 0;
          if (earnedMicro <= 0 && balanceIncreased) {
            earnedMicro = Math.round((afterBalance - beforeBalance) * 10000);
          }

          if (earnedMicro > 0) {
            recordEarning(earnedMicro);
            log(
              `✓ Terkonfirmasi PR.Social! +$${(earnedMicro / 10000).toFixed(4)} ` +
              `(Sesi: $${(STATE.earnedSessionMicro / 10000).toFixed(4)} | Hari ini: $${(getEarnedTodayMicro() / 10000).toFixed(4)})`
            );
          } else {
            log('Verifikasi PR.Social selesai.');
          }
        } else if (finishStatus === 'button_gone' && !rejected) {
          inProgressRetryUrl = '';
          inProgressRetryCount = 0;
          log('Check dikirim, menunggu verifikasi PR.Social (pendapatan belum dicatat).');
        } else if (rejected) {
          log(`Verifikasi ditolak PR.Social: ${rejected}`);
          // Task ditolak: batalkan supaya tidak macet di PR.Social.
          inProgressRetryUrl = '';
          inProgressRetryCount = 0;
          await chrome.tabs.update(prTabId, { active: true });
          await runInTab(prTabId, cancelCurrentTask);
        } else {
          log('Hasil check belum jelas setelah 10 detik. Membatalkan task agar tidak macet...');
          inProgressRetryUrl = '';
          inProgressRetryCount = 0;
          await chrome.tabs.update(prTabId, { active: true });
          await runInTab(prTabId, cancelCurrentTask);
        }
      }

      // Jeda antar task: tunggu sebentar sebelum cek task berikutnya.
      // Jika platform berganti, beri jeda lebih panjang agar sesi stabil.
      let interTaskMs = randDelay(2000, 4000);
      if (lastProcessedPlatform && lastProcessedPlatform !== currentPlatform) {
        interTaskMs = randDelay(4000, 7000);
        log(`Berganti platform ${PLATFORM_LABEL[lastProcessedPlatform] || lastProcessedPlatform} → ${PLATFORM_LABEL[currentPlatform] || currentPlatform}: jeda ${Math.round(interTaskMs / 1000)} detik.`);
      }
      lastProcessedPlatform = currentPlatform;
      await sleepAlive(interTaskMs, id, 'Jeda antar task');
      if (!alive(id)) break;

      // ── Loop selesai, ulang dari awal ─────────────────────────────────
      lastPickedCardSig = '';
      STATE.phase = 'idle';
      broadcastState();
    }
  } finally {
    loopRunning = false;
  }
}

// ─── Fungsi-fungsi yang dijalankan di dalam tab PR.Social ────────────────────

/** Optimasi dropdown Type agar tidak pernah nongkrong di All types, selalu pilih kategori IG aktif (Likes / Comments / Follows) */
async function applyFilter(preferTopReward = false, allowed = { follow: true, like: true, comment: true }, cycle = 0, forceRotate = false) {
  try {
    const enabledKeys = ['like', 'comment', 'watch', 'follow'].filter(k => {
      if (!allowed[k]) return false;
      if (k === 'comment' && window.__prNoCommentsUntil && Date.now() < window.__prNoCommentsUntil) return false;
      return true;
    });
    if (enabledKeys.length === 0) {
      return 'no_allowed_tasks';
    }

    const typeRegexFor = (k) =>
      k === 'follow' ? /^(?:follows?|ikuti|pengikut|mengikuti|subscribes?|langganan)\b/i
      : k === 'like' ? /^(?:likes?|suka|disukai|menyukai)\b/i
      : k === 'comment' ? /^(?:comments?|komentar|komen)\b/i
      : k === 'watch' ? /^(?:watch|tonton|tayangan|views?)\b/i
      : null;
    const labelHasRegexFor = (k) =>
      k === 'follow' ? /\b(?:follow|ikuti|pengikut|mengikuti|subscribe|langganan)\b/i
      : k === 'like' ? /\b(?:like|suka|disukai|menyukai)\b/i
      : k === 'comment' ? /\b(?:comment|komentar|komen)\b/i
      : k === 'watch' ? /\b(?:watch|tonton|tayangan|views?)\b/i
      : null;
    const buildOrder = (currentKey) => {
      const start = ((Number(cycle) || 0) % enabledKeys.length + enabledKeys.length) % enabledKeys.length;
      const rotated = [];
      for (let i = 0; i < enabledKeys.length; i++) {
        rotated.push(enabledKeys[(start + i) % enabledKeys.length]);
      }
      if (forceRotate && currentKey && rotated.length > 1) {
        const others = rotated.filter(k => k !== currentKey);
        others.push(currentKey);
        return others;
      }
      return rotated;
    };

    // 1. Native <select> jika ada
    const selects = document.querySelectorAll('select');
    for (const sel of selects) {
      const currentOpt = sel.options[sel.selectedIndex];
      const currentLabel = (currentOpt?.text || currentOpt?.value || '').toLowerCase();
      const currentSelType = /\b(?:likes?|suka|disukai|menyukai)\b/i.test(currentLabel)
        ? 'like'
        : /\b(?:comments?|komentar|komen)\b/i.test(currentLabel)
          ? 'comment'
          : /\b(?:follows?|ikuti|pengikut|mengikuti)\b/i.test(currentLabel)
            ? 'follow'
            : null;

      if (currentSelType && allowed[currentSelType] && !forceRotate) {
        return 'ok';
      }

      const order = buildOrder(currentSelType);
      for (const k of order) {
        const rx = labelHasRegexFor(k);
        for (const opt of sel.options) {
          const label = (opt.text || opt.value || '').toLowerCase();
          if (rx.test(label)) {
            if (forceRotate && k === currentSelType) {
              return 'no_allowed_tasks';
            }
            sel.value = opt.value;
            sel.dispatchEvent(new Event('change', { bubbles: true }));
            return 'changed';
          }
        }
      }
      return !allowed.follow || forceRotate ? 'no_allowed_tasks' : 'option_missing';
    }

    // 2. Custom dropdown PR.Social (prioritaskan button[data-go="types"])
    const w = window.innerWidth;
    let typeBtn = document.querySelector('button[data-go="types"], [data-go="types"]');
    if (!typeBtn) {
      const candidates = Array.from(document.querySelectorAll('button, [role="button"], [role="combobox"], div'));
      typeBtn = candidates.find(b => {
        const r = b.getBoundingClientRect();
        if (r.width < 80 || r.width > 360 || r.height < 28 || r.height > 85) return false;
        if (r.left < w * 0.12 || r.right > w * 0.72 || r.top > 380) return false;
        const t = (b.innerText || b.textContent || '').trim();
        return /^(?:type|tipe|jenis)\b/i.test(t) && t.length < 40;
      });
    }
    if (!typeBtn) return 'no_dropdown';
    if (typeBtn.disabled || typeBtn.hasAttribute('disabled')) {
      const lbl = (typeBtn.innerText || typeBtn.textContent || '').toLowerCase();
      if (!allowed.follow && /\b(?:follows?|ikuti|pengikut|mengikuti)\b/i.test(lbl)) return 'no_allowed_tasks';
      return 'ok';
    }

    const bLabel = typeBtn.querySelector('b')?.textContent || '';
    const btnText = (bLabel + ' ' + (typeBtn.innerText || typeBtn.textContent || '')).toLowerCase();

    const currentIsLike = /\b(?:likes?|suka|disukai|menyukai)\b/i.test(btnText);
    const currentIsComment = /\b(?:comments?|komentar|komen)\b/i.test(btnText);
    const currentIsFollow = /\b(?:follows?|ikuti|pengikut|mengikuti)\b/i.test(btnText);
    const currentSelectedType = currentIsLike
      ? 'like'
      : currentIsComment
        ? 'comment'
        : currentIsFollow
          ? 'follow'
          : null;

    const btnRect = typeBtn.getBoundingClientRect();
    const isVisibleEl = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height < 12 || r.height > 70) return false;
      if (r.top < btnRect.top || r.top > btnRect.bottom + 360) return false;
      if (r.left < btnRect.left - 80 || r.right > btnRect.right + 200) return false;
      const st = window.getComputedStyle(el);
      return st.display !== 'none' && st.visibility !== 'hidden' && parseFloat(st.opacity || '1') > 0;
    };

    const findOptionInDom = (regex) => {
      const container = typeBtn.closest('div')?.parentElement || typeBtn.parentElement || document;
      const pools = [
        Array.from(container.querySelectorAll('[role="option"], [role="menuitem"], li, button, a, div, span')),
        Array.from(document.querySelectorAll('[role="option"], [role="menuitem"], li, button, a, div, span')),
      ];
      for (const list of pools) {
        const found = list.find(el => {
          if (el === typeBtn || el.contains(typeBtn) || typeBtn.contains(el)) return false;
          if (!isVisibleEl(el)) return false;
          const attr = (el.getAttribute('data-val') || el.getAttribute('data-value') || el.getAttribute('data-type') || el.getAttribute('href') || '').trim();
          const t = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
          return (attr && regex.test(attr)) || (t.length > 0 && t.length <= 45 && regex.test(t));
        });
        if (found) return found.closest('button, a, li, [role="option"], [role="menuitem"]') || found;
      }
      return null;
    };

    const isMenuOpen = () => {
      const opt = findOptionInDom(/^(?:all(?:\s*types?)?|semua(?:\s*(?:tipe|jenis))?)\b|^(?:follows?|ikuti|pengikut)\b|^(?:likes?|suka|disukai)\b|^(?:comments?|komentar|komen)\b/i);
      return !!opt;
    };

    // Jika dropdown sudah berada pada tipe IG spesifik yang masih diizinkan (bukan All types) dan tidak diminta rotasi, lanjutkan tanpa membuka menu
    if (currentSelectedType && allowed[currentSelectedType] && !forceRotate) {
      if (!(currentSelectedType === 'comment' && window.__prNoCommentsUntil && Date.now() < window.__prNoCommentsUntil)) {
        if (isMenuOpen()) typeBtn.click();
        return 'ok';
      }
    }

    if (!isMenuOpen()) {
      typeBtn.click();
      await new Promise(r => setTimeout(r, 450));
    }

    const findFirstMatchingOption = () => {
      const order = buildOrder(currentSelectedType);
      for (const k of order) {
        const opt = findOptionInDom(typeRegexFor(k)) || findOptionInDom(labelHasRegexFor(k));
        if (opt) return { key: k, opt };
        if (k === 'comment') {
          window.__prNoCommentsUntil = Date.now() + 3 * 60 * 1000;
        }
      }
      return null;
    };

    let matched = findFirstMatchingOption();
    if (!matched) {
      typeBtn.click();
      await new Promise(r => setTimeout(r, 450));
      matched = findFirstMatchingOption();
    }

    if (!matched) {
      if (isMenuOpen()) typeBtn.click();
      if (!allowed.follow || forceRotate) return 'no_allowed_tasks';
      return 'option_missing';
    }

    if (forceRotate && matched.key === currentSelectedType) {
      if (isMenuOpen()) typeBtn.click();
      return 'no_allowed_tasks';
    }

    window.__prPrevTypeLabel = null;
    matched.opt.click();
    await new Promise(r => setTimeout(r, 500));
    return 'changed';
  } catch (e) {
    return 'error:' + e.message;
  }
}

/** Cek apakah ada task in-progress di halaman PR.Social (hanya membaca, tanpa klik) */
function hasInProgressTask() {
  try {
    const pageText = (document.body.innerText || '').toLowerCase();
    if (
      pageText.includes('you have another task in progress') ||
      pageText.includes('task in progress') ||
      /tugas lain sedang berjalan|tugas sedang berjalan|dalam proses/.test(pageText)
    ) {
      return true;
    }
    const allBtns = Array.from(document.querySelectorAll('button, [role="button"], a'));
    return allBtns.some(b => /cancel\s*task|batal(?:kan)?\s*tugas|(?:check|periksa|cek).*(?:follow|like|comment|ikuti|suka|komentar|komen)/i.test(b.textContent || ''));
  } catch {
    return false;
  }
}

/** Cek & buka task yang sedang in-progress ("Open that task" atau "Continue") */
function checkAndOpenExistingTask() {
  try {
    const allBtns = Array.from(document.querySelectorAll('button, [role="button"], a'));

    // 1. Jika panel kanan sudah membuka task in-progress (ada Cancel task / Check my follow / Add screenshot)
    const alreadyOpen = allBtns.some(b => /cancel\s*task|batal(?:kan)?\s*tugas|(?:check|periksa|cek).*(?:follow|ikuti|like|suka|comment|komentar)|add\s*screenshot|tambahkan?\s*tangkapan\s*layar|confirm your|konfirmasi/i.test(b.textContent || ''));
    if (alreadyOpen) return 'already_open';

    // 2. Cari tombol "Open that task" di panel kanan ("You have another task in progress")
    const openThatBtn = allBtns.find(b => /open\s+that\s+task|buka\s+tugas\s+(?:itu|tersebut)/i.test((b.textContent || '').trim()));
    if (openThatBtn) {
      openThatBtn.click();
      return 'clicked_open';
    }

    // 3. Cari tombol "Continue" di banner atas ("Task in progress")
    const pageText = (document.body.innerText || '').toLowerCase();
    if (pageText.includes('task in progress') || /tugas sedang berjalan|sedang dikerjakan/.test(pageText)) {
      const continueBtn = allBtns.find(b => /^(?:continue|lanjutkan|lanjut)$/i.test((b.textContent || '').trim()));
      if (continueBtn) {
        continueBtn.click();
        return 'clicked_open';
      }
    }

    return 'none';
  } catch (e) {
    return 'none';
  }
}

/** Inspeksi panel kanan yang sedang terbuka untuk task in-progress */
function inspectActivePanel() {
  try {
    // Cari elemen panel kanan (sebelah kanan x > 55% layar)
    const panels = Array.from(document.querySelectorAll('div, section, aside'))
      .filter(el => {
        const r = el.getBoundingClientRect();
        return r.left >= window.innerWidth * 0.55 && r.width > 200 && r.height > 200;
      });
    const panelEl = panels[0] || document.body;
    const rawText = (panelEl.innerText || document.body.innerText || '');
    const lowerText = rawText.toLowerCase();

    const hasActiveTask = /cancel\s*task|batal(?:kan)?\s*tugas|(?:check|periksa|cek).*(?:follow|ikuti|like|suka|comment|komentar)|in progress|sedang berjalan|submit proof|upload|kirim bukti|unggah|add screenshot|tambahkan?\s*tangkapan\s*layar|confirm your|konfirmasi/i.test(lowerText);
    // Fungsi ini dijalankan DI DALAM tab, jadi helper modul tidak tersedia.
    const hostPlatform = (href) => {
      try {
        const h = new URL(href).hostname.toLowerCase();
        if (/(?:^|\.)tiktok\.com$/.test(h)) return 'tiktok';
        if (/(?:^|\.)youtube\.com$/.test(h) || /(?:^|\.)youtu\.be$/.test(h)) return 'youtube';
        if (/(?:^|\.)instagram\.com$/.test(h)) return 'instagram';
        return null;
      } catch {
        return null;
      }
    };
    // Platform: utamakan teks yang menyebut tepat satu platform; baru link target.
    const hits = [];
    if (/instagram|ig/.test(lowerText)) hits.push('instagram');
    if (/tiktok/.test(lowerText)) hits.push('tiktok');
    if (/youtube|youtu.be/.test(lowerText)) hits.push('youtube');
    let platform = (hits.length === 1) ? hits[0] : null;
    const probeLinks = Array.from(panelEl.querySelectorAll('a[href*="instagram.com"], a[href*="tiktok.com"], a[href*="youtube.com"], a[href*="youtu.be"]'));
    if (!platform) {
      const probe = probeLinks[0]
        || document.querySelector('a[href*="instagram.com"], a[href*="tiktok.com"], a[href*="youtube.com"], a[href*="youtu.be"]');
      if (probe) platform = hostPlatform(probe.href);
    }
    if (hits.length === 1) {
      const want = hits[0];
      const matchLink = probeLinks.find(a => hostPlatform(a.href) === want);
      if (matchLink) platform = want;
    }
    const isIg = platform === 'instagram';

    let taskType = 'follow';
    if (/\b(?:watch|tonton|tayangkan|view)\b/i.test(lowerText) && !/\b(?:like|suka|menyukai|comment|komentar|komen)\b/i.test(lowerText)) {
      taskType = 'watch';
    } else if (/\b(?:like|likes|menyukai)\b|\bsuka\b|open the post and like|confirm your like|check my like|konfirmasi suka|periksa suka/i.test(lowerText)) {
      taskType = 'like';
    } else if (/\b(?:comment|comments|komentar|komen)\b|open the post and comment|leave a comment|tinggalkan komentar|tempel.*komentar/i.test(lowerText)) {
      taskType = 'comment';
    } else if (/\b(?:follow|follow back|subscribe|ikuti|mengikuti|langganan)\b|open the profile and follow|confirm your follow|check my follow|buka profil.*ikuti|konfirmasi ikuti|periksa ikuti/i.test(lowerText)) {
      taskType = 'follow';
    }

    // Hapus kalimat aman "No screenshot is needed" / terjemahan Indonesia sebelum cek keyword screenshot
    const sanitized = lowerText.replace(/no screenshot is needed|tidak perlu tangkapan layar|tanpa tangkapan layar|tangkapan layar tidak diperlukan|tidak butuh screenshot|tidak memerlukan screenshot/gi, '');
    const needsProof = !!panelEl.querySelector('input[type="file"]') ||
      /(submit proof|upload proof|upload screenshot|send screenshot|attach|screenshot required|kirim bukti|unggah|lampirkan|upload.*photo|upload.*image|drop the screenshot|tambahkan?\s*tangkapan\s*layar|kirim\s*tangkapan\s*layar|jatuhkan\s*tangkapan\s*layar)/i.test(sanitized);

    // Cari link target sesuai platform (TikTok / YouTube / Instagram)
    const findLinkFor = (host) => {
      const a = panelEl.querySelector(`a[href*="${host}"]`) || document.querySelector(`a[href*="${host}"]`);
      if (a && a.href) return a.href;
      const esc = host.replace(/\./g, '\\.');
      const m = rawText.match(new RegExp(`https?:\\/\\/[^\\s"'<>]*${esc}\\/[^\\s"'<>]+`, 'i'));
      if (m) return m[0];
      const m2 = rawText.match(new RegExp(`(?:www\\.)?${esc}\\/[^\\s"'<>]+`, 'i'));
      return m2 ? 'https://' + m2[0] : null;
    };
    let targetLink = null;
    if (platform === 'tiktok') targetLink = findLinkFor('tiktok.com');
    else if (platform === 'youtube') targetLink = findLinkFor('youtube.com') || findLinkFor('youtu.be');
    else if (platform === 'instagram') targetLink = findLinkFor('instagram.com');
    const igLink = targetLink; // nama lama dipertahankan agar pemanggil lama tetap jalan

    // Cari reward dari teks panel (format $0.0029)
    const rewardMatch = rawText.match(/\$\s*([0-9]+(?:\.[0-9]{3,6})?)/);
    const rewardUsd = rewardMatch ? parseFloat(rewardMatch[1]) : 0;

    return { hasActiveTask, isIg, platform, taskType, needsProof, igLink, targetLink, rewardUsd };
  } catch {
    return { hasActiveTask: false };
  }
}

/** Pilih task Instagram (Follow, Like, atau Comment) di daftar tengah dengan nominal terbesar, lewati task kosong/jebakan */
function selectBestTaskInList(minEnabled, minValue, allowed = { follow: true, like: true, comment: true }, skipCounts = {}) {
  try {
    const bodyLower = (document.body.innerText || '').toLowerCase();
    if (
      bodyLower.includes('you have another task in progress') ||
      /\bopen that task\b|ada tugas lain yang sedang berjalan|buka tugas (?:itu|tersebut)/i.test(bodyLower)
    ) {
      return { status: 'has_in_progress' };
    }

    const w = window.innerWidth;
    // Cari item baris task di kolom tengah (antara 20% - 72% lebar layar)
    const rawEls = Array.from(document.querySelectorAll('button, a, div, li'))
      .filter(el => {
        if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
        const r = el.getBoundingClientRect();
        if (r.left < w * 0.2 || r.right > w * 0.72) return false;
        if (r.height < 40 || r.height > 150 || r.width < 180) return false;
        const txt = (el.innerText || '').trim();
        if (!/\$\s*[0-9]+(?:\.[0-9]+)?/.test(txt)) return false;
        const dollarMatches = txt.match(/\$\s*[0-9]+(?:\.[0-9]+)?/g) || [];
        return dollarMatches.length === 1;
      });

    // Deduplikasi elemen bersarang agar 1 kartu visual tidak terhitung ganda
    const uniqueEls = [];
    for (const el of rawEls) {
      if (uniqueEls.some(u => u.contains(el))) continue;
      uniqueEls.push(el);
    }

    const seenPerSig = {};
    const parsed = uniqueEls
      .map(el => {
        const txt = (el.innerText || '').trim();
        // Satu kartu menyebut satu platform. Kartu multi-platform / tanpa platform dilewati.
        const pHits = [];
        if (/instagram/i.test(txt)) pHits.push('instagram');
        if (/tiktok/i.test(txt)) pHits.push('tiktok');
        if (/youtube|youtu\.be/i.test(txt)) pHits.push('youtube');
        const platform = pHits.length === 1 ? pHits[0] : null;
        if (!platform) return null;
        if (/\b0\s*(?:places?|slot|kuota)\s*(?:left|tersisa)\b|\bno\s*places?\s*left\b|\btidak\s*ada\s*(?:tempat|slot|kuota)\s*tersisa\b/i.test(txt)) return null;
        if (txt.replace(/\$\s*[0-9.]+/, '').trim().length < 4) return null;

        let taskType = null;
        if (/\b(?:watch|tonton|tayangkan)\b/i.test(txt) && !/\b(?:like|suka|menyukai|comment|komentar|komen)\b/i.test(txt)) taskType = 'watch';
        else if (/\b(?:likes?|suka|menyukai)\b/i.test(txt) && !/\b(?:follow|ikuti|subscribe|langganan)\b/i.test(txt)) taskType = 'like';
        else if (/\b(?:comment|komentar|komen)\b/i.test(txt)) taskType = 'comment';
        else if (/\b(?:follow|ikuti|mengikuti|subscribe|langganan)\b/i.test(txt)) taskType = 'follow';

        if (!taskType) return null;
        if (allowed && allowed[taskType] === false) return null;

        const m = txt.match(/\$\s*([0-9]+(?:\.[0-9]+)?)/);
        const reward = m ? parseFloat(m[1]) : 0;
        if (!(reward > 0)) return null;

        const attrId = (el.getAttribute('data-id') || el.getAttribute('data-task-id') || el.getAttribute('href') || '').trim();
        const normTxt = txt.replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 120);
        const cardSig = attrId
          ? `id:${platform}:${taskType}:${attrId}`
          : `${platform}:${taskType}:${reward.toFixed(4)}:${normTxt}`;

        const occ = seenPerSig[cardSig] || 0;
        seenPerSig[cardSig] = occ + 1;
        const skipLimit = Number(skipCounts && skipCounts[cardSig]) || 0;

        return { el, platform, taskType, reward, cardSig, isSkipped: occ < skipLimit };
      })
      .filter(Boolean);

    if (parsed.length === 0) {
      return { status: 'fallback' };
    }

    const candidates = parsed.filter(item => !item.isSkipped);
    if (candidates.length === 0) {
      return { status: 'skipped_all', skippedCount: parsed.length };
    }

    // Urutkan: platform prioritas (Instagram dulu) lalu nominal terbesar.
    // Tujuannya menyelesaikan semua task satu sosmed sebelum pindah ke sosmed lain.
    candidates.sort((a, b) => {
      const ra = (PLATFORM_RANK[a.platform] != null) ? PLATFORM_RANK[a.platform] : 9;
      const rb = (PLATFORM_RANK[b.platform] != null) ? PLATFORM_RANK[b.platform] : 9;
      if (ra !== rb) return ra - rb;
      return b.reward - a.reward;
    });
    const best = candidates[0];

    if (minEnabled && best.reward < minValue) {
      return { status: 'below_min', highest: best.reward };
    }

    best.el.click();
    return { status: 'selected', reward: best.reward, taskType: best.taskType, platform: best.platform, cardSig: best.cardSig };
  } catch (e) {
    return { status: 'fallback' };
  }
}

/** Inspeksi panel kanan dan klik Start pada task Instagram (Follow, Like, atau Comment, dengan/tanpa screenshot) */
async function startSelectedPanelTask(minEnabled, minValue, allowed = { follow: true, like: true, comment: true }, expectedTaskType = null, expectedPlatform = null) {
  try {
    const allButtons = Array.from(document.querySelectorAll('button, [role="button"], a'));

    // Jika ada peringatan another task in progress
    if (allButtons.some(b => /open\s+that\s+task|buka\s+tugas\s+(?:itu|tersebut)/i.test(b.textContent || ''))) {
      return { status: 'has_in_progress' };
    }

    const w = window.innerWidth;
    const rightPanels = Array.from(document.querySelectorAll('div, section, aside'))
      .filter(el => {
        const r = el.getBoundingClientRect();
        return r.left >= w * 0.55 && r.width > 200 && r.height > 200;
      });
    const panelTitle = document.querySelector('[class*="detail"] h2, [class*="detail"] h3, [class*="right"] h2, [class*="right"] h3');
    const platWord = expectedPlatform === 'tiktok' ? 'tiktok'
      : (expectedPlatform === 'youtube' ? 'youtube|youtu\\.be' : 'instagram');
    const rightScope = rightPanels.find(el => new RegExp(platWord, 'i').test(el.innerText || '') && /\b(?:start|mulai)\b/i.test(el.innerText || ''))
      || rightPanels.find(el => new RegExp(platWord, 'i').test(el.innerText || ''))
      || rightPanels.find(el => /\b(?:start|mulai)\b/i.test(el.innerText || ''))
      || rightPanels[0]
      || document.body;
    const titleText = ((panelTitle?.textContent || '') + ' ' + (rightScope.innerText || '')).toLowerCase();

    const hostPlatform = (href) => {
      try {
        const h = new URL(href).hostname.toLowerCase();
        if (/(?:^|\.)tiktok\.com$/.test(h)) return 'tiktok';
        if (/(?:^|\.)youtube\.com$/.test(h) || /(?:^|\.)youtu\.be$/.test(h)) return 'youtube';
        if (/(?:^|\.)instagram\.com$/.test(h)) return 'instagram';
        return null;
      } catch {
        return null;
      }
    };
    // Platform ditentukan dari link target di panel (paling andal), lalu teks, lalu expectedPlatform.
    let platform = null;
    const targetLinks = Array.from(rightScope.querySelectorAll('a[href*="instagram.com"], a[href*="tiktok.com"], a[href*="youtube.com"], a[href*="youtu.be"]'));
     const hits = [];
     if (/instagram|ig/.test(titleText)) hits.push('instagram');
     if (/tiktok/.test(titleText)) hits.push('tiktok');
     if (/youtube|youtu.be/.test(titleText)) hits.push('youtube');
     const singlePlatform = (hits.length === 1) ? hits[0] : null;
     let chosenLink = null;
     if (singlePlatform) chosenLink = targetLinks.find(a => hostPlatform(a.href) === singlePlatform);
     if (!chosenLink && expectedPlatform) chosenLink = targetLinks.find(a => hostPlatform(a.href) === expectedPlatform);
     if (!chosenLink && targetLinks.length > 0) chosenLink = targetLinks[0];
     if (chosenLink) platform = hostPlatform(chosenLink.href);
     if (!platform && singlePlatform) platform = singlePlatform;
     if (!platform && hits.length === 1) platform = hits[0];
    if (!platform && expectedPlatform) platform = expectedPlatform;
    if (!platform) {
      const link = document.querySelector('a[href*="instagram.com"], a[href*="tiktok.com"], a[href*="youtube.com"], a[href*="youtu.be"]');
      platform = link ? hostPlatform(link.href) : null;
    }
    if (!platform) {
      return { status: 'skip_non_supported' };
    }

    let taskType = expectedTaskType || 'follow';
    if (/\b(?:watch|tonton|tayangkan|view)\b/i.test(titleText) && !/\b(?:like|suka|menyukai|comment|komentar|komen)\b/i.test(titleText)) {
      taskType = 'watch';
    } else if (/\b(?:like|likes|menyukai)\b|\bsuka\b|open the post and like|confirm your like|check my like|konfirmasi suka|periksa suka/i.test(titleText)) {
      taskType = 'like';
    } else if (/\b(?:comment|comments|komentar|komen)\b|open the post and comment|leave a comment|tinggalkan komentar|tempel.*komentar/i.test(titleText)) {
      taskType = 'comment';
    } else if (/\b(?:follow|follow back|subscribe|ikuti|mengikuti|langganan)\b|open the profile and follow|confirm your follow|check my follow|buka profil.*ikuti|konfirmasi ikuti|periksa ikuti/i.test(titleText)) {
      taskType = 'follow';
    }

    if (allowed && allowed[taskType] === false) {
      return { status: 'skip_follow_limited', taskType, platform };
    }

    // Cek kebutuhan screenshot & deteksi jebakan "No comment texts left" / terjemahan Indonesia
    const rightText = (rightPanels[0]?.innerText || document.body.innerText || '').toLowerCase();
    if (/no comment texts?\s*left|every comment for this task is already taken|tidak ada teks komentar(?: yang)? tersisa|semua komentar untuk tugas ini sudah diambil|stok komentar habis/i.test(rightText)) {
      return { status: 'no_slots_trap', taskType, platform, reason: 'no_comment_texts_left' };
    }
    const sanitizedRight = rightText.replace(/no screenshot is needed|tidak perlu tangkapan layar|tanpa tangkapan layar|tangkapan layar tidak diperlukan|tidak butuh screenshot|tidak memerlukan screenshot/gi, '');
    const needsProof = /(submit proof|upload proof|upload screenshot|send screenshot|screenshot required|kirim bukti|unggah|add a screenshot|drop the screenshot|tambahkan?\s*tangkapan\s*layar|kirim\s*tangkapan\s*layar|jatuhkan\s*tangkapan\s*layar)/i.test(sanitizedRight);

    // Cari tombol Start · $0.xxxx atau Mulai · $0.xxxx
    const startBtn = allButtons.find(btn => {
      const txt = (btn.textContent || '').trim();
      return /\b(?:start|mulai)\b/i.test(txt) && /\$/.test(txt);
    });

    if (!startBtn) return { status: 'none' };

    let reward = 0;
    const m = (startBtn.textContent || '').match(/\$\s*([0-9]+(?:\.[0-9]+)?)/);
    if (m) reward = parseFloat(m[1]);

    if (minEnabled && reward > 0 && reward < minValue) {
      return { status: 'below_min' };
    }

    startBtn.click();

    // Polling respons Start hingga 3.5 detik
    for (let i = 0; i < 14; i++) {
      await new Promise(r => setTimeout(r, 250));
      const afterText = (document.body.innerText || '').toLowerCase();
      if (/\btaken\b|already taken|no places left|sudah diambil|telah diambil|tidak ada (?:tempat|slot|kuota) tersisa/i.test(afterText)) return { status: 'taken' };
      if (afterText.includes('you have another task in progress') || /ada tugas lain yang sedang berjalan|tugas sedang berjalan/.test(afterText)) return { status: 'has_in_progress' };
      if (document.querySelector('a[href*="instagram.com"], a[href*="tiktok.com"], a[href*="youtube.com"], a[href*="youtu.be"]') || /cancel\s*task|batal(?:kan)?\s*tugas/i.test(afterText) || /add\s*screenshot|tambahkan?\s*tangkapan\s*layar/i.test(afterText)) {
        return { status: 'clicked', taskType, platform, needsProof, reward };
      }
    }

    return { status: 'clicked', taskType, platform, needsProof, reward };
  } catch (e) {
    return { status: 'error', message: e.message };
  }
}

/** Ambil teks template komentar dari panel PR.Social (terletak tepat di atas link postingan IG) */
function getCommentTemplateText() {
  try {
    const w = window.innerWidth;
    const rightPanels = Array.from(document.querySelectorAll('div, section, aside'))
      .filter(el => {
        const r = el.getBoundingClientRect();
        return r.left >= w * 0.55 && r.width > 200 && r.height > 200;
      });
    const scope = rightPanels[0] || document.body;

    // 1. Cari copy button di dekat link Instagram
    const copyBtns = Array.from(scope.querySelectorAll('button, [role="button"], span'))
      .filter(b => /copy|salin/i.test(b.getAttribute('aria-label') || b.innerText || ''));
    for (const btn of copyBtns) {
      const container = btn.closest('div, p');
      if (container) {
        const clone = container.cloneNode(true);
        clone.querySelectorAll('button, svg, [role="button"]').forEach(el => el.remove());
        const txt = (clone.innerText || '').trim();
        if (txt.length >= 2 && txt.length <= 400 && !/instagram\.com/i.test(txt)) {
          return txt;
        }
      }
    }

    // 2. Cari elemen tepat di atas link Instagram (sesuai instruksi user)
    const igLinkEl = scope.querySelector('a[href*="instagram.com"], input[value*="instagram.com"], [class*="link"]');
    if (igLinkEl) {
      let cur = igLinkEl.parentElement;
      for (let l = 0; l < 3 && cur; l++) {
        const prev = cur.previousElementSibling;
        if (prev) {
          const txt = (prev.innerText || '').trim();
          if (txt && txt.length >= 2 && txt.length <= 400 && !/open the post|add a screenshot|rewards?|places? left|buka postingan|tambahkan tangkapan layar|hadiah|imbalan|tersisa|salin komentar/i.test(txt)) {
            return txt;
          }
        }
        cur = cur.parentElement;
      }
    }

    // 3. Fallback blok code / text copy
    const codeBlocks = Array.from(scope.querySelectorAll('code, pre, blockquote, [class*="comment"], [class*="text-copy"]'));
    for (const b of codeBlocks) {
      const txt = (b.innerText || '').trim();
      if (txt.length >= 2 && txt.length <= 400 && !/instagram\.com/i.test(txt)) {
        return txt;
      }
    }
    return null;
  } catch {
    return null;
  }
}

/** Upload screenshot bukti ke panel PR.Social dan klik submit proof */
async function uploadScreenshotToPrSocial(dataUrl) {
  try {
    if (!dataUrl) return { ok: false, reason: 'empty_data_url' };
    const res = await fetch(dataUrl);
    const blob = await res.blob();
    const file = new File([blob], `proof_${Date.now()}.jpg`, { type: 'image/jpeg' });

    const w = window.innerWidth;
    const rightPanels = Array.from(document.querySelectorAll('div, section, aside'))
      .filter(el => {
        const r = el.getBoundingClientRect();
        return r.left >= w * 0.55 && r.width > 200 && r.height > 200;
      });
    const scope = rightPanels[0] || document.body;

    let fileInput = scope.querySelector('input[type="file"]') || document.querySelector('input[type="file"]');
    let attached = false;

    if (fileInput) {
      const dt = new DataTransfer();
      dt.items.add(file);
      fileInput.files = dt.files;
      fileInput.dispatchEvent(new Event('input', { bubbles: true }));
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
      attached = true;
    }

    const dropZone = Array.from(scope.querySelectorAll('div, section, label'))
      .find(el => /drop the screenshot|click to choose|paste it|jatuhkan\s*tangkapan\s*layar|klik untuk memilih|tempel di sini|seret.*lepas/i.test((el.innerText || '')));

    if (dropZone) {
      const dtPaste = new DataTransfer();
      dtPaste.items.add(file);
      dropZone.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dtPaste }));
      attached = true;
    }

    if (!attached) return { ok: false, reason: 'dropzone_not_found' };

    // Tunggu tombol submit siap
    for (let i = 0; i < 24; i++) {
      await new Promise(r => setTimeout(r, 250));
      const allBtns = Array.from(scope.querySelectorAll('button, [role="button"], a'));
      const submitBtn = allBtns.find(b => {
        const txt = (b.textContent || '').trim();
        return /add screenshot|submit proof|check|confirm|tambahkan?\s*tangkapan\s*layar|kirim bukti|unggah bukti|periksa|konfirmasi/i.test(txt) && !/cancel|batal/i.test(txt);
      });
      if (submitBtn && !submitBtn.disabled) {
        submitBtn.click();
        return { ok: true, status: 'submitted' };
      }
    }
    return { ok: true, status: 'uploaded' };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}

/** Ambil link Instagram dari panel detail setelah Start diklik */
function getInstagramLink() {
  try {
    const w = window.innerWidth;
    const rightPanels = Array.from(document.querySelectorAll('div, section, aside'))
      .filter(el => {
        const r = el.getBoundingClientRect();
        return r.left >= w * 0.52 && r.width > 220 && r.height > 240;
      });
    const scope = rightPanels.find(el => /cancel\s*task|batal(?:kan)?\s*tugas|check|periksa|cek|add\s*screenshot|tambahkan?\s*tangkapan\s*layar|in\s*progress|sedang\s*berjalan/i.test(el.innerText || ''))
      || rightPanels[0]
      || document.body;

    const isValidTargetHref = (href) => {
      if (!href || typeof href !== 'string') return false;
      try {
        const trimmed = href.trim();
        const u = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : 'https://' + trimmed);
        if (!/(?:^|\.)instagram\.com$/i.test(u.hostname)) return false;
        const segs = u.pathname.split('/').filter(Boolean);
        if (segs.length === 0) return false;
        const first = segs[0].toLowerCase();
        if (['accounts', 'explore', 'direct', 'legal', 'about', 'privacy', 'terms', 'developer'].includes(first)) return false;
        if (['p', 'reel', 'reels', 'tv'].includes(first) && segs.length < 2) return false;
        return true;
      } catch {
        return false;
      }
    };

    // 1. Cari link Instagram di panel detail kanan terlebih dahulu
    const panelLinks = Array.from(scope.querySelectorAll('a[href*="instagram.com"], a[href*="www.instagram"]'))
      .filter(a => isValidTargetHref(a.href));
    if (panelLinks.length > 0) return panelLinks[0].href;

    // 2. Cari input/atribut yang menyimpan URL Instagram
    const attrEl = scope.querySelector('[data-url*="instagram.com"], [data-href*="instagram.com"], input[value*="instagram.com"]');
    if (attrEl) {
      const candidate = attrEl.getAttribute('data-url') || attrEl.getAttribute('data-href') || attrEl.value;
      if (isValidTargetHref(candidate)) return candidate;
    }

    // 3. Cari di seluruh dokumen hanya jika panel detail kanan tidak terdeteksi
    if (rightPanels.length === 0) {
      const allLinks = Array.from(document.querySelectorAll('a[href*="instagram.com"], a[href*="www.instagram"]'))
        .filter(a => isValidTargetHref(a.href));
      if (allLinks.length > 0) return allLinks[0].href;
    }

    // 4. Fallback: cari teks yang seperti URL Instagram
    const panelText = scope.innerText || (rightPanels.length === 0 ? document.body.innerText : '') || '';
    const match = panelText.match(/https?:\/\/(?:www\.)?instagram\.com\/[^\s"'<>]+/);
    if (match && isValidTargetHref(match[0])) return match[0];

    const spans = Array.from(scope.querySelectorAll('span, p, div, a'));
    for (const el of spans) {
      const txt = el.textContent?.trim() || '';
      if (/^(?:www\.)?instagram\.com\/[^\s]+/i.test(txt) && !txt.includes('...')) {
        const candidate = 'https://' + txt.split(/\s/)[0];
        if (isValidTargetHref(candidate)) return candidate;
      }
    }

    return null;
  } catch (e) {
    return null;
  }
}

/**
 * Ambil link target dari panel detail setelah Start diklik, untuk semua platform.
 * Jalankan DI DALAM tab PR.Social; karena itu tidak memakai helper modul.
 */
function getTaskTargetLink(platform) {
  try {
    const p = platform || 'instagram';
    const hosts = p === 'tiktok' ? ['tiktok.com']
      : p === 'youtube' ? ['youtube.com', 'youtu.be']
      : ['instagram.com'];

    const isValid = (href) => {
      if (!href || typeof href !== 'string') return false;
      try {
        const trimmed = href.trim();
        const u = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : 'https://' + trimmed);
        const h = u.hostname.toLowerCase();
        const segs = u.pathname.split('/').filter(Boolean);
        if (p === 'tiktok') {
          if (!/(?:^|\.)tiktok\.com$/.test(h)) return false;
          if (segs.length === 0) return false;
          return !['legal', 'about', 'login', 'signup', 'upload', 'foryou'].includes(segs[0].toLowerCase());
        }
        if (p === 'youtube') {
          if (!/(?:^|\.)youtube\.com$/.test(h) && !/(?:^|\.)youtu\.be$/.test(h)) return false;
          if (/(?:^|\.)youtu\.be$/.test(h)) return segs.length >= 1;
          if (segs.length === 0) return false;
          const first = segs[0].toLowerCase();
          return !['feed', 'results', 'premium', 'about', 't', 'account'].includes(first);
        }
        if (!/(?:^|\.)instagram\.com$/.test(h)) return false;
        if (segs.length === 0) return false;
        const first = segs[0].toLowerCase();
        if (['accounts', 'explore', 'direct', 'legal', 'about', 'privacy', 'terms', 'developer'].includes(first)) return false;
        if (['p', 'reel', 'reels', 'tv'].includes(first) && segs.length < 2) return false;
        return true;
      } catch {
        return false;
      }
    };

    const w = window.innerWidth;
    const rightPanels = Array.from(document.querySelectorAll('div, section, aside'))
      .filter(el => {
        const r = el.getBoundingClientRect();
        return r.left >= w * 0.52 && r.width > 220 && r.height > 240;
      });
    const scope = rightPanels.find(el => /cancel\s*task|batal(?:kan)?\s*tugas|check|periksa|cek|add\s*screenshot|tambahkan?\s*tangkapan\s*layar|in\s*progress|sedang\s*berjalan/i.test(el.innerText || ''))
      || rightPanels[0]
      || document.body;

    const selectors = hosts.map(h => `a[href*="${h}"]`).join(', ');

    const panelLinks = Array.from(scope.querySelectorAll(selectors)).filter(a => isValid(a.href));
    if (panelLinks.length > 0) return panelLinks[0].href;

    const attrEl = scope.querySelector(hosts.map(h => `[data-url*="${h}"], [data-href*="${h}"], input[value*="${h}"]`).join(', '));
    if (attrEl) {
      const candidate = attrEl.getAttribute('data-url') || attrEl.getAttribute('data-href') || attrEl.value;
      if (isValid(candidate)) return candidate;
    }

    if (rightPanels.length === 0) {
      const allLinks = Array.from(document.querySelectorAll(selectors)).filter(a => isValid(a.href));
      if (allLinks.length > 0) return allLinks[0].href;
    }

    const panelText = scope.innerText || (rightPanels.length === 0 ? document.body.innerText : '') || '';
    for (const h of hosts) {
      const esc = h.replace(/\./g, '\\.');
      const m = panelText.match(new RegExp(`https?:\\/\\/(?:www\\.)?${esc}\\/[^\\s"'<>]+`, 'i'));
      if (m && isValid(m[0])) return m[0];
    }

    for (const h of hosts) {
      const esc = h.replace(/\./g, '\\.');
      const rx = new RegExp(`^(?:www\\.)?${esc}\\/[^\\s]+`, 'i');
      const spans = Array.from(scope.querySelectorAll('span, p, div, a'));
      for (const el of spans) {
        const txt = el.textContent?.trim() || '';
        if (rx.test(txt) && !txt.includes('...')) {
          const candidate = 'https://' + txt.split(/\s/)[0];
          if (isValid(candidate)) return candidate;
        }
      }
    }

    return null;
  } catch (e) {
    return null;
  }
}

/** Cek apakah task memerlukan bukti foto/upload screenshot */
function checkNeedsProof() {
  try {
    const w = window.innerWidth;
    const rightPanels = Array.from(document.querySelectorAll('div, section, aside'))
      .filter(el => {
        const r = el.getBoundingClientRect();
        return r.left >= w * 0.55 && r.width > 200 && r.height > 200;
      });
    const scope = rightPanels[0] || document.body;
    if (scope.querySelector('input[type="file"]')) return true;

    const rawLower = (scope.innerText || document.body.innerText || '').toLowerCase();
    const sanitized = rawLower.replace(/no screenshot is needed|tidak perlu tangkapan layar|tanpa tangkapan layar|tangkapan layar tidak diperlukan|tidak butuh screenshot|tidak memerlukan screenshot/gi, '');
    const indicators = [
      'submit proof', 'upload proof', 'upload screenshot', 'send screenshot',
      'attach screenshot', 'screenshot required', 'send proof', 'kirim bukti', 'lampirkan',
      'add a screenshot', 'add screenshot', 'drop the screenshot', 'click to choose',
      'tambahkan tangkapan layar', 'tambah tangkapan layar', 'unggah tangkapan layar',
      'kirim tangkapan layar', 'jatuhkan tangkapan layar', 'klik untuk memilih', 'unggah bukti',
    ];
    return indicators.some(ind => sanitized.includes(ind));
  } catch {
    return false;
  }
}

/** Klik "Cancel task" lalu konfirmasi "Yes, cancel it" */
async function cancelCurrentTask() {
  try {
    const allBtns = Array.from(document.querySelectorAll('button, [role="button"], a'));

    // Klik "Cancel task" / "Batalkan tugas"
    const cancelBtn = allBtns.find(b => /cancel\s*task|batal(?:kan)?\s*tugas/i.test((b.textContent || '').trim()));
    if (cancelBtn) {
      cancelBtn.click();
      await new Promise(r => setTimeout(r, 1500));
    }

    // Klik "Yes, cancel it" / "Ya, batalkan"
    const allBtns2 = Array.from(document.querySelectorAll('button, [role="button"], a'));
    const confirmBtn = allBtns2.find(b => /yes.*cancel|cancel.*yes|yes,?\s*cancel|ya,?\s*batal(?:kan)?|batal(?:kan)?\s*sekarang/i.test((b.textContent || '').trim()));
    if (confirmBtn) {
      confirmBtn.click();
      return 'cancelled';
    }
    return 'cancel_btn_not_found';
  } catch (e) {
    return 'error:' + e.message;
  }
}

/** Klik tombol "Check my follow" / "Confirm your follow" atau deteksi otomatis selesai */
function clickCheckMyFollow() {
  try {
    const w = window.innerWidth;
    const rightPanels = Array.from(document.querySelectorAll('div, section, aside'))
      .filter(el => {
        const r = el.getBoundingClientRect();
        return r.left >= w * 0.55 && r.width > 200 && r.height > 200;
      });
    const scope = rightPanels[0] || document.body;
    const lowerText = (scope.innerText || document.body.innerText || '').toLowerCase();

    // 1. Cek apakah task sudah otomatis terkonfirmasi ("Confirmed automatically" / terjemahan Indonesia)
    if (
      lowerText.includes('confirmed automatically') ||
      lowerText.includes('reward is on your balance') ||
      lowerText.includes('find tasks like this') ||
      /dikonfirmasi(?:\s+secara)?\s+otomatis|hadiah.*saldo|imbalan.*saldo|temukan tugas seperti ini/.test(lowerText)
    ) {
      return 'already_confirmed';
    }

    // 2. Cari tombol Check / Confirm follow (Inggris & Indonesia, di panel kanan maupun dokumen)
    const scopeBtns = Array.from(scope.querySelectorAll('button, [role="button"], a'));
    const allBtns   = Array.from(document.querySelectorAll('button, [role="button"], a'));
    const candidateBtns = scopeBtns.length > 0 ? scopeBtns : allBtns;

    const checkRegex = /(check|confirm|periksa|cek|konfirmasi).*(follow|like|comment|ikuti|suka|komentar|komen)|(follow|like|comment|ikuti|suka|komentar|komen).*(check|confirm|periksa|cek|konfirmasi)|add screenshot|submit proof|tambahkan?\s*tangkapan\s*layar|kirim bukti|^(?:confirm|check|periksa|konfirmasi|verifikasi)$/i;
    const checkBtn = candidateBtns.find(b => checkRegex.test((b.textContent || '').trim()));
    if (checkBtn) {
      checkBtn.click();
      return 'clicked';
    }

    // Fallback: tombol dengan class / attribute confirm di panel kanan
    const fallbackBtn = candidateBtns.find(b => {
      const cls = (b.className || '') + ' ' + (b.getAttribute('aria-label') || '');
      return /confirm|check/i.test(cls) && !/cancel|close|skip|batal|tutup|lewati/i.test(b.textContent || '');
    });
    if (fallbackBtn) {
      fallbackBtn.click();
      return 'clicked';
    }

    return 'not_found';
  } catch (e) {
    return 'error:' + e.message;
  }
}

/** Cek apakah verifikasi sudah selesai (mengembalikan 'confirmed', 'button_gone', atau null) */
function isCheckFinished() {
  try {
    const w = window.innerWidth;
    const rightPanels = Array.from(document.querySelectorAll('div, section, aside'))
      .filter(el => {
        const r = el.getBoundingClientRect();
        return r.left >= w * 0.55 && r.width > 200 && r.height > 200;
      });
    const scope = rightPanels[0] || document.body;
    const lowerText = (scope.innerText || document.body.innerText || '').toLowerCase();

    if (
      lowerText.includes('confirmed automatically') ||
      lowerText.includes('reward is on your balance') ||
      lowerText.includes('find tasks like this') ||
      lowerText.includes('on review') ||
      lowerText.includes('in review') ||
      /dikonfirmasi(?:\s+secara)?\s+otomatis|hadiah.*saldo|imbalan.*saldo|temukan tugas seperti ini|sedang ditinjau|dalam tinjauan/.test(lowerText) ||
      /\b(?:paid|dibayar|terbayar)\b/.test(lowerText)
    ) {
      return 'confirmed';
    }

    const allBtns = Array.from(document.querySelectorAll('button, [role="button"], a'));
    const checkRegex = /(check|confirm|periksa|cek|konfirmasi).*(follow|like|comment|ikuti|suka|komentar|komen)|(follow|like|comment|ikuti|suka|komentar|komen).*(check|confirm|periksa|cek|konfirmasi)|^(?:confirm|check|periksa|konfirmasi|verifikasi)$/i;
    return !allBtns.some(b => checkRegex.test((b.textContent || '').trim())) ? 'button_gone' : null;
  } catch {
    return null;
  }
}

/** Baca saldo "Today $x.xx" / "Hari ini $x.xx" di header kanan atas halaman PR.Social */
function readPrSocialTodayBalance() {
  try {
    const headerText = (document.querySelector('header, nav')?.innerText || document.body.innerText.slice(0, 800) || '');
    const m = headerText.match(/(?:today|hari\s+ini)\s+\$\s*([0-9]+(?:\.[0-9]+)?)/i);
    return m ? parseFloat(m[1]) : null;
  } catch {
    return null;
  }
}

/** Cek apakah muncul notifikasi/error penolakan verifikasi follow dari PR.Social */
function isCheckRejected() {
  try {
    const toastOrAlert = Array.from(document.querySelectorAll('[role="alert"], .toast, [class*="error" i], [class*="alert" i]'));
    const txt = toastOrAlert.map(el => (el.innerText || '')).join(' ').toLowerCase();
    const rejectPatterns = [
      'not confirmed',
      'did not follow',
      'not following',
      'failed to check',
      'belum follow',
      'tidak ditemukan',
      'belum dikonfirmasi',
      'tidak mengikuti',
      'gagal memeriksa',
      'belum menyukai',
      'belum komentar',
    ];
    const matched = rejectPatterns.find(p => txt.includes(p));
    return matched || null;
  } catch {
    return null;
  }
}

// ─── Platform target: pemilih fungsi per platform ─────────────────────────────
// Fungsi "injected" berjalan terpisah di dalam tab, jadi tidak boleh memanggil
// fungsi modul. Pemilihan fungsi dilakukan di sini (sisi service worker).
function readyFnFor(platform) {
  if (platform === 'tiktok') return checkTikTokReady;
  if (platform === 'youtube') return checkYouTubeReady;
  return checkIgProfileReady;
}

function actionFnFor(platform, type) {
  if (platform === 'tiktok') return clickTikTokAction;
  if (platform === 'youtube') return clickYouTubeAction;
  return type === 'like' ? clickLikeButton : type === 'comment' ? submitComment : clickFollowButton;
}

async function checkTargetReady(tabId, platform) {
  return runInTab(tabId, readyFnFor(platform));
}

/** Cek siap di TikTok: tombol Follow/Following atau halaman video tampil */
function checkTikTokReady() {
  try {
    const bodyTxt = (document.body.innerText || '').toLowerCase();
    if (/too many attempts|try again later|visit(?:ing)? too fast|terlalu sering|terlalu banyak percobaan|coba lagi nanti/i.test(bodyTxt)) return 'limit';

    const btns = Array.from(document.querySelectorAll('button, [role="button"], a'));
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const hasFollow = btns.some(b => visible(b) && /^(follow|follow back|ikuti|ikuti balik)$/i.test((b.innerText || '').trim()));
    const hasFollowing = btns.some(b => visible(b) && /^(following|mengikuti|diminta|requested)$/i.test((b.innerText || '').trim()));
    const hasLikeBtn = !!document.querySelector('[data-e2e="like-icon"], [data-e2e="browse-like-icon"], button[aria-label*="like" i], button[aria-label*="suka" i]');
    const hasVideo = !!document.querySelector('[data-e2e="browse-video"], video, [data-e2e="user-post-item"]');
    return (hasFollow || hasFollowing || hasLikeBtn || hasVideo) ? 'ready' : null;
  } catch {
    return null;
  }
}

/** Follow / Like / Comment di TikTok */
async function clickTikTokAction(type) {
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const txt = (el) => (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
  const isLimit = () => /too many attempts|try again later|visit(?:ing)? too fast|terlalu sering|terlalu banyak percobaan|coba lagi nanti/i.test(document.body.innerText || '');
  const visible = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const findBtn = (rx) => Array.from(document.querySelectorAll('button, [role="button"], a'))
    .filter(el => visible(el) && rx.test(txt(el)))[0] || null;

  try {
    if (isLimit()) return 'rate_limited';

    if (type === 'follow') {
      const followBtn = document.querySelector('[data-e2e="follow-button"], [data-e2e="browse-follow"]')
        || findBtn(/^(follow|follow back|ikuti|ikuti balik)$/i);
      if (!followBtn) {
        if (findBtn(/^(following|mengikuti|diminta|requested)$/i)) return 'already';
        return 'button_not_found';
      }
      followBtn.click();
      for (let i = 0; i < 20; i++) {
        await sleep(300);
        if (isLimit()) return 'rate_limited';
        if (findBtn(/^(following|mengikuti|diminta|requested)$/i)) {
          await sleep(900);
          return 'followed';
        }
      }
      return 'follow_unconfirmed';
    }

    if (type === 'like') {
      const likeBtn = document.querySelector('[data-e2e="like-icon"], [data-e2e="browse-like-icon"], button[aria-label*="like" i], button[aria-label*="suka" i]');
      if (!likeBtn) return 'button_not_found';
      const pressed = likeBtn.getAttribute('aria-pressed');
      if (pressed === 'true') return 'already';
      likeBtn.click();
      for (let i = 0; i < 12; i++) {
        await sleep(300);
        if (isLimit()) return 'rate_limited';
        if (likeBtn.getAttribute('aria-pressed') === 'true' || /liked|disukai/i.test(likeBtn.getAttribute('aria-label') || '')) return 'liked';
      }
      return 'liked_unconfirmed';
    }

    if (type === 'comment') {
      const commentIcon = document.querySelector('[data-e2e="comment-icon"], [data-e2e="browse-comment-icon"]');
      if (commentIcon) { commentIcon.click(); await sleep(900); }
      const box = document.querySelector('[data-e2e="comment-input"] [contenteditable="true"], div[contenteditable="true"][data-e2e], textarea');
      if (!box) return 'button_not_found';
      box.focus();
      const text = String(window.__prCommentText || 'Nice!');
      if (box.tagName === 'TEXTAREA' || box.tagName === 'INPUT') {
        box.value = text;
        box.dispatchEvent(new Event('input', { bubbles: true }));
      } else {
        document.execCommand('insertText', false, text);
      }
      await sleep(600);
      const sendBtn = document.querySelector('[data-e2e="comment-post"]')
        || Array.from(document.querySelectorAll('button')).find(b => /^(post|kirim|comment|komentar)$/i.test(txt(b)));
      if (!sendBtn) {
        box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, bubbles: true }));
      } else {
        sendBtn.click();
      }
      for (let i = 0; i < 10; i++) {
        await sleep(400);
        if (isLimit()) return 'rate_limited';
        if ((document.body.innerText || '').includes(text)) return 'commented';
      }
      return 'comment_unconfirmed';
    }

    return 'unsupported_type';
  } catch (e) {
    return 'error:' + e.message;
  }
}

/** Cek siap di YouTube: tombol Subscribe/Subscribed atau tombol like */
function checkYouTubeReady() {
  try {
    const bodyTxt = (document.body.innerText || '').toLowerCase();
    if (/try again later|something went wrong|sign in to confirm|coba lagi nanti/i.test(bodyTxt)) return 'limit';
    const btns = Array.from(document.querySelectorAll('button, ytd-button-renderer, ytd-subscribe-button-renderer'));
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const hasSub = btns.some(b => visible(b) && /^(subscribe|berlangganan|subscribed|berlangganan)$/i.test((b.innerText || b.textContent || '').trim()));
    const hasLike = !!document.querySelector('like-button-view-model button, #segmented-like-button button, button[aria-label*="like" i], button[title*="like" i]');
    return (hasSub || hasLike || /youtube\.com\/(?:watch|shorts|@)/i.test(location.href)) ? 'ready' : null;
  } catch {
    return null;
  }
}

/** Subscribe (dihitung sebagai follow) / Like / Comment di YouTube */
async function clickYouTubeAction(type) {
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const txt = (el) => (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
  const isLimit = () => /try again later|something went wrong|sign in to confirm|coba lagi nanti/i.test(document.body.innerText || '');

  try {
    if (isLimit()) return 'rate_limited';

    if (type === 'follow') {
      const sub = Array.from(document.querySelectorAll('button, ytd-button-renderer button, ytd-subscribe-button-renderer button'))
        .find(b => /^(subscribe|berlangganan)$/i.test(txt(b)));
      if (!sub) {
        const alreadySub = Array.from(document.querySelectorAll('button, ytd-button-renderer button'))
          .some(b => /^(subscribed|berlangganan)$/i.test(txt(b)));
        return alreadySub ? 'already' : 'button_not_found';
      }
      sub.click();
      for (let i = 0; i < 20; i++) {
        await sleep(300);
        if (isLimit()) return 'rate_limited';
        const done = Array.from(document.querySelectorAll('button, ytd-button-renderer button'))
          .some(b => /^(subscribed|berlangganan)$/i.test(txt(b)));
        if (done) { await sleep(900); return 'followed'; }
      }
      return 'follow_unconfirmed';
    }

    if (type === 'like') {
      const like = document.querySelector('like-button-view-model button, #segmented-like-button button, button[aria-label*="like" i], button[title*="like" i]');
      if (!like) return 'button_not_found';
      if (like.getAttribute('aria-pressed') === 'true') return 'already';
      like.click();
      for (let i = 0; i < 12; i++) {
        await sleep(300);
        if (isLimit()) return 'rate_limited';
        if (like.getAttribute('aria-pressed') === 'true') return 'liked';
      }
      return 'liked_unconfirmed';
    }

    if (type === 'comment') {
      window.scrollTo(0, document.body.scrollHeight);
      await sleep(1200);
      const placeholder = document.querySelector('#simplebox-placeholder');
      if (placeholder) { placeholder.click(); await sleep(900); }
      const box = document.querySelector('#contenteditable-root[contenteditable="true"], ytd-commentbox #contenteditable-root, div[contenteditable="true"]');
      if (!box) return 'button_not_found';
      const text = String(window.__prCommentText || 'Nice!');
      box.focus();
      document.execCommand('insertText', false, text);
      await sleep(700);
      const send = document.querySelector('#submit-button button, ytd-commentbox #submit-button');
      if (!send) return 'button_not_found';
      send.click();
      for (let i = 0; i < 10; i++) {
        await sleep(400);
        if (isLimit()) return 'rate_limited';
        if ((document.body.innerText || '').includes(text)) return 'commented';
      }
      return 'comment_unconfirmed';
    }

    return 'unsupported_type';
  } catch (e) {
    return 'error:' + e.message;
  }
}

/**
 * Baca ringkasan dashboard PR.Social dari halaman yang sedang terbuka.
 * Berjalan DI DALAM tab PR.Social. Nilai yang tidak ditemukan = null,
 * jadi angka tidak pernah dikarang.
 */
function readWorkerSnapshot() {
  try {
    const text = (document.body.innerText || '').replace(/\r/g, '');
    const lines = text.split('\n').map(s => s.trim()).filter(Boolean);

    const toMoney = (s) => {
      const m = String(s || '').match(/\$\s*([0-9][0-9,]*(?:\.[0-9]+)?)/);
      return m ? parseFloat(m[1].replace(/,/g, '')) : null;
    };
    const toCount = (s) => {
      const m = String(s || '').match(/([0-9][0-9,]*)\s*(?:tasks?|payouts?|tugas|pembayaran)/i);
      return m ? parseInt(m[1].replace(/,/g, ''), 10) : null;
    };

    // Ambil label + sampai 4 baris setelahnya (angka sering di baris terpisah)
    const block = (label) => {
      const rx = new RegExp('^' + label + '\\b', 'i');
      const i = lines.findIndex(l => rx.test(l));
      if (i < 0) return '';
      return lines.slice(i, i + 5).join(' ');
    };

    const balanceBlock = block('balance|saldo') || '';
    const todayBlock = block('today|hari ini') || '';
    const reviewBlock = block('on review|dalam review|review') || '';
    const paidBlock = block('paid out|dibayar|payout') || '';

    const restrictedMatch = text.match(/your account is restricted[^\n]*|tasks and withdrawals are paused[^\n]*|akun (?:anda )?dibatasi[^\n]*|penarikan (?:dan tugas )?dijeda[^\n]*/i);

    return {
      balanceUsd: toMoney(balanceBlock),
      todayUsd: toMoney(todayBlock),
      todayTasks: toCount(todayBlock),
      onReviewUsd: toMoney(reviewBlock),
      onReviewTasks: toCount(reviewBlock),
      paidUsd: toMoney(paidBlock),
      paidCount: toCount(paidBlock),
      restricted: !!restrictedMatch,
      restrictedText: restrictedMatch ? restrictedMatch[0].slice(0, 160) : '',
      url: location.href,
    };
  } catch (e) {
    return null;
  }
}

/**
 * Coba lakukan penarikan di halaman yang sedang terbuka.
 * Berjalan DI DALAM tab PR.Social. Klik tombol withdraw bila ada.
 * Hasil yang tidak ditemukan = null, tidak ada angka karangan.
 */
function tryWithdraw() {
  try {
    const text = (document.body.innerText || '');
    const balMatch = text.match(/balance[^\n]*?\$\s*([0-9][0-9,]*(?:\.[0-9]+)?)/i)
      || text.match(/\$\s*([0-9][0-9,]*(?:\.[0-9]+)?)/);
    const balance = balMatch ? parseFloat(balMatch[1].replace(/,/g, '')) : null;

    const candidates = [...document.querySelectorAll('button, a, input[type="submit"], [role="button"]')];
    const wBtn = candidates.find(el => {
      const t = (el.innerText || el.value || el.getAttribute('aria-label') || '').trim();
      return /withdraw|tarik|cash\s*out|cairkan|penarikan|claim/i.test(t);
    });

    if (!wBtn) {
      return { ok: false, message: 'tombol withdraw tidak ditemukan di halaman ini', balance };
    }
    wBtn.click();
    return { ok: true, message: 'tombol withdraw diklik', balance, clicked: true };
  } catch (e) {
    return { ok: false, message: String(e && e.message ? e.message : e) };
  }
}

// ─── Fungsi yang dijalankan di dalam tab Instagram ────────────────────────────

/** Cek apakah halaman profil IG sudah menampilkan tombol Follow/Following atau modal limit */
function checkIgProfileReady() {
  try {
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"], [aria-modal="true"]'));
    const dialogText = dialogs.map(d => (d.innerText || '') + ' ' + (d.textContent || '')).join(' ');
    if (/try again later|we limit how often|action blocked|coba lagi nanti|tindakan diblokir|kami membatasi seberapa sering|silakan coba beberapa saat lagi|kami membatasi aktivitas tertentu/i.test(dialogText)) return 'limit';

    // Halaman login Instagram (sesi tidak ada / habis).
    const url = location.href || '';
    if (/\/accounts\/login/i.test(url)) return 'login_required';
    const bodyLower = (document.body?.innerText || '').toLowerCase();
    if (/\b(log in|masuk)\b/.test(bodyLower) && /password|kata sandi/i.test(bodyLower)) return 'login_required';

    const getVisibleText = (el) => (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    const scope = document.querySelector('main') || document.body;
    const ready = Array.from(scope.querySelectorAll('button, [role="button"]')).some(btn => {
      const txt = getVisibleText(btn);
      if (!/^(follow|follow back|following|requested|ikuti|ikuti balik|mengikuti|diminta)$/i.test(txt)) return false;
      const rect = btn.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && rect.top >= 0 && rect.top < 750;
    });
    return ready ? 'ready' : null;
  } catch {
    return null;
  }
}

/** Klik tombol Follow di halaman profil Instagram + polling ketat deteksi limit "Try Again Later" */
async function clickFollowButton() {
  const isLimitDialogVisible = () => {
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"], [aria-modal="true"]'));
    const dialogText = dialogs.map(d => (d.innerText || '') + ' ' + (d.textContent || '')).join(' ');
    return /try again later|we limit how often|action blocked|coba lagi nanti|tindakan diblokir|kami membatasi seberapa sering|silakan coba beberapa saat lagi|kami membatasi aktivitas tertentu/i.test(dialogText);
  };

  try {
    // 1. Cek apakah dialog limit sudah muncul sebelum klik
    if (isLimitDialogVisible()) return 'rate_limited';

    // Cari tombol di dalam <main> (diurutkan paling atas agar selalu mengenai tombol profil utama, bukan "Suggested for you")
    const getVisibleText = (el) => (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    const scope = document.querySelector('main') || document.body;
    const findProfileBtn = (regex) => {
      const matches = Array.from(scope.querySelectorAll('button, [role="button"]'))
        .filter(btn => {
          const txt = getVisibleText(btn);
          if (!regex.test(txt)) return false;
          const rect = btn.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0 && rect.top >= 0 && rect.top < 750;
        })
        .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
      return matches[0] || null;
    };

    // Cari tombol Follow TERLEBIH DAHULU sebelum cek Following (dukung bahasa Inggris & Indonesia)
    const followBtn = findProfileBtn(/^(follow|follow back|ikuti|ikuti balik)$/i);
    if (!followBtn) {
      if (findProfileBtn(/^(following|requested|mengikuti|diminta)$/i)) return 'already';
      return 'button_not_found';
    }

    followBtn.click();

    // 2. Polling setiap 300ms (hingga 12 detik) untuk toleransi sinyal lambat + deteksi modal limit
    //    Cukup verifikasi apakah tombol profil target sudah berubah jadi Following / Requested
    let confirmedAt = 0;
    for (let i = 0; i < 40; i++) {
      await new Promise(r => setTimeout(r, 300));
      if (isLimitDialogVisible()) return 'rate_limited';

      const isFollowingConfirmed = findProfileBtn(/^(following|requested|mengikuti|diminta)$/i);
      if (isFollowingConfirmed) {
        if (!confirmedAt) confirmedAt = Date.now();
        else if (Date.now() - confirmedAt >= 1200) return 'followed';
      }
    }

    if (isLimitDialogVisible()) return 'rate_limited';
    if (findProfileBtn(/^(following|requested|mengikuti|diminta)$/i)) {
      return 'followed';
    }
    return 'follow_unconfirmed';
  } catch (e) {
    return 'error:' + e.message;
  }
}

/** Klik tombol Like pada postingan Instagram */
async function clickLikeButton() {
  const isLimitDialogVisible = () => {
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"], [aria-modal="true"]'));
    const dialogText = dialogs.map(d => (d.innerText || '') + ' ' + (d.textContent || '')).join(' ');
    return /try again later|we limit how often|action blocked|coba lagi nanti|tindakan diblokir|kami membatasi seberapa sering|silakan coba beberapa saat lagi|kami membatasi aktivitas tertentu/i.test(dialogText);
  };

  const sleep = ms => new Promise(r => setTimeout(r, ms));

  try {
    if (isLimitDialogVisible()) return 'rate_limited';

    // Tutup dialog komentar jika sedang terbuka agar tidak salah klik like komentar
    const openCommentDialog = Array.from(document.querySelectorAll('div[role="dialog"]'))
      .find(d => /\b(comments|komentar)\b/i.test(d.innerText || '') || d.querySelector('input[placeholder*="comment" i], input[placeholder*="komentar" i]'));
    if (openCommentDialog) {
      const closeSvg = openCommentDialog.querySelector('svg[aria-label="Close" i], svg[aria-label="Tutup" i]');
      const closeBtn = closeSvg?.closest('[role="button"], button');
      if (closeBtn) {
        closeBtn.click();
        await sleep(500);
      }
    }

    // Cari action bar postingan (baris yang berisi ikon Comment & Share/Save, DI LUAR div[role="dialog"])
    const getPostActionRow = () => {
      const commentSvgs = Array.from(document.querySelectorAll('svg[aria-label="Comment" i], svg[aria-label="Komentar" i]'))
        .filter(svg => !svg.closest('div[role="dialog"]'));
      for (const commentSvg of commentSvgs) {
        const commentBtn = commentSvg.closest('button, [role="button"]') || commentSvg.parentElement;
        let row = commentBtn?.parentElement;
        for (let i = 0; i < 3 && row; i++) {
          if (row.querySelector('svg[aria-label="Like" i], svg[aria-label="Suka" i], svg[aria-label="Unlike" i], svg[aria-label="Batal Suka" i]')) {
            return row;
          }
          row = row.parentElement;
        }
      }
      return null;
    };

    // Cek apakah POSTINGAN sudah di-like sebelumnya (bukan komentar)
    const isAlreadyLiked = () => {
      const row = getPostActionRow();
      if (row) {
        return !!row.querySelector('svg[aria-label="Unlike" i], svg[aria-label="Batal Suka" i]');
      }
      // Fallback: ikon Unlike berukuran besar (>= 20px) di luar dialog
      const unlikes = Array.from(document.querySelectorAll('svg[aria-label="Unlike" i], svg[aria-label="Batal Suka" i]'))
        .filter(svg => !svg.closest('div[role="dialog"]'));
      return unlikes.some(svg => {
        const r = svg.getBoundingClientRect();
        return r.width >= 20 || r.height >= 20;
      });
    };
    if (isAlreadyLiked()) return 'already';

    // Cari tombol Like POSTINGAN (ikon love besar di samping icon komentar, di luar dialog)
    const findLikeTarget = () => {
      const row = getPostActionRow();
      if (row) {
        const likeSvg = row.querySelector('svg[aria-label="Like" i], svg[aria-label="Suka" i]');
        if (likeSvg) {
          return likeSvg.closest('button, [role="button"]') || likeSvg.parentElement || likeSvg;
        }
      }

      const likeSvgs = Array.from(document.querySelectorAll('svg[aria-label="Like" i], svg[aria-label="Suka" i]'))
        .filter(svg => !svg.closest('div[role="dialog"]'));
      const bigLikeSvg = likeSvgs.find(svg => {
        const r = svg.getBoundingClientRect();
        return r.width >= 20 || r.height >= 20;
      });
      if (bigLikeSvg) {
        return bigLikeSvg.closest('button, [role="button"]') || bigLikeSvg.parentElement || bigLikeSvg;
      }

      return null;
    };

    // Tunggu hingga tombol Like siap dirender React (maksimal 8 detik)
    let likeTarget = null;
    const deadline = Date.now() + 8000;
    while (!likeTarget && Date.now() < deadline) {
      if (isAlreadyLiked()) return 'already';
      likeTarget = findLikeTarget();
      if (!likeTarget) await sleep(400);
    }

    if (!likeTarget) return 'button_not_found';

    // Scroll ke tombol agar terlihat
    try { likeTarget.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch {}
    await sleep(400);

    // Human-like click dispatch
    ['mouseover', 'mouseenter', 'mousedown', 'mouseup', 'click'].forEach(evtType => {
      likeTarget.dispatchEvent(new MouseEvent(evtType, { bubbles: true, cancelable: true }));
    });
    if (typeof likeTarget.click === 'function') {
      likeTarget.click();
    }

    await sleep(1500);
    if (isLimitDialogVisible()) return 'rate_limited';

    const confirmed = isAlreadyLiked();
    return confirmed ? 'liked' : 'liked_unconfirmed';
  } catch (e) {
    return 'error:' + e.message;
  }
}

/** Submit komentar pada postingan/reel Instagram (scope div[role="dialog"] & verifikasi time) */
async function submitComment(commentText, accountUsername = '') {
  const isLimitDialogVisible = () => {
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"], [aria-modal="true"]'));
    const dialogText = dialogs.map(d => (d.innerText || '') + ' ' + (d.textContent || '')).join(' ');
    return /try again later|we limit how often|action blocked|coba lagi nanti|tindakan diblokir|kami membatasi seberapa sering|silakan coba beberapa saat lagi|kami membatasi aktivitas tertentu/i.test(dialogText);
  };

  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const norm = s => String(s || '').normalize('NFC').replace(/\uFE0F/g, '').replace(/\s+/g, '');
  const logs = [];

  try {
    if (isLimitDialogVisible()) return { status: 'rate_limited', logs };
    if (!commentText) return { status: 'no_comment_text', logs };

    const findCommentDialog = () => {
      const dialogs = Array.from(document.querySelectorAll('div[role="dialog"]'));
      return dialogs.find(d =>
        d.querySelector('input[placeholder*="comment" i], input[placeholder*="komentar" i], textarea[aria-label*="comment" i], textarea[placeholder*="comment" i], textarea[aria-label*="komentar" i], div[role="textbox"][contenteditable="true"]') ||
        /\b(comments|komentar)\b/i.test((d.innerText || '').slice(0, 200))
      ) || null;
    };

    let dialog = findCommentDialog();
    if (!dialog) {
      // Pada halaman postingan (/p/...), kolom komentar sering sudah ada langsung di halaman tanpa div[role="dialog"]
      const inlineInput = document.querySelector('textarea[aria-label*="comment" i], textarea[placeholder*="comment" i], textarea[placeholder*="komentar" i], input[placeholder*="comment" i], input[placeholder*="komentar" i]');
      if (inlineInput) {
        dialog = inlineInput.closest('article, main, section') || document.body;
      } else {
        const commentSvg = Array.from(document.querySelectorAll('svg[aria-label="Comment" i], svg[aria-label="Komentar" i]'))
          .find(svg => !svg.closest('div[role="dialog"]'));
        const commentBtn = commentSvg?.closest('[role="button"], button') || commentSvg?.parentElement;
        if (commentBtn) commentBtn.click();

        const dlDeadline = Date.now() + 8000;
        while (!dialog && Date.now() < dlDeadline) {
          await sleep(300);
          dialog = findCommentDialog();
        }
        if (!dialog) {
          const fallbackInline = document.querySelector('textarea[aria-label*="comment" i], textarea[placeholder*="comment" i], textarea[placeholder*="komentar" i], input[placeholder*="comment" i], input[placeholder*="komentar" i]');
          if (fallbackInline) dialog = fallbackInline.closest('article, main, section') || document.body;
        }
      }
    }

    if (!dialog) return { status: 'comment_dialog_not_found', logs };
    logs.push('Panel komentar terbuka');

    // Cari input dengan fallback berurutan di dalam dialog
    let inputEl = null;
    let strategy = '';
    const inpDeadline = Date.now() + 4000;
    while (!inputEl && Date.now() < inpDeadline) {
      inputEl = dialog.querySelector('input[placeholder*="comment" i], input[placeholder*="komentar" i]');
      if (inputEl) { strategy = 'a'; break; }
      inputEl = dialog.querySelector('textarea[aria-label*="comment" i], textarea[placeholder*="comment" i], textarea[aria-label*="komentar" i]');
      if (inputEl) { strategy = 'b'; break; }
      inputEl = dialog.querySelector('div[role="textbox"][contenteditable="true"]');
      if (inputEl) { strategy = 'c'; break; }
      await sleep(300);
    }

    if (!inputEl) return { status: 'textarea_not_found', logs };
    logs.push(`Input komentar ditemukan (strategi: ${strategy})`);

    // Focus dulu, lalu cari ulang input karena React IG bisa me-remount elemen saat focus
    inputEl.focus();
    inputEl.click();
    await sleep(200);
    inputEl =
      dialog.querySelector('input[placeholder*="comment" i], input[placeholder*="komentar" i]') ||
      dialog.querySelector('textarea[aria-label*="comment" i], textarea[placeholder*="comment" i], textarea[aria-label*="komentar" i]') ||
      dialog.querySelector('div[role="textbox"][contenteditable="true"]') ||
      inputEl;
    inputEl.focus();

    if (inputEl.tagName === 'INPUT' || inputEl.tagName === 'TEXTAREA') {
      try {
        document.execCommand('selectAll', false, null);
        document.execCommand('insertText', false, commentText);
      } catch {}
      await sleep(150);

      if (norm(inputEl.value) !== norm(commentText)) {
        const proto = inputEl.tagName === 'INPUT' ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(inputEl, commentText);
        else inputEl.value = commentText;
        inputEl.dispatchEvent(new InputEvent('input', { bubbles: true, data: commentText, inputType: 'insertText' }));
        inputEl.dispatchEvent(new Event('change', { bubbles: true }));
      }
    } else {
      try { document.execCommand('insertText', false, commentText); } catch {}
    }
    await sleep(450);

    const filledVal = inputEl.tagName === 'INPUT' || inputEl.tagName === 'TEXTAREA' ? inputEl.value : inputEl.innerText;
    if (!filledVal || norm(filledVal) !== norm(commentText)) {
      return { status: 'comment_fill_failed', logs };
    }
    logs.push('Teks terisi');

    // Cari tombol kirim di form sekitar input terlebih dahulu, baru di dalam dialog (tanpa aria-haspopup)
    let postBtn = null;
    const formScope = inputEl.closest('form') || inputEl.parentElement?.parentElement || dialog;
    const btnDeadline = Date.now() + 3000;
    while (!postBtn && Date.now() < btnDeadline) {
      const candidates = [
        ...Array.from(formScope.querySelectorAll('[role="button"], button')),
        ...Array.from(dialog.querySelectorAll('[role="button"], button')),
      ];
      postBtn = candidates.find(b => {
        if (b.hasAttribute('aria-haspopup')) return false;
        const t = (b.innerText || b.textContent || '').trim().toLowerCase();
        if (t === 'post' || t === 'kirim' || t === 'posting') return true;
        return !!b.querySelector('svg[aria-label="Post" i], svg[aria-label="Send" i], svg[aria-label="Kirim" i], svg[aria-label="Posting" i]');
      }) || null;
      if (!postBtn) await sleep(250);
    }

    if (postBtn && !postBtn.disabled) {
      logs.push('Tombol kirim ditemukan');
      postBtn.click();
    } else {
      logs.push('Tombol kirim fallback Enter');
      ['keydown', 'keypress', 'keyup'].forEach(ev => {
        inputEl.dispatchEvent(new KeyboardEvent(ev, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
      });
      const formEl = inputEl.closest('form');
      if (formEl) {
        formEl.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      }
    }

    // Verifikasi komentar muncul di dialog (poll 300ms, maks 10 dtk)
    const targetNorm = norm(commentText);
    const verDeadline = Date.now() + 10000;
    let verifiedLink = null;
    while (Date.now() < verDeadline) {
      await sleep(300);
      if (isLimitDialogVisible()) return { status: 'rate_limited', logs };

      const spinner = dialog.querySelector('[role="progressbar"]');
      if (spinner) continue;

      const times = Array.from(dialog.querySelectorAll('time[datetime]'));
      for (const tEl of times) {
        const dtMs = Date.parse(tEl.getAttribute('datetime') || '');
        if (!Number.isFinite(dtMs) || Math.abs(Date.now() - dtMs) > 180000) continue;

        let item = tEl.closest('li, div[role="listitem"]') || tEl.parentElement?.parentElement?.parentElement;
        for (let k = 0; k < 4 && item && item !== dialog; k++) {
          const itemTextNorm = norm(item.innerText || '');
          if (itemTextNorm.includes(targetNorm)) {
            if (accountUsername) {
              const cleanUser = accountUsername.replace(/^@/, '').toLowerCase();
              const hasUserLink = !!item.querySelector(`a[href="/${cleanUser}/"]`);
              if (!hasUserLink) {
                item = item.parentElement;
                continue;
              }
            }
            const permEl = item.querySelector('a[href*="/c/"]');
            verifiedLink = permEl ? permEl.getAttribute('href') : '(terverifikasi)';
            break;
          }
          item = item.parentElement;
        }
        if (verifiedLink) break;
      }
      if (verifiedLink) break;
    }

    if (verifiedLink) {
      logs.push(`Komentar terverifikasi di panel (permalink ${verifiedLink})`);
      return { status: 'commented', logs, permalink: verifiedLink };
    }

    if (!postBtn) {
      const diagBtns = Array.from(dialog.querySelectorAll('[role="button"], button'))
        .slice(0, 15)
        .map(b => (b.innerText || b.textContent || '').trim())
        .filter(Boolean);
      logs.push(`Diagnosis tombol dialog: ${diagBtns.join(' | ')}`);
      return { status: 'post_button_not_found', logs };
    }

    return { status: 'comment_not_visible_after_post', logs };
  } catch (e) {
    return { status: 'error:' + e.message, logs };
  }
}

let limitHandling = false;

/** Hentikan bot otomatis + kirim notifikasi sistem saat IG kena limit */
async function handleInstagramLimit(prTabId, detail = '') {
  if (limitHandling) return;
  limitHandling = true;
  try {
    // Hentikan loop seketika agar tidak lanjut ke Check my follow
    runId++;
    STATE.running = false;
    STATE.errorCount++;
    STATE.lastError = `Akun Instagram kena limit${detail ? ' (' + detail + ')' : ' ("Try Again Later")'}. Bot terpaksa berhenti demi keamanan akun.`;
    log('LIMIT INSTAGRAM TERDETEKSI! Bot dihentikan otomatis.');

    // Set badge merah pada ikon ekstensi
    try {
      await chrome.action.setBadgeText({ text: 'LIMIT' });
      await chrome.action.setBadgeBackgroundColor({ color: '#ef4444' });
    } catch {}

    // Tampilkan notifikasi desktop Chrome/Edge dengan URL ikon absolut
    try {
      chrome.notifications.create('ig_rate_limit_' + now(), {
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icons/icon128.png'),
        title: 'Bot Berhenti: Akun IG Kena Limit!',
        message: 'Instagram membatasi aksi Follow ("Try Again Later"). Bot dihentikan otomatis. Istirahatkan akun beberapa jam.',
        priority: 2,
        requireInteraction: true,
      });
    } catch (e) {
      log('Gagal tampilkan notifikasi: ' + e.message);
    }

    // Tampilkan banner peringatan merah langsung di tab Instagram agar pasti terlihat
    if (STATE.igTabId) {
      try {
        await runInTab(STATE.igTabId, () => {
          if (document.getElementById('pr-ig-limit-banner')) return;
          const b = document.createElement('div');
          b.id = 'pr-ig-limit-banner';
          b.style.cssText = 'position:fixed;top:16px;left:50%;transform:translateX(-50%);z-index:9999999;background:#dc2626;color:#fff;padding:12px 18px;border-radius:8px;font-family:sans-serif;font-size:13px;font-weight:700;box-shadow:0 8px 24px rgba(0,0,0,0.5);border:1px solid #fca5a5;';
          b.textContent = 'PR.Social Bot Berhenti: Akun IG Kena Limit ("Try Again Later"). Istirahatkan akun!';
          document.body.appendChild(b);
        });
      } catch {}
    }

    // Batalkan task yang sedang in-progress di PR.Social agar tidak kena penalti
    if (prTabId) {
      try {
        await runInTab(prTabId, cancelCurrentTask);
      } catch {}
    }

    await stopBot('ig_limit');
  } finally {
    limitHandling = false;
  }
}

// ─── Recheck Task Bot di PR.Social My Tasks saat Jeda 1 Jam ───────────────────
let recheckRunning = false;

async function runHourlyRecheck(allowDuringFollowCooldown = false) {
  if (recheckRunning) return;
  const keepChecking = () => STATE.running && (
    (STATE.phase === 'paused' && STATE.pauseType === 'hourly') ||
    (allowDuringFollowCooldown && (STATE.igFollowLimitUntil || 0) > now())
  );
  recheckRunning = true;
  try {
    if (!keepChecking()) return;

    const cutoff = now() - DAY_MS;
    if (!Array.isArray(STATE.botTaskHistory)) STATE.botTaskHistory = [];
    const pending = STATE.botTaskHistory.filter(t => t && !t.rechecked && t.at >= cutoff);

    if (pending.length === 0) {
      STATE.recheck = {
        active: false,
        done: 0,
        total: 0,
        currentUser: '',
        summary: 'Belum ada task bot tercatat untuk direcheck.',
      };
      log('Recheck My Tasks: belum ada task bot baru yang perlu dicek.');
      await put({ botState: sanitizedState() });
      broadcastState();
      return;
    }

    STATE.recheck = {
      active: true,
      done: 0,
      total: pending.length,
      currentUser: '',
      summary: '',
    };
    log(`Jeda 1 jam: memulai recheck ${pending.length} task bot di PR.Social My Tasks...`);
    broadcastState();

    await waitForOnline();
    if (!keepChecking()) return;

    const prTabId = await ensurePrTab();
    if (!keepChecking()) return;

    try {
      await chrome.tabs.update(prTabId, { url: PR_MY_TASKS_URL });
    } catch {
      return;
    }
    await waitForTabLoad(prTabId, 18000);
    // Tunggu SPA PR.Social /my-tasks benar-benar merender daftar task (bukan hanya shell HTML)
    let listReady = !!(await waitUntil(async () => {
      return (await runInTab(prTabId, hasMyTasksLoaded)) ? true : null;
    }, 12000, 450));
    if (!keepChecking()) return;

    // Filter ke Instagram di My Tasks agar daftar lebih fokus, lalu tunggu list selesai diperbarui
    const beforeFilterSig = await runInTab(prTabId, getMyTasksPageSignature);
    const filterClicked = await runInTab(prTabId, filterMyTasksInstagram);
    if (filterClicked) {
      await waitUntil(async () => {
        const ready = await runInTab(prTabId, hasMyTasksLoaded);
        if (!ready) return null;
        const sig = await runInTab(prTabId, getMyTasksPageSignature);
        if (beforeFilterSig && sig && sig !== beforeFilterSig) return true;
        return null;
      }, 4500, 350);
      await sleep(400);
      listReady = !!(await runInTab(prTabId, hasMyTasksLoaded)) || listReady;
    }
    if (!keepChecking()) return;

    const pendingMap = new Map(pending.map(t => [t.username, t]));
    let checkedCount   = 0;
    let okCount        = 0;
    let attentionCount = 0;
    let scannedAnyRows = false;
    const maxPages     = 12;

    for (let page = 0; page < maxPages; page++) {
      if (!keepChecking()) break;
      if (pendingMap.size === 0) break;

      const targetList = Array.from(pendingMap.keys());
      const scanRes = await runInTab(prTabId, findMyTaskMatches, [targetList]);
      const matches = Array.isArray(scanRes) ? scanRes : (scanRes?.matches || []);
      if (scanRes?.rowCount > 0) scannedAnyRows = true;

      for (const username of matches) {
        if (!keepChecking()) break;
        const item = pendingMap.get(username);
        if (!item) continue;

        await waitForOnline();
        if (!keepChecking()) break;

        STATE.recheck.currentUser = username;
        broadcastState();

        const detail = await runInTab(prTabId, openMyTaskAndInspect, [username]);
        const prStatus  = detail?.status || 'Unknown';

        if (prStatus === 'Paid' || prStatus === 'On review') {
          item.rechecked = true;
          item.status = prStatus;
          okCount++;
          log(`Recheck @${username} (${prStatus}): valid & diterima PR.Social.`);
        } else if (prStatus === 'Rejected' || prStatus === 'In progress') {
          item.rechecked = true;
          item.status = prStatus;
          item.needsAttention = true;
          attentionCount++;
          log(`Recheck @${username} (${prStatus}): perlu perhatian.`);
        } else {
          item.rechecked = true;
          item.status = prStatus;
          log(`Recheck @${username} (${prStatus}): selesai dicek.`);
        }

        pendingMap.delete(username);
        checkedCount++;
        STATE.recheck.done = checkedCount;
        put({ botTaskHistory: STATE.botTaskHistory }).catch(() => {});
        broadcastState();
        await sleep(500);
      }

      if (pendingMap.size === 0) break;
      const prevSig = await runInTab(prTabId, getMyTasksPageSignature);
      const movedNext = await runInTab(prTabId, goNextMyTasksPage);
      if (!movedNext) break;
      await waitUntil(async () => {
        const sig = await runInTab(prTabId, getMyTasksPageSignature);
        return sig && sig !== prevSig ? sig : null;
      }, 6000, 350);
      await sleep(300);
    }

    // Tandai sisa yang tidak ketemu agar tidak menumpuk dan diulang terus (jika halaman memang ter-render)
    const notFoundCount = pendingMap.size;
    for (const item of pendingMap.values()) {
      item.status = 'not_found';
      if (listReady || scannedAnyRows || checkedCount > 0) {
        item.rechecked = true;
      }
    }
    put({ botTaskHistory: STATE.botTaskHistory }).catch(() => {});

    if (!keepChecking()) return;

    // Kembalikan tab PR.Social ke halaman Tasks agar siap saat jeda 1 jam selesai
    try {
      await chrome.tabs.update(prTabId, { url: PR_TASKS_URL });
      await waitForTabLoad(prTabId, 15000);
    } catch {}

    const parts = [`${okCount} valid`];
    if (attentionCount > 0) parts.push(`${attentionCount} perlu perhatian`);
    if (notFoundCount > 0) parts.push(`${notFoundCount} tidak ditemukan`);
    const summary = `Recheck selesai: ${parts.join(', ')}`;

    STATE.recheck = {
      active: false,
      done: checkedCount,
      total: pending.length,
      currentUser: '',
      summary,
    };
    log(`Recheck My Tasks selesai (${checkedCount}/${pending.length} dicek: ${parts.join(', ')}).`);
    await put({ botState: sanitizedState() });
    broadcastState();
  } finally {
    recheckRunning = false;
  }
}

function hasMyTasksLoaded() {
  try {
    const w = window.innerWidth;
    const text = (document.body.innerText || '').toLowerCase();
    if (/\b\d+\s*[-–]\s*\d+\s+(?:of|dari)\s+\d+\b/i.test(text)) return true;
    if (/no tasks?\s+(found|yet)|belum ada tugas|tidak ada tugas/i.test(text)) return true;
    return Array.from(document.querySelectorAll('button, a, div, li')).some(el => {
      const r = el.getBoundingClientRect();
      if (r.left < w * 0.18 || r.left > w * 0.65 || r.height < 36 || r.height > 160) return false;
      const t = (el.innerText || '').toLowerCase();
      return t.includes('instagram') && /\b(paid|on\s*review|in\s*progress|rejected|dibayar|terbayar|sedang\s*ditinjau|dalam\s*tinjauan|sedang\s*berjalan|dalam\s*proses|ditolak)\b/i.test(t);
    });
  } catch {
    return false;
  }
}

function getMyTasksPageSignature() {
  try {
    const w = window.innerWidth;
    const bodyTxt = document.body.innerText || '';
    const rangeMatch = bodyTxt.match(/\b\d+\s*[-–]\s*\d+\s+(?:of|dari)\s+\d+\b/i);
    const firstRow = Array.from(document.querySelectorAll('button, a, div, li')).find(el => {
      const r = el.getBoundingClientRect();
      if (r.left < w * 0.18 || r.left > w * 0.65 || r.height < 36 || r.height > 160) return false;
      const t = (el.innerText || '').toLowerCase();
      return t.includes('instagram') && /@[a-z0-9._]+/i.test(t);
    });
    const rowTxt = firstRow ? (firstRow.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 80) : '';
    return `${rangeMatch ? rangeMatch[0] : ''}|${rowTxt}`;
  } catch {
    return '';
  }
}

function filterMyTasksInstagram() {
  try {
    const w = window.innerWidth;
    const els = Array.from(document.querySelectorAll('button, a, div[role="button"], li'));
    const igFilter = els.find(el => {
      const r = el.getBoundingClientRect();
      if (r.left < w * 0.16 || r.left > w * 0.48 || r.width < 60 || r.height < 22 || r.height > 80) return false;
      return /\binstagram\b/i.test((el.textContent || '').trim());
    });
    if (igFilter) {
      igFilter.click();
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function findMyTaskMatches(targetUsernames) {
  try {
    const targetSet = new Set((targetUsernames || []).map(u => String(u).toLowerCase()));
    const w = window.innerWidth;
    const rows = Array.from(document.querySelectorAll('button, a, div, li')).filter(el => {
      const r = el.getBoundingClientRect();
      return r.left >= w * 0.18 && r.left < w * 0.64 && r.right <= w * 0.78 && r.height >= 36 && r.height <= 160;
    });
    const found = new Set();
    let rowCount = 0;
    for (const row of rows) {
      const txt = (row.innerText || '').toLowerCase();
      if (!txt.includes('instagram') || !/\b(follow|ikuti|like|suka|comment|komentar)\b/i.test(txt)) continue;
      const atMatches = txt.match(/@([a-z0-9._]+)/ig) || [];
      if (atMatches.length > 0) rowCount++;
      for (const token of atMatches) {
        const uname = token.slice(1).replace(/\.+$/, '').toLowerCase();
        if (targetSet.has(uname)) {
          found.add(uname);
        }
      }
    }
    return { matches: Array.from(found), rowCount };
  } catch {
    return { matches: [], rowCount: 0 };
  }
}

async function openMyTaskAndInspect(username) {
  try {
    const w = window.innerWidth;
    const target = '@' + String(username).toLowerCase();
    const rows = Array.from(document.querySelectorAll('button, a, div, li')).filter(el => {
      const r = el.getBoundingClientRect();
      return r.left >= w * 0.18 && r.left < w * 0.64 && r.right <= w * 0.78 && r.height >= 36 && r.height <= 160;
    });
    const row = rows.find(el => {
      const txt = (el.innerText || '').toLowerCase();
      return txt.includes('instagram') && /\b(follow|ikuti|like|suka|comment|komentar)\b/i.test(txt) && txt.includes(target);
    });
    if (!row) return null;

    row.click();

    let panelTxt = '';
    let panelEl = document.body;
    for (let i = 0; i < 10; i++) {
      await new Promise(r => setTimeout(r, 250));
      const panels = Array.from(document.querySelectorAll('div, section, aside')).filter(el => {
        const r = el.getBoundingClientRect();
        return r.left >= w * 0.55 && r.width > 200 && r.height > 180;
      });
      panelEl = panels[0] || document.body;
      panelTxt = panelEl.innerText || '';
      if (panelTxt.toLowerCase().includes(target) && /\b(paid|on\s*review|in\s*progress|rejected|dibayar|terbayar|sedang\s*ditinjau|dalam\s*tinjauan|sedang\s*berjalan|dalam\s*proses|ditolak)\b/i.test(panelTxt)) {
        break;
      }
    }

    const txt = panelTxt;
    const lower = txt.toLowerCase();

    let status = 'Unknown';
    if (/\b(?:paid|dibayar|terbayar)\b/i.test(lower)) status = 'Paid';
    else if (/on\s*review|sedang\s*ditinjau|dalam\s*tinjauan/i.test(lower)) status = 'On review';
    else if (/in\s*progress|sedang\s*berjalan|dalam\s*proses/i.test(lower)) status = 'In progress';
    else if (/\b(?:rejected|ditolak)\b/i.test(lower)) status = 'Rejected';

    let igLink = null;
    const a = panelEl.querySelector('a[href*="instagram.com"]');
    if (a) igLink = a.href;
    else {
      const m = txt.match(/(?:https?:\/\/)?(?:www\.)?instagram\.com\/[a-zA-Z0-9._]+/i);
      if (m) igLink = m[0].startsWith('http') ? m[0] : 'https://' + m[0];
    }

    const hasCheckBtn = Array.from(panelEl.querySelectorAll('button, [role="button"], a'))
      .some(b => /(check|confirm|periksa|cek|konfirmasi).*(follow|like|comment|ikuti|suka|komentar|komen)|(follow|like|comment|ikuti|suka|komentar|komen).*(check|confirm|periksa|cek|konfirmasi)/i.test(b.textContent || ''));

    return { status, igLink, hasCheckBtn };
  } catch {
    return null;
  }
}

function goNextMyTasksPage() {
  try {
    const w = window.innerWidth;
    const h = window.innerHeight;
    const isEnabled = b => b && !b.disabled && b.getAttribute('aria-disabled') !== 'true' && !b.classList.contains('disabled');

    // Cari kontainer pagination ("1-10 of 544" atau "1-10 dari 544") di kolom tengah
    const pagBar = Array.from(document.querySelectorAll('div, nav, footer, section')).find(el => {
      const r = el.getBoundingClientRect();
      if (r.left < w * 0.18 || r.right > w * 0.78 || r.height > 90) return false;
      const t = (el.innerText || '').trim();
      return /\b\d+\s*[-–]\s*\d+\s+(?:of|dari)\s+\d+\b/i.test(t) && el.querySelectorAll('button, a, [role="button"]').length >= 2;
    });

    const pool = pagBar
      ? Array.from(pagBar.querySelectorAll('button, a, [role="button"]'))
      : Array.from(document.querySelectorAll('button, a, [role="button"]')).filter(b => {
          const r = b.getBoundingClientRect();
          return r.left >= w * 0.18 && r.right <= w * 0.78 && r.top >= h * 0.35 && r.width >= 16 && r.width <= 64 && r.height >= 16 && r.height <= 64;
        });

    if (pool.length === 0) return false;

    const explicitNext = pool.find(b => {
      const txt = (b.innerText || b.textContent || '').trim();
      const lbl = (b.getAttribute('aria-label') || b.getAttribute('title') || '').toLowerCase();
      return txt === '>' || txt === '›' || /next|berikutnya|selanjutnya/.test(lbl);
    });
    if (explicitNext) {
      if (!isEnabled(explicitNext)) return false;
      explicitNext.click();
      return true;
    }

    // Pada baris [Prev (<), Next (>)] tanpa teks, tombol paling kanan adalah Next
    const ordered = pool.slice().sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
    if (ordered.length >= 2) {
      const rightmost = ordered[ordered.length - 1];
      const lbl = (rightmost.getAttribute('aria-label') || rightmost.getAttribute('title') || '').toLowerCase();
      const txt = (rightmost.innerText || rightmost.textContent || '').trim();
      if (!/prev|sebelumnya/.test(lbl) && txt !== '<' && txt !== '‹' && isEnabled(rightmost)) {
        rightmost.click();
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

async function verifyOrRefollowIg() {
  const isLimitVisible = () => {
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"], [aria-modal="true"]'));
    const dialogText = dialogs.map(d => (d.innerText || '') + ' ' + (d.textContent || '')).join(' ');
    return /try again later|we limit how often|action blocked|coba lagi nanti|tindakan diblokir|kami membatasi seberapa sering|silakan coba beberapa saat lagi|kami membatasi aktivitas tertentu/i.test(dialogText);
  };

  const getVisibleText = (el) => {
    if (!el) return '';
    const clone = el.cloneNode(true);
    clone.querySelectorAll('svg, img').forEach(n => n.remove());
    return (clone.innerText || clone.textContent || '').trim().toLowerCase();
  };

  try {
    if (isLimitVisible()) return 'rate_limited';
    const scope = document.querySelector('header') || document.querySelector('main') || document.body;
    const findBtn = (rx) => {
      const btns = Array.from(scope.querySelectorAll('button, [role="button"]'));
      return btns.find(b => {
        const txt = getVisibleText(b);
        if (!rx.test(txt)) return false;
        const r = b.getBoundingClientRect();
        if (r && r.top > 800) return false;
        return true;
      });
    };

    if (findBtn(/^(following|requested|mengikuti|diminta)$/i)) return 'already_followed';
    const followBtn = findBtn(/^(follow|follow back|ikuti|ikuti balik)$/i);
    if (!followBtn) return 'button_not_found';

    followBtn.click();
    let confirmedAt = 0;
    for (let i = 0; i < 20; i++) {
      await new Promise(r => setTimeout(r, 300));
      if (isLimitVisible()) return 'rate_limited';
      if (!findBtn(/^(follow|follow back|ikuti|ikuti balik)$/i) && findBtn(/^(following|requested|mengikuti|diminta)$/i)) {
        if (!confirmedAt) confirmedAt = Date.now();
        else if (Date.now() - confirmedAt >= 1500) return 'refollowed';
      }
    }
    if (isLimitVisible()) return 'rate_limited';
    if (!findBtn(/^(follow|follow back|ikuti|ikuti balik)$/i) && findBtn(/^(following|requested|mengikuti|diminta)$/i)) return 'refollowed';
    return 'unconfirmed';
  } catch (e) {
    return 'error:' + e.message;
  }
}

// ─── Listeners ────────────────────────────────────────────────────────────────

// Pesan dari popup atau content script
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  switch (msg.type) {
    case 'START_BOT':
      startBot().then(() => reply({ ok: true })).catch(e => reply({ ok: false, err: e.message }));
      return true;

    case 'STOP_BOT':
      stopBot('manual').then(() => reply({ ok: true })).catch(e => reply({ ok: false, err: e.message }));
      return true;

    case 'GET_STATE':
      bootReady.then(() => {
        if (STATE.running && STATE.phase === 'paused' && STATE.pauseUntil > 0 && now() >= STATE.pauseUntil) {
          resumeFromPause().then(() => reply({ ok: true, state: sanitizedState() }));
        } else {
          reply({ ok: true, state: sanitizedState() });
        }
      });
      return true;

    case 'SET_SETTINGS':
      bootReady.then(() => saveSettings(msg.settings))
        .then(s => reply({ ok: true, settings: s }))
        .catch(e => reply({ ok: false, err: e.message }));
      return true;

    case 'GET_SETTINGS':
      bootReady.then(() => {
        reply({
          ok: true,
          settings: {
            maxPerHour: userMaxPerHour,
            maxPerDay: userMaxPerDay,
            followEnabled,
            likeEnabled,
            commentEnabled,
            likeMaxPerHour,
            likeMaxPerDay,
            commentMaxPerHour,
            commentMaxPerDay,
                         minRewardEnabled,
             minRewardValue,
             withdrawEnabled: STATE.withdrawEnabled,
             withdrawMin: STATE.withdrawMin,
           },
          absMax: ABS_MAX_PER_HOUR,
          absMinDay: ABS_MIN_PER_DAY,
          absMaxDay: ABS_MAX_PER_DAY,
        });
      });
      return true;

    case 'GET_MONITOR':
      bootReady.then(() => {
        reply({ ok: true, enabled: monitorPushEnabled, token: monitorToken });
      });
      return true;

    case 'SET_MONITOR':
      bootReady.then(async () => {
        monitorPushEnabled = !!msg.enabled;
        await put({ monitorPushEnabled });
        reply({ ok: true, enabled: monitorPushEnabled });
      });
      return true;

    case 'IG_FOLLOW_DONE':
      // Dikirim oleh cs-instagram.js saat follow berhasil
      log(`Content script: follow selesai di ${sender.tab?.url}`);
      return false;

    case 'IG_TAB_HELLO':
      reply(Boolean(STATE.running && sender.tab?.id && sender.tab.id === STATE.igTabId));
      return false;

    case 'IG_LIMIT_DETECTED':
      if (STATE.running && sender.tab?.id && sender.tab.id === STATE.igTabId) {
        handleInstagramLimit(STATE.prTabId, 'Try Again Later');
      }
      return false;

    case 'CLEAR_LOGS':
      STATE.logs = [];
      put({ logs: [] }).catch(() => {});
      broadcastState();
      reply({ ok: true });
      return false;

    case 'GET_DEV_LOGS':
      bootReady.then(() => {
        reply({ ok: true, devLogsByDate });
      });
      return true;

    case 'CLEAR_DEV_LOGS':
      if (msg.date && devLogsByDate[msg.date]) {
        delete devLogsByDate[msg.date];
      } else if (!msg.date) {
        devLogsByDate = {};
      }
      put({ devLogsByDate }).catch(() => {});
      reply({ ok: true, devLogsByDate });
      return false;

    case 'OPEN_DASHBOARD':
      chrome.tabs.create({ url: chrome.runtime.getURL('dashboard.html') });
      reply({ ok: true });
      return false;

    case 'CHECK_UPDATE':
      bootReady.then(() => checkForUpdates(true))
        .then(update => reply({ ok: true, update }))
        .catch(e => reply({ ok: false, err: e.message }));
      return true;

    case 'DISMISS_UPDATE':
      bootReady.then(async () => {
        if (updateState.latestVersion) {
          updateState.dismissedVersion = updateState.latestVersion;
          await put({ updateState }).catch(() => {});
          broadcastState();
        }
        reply({ ok: true });
      });
      return true;
  }
});

// Deteksi level jaringan (HTTP 403/429 saat request follow Instagram ditolak)
if (chrome.webRequest?.onCompleted) {
  chrome.webRequest.onCompleted.addListener(
    (details) => {
      if (!STATE.running) return;
      if (details.tabId !== STATE.igTabId) return;
      if (details.statusCode === 400) {
        log(`Network error HTTP 400 pada ${details.url}`);
        return;
      }
      if (details.statusCode === 403 || details.statusCode === 429) {
        log(`Network limit terdeteksi: HTTP ${details.statusCode} pada ${details.url}`);
        handleInstagramLimit(STATE.prTabId, `HTTP ${details.statusCode}`);
      }
    },
    {
      urls: [
        'https://www.instagram.com/api/v1/*friendships*',
        'https://instagram.com/api/v1/*friendships*',
      ],
    }
  );
}

// Tab ditutup manual oleh user: hentikan bot jika tab PR.Social atau IG ditutup
chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId === STATE.prTabId) {
    STATE.prTabId = null;
    log('Tab PR.Social ditutup manual.');
  }
  if (tabId === STATE.igTabId) {
    STATE.igTabId = null;
  }
});

// Alarm watchdog tiap 1 menit + alarm presisi resume_pause + cek update berkala
chrome.alarms.create('watchdog', { periodInMinutes: 1 });
chrome.alarms.create(UPDATE_CHECK_ALARM, { delayInMinutes: 1, periodInMinutes: UPDATE_CHECK_MIN });
chrome.alarms.onAlarm.addListener(async (alarm) => {
  await bootReady;
  if (alarm.name === UPDATE_CHECK_ALARM) {
    await checkForUpdates(false);
    return;
  }
  if (alarm.name === 'resume-follow') {
    STATE.igFollowLimitUntil = 0;
    STATE.followCooldownReason = null;
    await put({ followCooldownUntil: 0, followCooldownReason: null });
    log('Cooldown Follow selesai. Task Follow aktif kembali.');
    broadcastState();
    return;
  }
  if (!STATE.running) return;
  if (alarm.name === 'resume_pause') {
    if (STATE.phase === 'paused') {
      if (now() >= STATE.pauseUntil) {
        await resumeFromPause();
      } else {
        chrome.alarms.create('resume_pause', { when: STATE.pauseUntil });
      }
    }
    return;
  }

  if (alarm.name === 'watchdog') {
    if (STATE.phase === 'paused') {
      if (STATE.pauseUntil > 0 && now() >= STATE.pauseUntil) {
        await resumeFromPause();
      } else if (STATE.pauseUntil > now()) {
        // Pastikan alarm resume_pause masih terdaftar
        const existing = await chrome.alarms.get('resume_pause');
        if (!existing) chrome.alarms.create('resume_pause', { when: STATE.pauseUntil });
      }
      return;
    }

    if (!loopRunning) {
      log('Watchdog: loop terhenti, memulai ulang...');
      loopSafe(++runId);
    }
  }
});

// Restore state, settings & history saat service worker bangun (dengan validasi cooldown presisi)
const bootReady = chrome.storage.local
  .get(['engineState', 'settings', 'followHistory', 'igActionHistory', 'earningHistory', 'earnedTotalMicro', 'botTaskHistory', 'logs', 'devLogsByDate', 'monitorPushEnabled', 'monitorToken', 'followCooldownUntil', 'followCooldownReason', 'updateState'])
  .then(async ({ engineState, settings, followHistory, igActionHistory, earningHistory, earnedTotalMicro, botTaskHistory, logs, devLogsByDate: savedDevLogs, monitorPushEnabled: savedPush, monitorToken: savedToken, followCooldownUntil: savedFcUntil, followCooldownReason: savedFcReason, updateState: savedUpdateState }) => {
    updateState = normalizeUpdateState(savedUpdateState);
    await syncExtensionBadge();
    if (!updateState.lastCheckedAt || (now() - updateState.lastCheckedAt) >= UPDATE_CHECK_MIN * 60 * 1000) {
      checkForUpdates(false).catch(() => {});
    }
    if (typeof savedFcUntil === 'number' && savedFcUntil > now()) {
      STATE.igFollowLimitUntil = savedFcUntil;
      STATE.followCooldownReason = savedFcReason || 'hourly_cap';
      chrome.alarms.create('resume-follow', { when: savedFcUntil });
    } else if (savedFcUntil) {
      put({ followCooldownUntil: 0, followCooldownReason: null }).catch(() => {});
    }
    monitorPushEnabled = savedPush === true;
    if (savedToken && typeof savedToken === 'string') {
      monitorToken = savedToken;
    } else {
      monitorToken = crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + '-' + Math.random().toString(36).slice(2);
      put({ monitorToken }).catch(() => {});
    }
    if (Array.isArray(igActionHistory)) {
      igActionTimestamps = igActionHistory;
      pruneIgActionTimestamps();
    }
    if (Array.isArray(logs) && logs.length > 0) {
      // Pertahankan log boot terbaru jika ada, lalu gabungkan dengan log tersimpan
      const bootMsgs = STATE.logs.slice();
      STATE.logs = [...bootMsgs, ...logs].slice(0, 80);
    }

    if (savedDevLogs && typeof savedDevLogs === 'object') {
      const merged = { ...savedDevLogs };
      for (const [k, arr] of Object.entries(devLogsByDate)) {
        if (Array.isArray(arr) && arr.length > 0) {
          merged[k] = [...arr, ...(Array.isArray(merged[k]) ? merged[k] : [])].slice(0, MAX_DEV_LOGS_PER_DAY);
        }
      }
      devLogsByDate = pruneDevLogs(merged);
    }
    if (Array.isArray(followHistory)) {
      STATE.followTimestamps = followHistory;
      pruneFollowTimestamps();
    }

    if (Array.isArray(botTaskHistory)) {
      const cutoff = now() - DAY_MS;
      STATE.botTaskHistory = botTaskHistory.filter(t => t && t.at >= cutoff && t.username);
    }

    if (Array.isArray(earningHistory)) {
      const cutoff = now() - 7 * DAY_MS;
      STATE.earningHistory = earningHistory.filter(e => e && e.at >= cutoff && e.micro > 0);
    }

    if (typeof earnedTotalMicro === 'number' && Number.isFinite(earnedTotalMicro) && earnedTotalMicro >= 0) {
      STATE.earnedTotalMicro = earnedTotalMicro;
    } else if (STATE.earningHistory.length > 0) {
      STATE.earnedTotalMicro = STATE.earningHistory.reduce((s, e) => s + (e.micro || 0), 0);
    }

    if (settings) {
      const q = normalizeQuotaSettings(settings.maxPerHour, settings.maxPerDay);
      userMaxPerHour = q.hour;
      userMaxPerDay  = q.day;

      if (typeof settings.minRewardEnabled === 'boolean') {
        minRewardEnabled = settings.minRewardEnabled;
      }
      if (typeof settings.minRewardValue === 'number' && Number.isFinite(settings.minRewardValue) && settings.minRewardValue >= 0) {
        minRewardValue = Number(settings.minRewardValue.toFixed(4));
      }
    }

    if (engineState?.running) {
      const savedHistory = STATE.followTimestamps;
      Object.assign(STATE, {
        running: !!engineState.running,
        phase: engineState.phase || 'idle',
        taskCount: engineState.taskCount || 0,
        errorCount: engineState.errorCount || 0,
        startedAt: engineState.startedAt || 0,
        pauseType: engineState.pauseType || null,
        pauseUntil: engineState.pauseUntil || 0,
        igFollowLimitUntil: engineState.igFollowLimitUntil || 0,
        earnedSessionMicro: engineState.earnedSessionMicro || 0,
        prTabId: engineState.prTabId ?? null,
        igTabId: engineState.igTabId ?? null,
        recheck: engineState.recheck || { active: false, done: 0, total: 0, currentUser: '', summary: '' },
        lastError: engineState.lastError || '',
      });
      if (engineState.lastIgActionAt) lastIgActionAt = engineState.lastIgActionAt;
      if (engineState.lastIgActionType) lastIgActionType = engineState.lastIgActionType;
      if (engineState.nextReadyByType && typeof engineState.nextReadyByType === 'object') {
        const rawFollowReady = engineState.nextReadyByType.follow || 0;
        nextReadyByType = {
          follow: Math.min(rawFollowReady, now() + DELAY_MAX),
          like: engineState.nextReadyByType.like || 0,
          comment: engineState.nextReadyByType.comment || 0,
          watch: engineState.nextReadyByType.watch || 0,
        };
      }
      if (savedHistory.length >= (STATE.followTimestamps?.length || 0)) {
        STATE.followTimestamps = savedHistory;
      }
      pruneFollowTimestamps();

      // Validasi prTabId dan igTabId
      if (STATE.prTabId) {
        try { await chrome.tabs.get(STATE.prTabId); } catch { STATE.prTabId = null; }
      }
      if (!STATE.prTabId) {
        try {
          const prTabs = await chrome.tabs.query({ url: 'https://pr.social/*' });
          if (prTabs.length > 0) STATE.prTabId = prTabs[0].id;
        } catch {}
      }
      if (STATE.igTabId) {
        try {
          await chrome.tabs.get(STATE.igTabId);
          // Tutup igTabId yatim saat boot jika tidak sedang di tengah aksi
          await chrome.tabs.remove(STATE.igTabId);
        } catch {}
        STATE.igTabId = null;
      }

      // Cek apakah bot sedang dalam masa jeda 1 jam / 24 jam
      if (STATE.phase === 'paused' && STATE.pauseUntil > 0) {
        if (now() >= STATE.pauseUntil) {
          await resumeFromPause('Waktu jeda selesai saat browser aktif kembali — melanjutkan...');
        } else {
          chrome.alarms.create('resume_pause', { when: STATE.pauseUntil });
          try {
            await chrome.action.setBadgeText({ text: STATE.pauseType === 'daily' ? '24H' : '1H' });
            await chrome.action.setBadgeBackgroundColor({ color: '#f59e0b' });
          } catch {}
          if (STATE.pauseType === 'hourly' && !STATE.recheck.active && !STATE.recheck.summary) {
            runHourlyRecheck().catch(e => log(`Recheck error: ${e.message}`));
          }
        }
      } else {
        STATE.phase = 'idle';
        log('Melanjutkan bot setelah service worker bangun kembali...');
        loopSafe(++runId);
      }
    }
  })
  .catch((e) => { try { log(`Error saat memulihkan state boot: ${e && e.message ? e.message : e}`, 'error'); } catch {} });

log('Service worker PR.Social IG Bot siap.');
