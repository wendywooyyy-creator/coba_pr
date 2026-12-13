# PR Bot — Versi Android (APK)

Folder `android/` berisi aplikasi Android yang menjalankan mesin bot dari ekstensi
(`sw.js`) di dalam WebView. Ekstensi Chrome tetap bisa dipakai seperti biasa.

## Isi

| File | Fungsi |
|---|---|
| `app/src/main/java/.../MainActivity.java` | Dua WebView + jembatan `AppBridge` ke halaman |
| `app/src/main/assets/app-shim.js` | Meniru API `chrome.*` (storage, tabs, alarms, scripting, action, notifications) di atas WebView |
| `app/src/main/assets/engine.js` | Salinan `sw.js` (mesin bot asli, tidak diubah) |
| `app/src/main/assets/` panel | Panel Mulai/Stop/kuota/log, dipasang di halaman PR.Social di dalam shadow DOM |

Cara kerja singkat:

```
WebView PR (pr.social)          WebView IG (instagram.com)
  app-shim.js  ── AppBridge ──►  evaluateJavascript + PixelCopy (screenshot)
  engine.js (sw.js)
```

- WebView PR memuat halaman, lalu `engine.js` disuntik otomatis setiap halaman selesai dimuat.
  State bot disimpan di `localStorage`, jadi setelah halaman dimuat ulang bot lanjut sendiri.
- Aksi di Instagram (follow, like, komentar, screenshot) dikirim ke WebView IG lewat jembatan.

## Build APK

Prasyarat sudah terpasang di mesin ini: JDK 17 (`~/android-tools/jdk-17.0.21.1+2`),
Android SDK (`~/android-tools/sdk`), Gradle 8.7 (`~/android-tools/gradle-8.7`).

```bash
bash android/build-apk.sh
```

Hasil: `android/app/build/outputs/apk/debug/app-debug.apk`

Skrip otomatis menyalin `sw.js` terbaru menjadi `engine.js`, jadi setelah mengubah
ekstensi cukup build ulang.

Bila memakai komputer lain: jalankan `bash android/tools-install-sdk.sh` (mengunduh
JDK/SDK) lalu sesuaikan `android/local.properties`.

## Pasang di HP

1. Salin `app-debug.apk` ke HP (kabel USB, Google Drive, atau WhatsApp sendiri).
2. Buka file APK → izinkan "Instal dari sumber tidak dikenal" bila diminta.
3. Buka aplikasi **PR Bot**.

APK ini memakai kunci debug. Untuk rilis publik, buat keystore sendiri lalu build
`assembleRelease`.

## Pakai

1. Login ke pr.social (email/Google) di tab **PR.Social**.
   - Bilah tab di bawah status menampilkan tab yang sedang terbuka, seperti browser.
     Tab situs lain (Instagram, TikTok, YouTube) hanya muncul saat task membukanya.
   - Bilah alamat di bawahnya menampilkan URL halaman yang tampil, dengan tombol
     kembali, maju, dan muat ulang.
   - Tab berpindah sendiri mengikuti situs yang dipakai task: buka task Instagram
     berarti layar pindah ke tab Instagram, task TikTok pindah ke tab TikTok.
2. Login Instagram pada saat tab Instagram pertama kali terbuka.
3. Kembali ke tab PR, tekan **▶ Mulai** di panel kanan bawah (atau tombol *Mulai* di bilah atas).
4. Bot berjalan: buka task, follow/like/komen di tab situs tugas, verifikasi, lalu ulang.
5. **■ Stop** untuk berhenti. Kuota jam/hari bisa diubah di panel (Simpan).

## Buka link lain (tab sendiri, seperti Chrome)

- Tekan chip **+** di bilah tab: tab kosong langsung terbuka dan bilah alamat
  siap diketik.
- Ketik alamat di bilah alamat (contoh `tiktok.com`, `youtube.com`), lalu tekan
  **Go** / Enter. Alamat tanpa titik dianggap pencarian Google.
- Tekan bilah alamat kapan saja untuk mengganti alamat. Isi lama tersorot, jadi
  langsung tertimpa saat Anda mengetik.
- Jumlah tab pengguna tidak dibatasi. Tombol **+** tetap di kanan, di luar
  gulungan, jadi selalu bisa ditekan. Bilah tab bergeser sendiri ke tab aktif.
  Tanda **x** di tab menutup tab itu.
- Tab pengguna memakai UA seperti Chrome di HP (tanpa tanda `wv`), karena
  Instagram dan TikTok menolak UA WebView.
