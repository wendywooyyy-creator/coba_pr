// Jalankan harness di Chrome headless dan laporkan PASS/FAIL.
// Pakai:  node android/test/run-headless.mjs
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const androidRoot = path.resolve(here, '..');
const projectRoot = path.resolve(androidRoot, '..');
const PORT = 8795;
const failures = [];

function fail(msg) {
  failures.push(msg);
  console.log('FAIL ' + msg);
}
function pass(msg) {
  console.log('PASS ' + msg);
}

// ─── 1. Pemeriksaan statis ────────────────────────────────────────────────
const shimPath = path.join(androidRoot, 'app/src/main/assets/app-shim.js');
const shim = fs.readFileSync(shimPath, 'utf8');
const manifest = JSON.parse(fs.readFileSync(path.join(projectRoot, 'manifest.json'), 'utf8'));

const versionMatch = shim.match(/var ENGINE_VERSION = '([^']+)'/);
if (!versionMatch) fail('ENGINE_VERSION tidak ditemukan di app-shim.js');
else if (versionMatch[1] !== manifest.version) {
  fail('versi shim ' + versionMatch[1] + ' != manifest.json ' + manifest.version);
} else pass('versi shim = manifest.json (' + manifest.version + ')');

const md5 = (f) => crypto.createHash('md5').update(fs.readFileSync(f)).digest('hex');
const swHash = md5(path.join(projectRoot, 'sw.js'));
const engineHash = md5(path.join(androidRoot, 'app/src/main/assets/engine.js'));
if (swHash !== engineHash) fail('assets/engine.js tidak sama dengan sw.js');
else pass('assets/engine.js = sw.js');

// ─── 2. Server statis ─────────────────────────────────────────────────────
const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png'
};

const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
  const filePath = path.join(androidRoot, urlPath === '/' ? '/test/harness.html' : urlPath);
  if (!filePath.startsWith(androidRoot)) {
    res.writeHead(403).end('no');
    return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404).end('not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': types[path.extname(filePath)] || 'application/octet-stream' });
    res.end(data);
  });
});

// ─── 3. Cari Chrome ───────────────────────────────────────────────────────
const chromeCandidates = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
].filter(Boolean);
const chrome = chromeCandidates.find((p) => fs.existsSync(p));

// ─── 4. Jalankan harness ──────────────────────────────────────────────────
function runHarness() {
  return new Promise((resolve) => {
    if (!chrome) {
      resolve({ code: 1, out: 'Chrome tidak ditemukan' });
      return;
    }
    const profile = path.join(here, '.chrome-profile');
    fs.rmSync(profile, { recursive: true, force: true });
    const url = 'http://127.0.0.1:' + PORT + '/test/harness.html';
    const child = spawn(chrome, [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--user-data-dir=' + profile,
      '--virtual-time-budget=15000',
      '--dump-dom',
      url
    ], { stdio: ['ignore', 'pipe', 'pipe'] });

    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill(), 90000);
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code, out: out, err: err });
    });
  });
}

// ─── 5. Jalankan ──────────────────────────────────────────────────────────
server.listen(PORT, async () => {
  const result = await runHarness();
  server.close();
  fs.rmSync(path.join(here, '.chrome-profile'), { recursive: true, force: true });

  const m = result.out.match(/<pre id="out">([\s\S]*?)<\/pre>/);
  if (!m) {
    console.log('--- output chrome (potongan) ---');
    console.log((result.out || '').slice(0, 2000));
    console.log('--- stderr ---');
    console.log((result.err || '').slice(0, 2000));
    fail('hasil harness tidak ditemukan di DOM');
  } else {
    const text = m[1]
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, '&')
      .trim();
    console.log(text);
    text.split('\n').forEach((line) => {
      if (line.startsWith('FAIL')) fail(line.slice(5).trim());
    });
    if (!text.includes('PASS')) fail('tidak ada satu pun tes yang lulus');
  }

  console.log('');
  if (failures.length === 0) {
    console.log('SEMUA TES LULUS');
    process.exit(0);
  }
  console.log('GAGAL: ' + failures.length + ' masalah');
  process.exit(1);
});
