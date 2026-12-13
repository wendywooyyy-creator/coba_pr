# Jalankan bot di VPS

Tujuan: bot berjalan 24 jam di VPS Linux tanpa HP dan tanpa Android.

## Kenapa tidak pakai APK di VPS?

APK butuh Android. Di VPS dipakai jalur yang lebih cocok: **Chromium sungguhan +
ekstensi asli**. Ekstensi tidak diubah sama sekali, jadi semua fitur (kuota, cooldown,
screenshot, recheck) ikut berjalan.

```
Xvfb (layar virtual)
  └── Chromium (profil tersimpan) + ekstensi PR.Social IG Bot
        └── vps/run.mjs  →  buka dashboard ekstensi → kirim START_BOT → cetak status
```

## Yang sudah saya uji (di komputer ini, Windows + Chromium Playwright)

```
ekstensi aktif: lfofghmphbopbjieokclnfagmdgfnhp
monitor push: {"ok":true,"enabled":true}
START_BOT: {"ok":true}
running=true phase=clicking_start task=0 follow/jam=0/12 follow/hari=0/100 err=0
  aksi: Memeriksa halaman task PR.Social...
  aksi: Task dilewati (skip_non_ig). Menunggu 17 detik...
```

Artinya: ekstensi termuat, pesan START_BOT diterima mesin, bot benar-benar membaca
halaman pr.social, dan status terbaca kembali oleh skrip. Yang belum diuji: aksi
follow/like/komentar, karena saya tidak punya akun login.

## Syarat VPS

- Ubuntu 22.04/24.04, RAM **minimal 2 GB** (Chromium ± 1 GB), 2 vCPU.
- Paket: Docker (cara A) atau Node 20 + Chromium + Xvfb (cara B).
- IP VPS bersifat datacenter. Instagram sering menandai login dari IP seperti ini.
  Siapkan proxy residensial bila perlu (`PROXY=` di bawah).

## Cara A — Docker (paling rapi)

```bash
# di VPS
git clone <repo-anda> /opt/prbot    # atau scp folder extension-ig
cd /opt/prbot
docker compose -f vps/docker-compose.yml up -d --build
docker logs -f prbot
```

Login pertama: lihat bagian **Login sekali** di bawah, lalu
`docker compose -f vps/docker-compose.yml restart bot`.

## Cara B — Tanpa Docker

```bash
sudo apt update
sudo apt install -y nodejs npm xvfb chromium-browser
cd /opt/prbot/vps
npm install
npx playwright install chromium     # unduh Chromium yang mendukung ekstensi
```

Jalankan manual untuk uji:

```bash
xvfb-run -a node run.mjs
```

Pasang sebagai layanan supaya hidup terus:

```bash
sudo cp vps/prbot.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now prbot
journalctl -u prbot -f
```

## Login sekali (wajib)

Bot butuh sesi login pr.social dan Instagram. Ada 2 cara.

### 1. Lewat VNC (langsung di VPS)

```bash
sudo apt install -y x11vnc
Xvfb :91 -screen 0 1280x900x24 &
DISPLAY=:91 HEADLESS=0 WAIT_SEC=900 node login.mjs &
x11vnc -display :91 -forever -passwd pilih-sandi
```

Buka `vps-ip:5900` dengan VNC Viewer, login di kedua tab, tunggu skrip menyimpan
`vps/storageState.json`.

### 2. Lewat PC sendiri (lebih mudah)

```bash
# di PC (Windows/Linux), di folder proyek
cd vps
npm install
npx playwright install chromium
node login.mjs          # jendela Chrome terbuka, login, tunggu selesai
# kirim cookie ke VPS
scp storageState.json user@vps:/opt/prbot/vps/
```

`run.mjs` memuat cookie itu otomatis setiap start. Profil di `vps/profile/`
juga menyimpan sesi, jadi login tidak perlu diulang.

### 3. Penghubung otomatis: `session-sync.sh`

Cara manual di atas gampang salah (kirim ke folder salah, atau menimpa sesi baru
dengan sesi lama). Skrip ini mengurus kirim/tarik cookie per akun.

