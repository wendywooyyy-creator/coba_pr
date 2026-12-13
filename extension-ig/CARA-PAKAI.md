# PR.Social IG Follow Bot — Panduan Lengkap

## Cara Pasang di Chrome / Microsoft Edge

### Chrome
1. Buka `chrome://extensions`
2. Aktifkan **Developer mode** (pojok kanan atas)
3. Klik **Load unpacked** → pilih folder `extension-ig`
4. Ekstensi muncul di toolbar

### Microsoft Edge
1. Buka `edge://extensions`
2. Aktifkan **Developer mode** (kiri bawah)
3. Klik **Load unpacked** → pilih folder `extension-ig`

---

## Cara Pakai

1. Login ke **Instagram** (`instagram.com`) di tab biasa
2. Login ke **PR.Social** (`pr.social`) di tab biasa
3. Klik ikon ekstensi di toolbar → tekan **▶ Mulai Bot**
4. Bot otomatis membuka tab PR.Social, klik Start, follow IG, lalu check — tanpa perlu interaksi manual

---

## Alur Bot (Otomatis)

```
[Mulai]
  → Buka https://pr.social/tasks?net=instagram
  → Filter task: hanya Follow Instagram
  → Klik tombol Start oranye (task pertama)
  → Ambil link instagram.com/(username)
  → Cek: task butuh bukti foto? → Cancel task (lewat "Cancel task" + "Yes, cancel it")
  → Buka tab Instagram → klik Follow
  → Tutup tab Instagram, kembali ke PR.Social
  → Klik "Check my follow"
  → Ulangi dari awal
```

---

## Web Pemantau Progres Real-Time

Tersedia **2 cara ringan** untuk memantau progres secara langsung:
1. **1-Klik langsung dari Popup**: Klik tombol **Web Monitor** di popup ekstensi untuk langsung membuka dashboard pemantau penuh (`dashboard.html`) — bisa kontrol Mulai/Hentikan, ubah kuota, lihat pipeline eksekusi, dan log terminal real-time tanpa perlu menyalakan server apa pun.
2. **Via Localhost (`http://localhost:8787`)**: Klik 2x file `start-monitor.bat` (atau jalankan `node monitor-server.mjs` di folder `extension-ig`). Server Node.js murni (0 dependencies) akan menerima stream status real-time via Server-Sent Events (SSE).

---

## Batas Aman Anti-Ban Instagram

| Parameter | Nilai |
|-----------|-------|
| Follow per jam | Dapat diatur di popup (`1–20`, default aman `12`, maks absolut `20`) |
| Follow per hari | Dapat diatur di popup (`50–200`, default `100`, selalu ≥ batas jam) |
| Delay antar aksi | 10–18 detik (acak, Sweet Spot aman anti-limit IG) |
| Delay klik tombol | 100–250 ms (humanis) |
| Tab Instagram | Dibuka → jeda lihat profil & scroll natural (3–5s) → follow → ditutup |

Jika batas per jam tercapai, bot **pause & menghitung mundur 1 jam 5 menit** (disimpan persisten menggunakan alarm browser sehingga tidak meleset meski browser/SW tidur), lalu otomatis jalan lagi. Jika batas per hari tercapai, bot **pause & menghitung mundur 24 jam penuh**, lalu otomatis lanjut setelah 24 jam berlalu.

---

## Penanganan Kasus Khusus

| Situasi | Bot Lakukan |
|---------|-------------|
| Task "Taken" (quota habis) | Skip, cari task lain |
| Task bukan Instagram | Dilewati otomatis |
| Task butuh bukti screenshot | Screenshot otomatis tab IG → inject ke file upload PR.Social → Submit |
| Task Comment Instagram | Salin teks template dari PR.Social → ketik di postingan IG → screenshot & kirim |
| Task Like Instagram | Buka postingan IG → klik Like → screenshot (jika diminta) & verifikasi |
| Limit Follow Instagram | Jeda khusus Follow 1 jam 5 menit, bot **tetap jalan mengambil task Like & Komen**! |
| Profil / Postingan sudah di-follow/like | Tetap dihitung, lanjut verifikasi |
| Tombol aksi tidak ditemukan | Dicatat error, batalkan task & lanjut |
| Rate limit kuota tercapai | Jeda otomatis (1 jam 5 menit / 24 jam), alarm bangun tepat waktu |
| Bot dimatikan lalu dinyalakan | Mulai dari langkah 1 (awal) |
| Service worker tidur (Chrome) | Watchdog alarm tiap 2 menit membangunkan |
