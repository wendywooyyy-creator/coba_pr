package com.patihramadika.prbot;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.net.Uri;
import android.graphics.Bitmap;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.Message;
import android.util.Base64;
import android.util.Log;
import android.view.PixelCopy;
import android.view.View;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/**
 * PR Bot — host Android untuk mesin bot ekstensi.
 *
 * Tiga WebView:
 *   prWeb   = https://pr.social (mesin bot disuntik ke halaman ini)
 *   igWeb   = tab bot: Instagram/TikTok/YouTube (dikendalikan lewat AppBridge)
 *   userTabs = tab bebas (bisa beberapa, seperti tab di Chrome)
 *
 * Sesi tiap situs (cookie, riwayat, akun) disimpan SessionStore.
 *
 * Mesin bot (assets/engine.js) adalah versi sw.js ekstensi dengan shim chrome.*
 * (assets/app-shim.js) sehingga logika asli berjalan tanpa diubah.
 */
public class MainActivity extends Activity {

    private static final String TAG = "PRBot";
    private static final String PR_START_URL = "https://pr.social/tasks";

    /**
     * UA desktop untuk WebView Instagram. Selektor mesin bot ditulis untuk tata
     * letak desktop Instagram, jadi UA mobile akan mematahkannya.
     *
     * Nomor versi Chrome diambil dari WebView perangkat, bukan angka tetap.
     * UA Windows dengan versi Chrome lama berbeda dengan data browser yang
     * dikirim WebView, dan selisih itu dibaca Cloudflare sebagai tanda bot.
     * WebView PR memakai UA asli perangkat (lihat setupWebView).
     */
    private String desktopUa = "";

    /**
     * Deteksi halaman Cloudflare (challenge, blokir, atau error) di dokumen
     * yang selesai dimuat. Mengembalikan 'cf' bila cocok.
     */
    private static final String CF_PROBE_JS =
            "(function(){try{"
                    + "if(document.querySelector('#cf-wrapper,#challenge-form,#cf-challenge-running,"
                    + ".cf-error-details,#cf-error-details,#challenge-stage'))return 'cf';"
                    + "var t=document.title||'';"
                    + "if(/just a moment|attention required|verify you are human|"
                    + "checking your browser|access denied|access blocked/i.test(t))return 'cf';"
                    // Catatan: 'challenge-platform' juga disuntik Cloudflare ke
                    // halaman normal (JavaScript Detections), jadi tidak dipakai
                    // sebagai penanda. Hanya markup halaman error yang dipakai.
                    + "var h=document.documentElement?document.documentElement.innerHTML:'';"
                    + "if(/cf-error-details|cf-error-code|cf-wrapper/.test(h.slice(0,40000)))return 'cf';"
                    + "return '';}catch(e){return '';}})()";

    /** Host yang boleh diambil lewat httpGet native (cadangan saat CORS menolak). */
    private static final List<String> HTTP_GET_HOSTS =
            Arrays.asList("rhythm.patihramadika.workers.dev");

    /** Suntikan untuk menyamarkan tanda WebView agar situs melihat browser Chrome desktop. */
    private static final String FINGERPRINT_JS =
            "(function(){try{"
            + "Object.defineProperty(navigator,\"webdriver\",{get:function(){return false;},configurable:true});"
            + "Object.defineProperty(navigator,\"platform\",{get:function(){return \"Win32\";},configurable:true});"
            + "if(!window.chrome)window.chrome={runtime:{},loadTimes:function(){},csi:function(){}};"
            + "if(!navigator.userAgentData){navigator.userAgentData={brands:[{brand:\"Chromium\",version:\"120\"},{brand:\"Google Chrome\",version:\"120\"},{brand:\"Not-A.Brand\",version:\"99\"}],mobile:false,platform:\"Windows\"};}"
            + "Object.defineProperty(navigator,\"languages\",{get:function(){return [\"en-US\",\"en\"];},configurable:true});"
            + "}catch(e){}})();";

    /**
     * Hook jaringan untuk WebView Instagram. WebView tidak punya
     * chrome.webRequest, jadi fetch/XHR dipantau di sini lalu statusnya
     * diteruskan ke mesin untuk deteksi limit 403/429.
     */
    private static final String NET_HOOK_JS =
            "(function(){if(window.__PRBOT_NET__)return;window.__PRBOT_NET__=1;" +
            "function rep(u,s){try{if(!window.AppBridge)return;AppBridge.igNet(String(s||0),String(u||''));}catch(e){}}" +
            "function u2(a){try{if(typeof a==='string')return a;if(a&&typeof a.url==='string')return a.url;" +
            "if(a&&a.__prbotUrl)return a.__prbotUrl;}catch(e){}return '';}" +
            "try{var of=window.fetch;if(typeof of==='function'){window.fetch=function(i,o){var u=u2(i);" +
            "return of.apply(this,arguments).then(function(r){rep(u,r&&r.status);return r;}," +
            "function(e){rep(u,0);throw e;});};}}catch(e){}" +
            "try{var ox=window.XMLHttpRequest;if(ox&&ox.prototype){var oo=ox.prototype.open,os=ox.prototype.send;" +
            "ox.prototype.open=function(m,u){try{this.__prbotUrl=u;}catch(e){}return oo.apply(this,arguments);};" +
            "ox.prototype.send=function(){var x=this;try{if(!x.__prbotHooked){x.__prbotHooked=1;" +
            "x.addEventListener('loadend',function(){try{rep(x.__prbotUrl,x.status);}catch(e){}});}}catch(e){}" +
            "return os.apply(this,arguments);};}}catch(e){}" +
            "})();";

    /**
     * Pengintip form login. Setiap kali form berisi kolom sandi dikirim, akun
     * (nama pengguna + sandi) dikirim ke aplikasi untuk disimpan di sesi situs.
     * Ini yang membuat akun tersimpan otomatis tanpa tombol apa pun.
     */
    private static final String ACCOUNT_HOOK_JS =
            "(function(){if(window.__PRBOT_ACC__)return 1;window.__PRBOT_ACC__=1;"
                    + "function grab(){try{if(!window.AppBridge||!AppBridge.saveAccount)return;"
                    + "var fs=document.forms||[];"
                    + "for(var i=0;i<fs.length;i++){var f=fs[i];"
                    + "var pw=f.querySelector('input[type=password]');"
                    + "if(!pw||!pw.value)continue;"
                    + "var u=f.querySelector('input[type=email],input[name*=user i],"
                    + "input[name*=email i],input[name*=login i],input[type=text]');"
                    + "if(u&&u.value)AppBridge.saveAccount(location.hostname,String(u.value),String(pw.value));"
                    + "}}catch(e){}}"
                    + "document.addEventListener('submit',function(){setTimeout(grab,400);},true);"
                    + "document.addEventListener('click',function(e){var t=e.target;"
                    + "try{if(t&&t.closest&&t.closest('button[type=submit],input[type=submit]'))"
                    + "setTimeout(grab,600);}catch(x){}},true);"
                    + "return 1;})()";

    private WebView prWeb;
    private WebView igWeb;
    /**
     * Tab pengguna: tab 3 = userTabs[0], tab 4 = userTabs[1], dst.
     * userTabs[0] adalah WebView tetap dari layout; sisanya dibuat saat
     * pengguna menekan tombol + seperti tab baru di Chrome.
     */
    private final List<WebView> userTabs = new java.util.ArrayList<>();
    /** Sesi per situs: riwayat, akun, dan halaman terakhir. */
    private SessionStore sessions;
    private FrameLayout webHolder;
    private TextView statusText;
    private final Handler ui = new Handler(Looper.getMainLooper());