```bash
cd vps
export VPS=user@ip-vps          # tiap sesi terminal; atau tambahkan ke ~/.bashrc
export REMOTE=/opt/prbot/vps    # folder vps di server (default)

./session-sync.sh list          # lihat sesi di laptop dan di VPS
./session-sync.sh push          # laptop -> VPS (semua akun)
ACCOUNT=akun2 ./session-sync.sh push   # hanya satu akun
./session-sync.sh pull          # VPS -> laptop (sebelum login ulang!)
```

Aturan urutan supaya sesi tidak hilang:

1. `pull` dulu, supaya file di laptop sama dengan yang dipakai VPS.
2. Login di laptop: `ACCOUNT=akun1 node login.mjs`.
3. `push` ke VPS, lalu `systemctl restart prbot`.

`push` menyimpan salinan lama di `vps/session-backup/` pada VPS. Cookie juga
bertambah umur setiap bot jalan, jadi login ulang cukup ±1 bulan sekali.

## Panel kontrol web (multi akun)

`panel-server.mjs` (di folder proyek, bukan `vps/`) menjalankan dan memantau
semua akun dari satu halaman web. Port 8790, hanya `127.0.0.1`.

```bash
cd ..                       # folder proyek (manifest.json)
MAX_PARALLEL=1 node panel-server.mjs      # default: satu akun per giliran (aman)
MAX_PARALLEL=3 node panel-server.mjs      # VPS besar: 3 akun bersamaan
```

Buka `http://localhost:8790` (dari laptop: `ssh -L 8790:127.0.0.1:8790 user@vps`).

Alur tiap akun:

1. **+ Tambah akun** — isi nama (huruf/angka), proxy, kuota. Maksimal 100 akun.
2. **Login** — panel membuka browser akun itu di `pr.social` dan Instagram.
   Anda login manual. Setelah selesai, sesi disimpan ke
   `storageState.<nama>.json` dan profil `vps/profile/<nama>/`.
3. **Start** — panel menjalankan `run.mjs` untuk akun itu. Sesi dipakai ulang,
   setelan kuota akun dikirim ke ekstensi, task mulai dikerjakan.
4. **Mulai semua** — semua akun yang aktif dan punya sesi masuk antrean.
   Yang jalan bersamaan dibatasi `MAX_PARALLEL` (RAM: ±1,2 GB per browser).

Setelan per akun (klik ikon gerigi): follow/like/komen per jam dan per hari,
proxy, dan giliran (`0` = jalan terus; misal `45` = berhenti sendiri setelah
45 menit). Setelan berlaku saat akun di-start.

### Pemisahan antar akun

| Hal | Cara dipisah |
|---|---|
| Profil browser | `vps/profile/<nama>/` |
| Cookie | `vps/storageState.<nama>.json` |
| Status | `vps/status.<nama>.json` |
| Log | `vps/logs/<nama>.log` |
| Setelan kuota | dikirim per akun lewat `SETTINGS` |
| Push monitor | dimatikan (`MONITOR=0`), jadi akun tidak saling menimpa status |

Tambahan pengaman:

- Satu akun hanya boleh satu proses (`vps/run.<nama>.lock`). Proses kedua
  langsung keluar, jadi cookie tidak tertimpa.
- Start bergiliran: `START_GAP_SEC` (default 45) + acak 0–20 detik.
- Berhenti tak wajar diulang maksimal 3 kali, lalu akun ditandai bermasalah.
- Akun yang ditandai *restricted* oleh PR.Social dihentikan otomatis oleh panel.
- Akun tanpa proxy yang jalan bersamaan diberi peringatan di panel.

Catatan login di VPS tanpa layar: browser login butuh jendela. Jalankan panel
di PC, login di sana, lalu salin sesi dengan `session-sync.sh push`.

## Monitor jarak jauh

Server monitor ekstensi ikut jalan (`monitor-server.mjs`, port 8787). Jangan buka
port itu ke internet — pakai SSH tunnel:

```bash
# dari PC
ssh -L 8787:127.0.0.1:8787 user@vps
# lalu buka
http://localhost:8787
```

Dashboard menampilkan status, kuota, pipeline, dan log real-time.

## Variabel lingkungan

