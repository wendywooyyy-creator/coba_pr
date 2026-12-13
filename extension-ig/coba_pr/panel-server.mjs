/**
 * panel-server.mjs — panel kontrol web untuk banyak akun PR.Social.
 *
 * Satu akun = satu profil Chromium + satu proses run.mjs.
 * Panel ini yang menyalakan/mematikan proses itu, menyimpan sesi login,
 * dan menampilkan status semua akun.
 *
 * Alur:
 *   Login  -> buka browser akun, tunggu login, simpan storageState.<nama>.json
 *   Start  -> jalankan run.mjs untuk akun itu (sesi dipakai lagi otomatis)
 *   Start semua -> semua akun yang punya sesi masuk antrean, jalan paralel
 *                  sebanyak MAX_PARALLEL (batas RAM).
 *
 * Env:
 *   PANEL_PORT=8790     port web panel (bind 127.0.0.1)
 *   MAX_PARALLEL=3      berapa akun boleh jalan bersamaan
 *   HEADLESS=1          browser tanpa layar (untuk VPS)
 *   PANEL_TOKEN=...     wajibkan token di URL (?token=xxx)
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const VPS = path.join(here, 'vps');
const ACCOUNTS_FILE = path.join(VPS, 'accounts.json');
const LOG_DIR = path.join(VPS, 'logs');
const PORT = Number(process.env.PANEL_PORT || 8790);
const MAX_ACCOUNTS = 100;
const MAX_PARALLEL = Math.max(1, Number(process.env.MAX_PARALLEL || 1));
const HEADLESS = process.env.HEADLESS === '1';
const PANEL_TOKEN = process.env.PANEL_TOKEN || '';
// Jeda antar start akun (detik). Browser tidak dibuka serentak supaya
// tidak menyerbu PR.Social/Instagram bersama-sama.
const START_GAP_SEC = Math.max(5, Number(process.env.START_GAP_SEC || 45));
const RESTART_LIMIT = 3;
const RESTART_DELAY_MS = 60000;

const NAME_RE = /^[a-zA-Z0-9_-]{1,32}$/;

const DEFAULT_SETTINGS = {
  maxPerHour: 12,
  maxPerDay: 100,
  likeMaxPerHour: 12,
  likeMaxPerDay: 100,
  commentMaxPerHour: 6,
  commentMaxPerDay: 50,
  minRewardEnabled: false,
  minRewardValue: 0.002,
  withdrawEnabled: false,
  withdrawMin: 0.1,
};

// ─── Penyimpanan akun ────────────────────────────────────────────────────────
function ensureDirs() {
  fs.mkdirSync(VPS, { recursive: true });
  fs.mkdirSync(LOG_DIR, { recursive: true });
}

function normalizeAccount(raw) {
  const a = raw && typeof raw === 'object' ? raw : {};
  const name = String(a.name || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
  const settings = { ...DEFAULT_SETTINGS, ...(a.settings || {}) };
  // kompatibel dengan accounts.json versi lama (maxPerHour di level atas)
  for (const k of Object.keys(DEFAULT_SETTINGS)) {
    if (typeof a[k] === 'number') settings[k] = a[k];
  }
  for (const k of Object.keys(DEFAULT_SETTINGS)) {
    if (k === 'minRewardEnabled' || k === 'withdrawEnabled') continue;
    const v = Number(settings[k]);
    settings[k] = k === 'minRewardValue' || k === 'withdrawMin'
      ? (Number.isFinite(v) && v >= 0 ? Number(v.toFixed(4)) : DEFAULT_SETTINGS[k])
      : Math.max(0, Math.round(v));
  }
  settings.minRewardEnabled = !!settings.minRewardEnabled;
  settings.withdrawEnabled = !!settings.withdrawEnabled;
  if (!Number.isFinite(settings.withdrawMin) || settings.withdrawMin < 0.01) settings.withdrawMin = 0.1;
  return {
    name,
    proxy: String(a.proxy || '').trim(),
    active: a.active !== false,
    slotMinutes: Math.max(0, Math.round(Number(a.slotMinutes) || 0)),
    gapMinutes: Math.max(0, Math.round(Number(a.gapMinutes) || 0)),
    settings,
    createdAt: a.createdAt || new Date().toISOString(),
  };
}

function readAccounts() {
  try {
    const arr = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8'));
    if (!Array.isArray(arr)) return [];
    return arr.map(normalizeAccount).filter(a => a.name);
  } catch {
    return [];
  }
}

function writeAccounts(list) {
  fs.writeFileSync(ACCOUNTS_FILE, JSON.stringify(list, null, 2) + '\n');
}

// ─── Proses per akun ─────────────────────────────────────────────────────────
/** name -> { child, mode: 'run'|'login', startedAt, pid } */
const procs = new Map();
/** akun yang diminta jalan (antrean + jalan) */
const desired = new Set();
/** akun yang baru dimatikan manual: jangan auto-restart */
const stopped = new Set();
const logs = new Map(); // name -> [baris]
// Jeda start: akun berikutnya menunggu sampai jam ini lewat.
const gate = { at: 0, timer: null };
const crashCounts = new Map(); // name -> jumlah berhenti tak wajar
const blocked = new Set(); // akun yang dihentikan otomatis (dibatasi / crash berulang)
const restartTimers = new Map();

