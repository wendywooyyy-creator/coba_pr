/**
 * multi.mjs — jalankan banyak akun bot sekaligus di satu VPS.
 *
 * Satu akun = satu proses `node run.mjs` + satu profil Chromium sendiri.
 * Skrip ini menyalakan semua akun, memberi jeda antar start, menyalakan ulang
 * proses yang mati, dan mencetak ringkasan status.
 *
 * Config: vps/accounts.json
 *   [
 *     { "name": "akun1", "proxy": "socks5://user:pass@1.2.3.4:1080" },
 *     { "name": "akun2", "proxy": "" }
 *   ]
 *
 * Env:
 *   ACCOUNTS=path        file config (default vps/accounts.json)
 *   STAGGER_SEC=45       jeda antar start akun (detik)
 *   SUMMARY_SEC=60       jeda cetak ringkasan
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_FILE = process.env.ACCOUNTS || path.join(here, 'accounts.json');
const LOG_DIR = path.join(here, 'logs');
const STAGGER_SEC = Number(process.env.STAGGER_SEC || 45);
const SUMMARY_SEC = Number(process.env.SUMMARY_SEC || 60);

function log(...a) {
  console.log(new Date().toISOString().slice(0, 19).replace('T', ' '), '[multi]', ...a);
}

if (!fs.existsSync(CONFIG_FILE)) {
  console.error('Config tidak ada:', CONFIG_FILE);
  console.error('Salin accounts.example.json menjadi accounts.json lalu isi nama akun.');
  process.exit(1);
}

const accounts = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
if (!Array.isArray(accounts) || accounts.length === 0) {
  console.error('accounts.json harus berisi array akun.');
  process.exit(1);
}

fs.mkdirSync(LOG_DIR, { recursive: true });

const children = new Map(); // name -> { proc, restarts, startedAt }
let shuttingDown = false;

/** Peringatkan proxy kosong atau dipakai lebih dari satu akun (risiko kena limit). */
function checkProxies() {
  const seen = new Map();
  let noProxy = 0;
  for (const a of accounts) {
    const name = String(a.name || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const px = String(a.proxy || '').trim();
    if (!px) {
      noProxy++;
      continue;
    }
    if (seen.has(px)) {
      log('PERINGATAN: proxy sama dipakai', seen.get(px), 'dan', name, '— Instagram bisa menyambungkan kedua akun');
    } else {
      seen.set(px, name);
    }
  }
  if (noProxy > 0) {
    log('PERINGATAN:', noProxy, 'akun tanpa proxy — semuanya keluar lewat IP VPS yang sama');
  }
  if (noProxy === 0 && seen.size === accounts.length) {
    log('proxy: setiap akun punya proxy sendiri');
  }
}

function startAccount(account, index) {
  const name = String(account.name || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!name) return;
  const out = fs.createWriteStream(path.join(LOG_DIR, name + '.log'), { flags: 'a' });
  const env = Object.assign({}, process.env, {
    ACCOUNT: name,
    PROXY: account.proxy || '',
    // hanya akun pertama yang mengirim status ke monitor
    MONITOR: index === 0 ? '1' : '0',
    HEARTBEAT_SEC: process.env.HEARTBEAT_SEC || '60',
  });
  const proc = spawn(process.execPath, [path.join(here, 'run.mjs')], {
    env,
    cwd: here,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout.pipe(out);
  proc.stderr.pipe(out);
  log('start', name, 'pid=' + proc.pid);

  const entry = children.get(name) || { restarts: 0, startedAt: Date.now() };
  entry.proc = proc;
  children.set(name, entry);

  proc.on('exit', (code) => {
    out.end();
    if (shuttingDown) return;
    entry.restarts += 1;
    const delay = Math.min(300, 10 * entry.restarts);
    log(name, 'berhenti (kode ' + code + '), mulai ulang dalam ' + delay + ' detik');
    setTimeout(() => {
      if (!shuttingDown) startAccount(account, index);
    }, delay * 1000);
  });
}

function summary() {
  const rows = [];
  for (const [name] of children) {
    const file = path.join(here, `status.${name}.json`);
    let info = null;
    try { info = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
    rows.push(
      name.padEnd(10) +
      (info
        ? ` running=${info.running} phase=${String(info.phase).padEnd(14)} task=${info.taskCount} ` +
          `jam=${info.followsThisHour}/${info.maxPerHour} hari=${info.followsToday}/${info.maxPerDay}` +
          (info.lastError ? ` err="${String(info.lastError).slice(0, 60)}"` : '')
        : ' belum ada status')
    );
  }
  log('ringkasan (' + rows.length + ' akun)\n  ' + rows.join('\n  '));
}

// Mulai semua akun dengan jeda supaya tidak membuka 10 Chromium sekaligus
(async function boot() {
  log('config:', CONFIG_FILE, '— jumlah akun:', accounts.length);
  checkProxies();
  for (let i = 0; i < accounts.length; i++) {
    if (shuttingDown) break;
    startAccount(accounts[i], i);
    if (i < accounts.length - 1) await new Promise((r) => setTimeout(r, STAGGER_SEC * 1000));
  }
  setInterval(summary, SUMMARY_SEC * 1000);
  setTimeout(summary, 5000);
})();

function stopAll(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log('berhenti semua akun (' + signal + ')...');
  for (const [, entry] of children) {
    try { entry.proc.kill(signal === 'SIGINT' ? 'SIGINT' : 'SIGTERM'); } catch {}
  }
  setTimeout(() => process.exit(0), 12000);
}

process.on('SIGINT', () => stopAll('SIGINT'));
process.on('SIGTERM', () => stopAll('SIGTERM'));