    private View loadCard;
    private TextView loadCardText;
    /** 1 = PR.Social, 2 = tab bot (Instagram, TikTok, YouTube), 3 = tab pengguna. */
    private volatile int activeTab = 1;
    private LinearLayout tabRow;
    private android.widget.HorizontalScrollView tabScroll;
    /** Chip tab yang sedang aktif, dipakai untuk menggeser bilah tab. */
    private View activeChipView;
    private EditText addrText;
    /** True saat pengguna sedang mengetik di bilah alamat. */
    private boolean addrEditing = false;
    /** UA asli WebView perangkat. */
    private String deviceUa = "";

    private String prShimJs = "";
    private String prEngineJs = "";
    private String lastIgUrl = "about:blank";
    /** URL terakhir yang diminta aplikasi, untuk tombol Ulangi / Buka di browser. */
    private volatile String lastLoadUrl = null;

    /** True setelah mesin disuntik di dokumen PR yang sekarang. */
    private volatile boolean engineInjected = false;

    // ═══ Lifecycle ═══════════════════════════════════════════════════════════
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);

        getWindow().addFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);

        prShimJs = readAsset("app-shim.js");
        prEngineJs = readAsset("engine.js");

        statusText = findViewById(R.id.statusText);
        webHolder = findViewById(R.id.webHolder);
        prWeb = findViewById(R.id.prWeb);
        igWeb = findViewById(R.id.igWeb);
        userTabs.add(findViewById(R.id.userWeb));
        sessions = new SessionStore(this);
        loadCard = findViewById(R.id.loadCard);
        loadCardText = findViewById(R.id.loadCardText);

        desktopUa = buildDesktopUa(deviceUa = WebSettings.getDefaultUserAgent(this));

        tabRow = findViewById(R.id.tabRow);
        tabScroll = findViewById(R.id.tabScroll);
        findViewById(R.id.btnNewTab).setOnClickListener(v -> newUserTab());
        addrText = findViewById(R.id.addrText);

        findViewById(R.id.btnCardRetry).setOnClickListener(v -> retryLoad());
        findViewById(R.id.btnCardBrowser).setOnClickListener(v -> openInBrowser());
        findViewById(R.id.btnCardClose).setOnClickListener(v -> hideLoadCard());
        findViewById(R.id.btnBack).setOnClickListener(v -> navBack());
        findViewById(R.id.btnForward).setOnClickListener(v -> navForward());
        findViewById(R.id.btnReload).setOnClickListener(v -> retryLoad());
        // Bilah alamat seperti Chrome: ketik alamat, lalu tekan Enter / Go.
        addrText.setOnFocusChangeListener((v, has) -> {
            addrEditing = has;
            if (has) {
                addrText.post(() -> addrText.selectAll());
            } else {
                updateAddress();
            }
        });
        addrText.setOnEditorActionListener((v, actionId, event) -> {
            submitAddress();
            return true;
        });
        findViewById(R.id.btnSesi).setOnClickListener(v -> showSessions());

        // Debugging WebView hanya untuk build debug, bukan build rilis.
        if ((getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
            WebView.setWebContentsDebuggingEnabled(true);
        }

        // PR: UA asli WebView. Menyamar sebagai Chrome Windows membuat sinyal
        // browser tidak cocok dan Cloudflare menolak halaman pr.social.
        setupWebView(prWeb, null);
        // IG: UA desktop, karena mesin bot memilih elemen dengan tata letak desktop.
        setupWebView(igWeb, desktopUa);


        prWeb.addJavascriptInterface(new Bridge(), "AppBridge");
        // WebView Instagram hanya boleh mengirim hasil. Halaman Instagram tidak
        // perlu bisa memanggil igLoad/igEval/toast.
        igWeb.addJavascriptInterface(new IgBridge(), "AppBridge");


        prWeb.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                engineInjected = false;
                if (url != null) lastLoadUrl = url;
                refreshChrome();
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                if (url == null) return;
                // Cookie challenge (cf_clearance) harus tersimpan, kalau tidak
                // Cloudflare menantang ulang setiap halaman baru.
                flushCookies();
                onSiteLoaded(view, url);
                if (url.contains("pr.social")) {
                    injectEngine();
                }
                checkCloudflare(view, url, "PR");
                refreshChrome();
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest req, WebResourceError err) {
                if (req == null || !req.isForMainFrame()) return;
                String d = err == null ? "tidak diketahui" : String.valueOf(err.getDescription());
                String u = req.getUrl() == null ? null : req.getUrl().toString();
                setStatus("Gagal memuat: " + d);
                showLoadCard("Halaman gagal dimuat.\n" + d, u);
                // Halaman error bawaan WebView tidak memberi kode HTTP; minta
                // pengguna membuka di browser bila jaringan atau server menolak.
            }

            @Override
            public void onReceivedHttpError(WebView view, WebResourceRequest req,
                                           android.webkit.WebResourceResponse res) {
                if (req == null || !req.isForMainFrame() || res == null) return;
                int code = res.getStatusCode();
                if (code == 403 || code == 429 || code == 503) {
                    String u = req.getUrl() == null ? null : req.getUrl().toString();
                    setStatus("Server menolak (HTTP " + code + ")");
                    showLoadCard("Server menolak halaman (HTTP " + code + ").\n"
                            + "Biasanya ini blokir Cloudflare. Muat ulang atau buka di browser.", u);
                }
            }
        });

        igWeb.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                if (url != null) lastIgUrl = url;
                injectNetHook();
                try { view.evaluateJavascript(FINGERPRINT_JS, null); } catch (Throwable ignored) {}
                refreshChrome();
                // beri tahu mesin bahwa eval yang menunggu tidak akan dijawab
                prWeb.post(() -> prWeb.evaluateJavascript(
                        "window.__onIgNavigated&&window.__onIgNavigated("
                                + JSONObject.quote(lastIgUrl) + ")", null));
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                if (url != null) lastIgUrl = url;
                injectNetHook();
                flushCookies();
                onSiteLoaded(view, url);
                try { view.evaluateJavascript(FINGERPRINT_JS, null); } catch (Throwable ignored) {}
                checkCloudflare(view, url, "IG");
                refreshChrome();
                // beri tahu mesin di prWeb bahwa halaman IG selesai dimuat
                prWeb.post(() -> prWeb.evaluateJavascript(
                        "window.__onIgLoaded&&window.__onIgLoaded(" + JSONObject.quote(lastIgUrl) + ")", null));
            }

            @Override
            public void onReceivedHttpError(WebView view, WebResourceRequest req,
                                           android.webkit.WebResourceResponse res) {
                if (req == null || !req.isForMainFrame() || res == null) return;
                int code = res.getStatusCode();
                if (code == 403 || code == 429 || code == 503) {
                    String u = req.getUrl() == null ? null : req.getUrl().toString();
                    setStatus("Instagram menolak (HTTP " + code + ")");
                    showLoadCard("Halaman Instagram menolak (HTTP " + code + ").\n"
                            + "Muat ulang atau buka di browser.", u);
                }
            }
        });

        // Tab pengguna: seperti browser biasa, tautan tetap di tab ini.
        configureUserWeb(userTabs.get(0));

        Button btnStart = findViewById(R.id.btnStart);
        Button btnStop = findViewById(R.id.btnStop);

        btnStart.setOnClickListener(v -> runCommand("start"));
        btnStop.setOnClickListener(v -> runCommand("stop"));

        prWeb.loadUrl(PR_START_URL);
        // Tab situs lain (Instagram, TikTok, YouTube) tidak dimuat di awal.
        // Tab itu baru muncul di bilah tab saat task benar-benar membukanya.
        igWeb.loadUrl("about:blank");
        userTabs.get(0).loadUrl("about:blank");
        refreshChrome();
    }

    @Override
    public void onBackPressed() {
        WebView cur = currentWeb();
        if (cur != null && cur != prWeb && cur.canGoBack()) {
            cur.goBack();
            return;
        }
        if (igWeb != null && isIgOnTop() && igWeb.canGoBack()) {
            igWeb.goBack();
            return;
        }
        if (prWeb != null && prWeb.canGoBack()) {
            prWeb.goBack();
            return;
        }
        super.onBackPressed();
    }

    @Override
    protected void onPause() {
        flushCookies();
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        try {
            if (prWeb != null) prWeb.destroy();
            if (igWeb != null) igWeb.destroy();
            for (WebView wv : userTabs) {
                if (wv != null) wv.destroy();
            }
            userTabs.clear();
        } catch (Throwable ignored) {
        }
        super.onDestroy();
    }

    // ═══ WebView ═════════════════════════════════════════════════════════════
    @SuppressLint("SetJavaScriptEnabled")
    private void setupWebView(WebView wv, String userAgent) {
        WebSettings s = wv.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setLoadsImagesAutomatically(true);
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(true);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setJavaScriptCanOpenWindowsAutomatically(true);
        // Popup login (Google/Facebook) diarahkan ke WebView induk lewat
        // onCreateWindow. Tanpa ini window.open gagal tanpa pesan.
        s.setSupportMultipleWindows(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        if (userAgent != null && !userAgent.isEmpty()) {
            s.setUserAgentString(userAgent);
        }
        try {
            s.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        } catch (Throwable ignored) {
        }

        try {
            CookieManager cm = CookieManager.getInstance();
            cm.setAcceptCookie(true);
            cm.setAcceptThirdPartyCookies(wv, true);
        } catch (Throwable ignored) {
        }

        wv.setWebChromeClient(popupChromeClient(wv));
        wv.setOverScrollMode(View.OVER_SCROLL_NEVER);
    }

    /** WebChromeClient yang membuka popup login di WebView yang sama. */
    private WebChromeClient popupChromeClient(final WebView target) {
        return new WebChromeClient() {
            @Override
            public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture,
                                          Message resultMsg) {
                final WebView popup = new WebView(MainActivity.this);
                popup.getSettings().setJavaScriptEnabled(true);
                popup.getSettings().setDomStorageEnabled(true);
                // Popup login memakai UA asli perangkat, sama seperti halaman
                // yang membukanya. UA campur dalam satu sesi memicu blokir bot.
                popup.getSettings().setDatabaseEnabled(true);
                popup.getSettings().setMediaPlaybackRequiresUserGesture(false);
                popup.addJavascriptInterface(new UserBridge(), "AppBridge");
                popup.setWebViewClient(new WebViewClient() {
                    @Override
                    public void onPageFinished(WebView v, String url) {
                        // Form login di dalam popup juga harus ikut tersimpan.
                        injectAccountHook(v);
                        flushCookies();
                    }

                    @Override
                    public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest req) {
                        String u = req == null || req.getUrl() == null ? null : req.getUrl().toString();
                        if (u != null && !"about:blank".equals(u)) {
                            target.loadUrl(u);
                            try {
                                v.destroy();
                            } catch (Throwable ignored) {
                            }
                            return true;
                        }
                        return false;
                    }

                    @SuppressWarnings("deprecation")
                    @Override
                    public boolean shouldOverrideUrlLoading(WebView v, String url) {
                        if (url != null && !"about:blank".equals(url)) {
                            target.loadUrl(url);
                            try {
                                v.destroy();
                            } catch (Throwable ignored) {
                            }
                            return true;
                        }
                        return false;
                    }
                });
                try {
                    WebView.WebViewTransport transport = (WebView.WebViewTransport) resultMsg.obj;
                    transport.setWebView(popup);
                    resultMsg.sendToTarget();
                    return true;
                } catch (Throwable t) {
                    Log.e(TAG, "onCreateWindow gagal", t);
                    return false;
                }
            }
        };
    }

    /**
     * Suntik shim + mesin bot ke halaman PR.Social yang baru dimuat.
     *
     * Shim dan mesin dikirim terpisah, masing-masing dibungkus try/catch yang
     * mengembalikan pesan galat. Dulu keduanya dikirim sebagai satu string
     * 220 KB; kalau satu baris gagal, seluruh skrip mati tanpa pesan dan
     * tombol Mulai hanya menjawab "mesin belum siap".
     */
    private void injectEngine() {
        if (prEngineJs.isEmpty() || prShimJs.isEmpty()) return;
        if (engineInjected) {
            Log.i(TAG, "mesin sudah disuntik, dilewati");
            return;
        }
        engineInjected = true;

        // Galat runtime dari skrip suntikan ditangkap supaya pesannya terbaca.
        prWeb.evaluateJavascript(
                "(function(){window.__PRBOT_ERR='';"
                        + "if(window.__PRBOT_ERRHOOK__)return 1;window.__PRBOT_ERRHOOK__=1;"
                        + "window.addEventListener('error',function(e){try{"
                        + "window.__PRBOT_ERR=String((e.error&&e.error.message)||e.message||'error');"
                        + "}catch(x){}});return 1;})()", null);

        String shim = "(function(){try{\n" + prShimJs + "\n;return 'SHIM_OK';}"
                + "catch(e){return 'SHIM_ERR:'+(e&&e.message||e);}})()";
        prWeb.evaluateJavascript(shim, value -> {
            String r = unquote(value);
            if (r.startsWith("SHIM_ERR")) {
                reportEngineError("Shim", r.substring(Math.min(r.length(), 9)));
                engineInjected = false;
                return;
            }
            injectEngineBody();
        });
    }

    /** Bagian kedua: mesin bot. Dipanggil hanya setelah shim terpasang. */
    private void injectEngineBody() {
        String body = "(function(){try{\n" + prEngineJs
                + "\n;window.__PRBOT_ENGINE__=1;return 'ENGINE_OK';}"
                + "catch(e){return 'ENGINE_ERR:'+(e&&e.message||e);}})()";
        prWeb.evaluateJavascript(body, value -> {
            String r = unquote(value);
            if (r.startsWith("ENGINE_ERR")) {
                reportEngineError("Mesin", r.substring(Math.min(r.length(), 11)));
                engineInjected = false;
                return;
            }
            prWeb.evaluateJavascript("window.__prbotBoot&&window.__prbotBoot();", null);
            ui.postDelayed(this::verifyEngine, 700);
        });
    }

    /** Periksa hasil suntikan. Kalau gagal, tampilkan sebabnya. */
    private void verifyEngine() {
        prWeb.evaluateJavascript(
                "(function(){return [typeof window.__prbotCmd==='function',"
                        + " !!window.__PRBOT_ENGINE__, !!window.__PRBOT_SHIM__].join('|')"
                        + "+'#'+String(window.__PRBOT_ERR||'');})()",
                value -> {
                    String r = unquote(value);
                    int hash = r.indexOf('#');
                    String flags = hash < 0 ? r : r.substring(0, hash);
                    String err = hash < 0 ? "" : r.substring(hash + 1).trim();
                    boolean ok = flags.startsWith("true|true|true");
                    if (ok) {
                        engineInjected = true;
                        Log.i(TAG, "mesin terpasang: " + flags);
                        setStatus("Mesin siap");
                    } else {
                        engineInjected = false;
                        reportEngineError("Mesin", err.isEmpty() ? flags : err);
                    }
                });
    }

    private void reportEngineError(String part, String msg) {
        final String m = (msg == null || msg.trim().isEmpty()) ? "tanpa pesan" : msg.trim();
        Log.e(TAG, part + " gagal: " + m);
        setStatus(part + " gagal: " + m);
        ui.post(() -> Toast.makeText(MainActivity.this,
                part + " gagal: " + m, Toast.LENGTH_LONG).show());
    }

    /** Lepas tanda kutip JSON dari hasil evaluateJavascript. */
    private static String unquote(String v) {
        if (v == null) return "";
        String s = v.trim();
        if (s.length() >= 2 && s.startsWith("\"") && s.endsWith("\"")) {
            s = s.substring(1, s.length() - 1);
        }
        return s.replace("\\\"", "\"").replace("\\\\", "\\");
    }

    // ═══ Sesi per situs ═════════════════════════════════════════════════════
    /** Jalan di latar: menulis berkas sesi tidak boleh menahan halaman. */
    private void bg(Runnable r) {
        new Thread(r, "sesi").start();
    }

    private void injectAccountHook(WebView wv) {
        if (wv == null) return;
        try {
            wv.evaluateJavascript(ACCOUNT_HOOK_JS, null);
        } catch (Throwable ignored) {
        }
    }

    /**
     * Dipanggil setiap halaman selesai dimuat: catat riwayat, pasang pengintip
     * form login, dan beri tahu bila situs ini belum punya sesi tersimpan.
     */
    private void onSiteLoaded(WebView view, String url) {
        if (url == null || url.startsWith("about:") || url.startsWith("data:")) return;
        injectAccountHook(view);
        final String title = view.getTitle();
        final String host = SessionStore.hostOf(url);
        if (host.isEmpty()) return;
        final boolean first = !sessions.hasSession(host);
        bg(() -> sessions.recordVisit(url, title));
        if (first) noteNewSession(host);
        // Deteksi sesi login dari cookie, agar hasLogin terbaca meskipun
        // form login tidak memakai submit tradisional (TikTok/YouTube/IG).
        try {
            String cookies = android.webkit.CookieManager.getInstance().getCookie(url);
            if (cookies != null) {
                String cl = cookies.toLowerCase();
                boolean loggedIn = false;
                String h = host.toLowerCase();
                if (h.endsWith("instagram.com")) {
                    loggedIn = cl.contains("sessionid");
                } else if (h.endsWith("tiktok.com")) {
                    loggedIn = cl.contains("sessionid") || cl.contains("sid_tt") || cl.contains("sid_guard") || cl.contains("sid_rft");
                } else if (h.endsWith("youtube.com") || h.equals("youtu.be") || h.endsWith("google.com")) {
                    loggedIn = cl.contains("sapisid") || cl.contains("ssid") || cl.contains("hsid") || cl.contains("apisid");
                }
                if (loggedIn) {
                    Log.i(TAG, "sesi login terdeteksi untuk " + host);
                    bg(() -> sessions.saveLogin(host, "sesi-browser", ""));
                } else {
                    Log.i(TAG, "sesi login BELUM terdeteksi untuk " + host + "; cookie: " + (cookies == null ? "(kosong)" : cookies.replaceAll("=[^;]*", "=***")));
                }
            }
        } catch (Throwable ignored) {
        }
    }

    /** Situs bot yang baru pertama kali dibuka: sesinya disimpan otomatis. */
    private void noteNewSession(final String host) {
        if (host == null || host.isEmpty()) return;
        boolean botSite = host.endsWith("instagram.com") || host.endsWith("tiktok.com")
                || host.endsWith("youtube.com") || host.equals("youtu.be");
        if (!botSite) return;
        final String name = SessionStore.niceName(host);
        setStatus("Sesi " + name + " disimpan otomatis");
        ui.post(() -> Toast.makeText(this,
                "Sesi " + name + " disimpan. Login sekali di tab ini, akunnya ikut tersimpan.",
                Toast.LENGTH_LONG).show());
    }

    /** Dipanggil dari halaman (AppBridge) saat form login dikirim. */
    private void learnAccount(String host, String user, String pass) {
        if (host == null || user == null) return;
        String h = host.toLowerCase();
        if (h.isEmpty() || h.equals("localhost")) return;
        bg(() -> {
            sessions.saveLogin(h, user, pass);
            ui.post(() -> Toast.makeText(this,
                    "Akun " + user + " disimpan untuk " + SessionStore.niceName(h),
                    Toast.LENGTH_SHORT).show());
        });
    }

    /** Daftar sesi: situs, kunjungan terakhir, akun, dan riwayat. */
    private void showSessions() {
        org.json.JSONArray rows = sessions.summary();
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setPadding(dp(14), dp(6), dp(14), dp(6));

        TextView head = new TextView(this);
        head.setTextSize(11);
        head.setTextColor(0xFF64748B);
        head.setText("Cookie dan riwayat disimpan di perangkat ini.");
        box.addView(head);

        if (rows.length() == 0) {
            TextView empty = new TextView(this);
            empty.setTextSize(13);
            empty.setPadding(0, dp(12), 0, dp(12));
            empty.setText("Belum ada sesi. Buka situs sekali, sesinya tersimpan sendiri.");
            box.addView(empty);
        }

        java.text.SimpleDateFormat fmt =
                new java.text.SimpleDateFormat("dd/MM HH:mm", java.util.Locale.getDefault());

        for (int i = 0; i < rows.length(); i++) {
            org.json.JSONObject r = rows.optJSONObject(i);
            if (r == null) continue;
            String host = r.optString("host");
            String name = r.optString("name");
            long lastSeen = r.optLong("lastSeen", 0);
            int logins = r.optInt("logins", 0);

            LinearLayout card = new LinearLayout(this);
            card.setOrientation(LinearLayout.VERTICAL);
            card.setBackgroundColor(0xFFF1F5F9);
            LinearLayout.LayoutParams clp = new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
            clp.setMargins(0, dp(8), 0, 0);
            card.setLayoutParams(clp);
            card.setPadding(dp(10), dp(8), dp(10), dp(8));

            TextView t = new TextView(this);
            t.setTextSize(13);
            t.setTextColor(0xFF0F172A);
            t.setText(name + "  (" + host + ")");
            card.addView(t);

            TextView meta = new TextView(this);
            meta.setTextSize(11);
            meta.setTextColor(0xFF475569);
            String when = lastSeen > 0 ? fmt.format(new java.util.Date(lastSeen)) : "belum dibuka";
            meta.setText("Terakhir: " + when + "  |  Akun: " + (logins == 0 ? "belum ada" : logins));
            card.addView(meta);

            org.json.JSONArray accs = r.optJSONArray("accounts");
            if (accs != null && accs.length() > 0) {
                TextView a = new TextView(this);
                a.setTextSize(11);
                a.setTextColor(0xFF0F766E);
                StringBuilder sb = new StringBuilder();
                for (int j = 0; j < accs.length(); j++) {
                    if (j > 0) sb.append("\n");
                    sb.append("- ").append(accs.optString(j));
                }
                a.setText(sb.toString());
                card.addView(a);
            }

            LinearLayout btns = new LinearLayout(this);
            btns.setOrientation(LinearLayout.HORIZONTAL);
            btns.setPadding(0, dp(6), 0, 0);

            Button open = new Button(this);
            open.setText("Buka");
            open.setTextSize(11);
            open.setBackgroundTintList(android.content.res.ColorStateList.valueOf(0xFF0F766E));
            open.setTextColor(0xFFFFFFFF);
            String lastUrl = r.optString("lastUrl", "");
            final String target = lastUrl.isEmpty() ? ("https://" + host) : lastUrl;
            open.setOnClickListener(v -> {
                openInUserTab(target);
                if (dialog != null) dialog.dismiss();
            });
            btns.addView(open, new LinearLayout.LayoutParams(0, dp(38), 1f));

            Button del = new Button(this);
            del.setText("Hapus");
            del.setTextSize(11);
            del.setBackgroundTintList(android.content.res.ColorStateList.valueOf(0xFFB91C1C));
            del.setTextColor(0xFFFFFFFF);
            del.setOnClickListener(v -> {
                clearSessionFor(host);
                if (dialog != null) dialog.dismiss();
                showSessions();
            });
            LinearLayout.LayoutParams dlp = new LinearLayout.LayoutParams(0, dp(38), 1f);
            dlp.setMargins(dp(8), 0, 0, 0);
            btns.addView(del, dlp);

            card.addView(btns);
            box.addView(card);
        }

        android.widget.ScrollView sc = new android.widget.ScrollView(this);
        sc.addView(box);

        dialog = new android.app.AlertDialog.Builder(this)
                .setTitle("Sesi tersimpan")
                .setView(sc)
                .setPositiveButton("Tutup", null)
                .create();
        dialog.show();
    }

    private android.app.AlertDialog dialog;

    /** Hapus keterangan sesi, cookie, dan localStorage satu situs. */
    private void clearSessionFor(String host) {
        bg(() -> sessions.clearHost(host));
        try {
            CookieManager cm = CookieManager.getInstance();
            for (String scheme : new String[]{"https://", "http://"}) {
                for (String h : new String[]{"www." + host, host}) {
                    String url = scheme + h;
                    String cookie = cm.getCookie(url);
                    if (cookie != null) {
                        for (String part : cookie.split(";")) {
                            String name = part.split("=")[0].trim();
                            if (!name.isEmpty()) cm.setCookie(url, name + "=; Max-Age=0; path=/");
                        }
                    }
                    try {
                        android.webkit.WebStorage.getInstance().deleteOrigin(url);
                    } catch (Throwable ignored) {
                    }
                }
            }
            cm.flush();
        } catch (Throwable t) {
            Log.e(TAG, "hapus cookie gagal: " + host, t);
        }
        Toast.makeText(this, "Sesi " + host + " dihapus", Toast.LENGTH_SHORT).show();
        refreshChrome();
    }

    // ═══ Tab pengguna seperti Chrome ═══════════════════════════════════════
    /** Pasang pengaturan, jembatan, dan klien untuk satu tab pengguna. */
    private void configureUserWeb(final WebView wv) {
        // UA perangkat tanpa tanda "wv", karena Instagram dan TikTok menolak
        // WebView. Hasilnya sama seperti UA Chrome di HP ini.
        setupWebView(wv, browserUa(deviceUa));
        wv.setBackgroundColor(0xFF0F172A);
        // Hanya simpan akun; hasil eval bot tidak bisa dipanggil dari sini.
        wv.addJavascriptInterface(new UserBridge(), "AppBridge");
        wv.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                refreshChrome();
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                flushCookies();
                onSiteLoaded(view, url);
                checkCloudflare(view, url, "Tab");
                refreshChrome();
            }

            @SuppressWarnings("deprecation")
            @Override
            public void onReceivedError(WebView view, int code, String desc, String url) {
                setStatus("Gagal membuka halaman: " + desc);
                refreshChrome();
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                String u = req == null || req.getUrl() == null ? null : req.getUrl().toString();
                return openExternally(u);
            }

            @SuppressWarnings("deprecation")
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return openExternally(url);
            }
        });
    }

    /**
     * UA WebView perangkat diubah sedikit supaya sama dengan UA Chrome:
     * tanda "; wv" dan "Version/4.0" dibuang.
     */
    private static String browserUa(String ua) {
        if (ua == null || ua.isEmpty()) return ua;
        String out = ua.replace(" wv;", "")
                .replace("; wv)", ")")
                .replace("Version/4.0 ", "")
                .replace("Version/4.0", "")
                .replace("  ", " ")
                .trim();
        return out;
    }

    /** Link yang bukan http (instagram://, intent://, tel:) dibuka di aplikasi lain. */
    private boolean openExternally(String url) {
        if (url == null) return false;
        String u = url.trim().toLowerCase();
        if (u.startsWith("http://") || u.startsWith("https://") || u.startsWith("about:")) {
            return false;
        }
        try {
            Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            startActivity(i);
            return true;
        } catch (Throwable t) {
            setStatus("Link ini butuh aplikasi lain");
            return true;
        }
    }

    /** Tambah tab baru seperti tombol + di Chrome. Mengembalikan id tab. */
    private int createUserTab() {
        WebView wv = new WebView(this);
        configureUserWeb(wv);
        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT);
        // Taruh di bawah kartu bantuan supaya kartu tetap terlihat.
        int cardIndex = loadCard == null ? -1 : webHolder.indexOfChild(loadCard);
        if (cardIndex < 0) webHolder.addView(wv, lp);
        else webHolder.addView(wv, cardIndex, lp);
        userTabs.add(wv);
        int id = 3 + userTabs.size() - 1;
        wv.loadUrl("about:blank");
        return id;
    }

    /** Tekan +: buat tab kosong, lalu siapkan bilah alamat untuk diketik. */
    private void newUserTab() {
        int id = createUserTab();
        showTab(id);
        focusAddress();
    }

    /** Tutup satu tab pengguna. Tab terakhir tidak ditutup, hanya dikosongkan. */
    private void closeUserTab(int index) {
        if (index < 0 || index >= userTabs.size()) return;
        WebView wv = userTabs.get(index);
        int id = 3 + index;
        if (userTabs.size() <= 1) {
            wv.loadUrl("about:blank");
            if (activeTab == id) focusAddress();
            refreshChrome();
            return;
        }
        userTabs.remove(index);
        try {
            webHolder.removeView(wv);
            wv.destroy();
        } catch (Throwable ignored) {
        }
        // Id tab bergeser satu setelah tab ini.
        if (activeTab == id) showTab(3 + Math.max(0, index - 1));
        else if (activeTab > id) activeTab = activeTab - 1;
        refreshChrome();
    }

    /** Isi bilah alamat dengan alamat halaman yang tampil, lalu siap diketik. */
    private void focusAddress() {
        addrEditing = true;
        addrText.setText("");
        addrText.requestFocus();
        addrText.post(() -> {
            try {
                android.view.inputmethod.InputMethodManager imm =
                        (android.view.inputmethod.InputMethodManager)
                                getSystemService(INPUT_METHOD_SERVICE);
                if (imm != null) imm.showSoftInput(addrText, 0);
            } catch (Throwable ignored) {
            }
        });
    }

    private void hideKeyboard() {
        try {
            android.view.inputmethod.InputMethodManager imm =
                    (android.view.inputmethod.InputMethodManager) getSystemService(INPUT_METHOD_SERVICE);
            if (imm != null) imm.hideSoftInputFromWindow(addrText.getWindowToken(), 0);
        } catch (Throwable ignored) {
        }
    }

    /** Alamat yang diketik dirapikan. Kata tanpa titik dianggap pencarian. */
    private static String normalizeUrl(String raw) {
        String u = raw == null ? "" : raw.trim();
        if (u.isEmpty()) return null;
        if (u.matches("(?i)^[a-z][a-z0-9+.-]*://.*")) return u;
        if (u.startsWith("about:")) return u;
        if (u.contains(" ") || !u.contains(".")) {
            return "https://www.google.com/search?q="
                    + java.net.URLEncoder.encode(u, StandardCharsets.UTF_8);
        }
        return "https://" + u;
    }

    /** Enter / Go di bilah alamat: buka di tab yang cocok. */
    private void submitAddress() {
        String u = normalizeUrl(addrText.getText().toString());
        if (u == null) return;
        addrEditing = false;
        addrText.clearFocus();
        hideKeyboard();
        String host = SessionStore.hostOf(u);
        if (host.endsWith("pr.social")) {
            showTab(1);
            prWeb.loadUrl(u);
            return;
        }
        // Tab pengguna yang sedang aktif: alamat dimuat di tab itu.
        if (activeTab >= 3) {
            WebView wv = webForTab(activeTab);
            if (wv != null) {
                wv.loadUrl(u);
                setStatus("Tab " + SessionStore.niceName(host));
                return;
            }
        }
        openInUserTab(u);
    }

    /** Muat alamat di tab pengguna. Tab bot tidak tersentuh. */
    private void openInUserTab(String raw) {
        String u = normalizeUrl(raw);
        if (u == null) return;
        int id = activeTab;
        if (id < 3) {
            // Pakai tab pengguna yang masih kosong, kalau tidak ada buat baru.
            id = -1;
            for (int i = 0; i < userTabs.size(); i++) {
                if (isBlankTab(userTabs.get(i))) { id = 3 + i; break; }
            }
            if (id < 0) id = createUserTab();
        }
        showTab(id);
        WebView wv = webForTab(id);
        if (wv == null) return;
        try {
            wv.loadUrl(u);
        } catch (Throwable t) {
            Log.e(TAG, "buka tab pengguna gagal", t);
        }
        String host = SessionStore.hostOf(u);
        setStatus("Tab " + (host.isEmpty() ? "baru" : SessionStore.niceName(host)));
    }

    private static boolean isBlankTab(WebView wv) {
        if (wv == null) return false;
        String u = wv.getUrl();
        return u == null || u.startsWith("about:");
    }

    private void injectNetHook() {
        try {
            igWeb.evaluateJavascript(NET_HOOK_JS, null);
        } catch (Throwable t) {
            Log.e(TAG, "net hook gagal", t);
        }
    }

    private String readAsset(String name) {
        try (InputStream is = getAssets().open(name)) {
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = is.read(buf)) > 0) bos.write(buf, 0, n);
            return new String(bos.toByteArray(), StandardCharsets.UTF_8);
        } catch (Throwable t) {
            Log.e(TAG, "readAsset gagal: " + name, t);
            return "";
        }
    }

    // ═══ Halaman diblokir / gagal ══════════════════════════════════════════
    /**
     * Simpan cookie ke disk. Cookie Cloudflare (cf_clearance) hanya berlaku
     * bila tetap ada, jadi flush setelah tiap halaman selesai.
     */
    private void flushCookies() {
        try {
            CookieManager.getInstance().flush();
        } catch (Throwable ignored) {
        }
    }

    /** UA desktop dengan versi Chrome dari WebView perangkat. */
    private static String buildDesktopUa(String base) {
        String ver = "";
        try {
            java.util.regex.Matcher m = java.util.regex.Pattern
                    .compile("Chrome/([0-9.]+)")
                    .matcher(base == null ? "" : base);
            if (m.find()) ver = m.group(1);
        } catch (Throwable ignored) {
        }
        if (ver.isEmpty()) ver = "120.0.0.0";
        return "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                + "(KHTML, like Gecko) Chrome/" + ver + " Safari/537.36";
    }

    /** Periksa apakah dokumen yang dimuat adalah halaman Cloudflare. */
    private void checkCloudflare(WebView view, String url, String label) {
        if (url == null || url.startsWith("about:")) return;
        try {
            view.evaluateJavascript(CF_PROBE_JS, value -> {
                if (value != null && value.contains("cf")) {
                    setStatus(label + ": diblokir Cloudflare");
                    showLoadCard("Cloudflare memblokir halaman " + label + ".\n"
                            + "Tekan Ulangi dulu. Kalau tetap muncul, buka di browser", url);
                }
            });
        } catch (Throwable t) {
            Log.e(TAG, "cek cloudflare gagal", t);
        }
    }

    private void showLoadCard(String msg, String url) {
        if (url != null && !url.startsWith("about:")) lastLoadUrl = url;
        ui.post(() -> {
            if (loadCardText != null) loadCardText.setText(msg);
            if (loadCard != null) loadCard.setVisibility(View.VISIBLE);
        });
    }

    private void hideLoadCard() {
        ui.post(() -> {
            if (loadCard != null) loadCard.setVisibility(View.GONE);
        });
    }

    /** Muat ulang halaman yang sedang tampil. */
    private void retryLoad() {
        hideLoadCard();
        flushCookies();
        WebView target = currentWeb();
        setStatus("Memuat ulang...");
        try {
            target.reload();
        } catch (Throwable t) {
            Log.e(TAG, "reload gagal", t);
        }
    }

    /** Buka URL terakhir di browser bawaan, tempat verifikasi Cloudflare bisa lewat. */
    private void openInBrowser() {
        String url = lastLoadUrl;
        if (url == null || url.startsWith("about:")) {
            WebView wv = currentWeb();
            url = wv == null ? null : wv.getUrl();
        }
        if (url == null || url.startsWith("about:")) {
            Toast.makeText(this, "Belum ada alamat halaman", Toast.LENGTH_SHORT).show();
            return;
        }
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)));
        } catch (Throwable t) {
            Toast.makeText(this, "Tidak ada browser di perangkat", Toast.LENGTH_SHORT).show();
        }
    }

    // ═══ Jembatan ke mesin ═══════════════════════════════════════════════════
    private void runCommand(final String cmd) {
        runCommand(cmd, true);
    }

    private void runCommand(final String cmd, final boolean mayRetry) {
        String js = "(function(){if(window.__prbotCmd){window.__prbotCmd(" + JSONObject.quote(cmd)
                + ");return 'ok';}return 'not-ready';})()";
        prWeb.evaluateJavascript(js, value -> {
            String r = unquote(value);
            if (!r.contains("not-ready")) {
                setStatus("start".equals(cmd) ? "Bot mulai" : "Bot berhenti");
                return;
            }
            if (!mayRetry) {
                reportEngineError("Mesin", "belum siap. Muat ulang halaman PR lalu tekan Mulai");
                return;
            }
            // Mesin tidak ada di halaman: pasang ulang sekali, lalu coba lagi.
            setStatus("Mesin belum siap, memasang ulang...");
            engineInjected = false;
            injectEngine();
            ui.postDelayed(() -> runCommand(cmd, false), 1600);
        });
    }

    // ═══ Bilah tab + bilah alamat (tampilan seperti browser) ════════════════
    /**
     * Gambar ulang bilah tab dari halaman yang sedang terbuka.
     * Tab bot hanya muncul kalau task memang membukanya. Tab pengguna selalu
     * tampil, dengan tanda x untuk menutup.
     */
    private void refreshChrome() {
        if (Looper.myLooper() != ui.getLooper()) {
            ui.post(this::refreshChrome);
            return;
        }
        if (tabRow == null) return;
        tabRow.removeAllViews();
        addTabChip(1, "PR.Social", activeTab == 1, false);
        // Tab bot hanya muncul kalau task membukanya.
        String botLabel = labelFor(igWeb == null ? null : igWeb.getUrl());
        if (botLabel != null) addTabChip(2, botLabel, activeTab == 2, false);
        // Tab pengguna: selalu tampil, kosong bernama "Tab baru".
        activeChipView = null;
        for (int i = 0; i < userTabs.size(); i++) {
            WebView wv = userTabs.get(i);
            String label = labelFor(wv == null ? null : wv.getUrl());
            addTabChip(3 + i, label == null ? "Tab baru" : label, activeTab == (3 + i), true);
        }
        updateAddress();
        // Geser bilah tab supaya chip aktif selalu terlihat (tab bisa banyak).
        final View act = activeChipView;
        if (tabScroll != null && act != null) {
            tabScroll.post(() -> {
                try {
                    int viewW = tabScroll.getWidth();
                    int left = act.getLeft() - dp(8);
                    int right = act.getRight() + dp(8);
                    if (right > tabScroll.getScrollX() + viewW) {
                        tabScroll.smoothScrollTo(Math.max(0, right - viewW), 0);
                    } else if (left < tabScroll.getScrollX()) {
                        tabScroll.smoothScrollTo(Math.max(0, left), 0);
                    }
                } catch (Throwable ignored) {
                }
            });
        }
    }

    /** Satu tab di bilah tab. Tab pengguna punya tanda tutup. */
    private void addTabChip(final int which, String label, boolean active, boolean closeable) {
        LinearLayout chip = new LinearLayout(this);
        chip.setOrientation(LinearLayout.HORIZONTAL);
        chip.setGravity(android.view.Gravity.CENTER_VERTICAL);
        chip.setBackgroundColor(active ? 0xFF0F766E : 0xFF1E293B);
        chip.setPadding(dp(10), 0, dp(closeable ? 4 : 10), 0);
        chip.setMinimumHeight(dp(30));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        lp.setMargins(dp(4), dp(2), 0, dp(2));
        chip.setLayoutParams(lp);

        TextView text = new TextView(this);
        text.setText(label);
        text.setTextSize(11);
        text.setSingleLine(true);
        // Tab banyak: chip dipersempit supaya bilah tetap rapat.
        text.setMaxWidth(dp(userTabs.size() > 4 ? 64 : 110));
        text.setEllipsize(android.text.TextUtils.TruncateAt.END);
        text.setTextColor(active ? 0xFFFFFFFF : 0xFFCBD5E1);
        chip.addView(text);

        if (closeable) {
            final int index = which - 3;
            TextView close = new TextView(this);
            close.setText("x");
            close.setTextSize(12);
            close.setTextColor(0xFFCBD5E1);
            close.setPadding(dp(8), dp(4), dp(6), dp(4));
            close.setOnClickListener(v -> closeUserTab(index));
            chip.addView(close);
        }

        chip.setOnClickListener(v -> {
            hideLoadCard();
            showTab(which);
        });
        tabRow.addView(chip);
        if (active) activeChipView = chip;
    }

    /** WebView milik tab tertentu. */
    private WebView webForTab(int which) {
        if (which == 2) return igWeb;
        if (which >= 3) {
            int i = which - 3;
            if (i >= 0 && i < userTabs.size()) return userTabs.get(i);
            return userTabs.isEmpty() ? null : userTabs.get(0);
        }
        return prWeb;
    }

    /** WebView yang sedang tampil. */
    private WebView currentWeb() {
        return webForTab(activeTab);
    }

    /** Nama pendek untuk host, atau null bila halaman kosong. */
    private static String labelFor(String url) {
        if (url == null) return null;
        String raw = url.trim();
        if (raw.isEmpty() || raw.startsWith("about:") || raw.startsWith("data:")) return null;
        String host;
        try {
            host = new URL(raw).getHost();
        } catch (Throwable t) {
            return null;
        }
        if (host == null) return null;
        host = host.toLowerCase();
        if (host.startsWith("www.")) host = host.substring(4);
        return SessionStore.niceName(host);
    }

    private void updateAddress() {
        if (addrText == null || addrEditing) return;
        WebView wv = currentWeb();
        String u = wv == null ? null : wv.getUrl();
        if (u == null || u.startsWith("about:")) u = "";
        addrText.setText(u);
        addrText.setSelection(addrText.getText().length());
    }

    private void navBack() {
        WebView wv = currentWeb();
        if (wv != null && wv.canGoBack()) wv.goBack();
    }

    private void navForward() {
        WebView wv = currentWeb();
        if (wv != null && wv.canGoForward()) wv.goForward();
    }

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }

    private void showTab(int which) {
        // 1 = PR.Social, 2 = tab bot, 3 ke atas = tab pengguna.
        activeTab = which >= 2 ? which : 1;
        WebView wv = webForTab(activeTab);
        if (wv != null) wv.bringToFront();
        if (activeTab == 1) {
            setStatus("Tab PR.Social");
        } else {
            String label = labelFor(wv == null ? null : wv.getUrl());
            setStatus("Tab " + (label == null ? "baru" : label));
        }
        // Kartu bantuan harus tetap di atas WebView.
        if (loadCard != null && loadCard.getVisibility() == View.VISIBLE) loadCard.bringToFront();
        refreshChrome();
    }

    /** WebView yang sedang tampil. */
    private boolean isIgOnTop() {
        return activeTab == 2;
    }

    private void setStatus(String s) {
        ui.post(() -> {
            if (statusText != null) statusText.setText(s);
        });
    }

    /**
     * Gambar tampilan IG ke bitmap (PixelCopy, fallback View.draw).
     * Jalankan di thread pekerja, BUKAN thread UI: PixelCopy memanggil balik ke
     * thread UI, jadi menunggu di thread UI akan membuat deadlock.
     */
    private String captureIg() {
        try {
            final int[] geom = new int[6]; // winW, winH, locX, locY, igW, igH
            final android.view.Window[] win = new android.view.Window[1];
            final Bitmap[] fullOut = new Bitmap[1];
            CountDownLatch prep = new CountDownLatch(1);
            ui.post(() -> {
                try {
                    if (igWeb.getWidth() > 0 && igWeb.getHeight() > 0) {
                        android.view.View decor = getWindow().getDecorView();
                        geom[0] = decor.getWidth() > 0 ? decor.getWidth() : igWeb.getWidth();
                        geom[1] = decor.getHeight() > 0 ? decor.getHeight() : igWeb.getHeight();
                        int[] loc = new int[2];
                        igWeb.getLocationInWindow(loc);
                        geom[2] = loc[0];
                        geom[3] = loc[1];
                        geom[4] = igWeb.getWidth();
                        geom[5] = igWeb.getHeight();
                        win[0] = getWindow();
                        fullOut[0] = Bitmap.createBitmap(geom[0], geom[1], Bitmap.Config.ARGB_8888);
                    }
                } catch (Throwable t) {
                    Log.e(TAG, "captureIg prep gagal", t);
                }
                prep.countDown();
            });
            prep.await(1500, TimeUnit.MILLISECONDS);

            Bitmap full = fullOut[0];
            if (full == null || win[0] == null) return null;

            boolean ok = false;
            CountDownLatch latch = new CountDownLatch(1);
            final boolean[] res = new boolean[1];
            try {
                PixelCopy.request(win[0], full, copyResult -> {
                    res[0] = copyResult == PixelCopy.SUCCESS;
                    latch.countDown();
                }, ui);
                latch.await(2500, TimeUnit.MILLISECONDS);
                ok = res[0];
            } catch (Throwable ignored) {
            }

            Bitmap bmp;
            if (ok) {
                int x = Math.max(0, Math.min(geom[2], full.getWidth() - 1));
                int y = Math.max(0, Math.min(geom[3], full.getHeight() - 1));
                int w = Math.min(geom[4], full.getWidth() - x);
                int h = Math.min(geom[5], full.getHeight() - y);
                if (w > 0 && h > 0) {
                    bmp = Bitmap.createBitmap(full, x, y, w, h);
                    // createBitmap mengembalikan objek yang sama bila seluruh
                    // bitmap diambil. Jangan recycle bitmap yang masih dipakai.
                    if (bmp != full) full.recycle();
                } else {
                    bmp = full;
                }
            } else {
                // fallback: gambar langsung view di thread UI, ditunggu dari sini
                int fw = geom[4] > 0 ? geom[4] : full.getWidth();
                int fh = geom[5] > 0 ? geom[5] : full.getHeight();
                final Bitmap fb = Bitmap.createBitmap(fw, fh, Bitmap.Config.ARGB_8888);
                CountDownLatch dl = new CountDownLatch(1);
                ui.post(() -> {
                    try {
                        igWeb.draw(new android.graphics.Canvas(fb));
                    } catch (Throwable t) {
                        Log.e(TAG, "captureIg draw gagal", t);
                    }
                    dl.countDown();
                });
                dl.await(1500, TimeUnit.MILLISECONDS);
                full.recycle();
                bmp = fb;
            }

            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            bmp.compress(Bitmap.CompressFormat.JPEG, 85, bos);
            bmp.recycle();
            return "data:image/jpeg;base64," + Base64.encodeToString(bos.toByteArray(), Base64.NO_WRAP);
        } catch (Throwable t) {
            Log.e(TAG, "captureIg gagal", t);
            return null;
        }
    }

    public class Bridge {

        @JavascriptInterface
        public void igLoad(final String url) {
            if (url == null) return;
            lastIgUrl = url;
            ui.post(() -> {
                try {
                    igWeb.loadUrl(url);
                } catch (Throwable t) {
                    Log.e(TAG, "igLoad gagal", t);
                }
            });
        }

        @JavascriptInterface
        public void igEval(final String code, final String id) {
            ui.post(() -> {
                String wrapped = "(async()=>{let out;try{const r=await (" + code + ");"
                        + "out=JSON.stringify({ok:true,v:r===undefined?null:r});}"
                        + "catch(e){out=JSON.stringify({ok:false,e:String((e&&e.message)||e)});}"
                        + "try{AppBridge.igResult(" + JSONObject.quote(id) + ",out);}catch(err){}})();";
                try {
                    igWeb.evaluateJavascript(wrapped, null);
                } catch (Throwable t) {
                    deliverIgResult(id, "{\"ok\":false,\"e\":\"eval gagal\"}");
                }
            });
        }

        @JavascriptInterface
        public void igResult(final String id, final String json) {
            deliverIgResult(id, json);
        }

        @JavascriptInterface
        public String igShot() {
            // tampilkan IG agar PixelCopy menangkap halaman yang benar, lalu balikkan
            final String[] out = new String[1];
            final CountDownLatch latch = new CountDownLatch(1);
            ui.post(() -> {
                // Ingat tab yang tampil sekarang. Setelah tangkapan, pengguna
                // dibawa kembali ke tab itu, bukan selalu ke PR.
                final int priorTab = activeTab;
                final boolean needFront = !isIgOnTop();
                if (needFront) {
                    try {
                        igWeb.bringToFront();
                    } catch (Throwable ignored) {
                    }
                }
                ui.postDelayed(() -> new Thread(() -> {
                    try {
                        // Jalankan tangkapan di thread lain. PixelCopy mengirim
                        // callback ke thread UI; menunggu di thread UI membuat
                        // deadlock dan screenshot kosong.
                        out[0] = captureIg();
                        if (out[0] == null) out[0] = captureIg();
                    } catch (Throwable t) {
                        out[0] = null;
                    }
                    latch.countDown();
                    if (needFront) {
                        ui.post(() -> {
                            try {
                                if (priorTab == 2) igWeb.bringToFront();
                                else prWeb.bringToFront();
                            } catch (Throwable ignored) {
                            }
                        });
                    }
                }, "igShot").start(), needFront ? 350 : 0);
            });
            try {
                latch.await(12, TimeUnit.SECONDS);
            } catch (InterruptedException ignored) {
            }
            return out[0];
        }

        @JavascriptInterface
        public String igUrl() {
            return lastIgUrl;
        }

        @JavascriptInterface
        public void showTab(int which) {
            MainActivity.this.showTab(which);
        }

        @JavascriptInterface
        public void setStatus(String s) {
            MainActivity.this.setStatus(s);
        }

        @JavascriptInterface
        public void toast(final String s) {
            ui.post(() -> Toast.makeText(MainActivity.this, s, Toast.LENGTH_SHORT).show());
        }

        @JavascriptInterface
        public void log(String s) {
            Log.i(TAG, s == null ? "" : s);
        }

        /**
         * True bila situs host ini sudah punya sesi/akun login tersimpan.
         * Dipakai mesin untuk memutuskan apakah perlu menampilkan login dulu.
         */
        @JavascriptInterface
        public boolean hasLogin(String host) {
            if (host == null) return false;
            return sessions.hasLogin(host);
        }

        @JavascriptInterface
        public boolean hasSession(String host) {
            if (host == null) return false;
            return sessions.hasSession(host);
        }

        /**
         * Buka alamat di tab pengguna (bukan tab bot). Dipakai untuk monitor/dashboard.
         */
        @JavascriptInterface
        public void openInUserTab(String url) {
            final String u = url;
            ui.post(() -> MainActivity.this.openInUserTab(u));
        }

        /**
         * Ambil isi URL HTTPS dari native. Dipakai shim saat fetch ditolak
         * CORS (cek update). Hanya host yang diizinkan, hanya HTTPS.
         */
        @JavascriptInterface
        public String httpGet(final String url) {
            if (url == null) return null;
            HttpURLConnection conn = null;
            try {
                URL u = new URL(url);
                String host = u.getHost() == null ? "" : u.getHost().toLowerCase();
                if (!"https".equalsIgnoreCase(u.getProtocol())) return null;
                if (!HTTP_GET_HOSTS.contains(host)) return null;
                conn = (HttpURLConnection) u.openConnection();
                conn.setConnectTimeout(8000);
                conn.setReadTimeout(8000);
                conn.setRequestProperty("Accept", "application/json");
                // Kirim UA asli: Cloudflare menolak permintaan tanpa UA browser.
                if (!deviceUa.isEmpty()) {
                    conn.setRequestProperty("User-Agent", deviceUa);
                }
                int code = conn.getResponseCode();
                if (code < 200 || code >= 300) return null;
                try (InputStream is = conn.getInputStream()) {
                    ByteArrayOutputStream bos = new ByteArrayOutputStream();
                    byte[] buf = new byte[8192];
                    int n;
                    while ((n = is.read(buf)) > 0) bos.write(buf, 0, n);
                    return new String(bos.toByteArray(), StandardCharsets.UTF_8);
                }
            } catch (Throwable t) {
                Log.e(TAG, "httpGet gagal: " + url, t);
                return null;
            } finally {
                if (conn != null) {
                    try {
                        conn.disconnect();
                    } catch (Throwable ignored) {
                    }
                }
            }
        }
    }

    /** Jembatan untuk tab pengguna dan popup: hanya simpan akun dan log. */
    public class UserBridge {

        @JavascriptInterface
        public void saveAccount(String host, String user, String pass) {
            learnAccount(host, user, pass);
        }

        @JavascriptInterface
        public void log(String s) {
            Log.i(TAG, s == null ? "" : s);
        }
    }

    /** Jembatan terbatas untuk WebView situs: hasil eval, log, jaringan, akun. */
    public class IgBridge {

        @JavascriptInterface
        public void igResult(final String id, final String json) {
            deliverIgResult(id, json);
        }

        @JavascriptInterface
        public void igNet(final String status, final String url) {
            deliverIgNet(status, url);
        }

        @JavascriptInterface
        public void log(String s) {
            Log.i(TAG, s == null ? "" : s);
        }

        /**
         * Dipanggil pengintip form login: simpan akun ke sesi situs.
         * Hanya host + nama pengguna + sandi; tidak ada data lain.
         */
        @JavascriptInterface
        public void saveAccount(String host, String user, String pass) {
            learnAccount(host, user, pass);
        }

        @JavascriptInterface
        public boolean hasLogin(String host) {
            if (host == null) return false;
            return sessions.hasLogin(host);
        }

        @JavascriptInterface
        public boolean hasSession(String host) {
            if (host == null) return false;
            return sessions.hasSession(host);
        }
    }

    private void deliverIgResult(String id, String json) {
        final String js = "window.__onNativeResult&&window.__onNativeResult("
                + JSONObject.quote(id) + "," + JSONObject.quote(json == null ? "{}" : json) + ")";
        ui.post(() -> {
            try {
                prWeb.evaluateJavascript(js, null);
            } catch (Throwable ignored) {
            }
        });
    }

    private void deliverIgNet(String status, String url) {
        final String js = "window.__onIgNet&&window.__onIgNet("
                + JSONObject.quote(status == null ? "0" : status) + ","
                + JSONObject.quote(url == null ? "" : url) + ")";
        ui.post(() -> {
            try {
                prWeb.evaluateJavascript(js, null);
            } catch (Throwable ignored) {
            }
        });
    }
}