function logLine(name, line) {
  const arr = logs.get(name) || [];
  arr.push(line);
  if (arr.length > 400) arr.shift();
  logs.set(name, arr);
  try {
    fs.appendFileSync(path.join(LOG_DIR, `${name}.log`), line + '\n');
  } catch {}
}

function attach(name, child, mode) {
  procs.set(name, { child, mode, startedAt: Date.now(), pid: child.pid });
  stopped.delete(name);
}

function killTree(child) {
  if (!child || child.killed) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      try { process.kill(-child.pid, 'SIGTERM'); } catch { child.kill('SIGTERM'); }
    }
  } catch {}
}

/** PID proses run.mjs untuk akun ini yang tidak dikelola panel (mis. sisa panel lama). */
function foreignRunPid(name) {
  const f = path.join(VPS, `run.${name}.lock`);
  try {
    const pid = Number(String(fs.readFileSync(f, 'utf8')).trim() || 0);
    if (!pid) return 0;
    for (const rec of procs.values()) if (rec.pid === pid) return 0;
    process.kill(pid, 0); // lempar kalau sudah mati
    return pid;
  } catch {
    return 0;
  }
}

/** Hapus lock run.<nama>.lock setelah proses dimatikan paksa. */
function removeRunLock(name) {
  try { fs.unlinkSync(path.join(VPS, `run.${name}.lock`)); } catch {}
}

function killPid(pid) {
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      process.kill(pid, 'SIGTERM');
    }
    return true;
  } catch {
    return false;
  }
}

function stopAccount(name) {
  stopped.add(name);
  desired.delete(name);
  const rt = restartTimers.get(name);
  if (rt) { clearTimeout(rt); restartTimers.delete(name); }

  const rec = procs.get(name);
  if (!rec) {
    // proses sisa dari panel lama: tetap boleh dimatikan dari sini
    const pid = foreignRunPid(name);
    if (!pid) return { ok: true, stopped: false };
    killPid(pid);
    removeRunLock(name);
    logLine(name, `[panel] proses lama (pid ${pid}) dihentikan`);
    return { ok: true, stopped: true, forced: true };
  }

  logLine(name, `[panel] proses ${rec.mode} dihentikan`);
  killTree(rec.child);
  // Proses bisa mati paksa, jadi lock dibersihkan dari sini juga.
  setTimeout(() => removeRunLock(name), 3000);
  return { ok: true, stopped: true };
}

function hasSession(name) {
  const stateFile = path.join(VPS, `storageState.${name}.json`);
  if (fs.existsSync(stateFile)) {
    try {
      const s = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (Array.isArray(s.cookies) && s.cookies.length > 0) return true;
    } catch {}
  }
  const cookiesFile = path.join(VPS, 'profile', name, 'Default', 'Cookies');
  try {
    return fs.existsSync(cookiesFile) && fs.statSync(cookiesFile).size > 2000;
  } catch {
    return false;
  }
}