- Link `instagram://`, `intent://`, dan `tel:` dibuka di aplikasi lain.
- Tab pengguna terpisah dari tab bot. Task yang sedang jalan tidak terganggu.
- Tiap tab punya tombol kembali, maju, dan muat ulang sendiri.

## Sesi disimpan

Sesi disimpan per situs. Tidak ada tombol simpan; semuanya otomatis.

- **Cookie dan localStorage** disimpan Android, lalu di-flush setelah tiap
  halaman. Login tetap ada walau aplikasi ditutup.
- **Riwayat**: 40 alamat terakhir per situs, beserta judul halaman.
- **Akun**: saat form login dikirim (tombol masuk ditekan), nama pengguna dan
  sandi disimpan ke sesi situs itu. Sandi disimpan teracak, hanya di penyimpanan
  aplikasi di HP ini.
- Saat situs bot (Instagram, TikTok, YouTube) pertama kali dibuka, aplikasi
  menampilkan pesan "Sesi ... disimpan". Login sekali di tab itu, akunnya ikut
  tersimpan.
- Tombol **Sesi** di bilah alamat menampilkan daftar situs: kunjungan terakhir,
  akun tersimpan, tombol **Buka** dan **Hapus**.
- **Hapus** membuang keterangan sesi, cookie yang bisa dihapus, dan localStorage
  situs itu. Cookie HttpOnly baru hilang setelah login ulang atau data aplikasi
  dibersihkan.

Batasan kuota, jeda antar aksi, dan cooldown 65 menit tetap sama dengan ekstensi,
karena mesinnya sama.

## Yang belum teruji

- Alur otomasi nyata di pr.social + Instagram belum dijalankan (butuh akun login).
- Login Instagram di dalam WebView bisa ditolak Instagram. Bila terjadi, login
  lewat tab IG; kalau tetap gagal, opsi berikutnya adalah Accessibility Service.
- Login Google untuk pr.social bisa diblokir di WebView. Pakai login email bila ada.
- Screenshot tab IG memakai PixelCopy; hasilnya baru bisa dipastikan di HP.
- Android bisa menghentikan app di latar belakang. Biarkan app terbuka.

## Kalau Cloudflare memblokir halaman

Gejalanya: halaman berhenti di "Just a moment...", "Attention Required",
"Access denied" (kode 1020), atau halaman kosong.

Yang sudah dilakukan aplikasi:

- WebView PR memakai UA (user agent) asli perangkat. Menyamar sebagai Chrome
  Windows membuat data browser tidak cocok dan Cloudflare menolak.
- WebView IG memakai UA desktop dengan nomor versi Chrome dari perangkat.
- Cookie disimpan setelah tiap halaman selesai dimuat (`CookieManager.flush()`).
- Bila halaman diblokir atau gagal (HTTP 403/429/503), muncul kartu di bawah
  layar dengan tombol **Ulangi**, **Buka di browser**, dan **Tutup**.

Kalau tetap diblokir:

1. Tekan **Buka di browser**, selesaikan verifikasi di Chrome, lalu kembali ke
   aplikasi dan tekan **Ulangi**.
2. Bila yang diblokir adalah `rhythm.patihramadika.workers.dev` (domain sendiri),
   matikan Bot Fight Mode atau tambah WAF *Skip* untuk host itu di dasbor
   Cloudflare.
3. Kirim kode error dan Ray ID dari halaman ke pemilik situs. Hanya pemilik
   situs yang bisa mengubah aturan challenge.

Catatan: alat di GitHub seperti FlareSolverr, Camoufox, atau `curl_cffi` bekerja
sebagai browser terpisah di server (lewat Selenium/Playwright). Alat itu tidak
bisa dipasang di dalam WebView APK, dan memakainya untuk melewati proteksi bot
milik situs orang lain melanggar aturan Cloudflare dan situs tersebut.

## Uji cepat shim (tanpa HP)

```bash
node android/test/run-headless.mjs   # jalankan semua tes di Chrome headless
node android/test/run-inject.mjs     # uji jalur suntikan shim + mesin seperti di APK
# atau manual: node android/test/serve.mjs
# lalu buka http://127.0.0.1:8791/test/harness.html
```

Runner memeriksa juga `ENGINE_VERSION` di shim sama dengan `manifest.json`, dan
`assets/engine.js` sama dengan `sw.js`. Yang diuji: panel, storage per kunci,
migrasi data lama, router pesan, executeScript (PR dan IG), status tab +
event `tabs.onUpdated`, penerusan HTTP 403/429, pembatalan eval saat tab IG
berpindah, `tabs.remove`, fetch cadangan, dan alarm.
