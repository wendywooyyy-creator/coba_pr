/**
 * run.mjs — jalankan ekstensi PR.Social IG Bot di VPS (Linux) atau PC.
 *
 * Cara kerja:
 *   1. Buka Chrome (headed di dalam Xvfb pada VPS) dengan ekstensi dimuat.
 *   2. Ambil ID ekstensi dari service worker.
 *   3. Buka halaman dashboard ekstensi, lalu kirim pesan START_BOT.
 *   4. Setiap menit cetak status bot ke log, dan tulis vps/status.json.
 *
 * Env:
 *   HEADLESS=1        pakai mode headless (ekstensi butuh Chrome >= 112)
 *   CHROME_PATH=...   path Chromium/Chrome (default: deteksi otomatis)
 *   PROFILE_DIR=...   folder profil (menyimpan login)
 *   NO_AUTOSTART=1    buka browser saja, jangan mulai bot
 *   HEARTBEAT_SEC=60  jeda cetak status
 */
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const EXT_DIR = path.resolve(here, '..');                 // folder ekstensi (manifest.json)
// Satu akun = satu profil Chromium = satu proses run.mjs.
// Pakai ACCOUNT=nama untuk menjalankan beberapa akun sekaligus.
const ACCOUNT = (process.env.ACCOUNT || 'default').replace(/[^a-zA-Z0-9_-]/g, '');
const PROFILE_DIR = process.env.PROFILE_DIR || path.join(here, 'profile', ACCOUNT);
const STATE_FILE = path.join(here, `storageState.${ACCOUNT}.json`);
const STATUS_FILE = path.join(here, `status.${ACCOUNT}.json`);

const HEADLESS = process.env.HEADLESS === '1';
const NO_AUTOSTART = process.env.NO_AUTOSTART === '1';
const HEARTBEAT_SEC = Number(process.env.HEARTBEAT_SEC || 60);
const LOCK_FILE = path.join(here, `run.${ACCOUNT}.lock`);

