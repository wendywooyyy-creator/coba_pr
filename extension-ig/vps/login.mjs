/**
 * login.mjs — login manual sekali di VPS, lalu simpan cookie.
 *
 * Di VPS tanpa layar: jalankan lewat Xvfb + VNC (lihat README), atau
 * jalankan di PC lalu salin vps/storageState.json ke VPS.
 *
 * Env:
 *   WAIT_SEC=900     berapa lama menunggu login (detik)
 *   CHROME_PATH=...  path Chromium
 *   PROFILE_DIR=...
 */
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const EXT_DIR = path.resolve(here, '..');
// Samakan ACCOUNT dengan run.mjs supaya profil & cookie masuk ke akun yang benar.
const ACCOUNT = (process.env.ACCOUNT || 'default').replace(/[^a-zA-Z0-9_-]/g, '');
const PROFILE_DIR = process.env.PROFILE_DIR || path.join(here, 'profile', ACCOUNT);
const STATE_FILE = path.join(here, `storageState.${ACCOUNT}.json`);
const WAIT_SEC = Number(process.env.WAIT_SEC || 900);

function findChromium() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  for (const c of [
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
  ]) {
    if (fs.existsSync(c)) return c;
  }
  return '';
}

async function main() {
  fs.mkdirSync(PROFILE_DIR, { recursive: true });

  const exe = findChromium();
  const opts = {
    headless: false,
    args: [
      `--disable-extensions-except=${EXT_DIR}`,
      `--load-extension=${EXT_DIR}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-blink-features=AutomationControlled',
      '--disable-dev-shm-usage',
      '--window-size=1280,850',
    ],
    ignoreDefaultArgs: ['--disable-extensions'],
    viewport: { width: 1280, height: 820 },
    locale: 'id-ID',
    timezoneId: 'Asia/Jakarta',
  };
  if (exe) opts.executablePath = exe;
  // tanpa CHROME_PATH: pakai Chromium bawaan Playwright

  const context = await chromium.launchPersistentContext(PROFILE_DIR, opts);

  if (fs.existsSync(STATE_FILE)) {
    try {
      const saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      if (Array.isArray(saved.cookies) && saved.cookies.length) await context.addCookies(saved.cookies);
    } catch {}
  }

  const pr = await context.newPage();
  await pr.goto('https://pr.social/', { waitUntil: 'domcontentloaded' }).catch(() => {});
  const ig = await context.newPage();
  await ig.goto('https://www.instagram.com/', { waitUntil: 'domcontentloaded' }).catch(() => {});

  console.log(`\nLogin sekarang di jendela browser (tab pr.social dan Instagram).`);
  console.log(`Menunggu ${WAIT_SEC} detik, lalu cookie disimpan otomatis.\n`);

  let t = 0;
  while (t < WAIT_SEC) {
    await new Promise((r) => setTimeout(r, 5000));
    t += 5;
    const prOk = await pr.evaluate(() => !/\/login|\/auth/i.test(location.pathname)).catch(() => false);
    const igOk = await ig.evaluate(() => {
      const hasLogin = !!document.querySelector('input[name="username"]');
      return !hasLogin && location.pathname === '/';
    }).catch(() => false);
    if (prOk && igOk) {
      console.log('Kedua situs tampak sudah login. Menyimpan cookie...');
      break;
    }
    if (t % 60 === 0) console.log(`  masih menunggu... ${WAIT_SEC - t} detik`);
  }

  const state = await context.storageState();
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  console.log('Cookie disimpan ke', STATE_FILE);
  await context.close();
}

main().catch((e) => {
  console.error('GAGAL:', e);
  process.exit(1);
});
