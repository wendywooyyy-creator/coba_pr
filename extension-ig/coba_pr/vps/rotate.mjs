/**
 * rotate.mjs — jalankan banyak akun BERGILIRAN di satu VPS.
 *
 * Hanya SATU Chromium hidup pada satu waktu. Sesudah satu giliran selesai,
 * browser ditutup (RAM kembali kosong), lalu jeda, baru akun berikutnya.
 *
 * Ini menjawab dua batas nyata:
 *   - RAM: 10 akun tidak butuh 10 Chromium, cukup 1 (≈1 GB).
 *   - Waktu review: setiap tugas masuk review, jadi tidak perlu semua akun
 *     bekerja pada menit yang sama.
 *
 * Config: vps/accounts.json
 *   [
 *     { "name": "akun1", "proxy": "", "slotMinutes": 25, "gapMinutes": 20,
 *       "maxPerHour": 6, "maxPerDay": 40 },
 *     { "name": "akun2", "proxy": "", "slotMinutes": 25, "gapMinutes": 20 }
 *   ]
 *
 * Env:
 *   ACCOUNTS=path     file config (default vps/accounts.json)
 *   LOOP=1            ulang terus dari akun pertama (default 1)
 *   SUMMARY_SEC=60
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_FILE = process.env.ACCOUNTS || path.join(here, 'accounts.json');
const LOG_DIR = path.join(here, 'logs');
const LOOP = process.env.LOOP !== '0';
const SUMMARY_SEC = Number(process.env.SUMMARY_SEC || 60);

function log(...a) {
  console.log(new Date().toISOString().slice(0, 19).replace('T', ' '), '[rotate]', ...a);
}

function readConfig() {
  if (!fs.existsSync(CONFIG_FILE)) {
    console.error('Config tidak ada:', CONFIG_FILE);
    console.error('Salin accounts.example.json menjadi accounts.json.');
    process.exit(1);
  }
  const list = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  if (!Array.isArray(list) || list.length === 0) {
    console.error('accounts.json harus berisi array akun.');
    process.exit(1);
  }
  return list;
}

const accounts = readConfig();
fs.mkdirSync(LOG_DIR, { recursive: true });

let shuttingDown = false;
let current = null;      // proses yang sedang jalan
let currentName = '';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function runSlot(account) {
  const name = String(account.name || '').replace(/[^a-zA-Z0-9_-]/g, '');
  const slotMinutes = Number(account.slotMinutes || 25);
  const out = fs.createWriteStream(path.join(LOG_DIR, name + '.log'), { flags: 'a' });
  const env = Object.assign({}, process.env, {
    ACCOUNT: name,
    PROXY: account.proxy || '',
    RUN_MINUTES: String(slotMinutes),
    QUOTA_PER_HOUR: account.maxPerHour ? String(account.maxPerHour) : '',
    QUOTA_PER_DAY: account.maxPerDay ? String(account.maxPerDay) : '',
    HEARTBEAT_SEC: process.env.HEARTBEAT_SEC || '60',
    MONITOR: '1',
  });
  log(`giliran ${name} selama ${slotMinutes} menit`);

  const proc = spawn(process.execPath, [path.join(here, 'run.mjs')], {
    env,
    cwd: here,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout.pipe(out);
  proc.stderr.pipe(out);
  current = proc;
  currentName = name;

  return new Promise((resolve) => {
    proc.on('exit', (code, signal) => {
      out.end();
      current = null;
      currentName = '';
      log(`${name} selesai (kode ${code}${signal ? ', ' + signal : ''})`);
      resolve();
    });
  });
}

async function summaryOnce() {
  const rows = [];
  for (const a of accounts) {
    const name = String(a.name || '').replace(/[^a-zA-Z0-9_-]/g, '');
    let info = null;
    try { info = JSON.parse(fs.readFileSync(path.join(here, `status.${name}.json`), 'utf8')); } catch {}
    rows.push(
      `  ${name.padEnd(10)} ` +
      (info
        ? `task=${String(info.taskCount).padEnd(4)} jam=${info.followsThisHour}/${info.maxPerHour} ` +
          `hari=${info.followsToday}/${info.maxPerDay} phase=${info.phase}` +
          (info.lastError ? ` err="${String(info.lastError).slice(0, 50)}"` : '')
        : 'belum pernah jalan')
    );
  }
  log('ringkasan:\n' + rows.join('\n'));
}

(async function main() {
  log('config:', CONFIG_FILE, '— akun:', accounts.length, '— hanya 1 browser hidup');
  setInterval(summaryOnce, SUMMARY_SEC * 1000);

  do {
    for (const account of accounts) {
      if (shuttingDown) break;
      await runSlot(account);
      if (shuttingDown) break;

      const gapMinutes = Number(account.gapMinutes ?? 20);
      if (gapMinutes > 0) {
        log(`jeda ${gapMinutes} menit (browser mati, RAM kosong)`);
        const until = Date.now() + gapMinutes * 60000;
        while (Date.now() < until && !shuttingDown) {
          await sleep(Math.min(30000, Math.max(1000, until - Date.now())));
        }
      }
    }
  } while (LOOP && !shuttingDown);

  log('semua giliran selesai.');
  process.exit(0);
})();

function stop(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`berhenti (${signal}); menutup giliran ${currentName || '-'}`);
  if (current) {
    try { current.kill('SIGTERM'); } catch {}
    setTimeout(() => process.exit(0), 20000);
  } else {
    process.exit(0);
  }
}

process.on('SIGINT', () => stop('SIGINT'));
process.on('SIGTERM', () => stop('SIGTERM'));