| Variabel | Arti |
|---|---|
| `HEARTBEAT_SEC` | jeda cetak status (default 60) |
| `PROFILE_DIR` | folder profil Chromium (menyimpan login) |
| `NO_AUTOSTART=1` | buka browser saja, bot tidak otomatis mulai |
| `PROXY` | proxy Chromium, mis. `socks5://user:pass@ip:1080` |
| `SETTINGS` | setelan kuota per akun sebagai JSON (diisi panel) |
| `MAX_PARALLEL` | jumlah browser jalan bersamaan di panel (default 3) |
| `START_GAP_SEC` | jeda minimal antar start akun (default 45 detik) |
| `PANEL_PORT` | port panel web (default 8790) |
| `PANEL_TOKEN` | token yang wajib ada di URL panel (opsional) |
| `CHROME_PATH` | path Chromium lain (default: bawaan Playwright) |
| `HEADLESS=1` | coba mode headless (ekstensi bisa gagal; pakai Xvfb lebih aman) |

Catatan: **Chrome stabil versi 137+ menolak `--load-extension`**. Karena itu
skrip memakai Chromium bawaan Playwright (versi diuji: 160). Jangan ganti ke
Google Chrome stabil terbaru.

## Penarikan otomatis (wallet)

- Di PR.Social ada menu Wallet untuk menarik hasil task.
- Bot bisa menarik otomatis bila saldo mencapai batas minimal (default $0,10).
- Atur di panel: buka Setelan akun, aktifkan "Penarikan otomatis", isi "Minimal saldo".
- Penarikan dicoba paling sering 1 kali per jam. Hasil dicatat di log akun.
- Fitur ini masih percobaan: bila tombol wallet tidak ditemukan, bot mencatat di log.
  Periksa menu Wallet di PR.Social lalu beri tahu saya bila perlu disesuaikan.

## Biaya dan batas

- VPS 2 GB: cukup untuk 1 sesi bot.
- Tidak ada jaminan Instagram menerima aktivitas dari IP VPS. Bila muncul
  "Action Blocked" terus, hentikan, ganti IP/proxy, atau turunkan kuota.
- Tetap melanggar ToS Instagram; akun bisa dibatasi.

## Banyak akun dalam satu VPS

Satu akun butuh satu profil Chromium, karena login dan `chrome.storage` disimpan
per profil. Jadi 10 akun = 10 proses Chromium.

### Ukuran nyata (saya ukur di mesin ini, 2 akun jalan bersamaan)

| Item | Hasil ukur |
|---|---|
| RAM per akun | **1,0 – 1,3 GB** (11 proses Chromium) |
| Disk per profil (baru) | 25 – 31 MB |
| CPU rata-rata | rendah, karena bot menunggu 10–18 detik antar aksi |

### Jadi berapa akun per VPS?

| RAM VPS | Akun aman |
|---|---|
| 2 GB | 1 |
| 4 GB | 2 – 3 |
| 8 GB | 5 – 6 |
| 16 GB | 10 – 12 |

Untuk 10 akun: pakai VPS 16 GB, **atau** 3 VPS kecil 4 GB (3–4 akun per VPS).
Cara kedua lebih tahan gagal dan IP-nya terpisah.

### Cara menjalankan 10 akun

1. Isi `vps/accounts.json` (contoh di `accounts.example.json`):

```json
[
  { "name": "akun1", "proxy": "" },
  { "name": "akun2", "proxy": "socks5://user:pass@ip:1080" },
  { "name": "akun3", "proxy": "" }
]
```

2. Login tiap akun sekali (cookie terpisah per akun):

```bash
ACCOUNT=akun1 node login.mjs     # login akun 1, simpan storageState.akun1.json
ACCOUNT=akun2 node login.mjs     # lalu akun 2, dan seterusnya
```

3. Jalankan semua:

```bash
node multi.mjs
```

`multi.mjs` menyalakan semua akun dengan jeda 45 detik, menyalakan ulang proses
yang mati, dan tiap menit mencetak ringkasan:

```
[multi] start akun1 pid=16020
[multi] ringkasan (2 akun)
  akun1      running=true phase=clicking_start task=0 jam=0/12 hari=0/100
  akun2      running=true phase=clicking_start task=0 jam=0/12 hari=0/100
```

