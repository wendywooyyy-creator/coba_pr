package com.patihramadika.prbot;

import android.content.Context;
import android.util.Base64;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;

/**
 * Sesi per situs: kunjungan terakhir, riwayat, dan akun yang pernah dipakai.
 *
 * Cookie dan localStorage WebView sudah disimpan oleh Android sendiri. Kelas
 * ini menyimpan keterangan tambahannya di berkas aplikasi:
 *   - riwayat alamat yang dibuka (host + path + judul + waktu)
 *   - akun yang pernah diisi di form login situs itu
 *
 * Kata sandi disimpan teracak (XOR + Base64), hanya di penyimpanan aplikasi
 * perangkat ini. Tidak ada yang dikirim keluar.
 */
public class SessionStore {

    private static final String TAG = "PRBot";
    private static final String FILE_NAME = "sessions.json";
    private static final int MAX_HISTORY = 40;
    private static final int MAX_LOGINS = 5;

    private final File file;
    private final JSONObject hosts = new JSONObject();
    private boolean loaded = false;

    public SessionStore(Context ctx) {
        File dir = ctx.getFilesDir();
        file = new File(dir, FILE_NAME);
        load();
    }

    /** Nama pendek host, tanpa "www." */
    public static String hostOf(String url) {
        if (url == null) return "";
        String raw = url.trim();
        if (raw.isEmpty() || raw.startsWith("about:") || raw.startsWith("data:")) return "";
        String host;
        try {
            host = new java.net.URL(raw).getHost();
        } catch (Throwable t) {
            return "";
        }
        if (host == null) return "";
        host = host.toLowerCase();
        if (host.startsWith("www.")) host = host.substring(4);
        return host;
    }

    /** "instagram.com", "tiktok.com", "youtube.com" → "Instagram", "TikTok", ... */
    public static String niceName(String host) {
        if (host == null) return "";
        String h = host.toLowerCase();
        if (h.endsWith("instagram.com")) return "Instagram";
        if (h.endsWith("tiktok.com")) return "TikTok";
        if (h.endsWith("youtube.com") || h.equals("youtu.be")) return "YouTube";
        if (h.endsWith("pr.social")) return "PR.Social";
        if (h.endsWith("twitter.com") || h.equals("x.com")) return "X";
        if (h.endsWith("facebook.com")) return "Facebook";
        if (h.endsWith("google.com")) return "Google";
        return host;
    }