function spawnAccount(name, mode) {
  const acct = readAccounts().find(a => a.name === name);
  if (!acct) return null;

  const isLogin = mode === 'login';
  const script = isLogin ? 'login.mjs' : 'run.mjs';
  const env = {
    ...process.env,
    ACCOUNT: name,
    PROFILE_DIR: path.join(VPS, 'profile', name),
    HEADLESS: isLogin ? '0' : (HEADLESS ? '1' : '0'),
  };

  if (isLogin) {
    env.WAIT_SEC = '900';
  } else {
    env.MONITOR = '0';
    env.HEARTBEAT_SEC = '20';
    env.SETTINGS = JSON.stringify(acct.settings);
    if (acct.proxy) env.PROXY = acct.proxy;
    if (acct.slotMinutes > 0) env.RUN_MINUTES = String(acct.slotMinutes);
  }

  const child = spawn(process.execPath, [path.join(VPS, script)], {
    cwd: VPS,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  });

  const prefix = `[${name}]`;
  const onData = (chunk) => {
    String(chunk).split('\n').filter(l => l.trim()).forEach(l => logLine(name, l.replace(prefix, '').trim()));
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);

  child.on('exit', (code) => {
    logLine(name, `[panel] proses ${mode} selesai (kode ${code})`);
    procs.delete(name);

    if (isLogin) { schedule(); return; }
    if (!desired.has(name) || stopped.has(name)) { schedule(); return; }

    // Keluar rapi (mis. giliran RUN_MINUTES habis): jangan diulang.
    if (code === 0) {
      desired.delete(name);
      logLine(name, '[panel] giliran selesai. Akun berhenti rapi.');
      schedule();
      return;
    }

    // Berhenti tak wajar: ulangi terbatas, jangan berputar tanpa henti.
    const n = (crashCounts.get(name) || 0) + 1;
    crashCounts.set(name, n);
    if (n >= RESTART_LIMIT) {
      blocked.add(name);
      desired.delete(name);
      logLine(name, `[panel] berhenti tak wajar ${n} kali. Akun ditandai bermasalah dan tidak diulang otomatis.`);
    } else {
      logLine(name, `[panel] berhenti tak wajar. Coba lagi dalam ${Math.round(RESTART_DELAY_MS / 1000)} detik (${n}/${RESTART_LIMIT}).`);
      const t = setTimeout(() => {
        restartTimers.delete(name);
        if (desired.has(name) && !stopped.has(name)) schedule();
      }, RESTART_DELAY_MS);
      restartTimers.set(name, t);
    }
    schedule();
  });

  attach(name, child, mode);
  logLine(name, `[panel] proses ${mode} dimulai (pid ${child.pid})`);
  return child;
}

function schedule() {
  const now = Date.now();
  let waitMs = 0;

  for (const name of [...desired]) {
    if (procs.size >= MAX_PARALLEL) break;
    if (procs.has(name) || blocked.has(name)) continue;

    // Jeda antar start: satu akun per giliran, plus acak 0–20 detik.
    if (now < gate.at) { waitMs = gate.at - now; break; }

    const child = spawnAccount(name, 'run');
    if (!child) continue;
    gate.at = Date.now() + (START_GAP_SEC + Math.floor(Math.random() * 20)) * 1000;
  }

  if (waitMs > 0) {
    if (gate.timer) clearTimeout(gate.timer);
    gate.timer = setTimeout(() => { gate.timer = null; schedule(); }, waitMs);
  }
}

/**
 * Pengawas: hentikan akun yang ditandai dibatasi PR.Social, dan catat
 * akun yang jalan tanpa proxy. Dijalankan tiap 10 detik.
 */
function watchdog() {
  for (const name of [...procs.keys()]) {
    const rec = procs.get(name);
    if (!rec || rec.mode !== 'run') continue;
    const st = readStatus(name);
    if (!st || st.restricted !== true) continue;
    const age = Date.now() - Date.parse(st.at || 0);
    if (!Number.isFinite(age) || age < 0 || age > 10 * 60000) continue;

    logLine(name, '[panel] PR.Social menandai akun ini dibatasi. Bot dihentikan otomatis.');
    blocked.add(name);
    stopAccount(name);
  }
}

// ─── Status ──────────────────────────────────────────────────────────────────
function readStatus(name) {
  try {
    return JSON.parse(fs.readFileSync(path.join(VPS, `status.${name}.json`), 'utf8'));
  } catch {
    return null;
  }
}

