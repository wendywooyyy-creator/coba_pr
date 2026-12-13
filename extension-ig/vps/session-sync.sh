#!/usr/bin/env bash
# session-sync.sh — penghubung sesi login antara laptop dan VPS.
#
# Alur yang disarankan:
#   1. Di laptop:  ACCOUNT=akun1 node login.mjs   (login manual, ada layar)
#   2. Di laptop:  ./session-sync.sh push          (kirim cookie ke VPS)
#   3. Di VPS:     systemctl restart prbot         (bot memakai sesi itu)
#
# Env:
#   VPS=user@ip-vps   wajib, contoh: VPS=root@1.2.3.4
#   REMOTE=/opt/prbot/vps   folder vps di server
#   PORT=22                 port SSH
#   ACCOUNT=akun1           hanya satu akun (default: semua)
#
# Perintah:
#   push   kirim storageState.*.json dari laptop ke VPS
#   pull   tarik storageState.*.json dari VPS ke laptop
#   list   lihat file sesi di laptop dan di VPS
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
VPS="${VPS:-}"
REMOTE="${REMOTE:-/opt/prbot/vps}"
PORT="${PORT:-22}"
ACCOUNT="${ACCOUNT:-}"
ACTION="${1:-}"

if [ -z "$VPS" ]; then
  echo "VPS belum diisi. Contoh: VPS=root@1.2.3.4 $0 list" >&2
  exit 1
fi

SSH_OPTS=(-p "$PORT" -o ConnectTimeout=15)
if [ -n "${SSH_KEY:-}" ]; then
  SSH_OPTS+=(-i "$SSH_KEY")
fi

# Daftar file sesi di laptop. Hasil masuk array FILES.
# (path folder bisa berisi spasi, jadi tidak boleh pakai word splitting)
collect_local() {
  FILES=()
  local f
  if [ -n "$ACCOUNT" ]; then
    f="$HERE/storageState.$ACCOUNT.json"
    [ -f "$f" ] && FILES+=("$f")
  else
    for f in "$HERE"/storageState.*.json; do
      [ -f "$f" ] && FILES+=("$f")
    done
  fi
}

require_local() {
  collect_local
  if [ "${#FILES[@]}" = "0" ]; then
    echo "Tidak ada file sesi di laptop." >&2
    echo "Jalankan dulu: ACCOUNT=akun1 node login.mjs" >&2
    exit 1
  fi
}

do_push() {
  require_local
  echo "== backup sesi lama di VPS =="
  ssh "${SSH_OPTS[@]}" "$VPS" "mkdir -p '$REMOTE/session-backup' && cp $REMOTE/storageState.*.json '$REMOTE/session-backup/' 2>/dev/null; ls '$REMOTE/session-backup' | tail -5" || true

  for f in "${FILES[@]}"; do
    echo "== kirim $(basename "$f") =="
    scp -P "$PORT" "$f" "$VPS:$REMOTE/$(basename "$f")"
  done
  echo "Selesai. Di VPS jalankan: systemctl restart prbot"
}

do_pull() {
  local tmp
  tmp=$(mktemp -d)
  echo "== ambil sesi dari VPS =="
  scp -P "$PORT" "$VPS:$REMOTE/storageState.*.json" "$tmp/" || {
    echo "Gagal ambil. Cek REMOTE ($REMOTE) dan izin file." >&2
    rm -rf "$tmp"
    exit 1
  }
  for f in "$tmp"/storageState.*.json; do
    [ -f "$f" ] || continue
    cp "$f" "$HERE/$(basename "$f")"
    echo "  $(basename "$f")"
  done
  rm -rf "$tmp"
  echo "Selesai. File sesi VPS sudah ada di $HERE"
}

do_list() {
  collect_local
  echo "== laptop: $HERE =="
  if [ "${#FILES[@]}" = "0" ]; then
    echo "  (kosong)"
  else
    for f in "${FILES[@]}"; do
      echo "  $(date -r "$f" '+%Y-%m-%d %H:%M' 2>/dev/null || stat -c %y "$f")  $(basename "$f")"
    done
  fi
  echo "== VPS: $VPS:$REMOTE =="
  ssh "${SSH_OPTS[@]}" "$VPS" "ls -l $REMOTE/storageState.*.json 2>/dev/null | awk '{print \"  \" \$6, \$7, \$8, \$9}' || echo '  (kosong)'"
}

case "$ACTION" in
  push) do_push ;;
  pull) do_pull ;;
  list) do_list ;;
  *)
    echo "Pakai: VPS=user@ip $0 {push|pull|list}" >&2
    echo "  push  kirim cookie laptop -> VPS" >&2
    echo "  pull  tarik cookie VPS -> laptop" >&2
    echo "  list  lihat file sesi di kedua sisi" >&2
    exit 1
    ;;
esac