    private synchronized void load() {
        if (loaded) return;
        loaded = true;
        if (!file.isFile()) return;
        try (InputStream is = new java.io.FileInputStream(file)) {
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = is.read(buf)) > 0) bos.write(buf, 0, n);
            JSONObject all = new JSONObject(new String(bos.toByteArray(), StandardCharsets.UTF_8));
            JSONObject h = all.optJSONObject("hosts");
            if (h != null) {
                for (java.util.Iterator<String> it = h.keys(); it.hasNext(); ) {
                    String k = it.next();
                    hosts.put(k, h.opt(k));
                }
            }
        } catch (Throwable t) {
            Log.e(TAG, "baca sessions.json gagal", t);
        }
    }

    private synchronized void save() {
        JSONObject all = new JSONObject();
        try {
            all.put("hosts", hosts);
            all.put("at", System.currentTimeMillis());
        } catch (Throwable ignored) {
        }
        try (FileOutputStream out = new FileOutputStream(file)) {
            out.write(all.toString().getBytes(StandardCharsets.UTF_8));
        } catch (Throwable t) {
            Log.e(TAG, "tulis sessions.json gagal", t);
        }
    }

    private JSONObject hostEntry(String host, boolean create) {
        if (host == null || host.isEmpty()) return null;
        JSONObject e = hosts.optJSONObject(host);
        if (e == null && create) {
            e = new JSONObject();
            try {
                hosts.put(host, e);
            } catch (Throwable ignored) {
            }
        }
        return e;
    }

    /** Catat kunjungan. Dipanggil setiap halaman selesai dimuat. */
    public synchronized void recordVisit(String url, String title) {
        String host = hostOf(url);
        if (host.isEmpty()) return;
        JSONObject e = hostEntry(host, true);
        if (e == null) return;
        try {
            e.put("lastUrl", url);
            e.put("lastSeen", System.currentTimeMillis());
            if (title != null && !title.trim().isEmpty()) e.put("lastTitle", title.trim());
            JSONArray hist = e.optJSONArray("history");
            if (hist == null) hist = new JSONArray();
            // hindari alamat berulang berdekatan
            if (hist.length() > 0) {
                JSONObject top = hist.optJSONObject(0);
                if (top != null && url.equals(top.optString("u"))) {
                    hist.remove(0);
                }
            }
            JSONObject item = new JSONObject();
            item.put("u", url);
            item.put("t", title == null ? "" : title);
            item.put("at", System.currentTimeMillis());
            JSONArray next = new JSONArray();
            next.put(item);
            for (int i = 0; i < hist.length() && i < MAX_HISTORY - 1; i++) next.put(hist.get(i));
            e.put("history", next);
        } catch (Throwable ignored) {
        }
        save();
    }

    /** True bila situs ini pernah dibuka atau pernah punya akun tersimpan. */
    public synchronized boolean hasSession(String host) {
        JSONObject e = hostEntry(host, false);
        if (e == null) return false;
        if (e.optLong("lastSeen", 0) > 0) return true;
        JSONArray logins = e.optJSONArray("logins");
        return logins != null && logins.length() > 0;
    }

    public synchronized boolean hasLogin(String host) {
        JSONObject e = hostEntry(host, false);
        if (e == null) return false;
        JSONArray logins = e.optJSONArray("logins");
        return logins != null && logins.length() > 0;
    }

    /** Simpan akun yang diisi di form login situs. */
    public synchronized void saveLogin(String hostIn, String user, String pass) {
        String host = hostIn == null ? "" : hostIn.toLowerCase();
        if (host.startsWith("www.")) host = host.substring(4);
        if (host.isEmpty()) return;
        if (user == null || user.trim().isEmpty()) return;
        JSONObject e = hostEntry(host, true);
        if (e == null) return;
        try {
            JSONArray logins = e.optJSONArray("logins");
            if (logins == null) logins = new JSONArray();
            JSONArray next = new JSONArray();
            JSONObject item = new JSONObject();
            item.put("user", user.trim());
            item.put("p", pass == null || pass.isEmpty() ? "" : obfuscate(pass));
            item.put("at", System.currentTimeMillis());
            next.put(item);
            for (int i = 0; i < logins.length() && next.length() < MAX_LOGINS; i++) {
                JSONObject old = logins.optJSONObject(i);
                if (old == null) continue;
                if (user.trim().equals(old.optString("user"))) continue;
                next.put(old);
            }
            e.put("logins", next);
            if (e.optLong("lastSeen", 0) == 0) e.put("lastSeen", System.currentTimeMillis());
        } catch (Throwable ignored) {
        }
        save();
        Log.i(TAG, "akun disimpan untuk " + host + ": " + user);
    }

    /** Daftar akun tersimpan untuk satu situs: "user (kata sandi tersimpan)". */
    public synchronized List<String> loginsFor(String host) {
        List<String> out = new ArrayList<>();
        JSONObject e = hostEntry(host, false);
        if (e == null) return out;
        JSONArray logins = e.optJSONArray("logins");
        if (logins == null) return out;
        for (int i = 0; i < logins.length(); i++) {
            JSONObject item = logins.optJSONObject(i);
            if (item == null) continue;
            String user = item.optString("user");
            String pass = item.optString("p");
            out.add(pass.isEmpty() ? user : user + "  (sandi tersimpan)");
        }
        return out;
    }

    public synchronized String lastUrl(String host) {
        JSONObject e = hostEntry(host, false);
        return e == null ? null : e.optString("lastUrl", null);
    }

    /** Ringkasan untuk tampilan: satu JSONObject per host. */
    public synchronized JSONArray summary() {
        JSONArray out = new JSONArray();
        List<String> keys = new ArrayList<>();
        for (java.util.Iterator<String> it = hosts.keys(); it.hasNext(); ) keys.add(it.next());
        java.util.Collections.sort(keys);
        for (String k : keys) {
            JSONObject e = hosts.optJSONObject(k);
            if (e == null) continue;
            try {
                JSONObject row = new JSONObject();
                row.put("host", k);
                row.put("name", niceName(k));
                row.put("lastUrl", e.optString("lastUrl", ""));
                row.put("lastSeen", e.optLong("lastSeen", 0));
                JSONArray logins = e.optJSONArray("logins");
                row.put("logins", logins == null ? 0 : logins.length());
                row.put("accounts", new JSONArray(loginsFor(k)));
                JSONArray hist = e.optJSONArray("history");
                row.put("history", hist == null ? new JSONArray() : hist);
                out.put(row);
            } catch (Throwable ignored) {
            }
        }
        return out;
    }

    /** Hapus keterangan sesi satu situs. Cookie situs dihapus di MainActivity. */
    public synchronized void clearHost(String host) {
        if (host == null) return;
        hosts.remove(host);
        save();
    }

    private static final String KEY = "prbot-sesi-2026";

    private static String obfuscate(String s) {
        byte[] k = KEY.getBytes(StandardCharsets.UTF_8);
        byte[] b = s.getBytes(StandardCharsets.UTF_8);
        for (int i = 0; i < b.length; i++) b[i] = (byte) (b[i] ^ k[i % k.length]);
        return Base64.encodeToString(b, Base64.NO_WRAP);
    }

    /** Buka kembali kata sandi tersimpan (dipakai untuk isi otomatis). */
    public static String reveal(String encoded) {
        if (encoded == null || encoded.isEmpty()) return "";
        try {
            byte[] k = KEY.getBytes(StandardCharsets.UTF_8);
            byte[] b = Base64.decode(encoded, Base64.NO_WRAP);
            for (int i = 0; i < b.length; i++) b[i] = (byte) (b[i] ^ k[i % k.length]);
            return new String(b, StandardCharsets.UTF_8);
        } catch (Throwable t) {
            return "";
        }
    }
}
