// Uji jalur suntikan MainActivity (shim + mesin dibungkus try/catch) di Chrome
// headless. Pakai:  node android/test/run-inject.mjs
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const androidRoot = path.resolve(here, '..');
const PORT = 8796;
const failures = [];

const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8'
};

const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
  const filePath = path.join(androidRoot, urlPath === '/' ? '/test/inject.html' : urlPath);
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

function runPage() {
  return new Promise((resolve) => {
    if (!chrome) {
      resolve({ out: '' });
      return;
    }
    const profile = path.join(here, '.chrome-profile-inject');
    fs.rmSync(profile, { recursive: true, force: true });
    const child = spawn(chrome, [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--user-data-dir=' + profile,
      '--virtual-time-budget=8000',
      '--dump-dom',
      'http://127.0.0.1:' + PORT + '/test/inject.html'
    ], { stdio: ['ignore', 'pipe', 'pipe'] });

    let out = '';
    const timer = setTimeout(() => child.kill(), 60000);
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.on('close', () => {
      clearTimeout(timer);
      resolve({ out });
    });
  });
}

server.listen(PORT, async () => {
  const result = await runPage();
  server.close();
  fs.rmSync(path.join(here, '.chrome-profile-inject'), { recursive: true, force: true });

  const m = result.out.match(/<pre id="out">([\s\S]*?)<\/pre>/);
  if (!m) {
    console.log('--- output chrome (potongan) ---');
    console.log((result.out || '').slice(0, 2000));
    failures.push('hasil uji suntikan tidak ditemukan');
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
      if (line.startsWith('FAIL')) failures.push(line.slice(5).trim());
    });
    if (!text.includes('PASS')) failures.push('tidak ada satu pun tes yang lulus');
  }

  console.log('');
  if (failures.length === 0) {
    console.log('SEMUA TES SUNTIKAN LULUS');
    process.exit(0);
  }
  console.log('GAGAL: ' + failures.length + ' masalah');
  process.exit(1);
});