function accountView(a) {
  const p = procs.get(a.name);
  const st = readStatus(a.name);
  // Data status lebih tua dari 2 menit saat akun tidak jalan = data lama.
  const ageMs = st ? Date.now() - Date.parse(st.at || 0) : Infinity;
  const statusStale = !!st && !p && (!Number.isFinite(ageMs) || ageMs > 120000);
  return {
    name: a.name,
    proxy: a.proxy,
    active: a.active,
    slotMinutes: a.slotMinutes,
    settings: a.settings,
    hasSession: hasSession(a.name),
    mode: p ? p.mode : '',
    pid: p ? p.pid : 0,
    startedAt: p ? p.startedAt : 0,
    queued: desired.has(a.name) && !p,
    stalePid: p ? 0 : foreignRunPid(a.name),
    blocked: blocked.has(a.name),
    statusStale,
    crashes: crashCounts.get(a.name) || 0,
    hasProxy: !!a.proxy,
    status: st,
    log: (logs.get(a.name) || []).slice(-25),
  };
}

/** Peringatan keamanan antar akun untuk ditampilkan di panel. */
function buildWarnings(accounts, views) {
  const warnings = [];
  const runningNoProxy = views.filter(v => v.mode === 'run' && !v.hasProxy);
  if (runningNoProxy.length > 1) {
    warnings.push({
      kind: 'proxy',
      text: runningNoProxy.length + ' akun jalan tanpa proxy (' + runningNoProxy.map(v => v.name).join(', ') +
        '). Semua keluar dari IP yang sama, jadi akun bisa saling dikaitkan Instagram. Isi proxy per akun.',
    });
  }
  const noSessionRunning = views.filter(v => v.queued && !v.hasSession);
  if (noSessionRunning.length) {
    warnings.push({ kind: 'session', text: noSessionRunning.length + ' akun antre tanpa sesi login dan akan dilewati.' });
  }
  const blockedCount = views.filter(v => v.blocked).length;
  if (blockedCount) {
    warnings.push({ kind: 'blocked', text: blockedCount + ' akun ditandai bermasalah/dibatasi dan tidak dijalankan otomatis.' });
  }
  return warnings;
}