/** Cek apakah PID masih hidup (dipakai untuk mendeteksi proses ganda). */
function pidAlive(pid) {
  if (!pid || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Satu akun hanya boleh punya satu proses. Dua proses dengan profil yang
 * sama akan saling menimpa cookie dan file status.
 */
function acquireLock() {
  if (fs.existsSync(LOCK_FILE)) {
    const pid = Number(String(fs.readFileSync(LOCK_FILE, 'utf8')).trim() || 0);
    if (pidAlive(pid)) {
      log(`akun ini sudah dijalankan proses lain (pid ${pid}). Keluar supaya tidak bentrok.`);
      process.exit(1);
    }
  }
  fs.writeFileSync(LOCK_FILE, String(process.pid));
}

function releaseLock() {
  try {
    const pid = Number(String(fs.readFileSync(LOCK_FILE, 'utf8')).trim() || 0);
    if (pid === process.pid) fs.unlinkSync(LOCK_FILE);
  } catch {}
}

function log(...args) {
  console.log(new Date().toISOString().slice(0, 19).replace('T', ' '), `[${ACCOUNT}]`, ...args);
}

/**
 * Ubah PROXY jadi opsi proxy Playwright.
 * Chromium mengabaikan user:pass di --proxy-server, jadi kredensial harus
 * dikirim lewat opsi `proxy` (Playwright mengurus autentikasinya).
 * Contoh yang didukung: http://user:pass@ip:8080, socks5://user:pass@ip:1080
 */
function parseProxy(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const withScheme = /^[a-z0-9]+:\/\//i.test(s) ? s : 'http://' + s;
  try {
    const u = new URL(withScheme);
    const opt = { server: `${u.protocol}//${u.hostname}${u.port ? ':' + u.port : ''}` };
    if (u.username) opt.username = decodeURIComponent(u.username);
    if (u.password) opt.password = decodeURIComponent(u.password);
    return opt;
  } catch {
    return { server: s };
  }
}

function findChromium() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const candidates = [
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/opt/google/chrome/chrome',
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return ''; // biarkan Playwright pakai channel bawaan
}

async function main() {
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  acquireLock();
  process.on('exit', releaseLock);

  const args = [
    `--disable-extensions-except=${EXT_DIR}`,
    `--load-extension=${EXT_DIR}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-blink-features=AutomationControlled',
    '--disable-dev-shm-usage',
    '--window-size=1280,850',
    // hemat RAM/CPU di VPS tanpa GPU
    '--disable-gpu',
    '--mute-audio',
    '--disable-features=Translate,MediaRouter,OptimizationHints,AcceptCHFrame',
  ];
  if (process.env.NO_SANDBOX === '1') args.push('--no-sandbox', '--disable-setuid-sandbox');
  if (process.env.RENDERER_LIMIT) args.push(`--renderer-process-limit=${Number(process.env.RENDERER_LIMIT) || 2}`);

  // Proxy opsional (mis. proxy residensial supaya IP tidak dicurigai Instagram).
  // Kredensial TIDAK boleh masuk --proxy-server; pakai opsi proxy di bawah.
  // contoh: PROXY=socks5://user:pass@1.2.3.4:1080
  const proxyOpt = parseProxy(process.env.PROXY);

  const exe = findChromium();
  const launchOpts = {
    headless: HEADLESS,
    args,
    ignoreDefaultArgs: ['--disable-extensions'],
    viewport: { width: 1280, height: 820 },
    locale: 'id-ID',
    timezoneId: 'Asia/Jakarta',
  };
  if (proxyOpt) {
    launchOpts.proxy = proxyOpt;
    log('proxy:', proxyOpt.server, proxyOpt.username ? '(dengan login)' : '(tanpa login)');
  } else {
    log('proxy: TIDAK DIPAKAI — semua akun keluar lewat IP VPS ini');
  }
  if (exe) launchOpts.executablePath = exe;
  // tanpa CHROME_PATH: pakai Chromium bawaan Playwright (mendukung --load-extension)

  log('membuka Chrome, ekstensi:', EXT_DIR);
  const context = await chromium.launchPersistentContext(PROFILE_DIR, launchOpts);

  // Pulihkan cookie login sebelumnya (opsional)
  if (fs.existsSync(STATE_FILE)) {
    try {
      const saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      if (Array.isArray(saved.cookies) && saved.cookies.length) {
        await context.addCookies(saved.cookies);
        log('cookie login dimuat dari storageState.json (' + saved.cookies.length + ')');
      }
    } catch (e) {
      log('storageState.json tidak terbaca:', e.message);
    }
  }

  // Cek IP keluar: bukti proxy benar-benar dipakai (bukan IP VPS)
  try {
    const ipPage = await context.newPage();
    await ipPage.goto('https://api.ipify.org?format=json', { waitUntil: 'domcontentloaded', timeout: 20000 });
    const txt = (await ipPage.evaluate(() => document.body.innerText)) || '';
    const ip = (txt.match(/\d{1,3}(?:\.\d{1,3}){3}/) || [])[0] || '?';
    log('IP keluar:', ip, proxyOpt ? '(lewat proxy)' : '(IP VPS — tanpa proxy)');
    await ipPage.close();
  } catch (e) {
    log('cek IP gagal:', e.message, '— periksa kembali proxy');
  }

  // Cek sesi PR.Social. Kalau belum login, bot hanya akan berputar tanpa hasil.
  try {
    const check = await context.newPage();
    await check.goto('https://pr.social/tasks', { waitUntil: 'domcontentloaded', timeout: 25000 });
    const needLogin = await check.evaluate(() => {
      const path = location.pathname.toLowerCase();
      return /login|auth|signin/.test(path) || !!document.querySelector('input[type="password"]');
    });
    log(needLogin
      ? 'SESI PR.SOCIAL BELUM VALID — pakai tombol Login di panel sebelum Start.'
      : 'sesi PR.Social: tampak sudah login');
    await check.close();
  } catch (e) {
    log('cek sesi gagal:', e.message);
  }

  // ID ekstensi dari service worker
  const sw = context.serviceWorkers()[0] || (await context.waitForEvent('serviceworker', { timeout: 30000 }));
  const extId = new URL(sw.url()).host;
  log('ekstensi aktif:', extId);

  // Halaman kontrol (halaman ekstensi, jadi punya akses chrome.runtime)
  let page = await context.newPage();
  const openControl = async () => {
    page = await context.newPage();
    await page.goto(`chrome-extension://${extId}/dashboard.html`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    return page;
  };
  await openControl();

  const send = (msg) =>
    page.evaluate((m) => new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(m, (reply) => resolve(reply ?? null));
      } catch (e) {
        resolve({ ok: false, err: String(e && e.message ? e.message : e) });
      }
    }), msg);

  // Setelan khusus akun ini (dikirim panel web sebagai JSON)
  const set = {};
  if (process.env.SETTINGS) {
    try {
      const parsed = JSON.parse(process.env.SETTINGS);
      const keys = ['maxPerHour', 'maxPerDay', 'likeMaxPerHour', 'likeMaxPerDay',
        'commentMaxPerHour', 'commentMaxPerDay', 'minRewardEnabled', 'minRewardValue',
        'withdrawEnabled', 'withdrawMin'];
      for (const k of keys) if (parsed[k] !== undefined) set[k] = parsed[k];
    } catch (e) {
      log('SETTINGS tidak terbaca:', e.message);
    }
  }
  // Kuota lama (mis. dari rotate.mjs)
  if (process.env.QUOTA_PER_HOUR) set.maxPerHour = Number(process.env.QUOTA_PER_HOUR);
  if (process.env.QUOTA_PER_DAY) set.maxPerDay = Number(process.env.QUOTA_PER_DAY);
  if (Object.keys(set).length) {
    const res = await send({ type: 'SET_SETTINGS', settings: set });
    log('setelan akun:', JSON.stringify(res && res.settings));
  }

  // Monitor hanya untuk satu akun. Beberapa akun yang push ke port 8787
  // akan saling menimpa status. Tetap aktif walau NO_AUTOSTART=1, supaya
  // dashboard bisa dipakai tanpa menjalankan task.
  if (process.env.MONITOR === '1') {
    const res = await send({ type: 'SET_MONITOR', enabled: true });
    log('monitor push:', JSON.stringify(res));
  }

  if (!NO_AUTOSTART) {
    const started = await send({ type: 'START_BOT' });
    log('START_BOT:', JSON.stringify(started));
  } else {
    log('NO_AUTOSTART=1 — bot tidak dimulai otomatis');
  }

  let lastLine = '';
  const heartbeat = async () => {
    try {
      if (page.isClosed()) await openControl();
      const state = await page.evaluate(() => new Promise((resolve) => {
        try {
          chrome.runtime.sendMessage({ type: 'GET_STATE' }, (reply) => resolve(reply && reply.state ? reply.state : null));
        } catch {
          resolve(null);
        }
      }));
      if (!state) return;
      const info = {
        at: new Date().toISOString(),
        running: !!state.running,
        phase: state.phase,
        taskCount: state.taskCount,
        errorCount: state.errorCount,
        followsThisHour: state.followsThisHour,
        followsToday: state.followsToday,
        maxPerHour: state.maxPerHour,
        maxPerDay: state.maxPerDay,
        pauseUntil: state.pauseUntil,
        lastAction: state.lastAction,
        lastError: state.lastError,
        // Ringkasan akun dari dashboard PR.Social (null bila belum terbaca)
        balanceUsd: state.worker?.balanceUsd ?? null,
        todayUsd: state.worker?.todayUsd ?? null,
        todayTasks: state.worker?.todayTasks ?? null,
        onReviewUsd: state.worker?.onReviewUsd ?? null,
        onReviewTasks: state.worker?.onReviewTasks ?? null,
        paidUsd: state.worker?.paidUsd ?? null,
        paidCount: state.worker?.paidCount ?? null,
        restricted: !!state.worker?.restricted,
        restrictedText: state.worker?.restrictedText || '',
        // Penarikan otomatis
        withdrawEnabled: !!state.withdrawEnabled,
        withdrawMin: state.withdrawMin ?? 0.1,
        lastWithdrawAt: state.lastWithdrawAt || 0,
        lastWithdrawResult: state.lastWithdrawResult || '',
      };
      fs.writeFileSync(STATUS_FILE, JSON.stringify(info, null, 2));
      const line = `running=${info.running} phase=${info.phase} task=${info.taskCount} ` +
        `follow/jam=${info.followsThisHour}/${info.maxPerHour} follow/hari=${info.followsToday}/${info.maxPerDay} ` +
        `err=${info.errorCount}`;
      if (line !== lastLine) {
        log(line);
        lastLine = line;
      }
      if (info.lastError) log('  error terakhir:', info.lastError);
      if (state.logs && state.logs[0]) log('  aksi:', state.logs[0].time, state.logs[0].msg);
    } catch (e) {
      log('heartbeat gagal:', e.message);
    }
  };

  setInterval(heartbeat, Math.max(10, HEARTBEAT_SEC) * 1000);
  await heartbeat();

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    log('menutup browser...');
    try {
      if (page && !page.isClosed()) {
        await page.evaluate(() => new Promise((resolve) => {
          try {
            chrome.runtime.sendMessage({ type: 'STOP_BOT' }, () => resolve());
          } catch {
            resolve();
          }
        }));
      }
    } catch {}
    try {
      const state = await context.storageState();
      fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
      log('cookie login disimpan ke ' + path.basename(STATE_FILE));
    } catch {}
    await context.close();
    releaseLock();
    process.exit(0);
  };

  // Batas waktu satu giliran; setelah itu bot dihentikan rapi (dipakai rotate.mjs)
  const runMin = Number(process.env.RUN_MINUTES || 0);
  if (runMin > 0) {
    log(`giliran akun ini ${runMin} menit, lalu berhenti rapi`);
    setTimeout(() => shutdown(), runMin * 60000);
  }

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  context.on('close', () => {
    if (closing) return; // penutupan yang kita minta sendiri, bukan crash
    log('browser tertutup tak terduga. Keluar.');
    releaseLock();
    process.exit(1);
  });
}

main().catch((e) => {
  console.error('GAGAL:', e);
  process.exit(1);
});