Log per akun: `vps/logs/akun1.log`. Status: `vps/status.akun1.json`.

### Sesi login per akun (wajib)

Satu akun = satu file `storageState.<nama>.json` di VPS. Nama file harus sama
dengan `name` di `accounts.json` — `run.mjs` mencarinya dari situ. Tanpa file itu,
bot akan jalan dalam keadaan belum login dan `taskCount` tetap 0.

```bash
# di laptop, satu per satu
ACCOUNT=akun1 node login.mjs && ./session-sync.sh push
ACCOUNT=akun2 node login.mjs && ./session-sync.sh push
```

Cek cepat dari laptop: `./session-sync.sh list` harus menampilkan satu file per
nama di `accounts.json`.

### Batas platform

| Platform | Status |
|---|---|
| PR.Social | didukung (`cs-prsocial.js`) |
| Instagram | didukung (`cs-instagram.js`) |
| TikTok | didukung sejak versi 1.1.0 |
| YouTube | didukung sejak versi 1.1.0 |
| Kick / Discord | tidak didukung |

Task TikTok dan YouTube dibaca dari halaman `pr.social/tasks` yang sama. Aksi yang
didukung: follow/subscribe, like, komentar, dan watch (menonton 12–20 detik).

**Penting:** aksi TikTok/YouTube belum pernah diuji pada akun sungguhan. Kalau
muncul `button_not_found` di log, selector tombol di `sw.js` perlu disesuaikan
dengan tampilan situs saat itu.

## Proxy: wajib untuk banyak akun

Satu akun = satu proxy. Kode sekarang mengirim username/password proxy lewat opsi
Playwright, bukan `--proxy-server` (Chromium mengabaikan kredensial di flag itu).

```json
[
  { "name": "akun1", "proxy": "http://user:pass@1.2.3.4:8000" },
  { "name": "akun2", "proxy": "http://user2:pass2@5.6.7.8:8000" }
]
```

Saat mulai, `run.mjs` mencetak IP keluar:

```
[akun1] proxy: http://1.2.3.4:8000 (dengan login)
[akun1] IP keluar: 1.2.3.4 (lewat proxy)
```

Kalau baris IP keluar menunjukkan IP VPS, proxy tidak bekerja. Hentikan bot.
`multi.mjs` juga memberi peringatan bila ada akun tanpa proxy atau dua akun
memakai proxy yang sama.

Tidak ada jaminan "tidak terdeteksi". Yang bisa dilakukan hanya mengurangi risiko:
IP berbeda per akun, profil Chromium berbeda per akun, jeda 10–18 detik antar
aksi, dan kuota rendah di awal.

Untuk systemd, ganti `ExecStart` di `prbot.service` menjadi:

```
ExecStart=/usr/bin/xvfb-run -a --server-args="-screen 0 1280x900x24" /usr/bin/node /opt/prbot/vps/multi.mjs
```

### Hal penting untuk 10 akun

1. **Satu IP untuk 10 akun sangat berisiko.** Instagram menghubungkan akun dari IP
   dan sidik jari browser yang sama. Pakai 1 proxy residensial per akun (`proxy`).
2. **Monitor hanya untuk satu akun.** Port 8787 dipakai bersama, jadi hanya akun
   pertama yang mengirim status (`MONITOR=1`). Akun lain lihat di `logs/`.
3. **Turunkan kuota saat baru mulai.** Bot berjalan 24 jam; akumulasi 10 akun
   pada satu IP mudah memicu "Action Blocked".
4. **Batasi RAM Chromium** bila VPS tipis: `RENDERER_LIMIT=2` dan `--disable-gpu`
   sudah aktif di skrip.
5. **Jangan pakai satu profil untuk 2 akun.** Logout/login bergantian di satu
   profil akan menghapus sesi akun lain.
6. **Cek sesi sebelum menambah akun.** Kalau `status.<nama>.json` punya
   `taskCount: 0` terus, itu biasanya sesi login mati, bukan kuota habis.
   Perbaiki dengan `pull` → login → `push` untuk akun itu saja.