// ─── HTTP ────────────────────────────────────────────────────────────────────
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.json': 'application/json; charset=utf-8' };

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > 1e6) req.destroy(); });
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch { resolve({}); }
    });
  });
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const p = u.pathname;
  const tokenOk = !PANEL_TOKEN || u.searchParams.get('token') === PANEL_TOKEN;

  // API
  if (p.startsWith('/api/')) {
    if (!tokenOk) return json(res, 403, { ok: false, error: 'token salah' });

    if (req.method === 'GET' && p === '/api/state') {
      const accounts = readAccounts().map(accountView);
      return json(res, 200, {
        ok: true,
        accounts,
        warnings: buildWarnings(readAccounts(), accounts),
        startGapSec: START_GAP_SEC,
        maxParallel: MAX_PARALLEL,
        maxAccounts: MAX_ACCOUNTS,
        headless: HEADLESS,
        running: procs.size,
        desired: [...desired],
        serverTime: new Date().toISOString(),
        vpsDir: VPS,
      });
    }

    if (req.method === 'POST' && p === '/api/accounts') {
      const body = await readBody(req);
      const name = String(body.name || '').trim();
      if (!NAME_RE.test(name)) return json(res, 400, { ok: false, error: 'Nama akun hanya huruf, angka, _ dan - (maks 32).' });
      const list = readAccounts();
      if (list.some(a => a.name === name)) return json(res, 409, { ok: false, error: 'Nama akun sudah dipakai.' });
      if (list.length >= MAX_ACCOUNTS) return json(res, 400, { ok: false, error: `Batas ${MAX_ACCOUNTS} akun sudah penuh.` });
      const acct = normalizeAccount({ ...body, name, createdAt: new Date().toISOString() });
      list.push(acct);
      writeAccounts(list);
      return json(res, 200, { ok: true, account: accountView(acct) });
    }

    const m = p.match(/^\/api\/accounts\/([^/]+)(?:\/(login|start|stop|logs))?$/);
    if (m) {
      const name = decodeURIComponent(m[1]).replace(/[^a-zA-Z0-9_-]/g, '');
      const action = m[2] || '';
      const list = readAccounts();
      const idx = list.findIndex(a => a.name === name);
      if (idx < 0) return json(res, 404, { ok: false, error: 'Akun tidak ada.' });

      if (req.method === 'PATCH' && !action) {
        const body = await readBody(req);
        const cur = list[idx];
        const merged = normalizeAccount({
          ...cur,
          ...body,
          name,
          settings: { ...cur.settings, ...(body.settings || {}) },
          createdAt: cur.createdAt,
        });
        list[idx] = merged;
        writeAccounts(list);
        return json(res, 200, { ok: true, account: accountView(merged) });
      }

      if (req.method === 'DELETE' && !action) {
        if (procs.has(name)) return json(res, 400, { ok: false, error: 'Stop akun dulu sebelum dihapus.' });
        desired.delete(name);
        list.splice(idx, 1);
        writeAccounts(list);
        return json(res, 200, { ok: true });
      }

      if (req.method === 'POST' && action === 'login') {
        if (procs.has(name)) return json(res, 400, { ok: false, error: 'Akun ini sedang dipakai proses lain.' });
        if (foreignRunPid(name)) return json(res, 400, { ok: false, error: 'Masih ada proses lama untuk akun ini. Klik Stop dulu.' });
        if (procs.size >= MAX_PARALLEL) return json(res, 400, { ok: false, error: `Sudah ${procs.size} browser jalan (batas ${MAX_PARALLEL}). Stop satu dulu.` });
        stopped.delete(name);
        desired.delete(name);
        spawnAccount(name, 'login');
        return json(res, 200, { ok: true, mode: 'login' });
      }

      if (req.method === 'POST' && action === 'start') {
        if (procs.has(name)) return json(res, 400, { ok: false, error: 'Akun ini sudah jalan.' });
        if (foreignRunPid(name)) return json(res, 400, { ok: false, error: 'Masih ada proses lama untuk akun ini. Klik Stop dulu, lalu Start lagi.' });
        if (!hasSession(name)) return json(res, 400, { ok: false, error: 'Belum ada sesi login. Klik Login dulu.' });
        stopped.delete(name);
        blocked.delete(name);
        crashCounts.delete(name);
        desired.add(name);
        schedule();
        return json(res, 200, { ok: true, queued: !procs.has(name), startGapSec: START_GAP_SEC });
      }

      if (req.method === 'POST' && action === 'stop') {
        return json(res, 200, stopAccount(name));
      }

      if (req.method === 'GET' && action === 'logs') {
        return json(res, 200, { ok: true, lines: logs.get(name) || [] });
      }
    }

    if (req.method === 'POST' && p === '/api/bot/start') {
      const accounts = readAccounts();
      const skipped = [];
      const blockedNames = [];
      for (const a of accounts) {
        if (!a.active) continue;
        if (blocked.has(a.name)) { blockedNames.push(a.name); continue; }
        if (!hasSession(a.name)) { skipped.push(a.name); continue; }
        if (procs.has(a.name)) continue;
        stopped.delete(a.name);
        desired.add(a.name);
      }
      schedule();
      return json(res, 200, {
        ok: true,
        desired: [...desired],
        skipped,
        blocked: blockedNames,
        startGapSec: START_GAP_SEC,
        maxParallel: MAX_PARALLEL,
      });
    }

    if (req.method === 'POST' && p === '/api/bot/stop') {
      for (const name of [...desired]) stopAccount(name);
      for (const name of [...procs.keys()]) stopAccount(name);
      return json(res, 200, { ok: true });
    }

    return json(res, 404, { ok: false, error: 'Not found' });
  }

  // Halaman statis
  const file = p === '/' ? 'panel.html' : p.replace(/^\//, '');
  const full = path.join(here, file);
  if (!full.startsWith(here) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    return res.end('Not found');
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  fs.createReadStream(full).pipe(res);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[Panel] http://localhost:${PORT}`);
  console.log(`[Panel] folder kerja: ${VPS}`);
  console.log(`[Panel] maksimal ${MAX_PARALLEL} browser jalan bersamaan, batas ${MAX_ACCOUNTS} akun`);
  console.log(`[Panel] jeda antar start akun: ${START_GAP_SEC}–${START_GAP_SEC + 20} detik`);
  if (HEADLESS) console.log('[Panel] mode HEADLESS=1 (tanpa layar)');
  if (!PANEL_TOKEN) console.log('[Panel] tanpa token. Untuk VPS, pakai tunnel SSH, jangan buka ke internet.');
});

const watchdogTimer = setInterval(watchdog, 10000);

function shutdown() {
  clearInterval(watchdogTimer);
  for (const name of [...procs.keys()]) stopAccount(name);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
