const MON_QS = (() => { try { const t = new URLSearchParams(location.search).get('token'); return t ? '?token=' + encodeURIComponent(t) : ''; } catch { return ''; } })();

/**
 * PR.Social IG Bot — Live Monitor Dashboard Script (dashboard.js)
 * Mendukung 2 mode otomatis tanpa duplikasi kode:
 * 1. Extension Tab Mode (chrome.runtime tersedia) — kontrol & pantau 2 arah instan.
 * 2. Localhost Server Mode (http://localhost:8787) — streaming real-time via SSE (/api/stream).
 */

const isExtMode = typeof chrome !== 'undefined' && !!chrome.runtime?.id;
const sendExt   = (msg) => isExtMode ? chrome.runtime.sendMessage(msg).catch(() => null) : Promise.resolve(null);

// ── DOM Refs ──────────────────────────────────────────────────────────────────
const modeBadge       = document.getElementById('modeBadge');
const gaugeWrap       = document.getElementById('gaugeWrap');
const gaugeOuterArc   = document.getElementById('gaugeOuterArc');
const gaugeInnerArc   = document.getElementById('gaugeInnerArc');
const kpiSession      = document.getElementById('kpiSession');
const kpiHour         = document.getElementById('kpiHour');
const kpiDay          = document.getElementById('kpiDay');
const kpiErrors       = document.getElementById('kpiErrors');
const kpiEarnedTotal  = document.getElementById('kpiEarnedTotal');
const kpiEarnedSub    = document.getElementById('kpiEarnedSub');
const kpiEarnSession  = document.getElementById('kpiEarnSession');
const kpiEarnToday    = document.getElementById('kpiEarnToday');
const kpiEarnTotal    = document.getElementById('kpiEarnTotal');

const btnStart        = document.getElementById('btnStart');
const btnStop         = document.getElementById('btnStop');

const settingsCard    = document.getElementById('settingsCard');
const settingsHeader  = document.getElementById('settingsHeader');
const settingsForm    = document.getElementById('settingsForm');
const cfgHour         = document.getElementById('cfgHour');
const cfgHourNum      = document.getElementById('cfgHourNum');
const cfgDay          = document.getElementById('cfgDay');
const cfgDayNum       = document.getElementById('cfgDayNum');
const cfgMinRewardOn  = document.getElementById('cfgMinRewardOn');
const cfgMinRewardVal = document.getElementById('cfgMinRewardVal');
const cfgRewardBox    = document.getElementById('cfgRewardBox');
const syncNote        = document.getElementById('syncNote');
const settingsLockNotice = document.getElementById('settingsLockNotice');

const alertBanner     = document.getElementById('alertBanner');
const alertTitle      = document.getElementById('alertTitle');
const alertText       = document.getElementById('alertText');
const cooldownBanner  = document.getElementById('cooldownBanner');
const cooldownTitle   = document.getElementById('cooldownTitle');
const cooldownDesc    = document.getElementById('cooldownDesc');
const cooldownClock   = document.getElementById('cooldownClock');
const recheckBanner   = document.getElementById('recheckBanner');
const recheckDot      = document.getElementById('recheckDot');
const recheckTitle    = document.getElementById('recheckTitle');
const recheckDesc     = document.getElementById('recheckDesc');
const recheckCount    = document.getElementById('recheckCount');

const heroStatus      = document.getElementById('heroStatus');
const phaseText       = document.getElementById('phaseText');
const kpiRuntime      = document.getElementById('kpiRuntime');
const pipelineSteps   = Array.from(document.querySelectorAll('#pipeline .step'));
const logTerminal     = document.getElementById('logTerminal');
const btnCopyLogs     = document.getElementById('btnCopyLogs');
const btnClearLogs    = document.getElementById('btnClearLogs');
const devLogDateSelect = document.getElementById('devLogDateSelect');
const btnCopyDevLogs  = document.getElementById('btnCopyDevLogs');
const btnClearDevLogs = document.getElementById('btnClearDevLogs');
const devLogTerminal  = document.getElementById('devLogTerminal');

const updateBanner     = document.getElementById('updateBanner');
const updateBadgeText  = document.getElementById('updateBadgeText');
const updateCurrentVer = document.getElementById('updateCurrentVer');
const updateChangelog  = document.getElementById('updateChangelog');
const btnDownloadUpdate = document.getElementById('btnDownloadUpdate');
const linkReleaseNotes = document.getElementById('linkReleaseNotes');
const btnDismissUpdate = document.getElementById('btnDismissUpdate');
const btnCheckUpdate   = document.getElementById('btnCheckUpdate');
const dashVersionLabel = document.getElementById('dashVersionLabel');
let localDismissedUpdateVer = '';

// ── Constants & State ─────────────────────────────────────────────────────────
const OUTER_CIRC = 2 * Math.PI * 59; // ~370.71
const INNER_CIRC = 2 * Math.PI * 48; // ~301.59

const PHASE_NAMES = {
  idle:               'Siap dijalankan',
  clicking_start:     'Ambil task IG',
  waiting_link:       'Cek link dan bukti',
  opening_instagram:  'Buka IG',
  waiting_follow:     'Eksekusi aksi IG',
  returning_prsocial: 'Kembali',
  clicking_check:     'Verifikasi bukti / Check',
  paused:             'Jeda kuota',
  reconnecting:       'Koneksi terputus',
};

const LEVEL_LABELS = {
  info:    'info',
  success: 'ok',
  warn:    'warn',
  error:   'error',
};

let currentState = null;
let autoSaveTimer = null;
let savedNoteTimer = null;

// ── Helpers ───────────────────────────────────────────────────────────────────
function fmtDuration(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return [h, m, s].map(n => String(n).padStart(2, '0')).join(':');
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}
const esc = escapeHtml;

function setArcProgress(el, circ, ratio) {
  const clamped = Math.max(0, Math.min(1, ratio));
  el.style.strokeDashoffset = (circ * (1 - clamped)).toFixed(2);
  el.style.opacity = clamped > 0 ? '1' : '0';
}

function updateSliderFill(el, val, min, max, color) {
  const pct = ((val - min) / Math.max(1, max - min)) * 100;
  el.style.background = `linear-gradient(to right, ${color} 0%, ${color} ${pct}%, #d4e1da ${pct}%, #d4e1da 100%)`;
}

// ── Collapsible Settings Panel ────────────────────────────────────────────────
settingsHeader.addEventListener('click', () => {
  const isOpen = settingsCard.classList.toggle('open');
  settingsForm.classList.toggle('hidden', !isOpen);
  settingsHeader.setAttribute('aria-expanded', String(isOpen));
});

// ── Render ────────────────────────────────────────────────────────────────────
function safeHttpUrl(raw) {
  return typeof raw === 'string' && /^https?:\/\//i.test(raw.trim()) ? raw.trim() : '';
}

function renderUpdateBanner(upd) {
  if (dashVersionLabel) {
    const manifestVer = isExtMode ? (chrome.runtime.getManifest?.().version || '1.0.0') : '';
    const ver = upd?.currentVersion || manifestVer;
    if (ver) dashVersionLabel.textContent = `v${ver}`;
  }
  if (!updateBanner) return;

  const show = Boolean(
    upd &&
    upd.hasUpdate &&
    upd.latestVersion &&
    upd.dismissedVersion !== upd.latestVersion &&
    localDismissedUpdateVer !== upd.latestVersion
  );
  if (!show) {
    updateBanner.classList.add('hidden');
    return;
  }

  updateBadgeText.textContent = `Update tersedia · v${upd.latestVersion}`;
  updateCurrentVer.textContent = upd.currentVersion ? `(terpasang v${upd.currentVersion})` : '';

  updateChangelog.textContent = '';
  const items = Array.isArray(upd.changelog) ? upd.changelog.slice(0, 6) : [];
  items.forEach(text => {
    const li = document.createElement('li');
    li.textContent = String(text);
    updateChangelog.appendChild(li);
  });
  updateChangelog.classList.toggle('hidden', items.length === 0);

  const dl = safeHttpUrl(upd.downloadUrl);
  const pg = safeHttpUrl(upd.pageUrl);
  const mainHref = dl || pg;
  if (mainHref) {
    btnDownloadUpdate.href = mainHref;
    btnDownloadUpdate.classList.remove('hidden');
  } else {
    btnDownloadUpdate.classList.add('hidden');
  }
  if (pg && pg !== mainHref) {
    linkReleaseNotes.href = pg;
    linkReleaseNotes.classList.remove('hidden');
  } else {
    linkReleaseNotes.classList.add('hidden');
  }

  updateBanner.classList.remove('hidden');
}

function renderState(s) {
  if (!s) return;
  currentState = s;
  renderUpdateBanner(s.update);

  const running = !!s.running;
  const phase   = s.phase || 'idle';
  const hasLimitError = !running && s.lastError && /limit|try again later/i.test(s.lastError);

  // Hero Status
  heroStatus.textContent = hasLimitError
    ? 'IG terkena limit'
    : running
      ? (phase === 'paused' ? 'Bot jeda kuota' : (phase === 'reconnecting' ? 'Koneksi terputus' : (s.isFollowLimited ? 'Bot bekerja (Like & Komen)' : 'Bot bekerja')))
      : 'Bot istirahat';

  // Start / Stop visibility
  btnStart.classList.toggle('hidden', running);
  btnStop.classList.toggle('hidden', !running);

  // Alert Banner
  if (s.lastError && (hasLimitError || (!running && phase !== 'paused'))) {
    if (hasLimitError) {
      alertTitle.textContent = 'Peringatan Limit Instagram';
    } else {
      alertTitle.textContent = 'Pemberitahuan Bot';
    }
    alertText.textContent = s.lastError;
    alertBanner.classList.remove('hidden');
  } else {
    alertBanner.classList.add('hidden');
  }

  // Recheck My Tasks Banner
  const rc = s.recheck;
  if (rc && (rc.active || (running && (phase === 'paused' || s.isFollowLimited) && rc.summary))) {
    recheckBanner.classList.remove('hidden');
    recheckDot.classList.toggle('active', !!rc.active);
    if (rc.active) {
      recheckTitle.textContent = 'Recheck PR.Social My Tasks';
      recheckDesc.textContent  = rc.currentUser
        ? `Memastikan follow akun @${rc.currentUser}...`
        : 'Membuka halaman My Tasks...';
      recheckCount.textContent = `${rc.done}/${rc.total}`;
    } else {
      recheckTitle.textContent = 'Recheck My Tasks Selesai';
      recheckDesc.textContent  = rc.summary;
      recheckCount.textContent = `${rc.done}/${rc.total}`;
    }
  } else {
    recheckBanner.classList.add('hidden');
  }

  // Gauge & Stats (kuota terpisah per tipe dari state.quota)
  const sessionNow = s.taskCount ?? 0;
  const hourMax    = s.maxPerHour ?? 12;
  const dayMax     = s.maxPerDay ?? 100;
  const q = s.quota || {
    follow:  { enabled: true, hour: s.followsThisHour ?? 0, hourMax, day: s.followsToday ?? 0, dayMax },
    like:    { enabled: true, hour: 0, hourMax: 12, day: 0, dayMax: 100 },
    comment: { enabled: true, hour: 0, hourMax: 6,  day: 0, dayMax: 50 },
  };

  window.__dashQuotaState = q;
  const fmtDashQuota = (item) => {
    if (!item || !item.enabled) return 'nonaktif';
    const base = `jam ${item.hour}/${item.hourMax} · hari ${item.day}/${item.dayMax}`;
    if (running && item.nextReadyAt && item.nextReadyAt > Date.now()) {
      const rem = item.nextReadyAt - Date.now();
      const totalSec = Math.max(1, Math.ceil(rem / 1000));
      const m = Math.floor(totalSec / 60);
      const sec = totalSec % 60;
      const tag = m >= 60
        ? `${Math.floor(m / 60)}j ${String(m % 60).padStart(2, '0')}m`
        : `${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
      return `${base} · jeda ${tag}`;
    }
    return base;
  };
  kpiSession.textContent = sessionNow;
  kpiHour.textContent    = fmtDashQuota(q.follow);
  kpiDay.textContent     = fmtDashQuota(q.like);
  const kpiCommentEl = document.getElementById('kpiCommentQuota');
  if (kpiCommentEl) kpiCommentEl.textContent = fmtDashQuota(q.comment);
  kpiErrors.textContent  = s.errorCount ?? 0;

  const dRowF = document.getElementById('dashRowFollow');
  const dRowL = document.getElementById('dashRowLike');
  const dRowC = document.getElementById('dashRowComment');
  if (dRowF) dRowF.style.opacity = q.follow.enabled ? '1' : '0.45';
  if (dRowL) dRowL.style.opacity = q.like.enabled ? '1' : '0.45';
  if (dRowC) dRowC.style.opacity = q.comment.enabled ? '1' : '0.45';

  const dashSummaryEl = document.getElementById('dashQuotaSummary');
  if (dashSummaryEl) {
    dashSummaryEl.textContent =
      `Like: ${q.like.enabled ? `${q.like.hourMax}/jam, ${q.like.dayMax}/hari` : 'nonaktif'} · ` +
      `Komen: ${q.comment.enabled ? `${q.comment.hourMax}/jam, ${q.comment.dayMax}/hari` : 'nonaktif'}`;
  }

  const earnedTotal   = Number(s.earnedTotal ?? 0).toFixed(4);
  const earnedSession = Number(s.earnedSession ?? 0).toFixed(4);
  const earnedToday   = Number(s.earnedToday ?? 0).toFixed(4);
  kpiEarnedTotal.textContent = `$${earnedTotal}`;
  kpiEarnedSub.textContent   = `Sesi ini $${earnedSession}, hari ini $${earnedToday}`;

  const summaryEl = document.getElementById('settingsSummary');
  if (summaryEl) summaryEl.textContent = `${hourMax}/jam, ${dayMax}/hari`;

  // Earnings
  const fmtUsd = (v) => '$' + Number(v || 0).toFixed(4);
  if (kpiEarnSession) kpiEarnSession.textContent = fmtUsd(s.earnedSession);
  if (kpiEarnToday)   kpiEarnToday.textContent   = fmtUsd(s.earnedToday);
  if (kpiEarnTotal)   kpiEarnTotal.textContent   = fmtUsd(s.earnedTotal);

  const activeTypes = [q.follow, q.like, q.comment].filter(t => t.enabled);
  const maxHourRatio = activeTypes.reduce((m, t) => Math.max(m, t.hourMax > 0 ? t.hour / t.hourMax : 0), 0);
  const maxDayRatio  = activeTypes.reduce((m, t) => Math.max(m, t.dayMax > 0 ? t.day / t.dayMax : 0), 0);
  const isGaugeActive = running || sessionNow > 0 || activeTypes.some(t => t.hour > 0 || t.day > 0);
  gaugeWrap.classList.toggle('active', isGaugeActive);
  gaugeWrap.classList.toggle('working', running && phase !== 'paused');
  gaugeWrap.setAttribute('aria-label', `${sessionNow} task sesi ini, rasio jam tertinggi ${Math.round(maxHourRatio * 100)}%, rasio hari tertinggi ${Math.round(maxDayRatio * 100)}%`);

  const hourPct = Math.min(100, Math.max(0, maxHourRatio * 100));
  const dayPct  = Math.min(100, Math.max(0, maxDayRatio * 100));
  gaugeInnerArc.setAttribute('stroke-dasharray', `${hourPct.toFixed(1)} 100`);
  gaugeOuterArc.setAttribute('stroke-dasharray', `${dayPct.toFixed(1)} 100`);
  gaugeInnerArc.style.opacity = hourPct > 0 ? '1' : '0';
  gaugeOuterArc.style.opacity = dayPct > 0 ? '1' : '0';

  // Settings locking and input protection
  const isLocked = running || phase === 'paused';
  if (settingsLockNotice) {
    settingsLockNotice.classList.toggle('hidden', !isLocked);
  }

  cfgHour.disabled    = isLocked;
  cfgHourNum.disabled = isLocked;
  cfgDay.disabled     = isLocked;
  cfgDayNum.disabled  = isLocked;
  cfgMinRewardOn.disabled = isLocked;
  cfgMinRewardVal.disabled = isLocked || !cfgMinRewardOn.checked;
  ['cfgFollowOn', 'cfgLikeOn', 'cfgLikeHour', 'cfgLikeDay', 'cfgCommentOn', 'cfgCommentHour', 'cfgCommentDay'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.disabled = isLocked;
  });

  if (isLocked) {
    cfgHour.value    = hourMax;
    cfgHourNum.value = hourMax;
    cfgDay.value     = dayMax;
    cfgDayNum.value  = dayMax;
    updateSliderFill(cfgHour, hourMax, Number(cfgHour.min) || 1, 20, '#187a69');
    updateSliderFill(cfgDay, dayMax, Number(cfgDay.min) || 50, 200, '#4eb69e');
  } else {
    const minH = Math.max(1, s.followsThisHour ?? 0);
    cfgHour.min    = minH;
    cfgHourNum.min = minH;
    if (document.activeElement !== cfgHourNum && Number(cfgHourNum.value) < minH) {
      cfgHourNum.value = minH;
      cfgHour.value    = minH;
      updateSliderFill(cfgHour, minH, minH, 20, '#187a69');
    }

    const minD = Math.max(50, s.followsToday ?? 0, Number(cfgHourNum.value) || 1);
    cfgDay.min    = minD;
    cfgDayNum.min = minD;
    if (document.activeElement !== cfgDayNum && Number(cfgDayNum.value) < minD) {
      cfgDayNum.value = minD;
      cfgDay.value    = minD;
      updateSliderFill(cfgDay, minD, minD, 200, '#4eb69e');
    }
  }

  // Phase Subtitle & 6-Step Stepper
  phaseText.textContent = `Fase saat ini: ${PHASE_NAMES[phase] || phase}`;

  const activeIdx = running
    ? pipelineSteps.findIndex(el => el.dataset.step === phase)
    : -1;

  pipelineSteps.forEach((el, idx) => {
    el.classList.toggle('done', activeIdx > idx);
    el.classList.toggle('active', activeIdx === idx);
  });

  // Logs Table (dengan tab Semua / Perlu perhatian & pengelompokan log recheck)
  const logs = Array.isArray(s.logs) ? s.logs : [];
  const warnCount = logs.filter(l => l.level === 'warn' || l.level === 'error').length;
  const warnBadge = document.getElementById('warnCountBadge');
  if (warnBadge) warnBadge.textContent = warnCount;

  const filteredLogs = window.__logFilterMode === 'warn'
    ? logs.filter(l => l.level === 'warn' || l.level === 'error')
    : logs;

  if (filteredLogs.length === 0) {
    logTerminal.innerHTML = `<div class="log-empty">${window.__logFilterMode === 'warn' ? 'Tidak ada log yang perlu perhatian.' : 'Belum ada log aktivitas.'}</div>`;
  } else {
    const renderRow = (item) => {
      const rawLvl = item.level || 'info';
      const label  = LEVEL_LABELS[rawLvl] || rawLvl;
      const cleanMsg = String(item.msg || '').replace(/^Recheck @/i, '@');
      return `
        <div class="log-row">
          <span class="log-time">${escapeHtml(item.time)}</span>
          <span class="log-badge ${escapeHtml(rawLvl)}">${escapeHtml(label)}</span>
          <span class="log-msg">${escapeHtml(cleanMsg)}</span>
        </div>
      `;
    };

    const chunks = [];
    let recheckBuf = [];
    const flushBuf = () => {
      if (recheckBuf.length >= 2) {
        chunks.push(`
          <details class="log-group">
            <summary class="log-group-summary">
              <span>Recheck My Tasks: ${recheckBuf.length} akun dicek</span>
              <span class="log-group-hint">Tampilkan ${recheckBuf.length} baris</span>
            </summary>
            <div class="log-group-items">${recheckBuf.map(renderRow).join('')}</div>
          </details>
        `);
      } else {
        recheckBuf.forEach(item => chunks.push(renderRow(item)));
      }
      recheckBuf = [];
    };

    for (const item of filteredLogs) {
      if (/^Recheck @/i.test(item.msg || '')) {
        recheckBuf.push(item);
      } else {
        flushBuf();
        chunks.push(renderRow(item));
      }
    }
    flushBuf();
    logTerminal.innerHTML = chunks.join('');
  }

  updateTimers();
}

function updateTimers() {
  if (!currentState) return;
  if (window.__dashQuotaState) {
    const isRun = !!currentState.running;
    const fmtQ = (item) => {
      if (!item || !item.enabled) return 'nonaktif';
      const base = `jam ${item.hour}/${item.hourMax} · hari ${item.day}/${item.dayMax}`;
      if (isRun && item.nextReadyAt && item.nextReadyAt > Date.now()) {
        const totalSec = Math.max(1, Math.ceil((item.nextReadyAt - Date.now()) / 1000));
        const m = Math.floor(totalSec / 60);
        const sec = totalSec % 60;
        const tag = m >= 60 ? `${Math.floor(m / 60)}j ${String(m % 60).padStart(2, '0')}m` : `${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
        return `${base} · jeda ${tag}`;
      }
      return base;
    };
    kpiHour.textContent = fmtQ(window.__dashQuotaState.follow);
    kpiDay.textContent  = fmtQ(window.__dashQuotaState.like);
    const kpiCommentEl = document.getElementById('kpiCommentQuota');
    if (kpiCommentEl) kpiCommentEl.textContent = fmtQ(window.__dashQuotaState.comment);
  }

  // Runtime
  if (currentState.running && currentState.startedAt) {
    kpiRuntime.textContent = `Durasi aktif: ${fmtDuration(Date.now() - currentState.startedAt)}`;
    kpiRuntime.classList.remove('hidden');
  } else {
    kpiRuntime.classList.add('hidden');
  }

  // Cooldown Banner
  const fcUntil = currentState.followCooldownUntil || currentState.igFollowLimitUntil || 0;
  if (currentState.running && currentState.phase === 'paused' && currentState.pauseUntil > 0) {
    const rem = Math.max(0, currentState.pauseUntil - Date.now());
    const isDaily = currentState.pauseType === 'daily';
    const timeStr = new Date(currentState.pauseUntil).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });

    cooldownTitle.textContent = isDaily ? 'JEDA 24 JAM (KUOTA HARIAN TERCAPAI)' : 'JEDA 1 JAM (KUOTA PER JAM TERCAPAI)';
    cooldownDesc.textContent  = isDaily
      ? `Bot otomatis melanjutkan besok pada pukul ${timeStr}`
      : `Bot otomatis melanjutkan pada pukul ${timeStr}`;
    cooldownClock.textContent = fmtDuration(rem);
    cooldownBanner.classList.remove('hidden');
  } else if (fcUntil > Date.now()) {
    const rem = Math.max(0, fcUntil - Date.now());
    const remMin = Math.max(1, Math.ceil(rem / 60000));
    const reasonText = currentState.followCooldownReason === 'ig_warning' ? 'Peringatan limit Instagram' : 'Batas per jam tercapai';
    cooldownTitle.textContent = `Follow IG cooldown, ${remMin}m tersisa (${reasonText})`;
    cooldownDesc.textContent  = reasonText;
    cooldownClock.textContent = fmtDuration(rem);
    cooldownBanner.classList.remove('hidden');
  } else if (currentState.running && (currentState.quota?.follow?.nextReadyAt || 0) > Date.now()) {
    const rem = Math.max(0, currentState.quota.follow.nextReadyAt - Date.now());
    cooldownTitle.textContent = 'Jeda antar Follow IG';
    cooldownDesc.textContent  = currentState.waitReason || 'Menyebar kuota · pantau Like & Komen';
    cooldownClock.textContent = fmtDuration(rem);
    cooldownBanner.classList.remove('hidden');
  } else if (currentState.running && (currentState.waitUntilTs || 0) > Date.now()) {
    const rem = Math.max(0, currentState.waitUntilTs - Date.now());
    cooldownTitle.textContent = 'Jeda sementara';
    cooldownDesc.textContent  = currentState.waitReason || 'Menunggu siklus berikutnya';
    cooldownClock.textContent = fmtDuration(rem);
    cooldownBanner.classList.remove('hidden');
  } else {
    cooldownBanner.classList.add('hidden');
  }
}

function syncSettingsForm(cfg) {
  if (!cfg) return;
  const h = cfg.maxPerHour ?? 12;
  const d = cfg.maxPerDay ?? 100;
  cfgHour.value    = h;
  cfgHourNum.value = h;
  cfgDay.value     = d;
  cfgDayNum.value  = d;
  updateSliderFill(cfgHour, h, 1, 20, '#187a69');
  updateSliderFill(cfgDay, d, 50, 200, '#4eb69e');

  cfgMinRewardOn.checked = !!cfg.minRewardEnabled;
  if (document.activeElement !== cfgMinRewardVal) {
    cfgMinRewardVal.value = (cfg.minRewardValue ?? 0.0019).toFixed(4);
  }
  cfgRewardBox.classList.toggle('disabled', !cfgMinRewardOn.checked);
  const inputBox = document.getElementById('cfgRewardInputBox');
  if (inputBox) inputBox.classList.toggle('is-disabled', !cfgMinRewardOn.checked);
  cfgMinRewardVal.disabled = !cfgMinRewardOn.checked || !isExtMode;

  const fOn = document.getElementById('cfgFollowOn');
  const lOn = document.getElementById('cfgLikeOn');
  const cOn = document.getElementById('cfgCommentOn');
  const lH  = document.getElementById('cfgLikeHour');
  const lD  = document.getElementById('cfgLikeDay');
  const cH  = document.getElementById('cfgCommentHour');
  const cD  = document.getElementById('cfgCommentDay');
  if (fOn) fOn.checked = cfg.followEnabled !== false;
  if (lOn) lOn.checked = cfg.likeEnabled !== false;
  if (cOn) cOn.checked = cfg.commentEnabled !== false;
  if (lH && document.activeElement !== lH) lH.value = cfg.likeMaxPerHour ?? 12;
  if (lD && document.activeElement !== lD) lD.value = cfg.likeMaxPerDay ?? 100;
  if (cH && document.activeElement !== cH) cH.value = cfg.commentMaxPerHour ?? 6;
  if (cD && document.activeElement !== cD) cD.value = cfg.commentMaxPerDay ?? 50;
}

// ── Settings Persistence (Extension Mode) ─────────────────────────────────────
const clamp = (v, min, max, fallback) => {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
};

async function persistSettings(normalizeInputs = true) {
  if (!isExtMode) return;
  if (currentState?.running || currentState?.phase === 'paused') return;

  const minH = Math.max(1, Number(cfgHourNum.min) || 1);
  const h    = clamp(cfgHourNum.value, minH, 20, minH);

  const minD = Math.max(Number(cfgDayNum.min) || 50, h);
  let d      = clamp(cfgDayNum.value, minD, 200, Math.max(100, minD));
  if (d < minD) d = minD;

  if (normalizeInputs) {
    cfgHour.value    = h;
    cfgHourNum.value = h;
    cfgDay.value     = d;
    cfgDayNum.value  = d;
    updateSliderFill(cfgHour, h, minH, 20, '#187a69');
    updateSliderFill(cfgDay, d, minD, 200, '#4eb69e');
  }

  const rawMin = parseFloat(cfgMinRewardVal.value);
  const minVal = Number.isFinite(rawMin) && rawMin >= 0 ? Number(rawMin.toFixed(4)) : 0.0019;
  if (normalizeInputs) cfgMinRewardVal.value = minVal.toFixed(4);

  const fOn = document.getElementById('cfgFollowOn');
  const lOn = document.getElementById('cfgLikeOn');
  const cOn = document.getElementById('cfgCommentOn');
  const lH  = document.getElementById('cfgLikeHour');
  const lD  = document.getElementById('cfgLikeDay');
  const cH  = document.getElementById('cfgCommentHour');
  const cD  = document.getElementById('cfgCommentDay');

  const likeHourVal = clamp(lH?.value, 1, 20, 12);
  const likeDayVal  = Math.max(likeHourVal, clamp(lD?.value, 1, 200, 100));
  const commHourVal = clamp(cH?.value, 1, 20, 6);
  const commDayVal  = Math.max(commHourVal, clamp(cD?.value, 1, 200, 50));
  if (normalizeInputs) {
    if (lH) lH.value = likeHourVal;
    if (lD) lD.value = likeDayVal;
    if (cH) cH.value = commHourVal;
    if (cD) cD.value = commDayVal;
  }

  const res = await sendExt({
    type: 'SET_SETTINGS',
    settings: {
      maxPerHour: h,
      maxPerDay: d,
      followEnabled: fOn ? !!fOn.checked : true,
      likeEnabled: lOn ? !!lOn.checked : true,
      commentEnabled: cOn ? !!cOn.checked : true,
      likeMaxPerHour: likeHourVal,
      likeMaxPerDay: likeDayVal,
      commentMaxPerHour: commHourVal,
      commentMaxPerDay: commDayVal,
      minRewardEnabled: cfgMinRewardOn.checked,
      minRewardValue: minVal,
    },
  });

  if (res?.ok) {
    syncNote.textContent = 'Tersimpan ✓';
    syncNote.classList.add('saved');
    if (savedNoteTimer) clearTimeout(savedNoteTimer);
    savedNoteTimer = setTimeout(() => {
      syncNote.textContent = 'Tersimpan otomatis';
      syncNote.classList.remove('saved');
    }, 1400);
  }
}

function scheduleAutoSave(normalizeInputs = false) {
  if (!isExtMode) return;
  if (currentState?.running || currentState?.phase === 'paused') return;
  if (autoSaveTimer) clearTimeout(autoSaveTimer);
  autoSaveTimer = setTimeout(() => persistSettings(normalizeInputs), 200);
}

// ── Mode Binding ──────────────────────────────────────────────────────────────
if (isExtMode) {
  modeBadge.classList.add('hidden');
  syncNote.textContent = 'Tersimpan otomatis';

  sendExt({ type: 'GET_STATE' }).then(r => { if (r?.state) renderState(r.state); });
  sendExt({ type: 'GET_SETTINGS' }).then(r => { if (r?.ok) syncSettingsForm(r.settings); });

  chrome.runtime.onMessage.addListener(msg => {
    if (msg.type === 'STATE_UPDATE' && msg.state) renderState(msg.state);
  });

  setInterval(() => {
    sendExt({ type: 'GET_STATE' }).then(r => { if (r?.state) renderState(r.state); });
  }, 2000);

let cachedDevLogsByDate = {};

function formatLogsForCopy(logs, datePrefix = '') {
  if (!Array.isArray(logs) || logs.length === 0) return '';
  return logs.map(item => {
    const lvl = (item.level || 'info').toUpperCase();
    const dt = datePrefix ? `${datePrefix} ${item.time}` : item.time;
    return `[${dt}] [${lvl}] ${item.msg}`;
  }).join('\n');
}

async function copyTextToClipboard(text, btnEl) {
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    if (btnEl) {
      const span = btnEl.querySelector('span');
      const prev = span ? span.textContent : '';
      btnEl.classList.add('copied');
      if (span) span.textContent = 'Tersalin!';
      setTimeout(() => {
        btnEl.classList.remove('copied');
        if (span) span.textContent = prev;
      }, 1500);
    }
  } catch {}
}

function renderDevLogs(devLogsByDate) {
  cachedDevLogsByDate = devLogsByDate || {};
  const dates = Object.keys(cachedDevLogsByDate).sort().reverse();
  const prevSelected = devLogDateSelect.value;

  const devStatusEl = document.getElementById('devLogStatus');
  if (dates.length === 0) {
    if (devStatusEl) devStatusEl.textContent = 'Kosong';
    devLogDateSelect.innerHTML = '<option value="">Tidak ada tanggal</option>';
    devLogTerminal.innerHTML = '<div class="log-empty">Belum ada log developer tersimpan.</div>';
    return;
  }
  if (devStatusEl) devStatusEl.textContent = `${dates.length} hari`;

  devLogDateSelect.innerHTML = dates.map(d => `<option value="${esc(d)}">${esc(d)} (${cachedDevLogsByDate[d].length})</option>`).join('');
  const activeDate = dates.includes(prevSelected) ? prevSelected : dates[0];
  devLogDateSelect.value = activeDate;

  const list = Array.isArray(cachedDevLogsByDate[activeDate]) ? cachedDevLogsByDate[activeDate] : [];
  if (list.length === 0) {
    devLogTerminal.innerHTML = '<div class="log-empty">Tidak ada log pada tanggal ini.</div>';
    return;
  }

  devLogTerminal.innerHTML = list.map(item => {
    const rawLvl = item.level || 'info';
    const label  = LEVEL_LABELS[rawLvl] || rawLvl;
    return `
      <div class="log-row">
        <span class="log-time">${esc(item.time)}</span>
        <span class="log-badge ${esc(rawLvl)}">${esc(label)}</span>
        <span class="log-msg">${esc(item.msg)}</span>
      </div>
    `;
  }).join('');
}

function refreshDevLogs() {
  sendExt({ type: 'GET_DEV_LOGS' }).then(r => {
    if (r?.ok) renderDevLogs(r.devLogsByDate);
  });
}

  window.__logFilterMode = 'all';
  const tabLogAll = document.getElementById('tabLogAll');
  const tabLogWarn = document.getElementById('tabLogWarn');
  if (tabLogAll && tabLogWarn) {
    tabLogAll.addEventListener('click', () => {
      window.__logFilterMode = 'all';
      tabLogAll.classList.add('active');
      tabLogWarn.classList.remove('active');
      tabLogAll.setAttribute('aria-selected', 'true');
      tabLogWarn.setAttribute('aria-selected', 'false');
      if (currentState) renderState(currentState);
    });
    tabLogWarn.addEventListener('click', () => {
      window.__logFilterMode = 'warn';
      tabLogWarn.classList.add('active');
      tabLogAll.classList.remove('active');
      tabLogWarn.setAttribute('aria-selected', 'true');
      tabLogAll.setAttribute('aria-selected', 'false');
      if (currentState) renderState(currentState);
    });
  }

  btnStart.addEventListener('click', () => sendExt({ type: 'START_BOT' }));
  btnStop.addEventListener('click', () => sendExt({ type: 'STOP_BOT' }));
  btnClearLogs.addEventListener('click', () => sendExt({ type: 'CLEAR_LOGS' }));
  btnCopyLogs.addEventListener('click', () => {
    const text = formatLogsForCopy(currentState?.logs || []);
    copyTextToClipboard(text, btnCopyLogs);
  });
  devLogDateSelect.addEventListener('change', () => renderDevLogs(cachedDevLogsByDate));
  btnCopyDevLogs.addEventListener('click', () => {
    const dateKey = devLogDateSelect.value;
    const text = formatLogsForCopy(cachedDevLogsByDate[dateKey] || [], dateKey);
    copyTextToClipboard(text, btnCopyDevLogs);
  });
  btnClearDevLogs.addEventListener('click', () => {
    const dateKey = devLogDateSelect.value;
    if (!dateKey) return;
    sendExt({ type: 'CLEAR_DEV_LOGS', date: dateKey }).then(r => {
      if (r?.ok) renderDevLogs(r.devLogsByDate);
    });
  });

  refreshDevLogs();
  setInterval(refreshDevLogs, 4000);

  settingsForm.addEventListener('submit', (e) => {
    e.preventDefault();
    persistSettings(true);
  });

  cfgHour.addEventListener('input', () => {
    const minH = Math.max(1, Number(cfgHour.min) || 1);
    const v    = clamp(cfgHour.value, minH, 20, minH);
    cfgHourNum.value = v;
    updateSliderFill(cfgHour, v, minH, 20, '#187a69');
    scheduleAutoSave(false);
  });
  cfgHour.addEventListener('change', () => persistSettings(true));
  cfgHourNum.addEventListener('input', () => {
    const minH = Math.max(1, Number(cfgHourNum.min) || 1);
    const v    = clamp(cfgHourNum.value, minH, 20, minH);
    cfgHour.value = v;
    updateSliderFill(cfgHour, v, minH, 20, '#187a69');
    scheduleAutoSave(false);
  });
  cfgHourNum.addEventListener('blur', () => persistSettings(true));

  cfgDay.addEventListener('input', () => {
    const minD = Math.max(50, Number(cfgDay.min) || 50);
    const v    = clamp(cfgDay.value, minD, 200, minD);
    cfgDayNum.value = v;
    updateSliderFill(cfgDay, v, minD, 200, '#4eb69e');
    scheduleAutoSave(false);
  });
  cfgDay.addEventListener('change', () => persistSettings(true));
  cfgDayNum.addEventListener('input', () => {
    const minD = Math.max(50, Number(cfgDayNum.min) || 50);
    const raw  = Math.round(Number(cfgDayNum.value));
    if (Number.isFinite(raw) && raw >= minD && raw <= 200) {
      cfgDay.value = raw;
      updateSliderFill(cfgDay, raw, minD, 200, '#4eb69e');
      scheduleAutoSave(false);
    }
  });
  cfgDayNum.addEventListener('blur', () => persistSettings(true));

  cfgMinRewardOn.addEventListener('change', () => {
    cfgRewardBox.classList.toggle('disabled', !cfgMinRewardOn.checked);
    const inputBox = document.getElementById('cfgRewardInputBox');
    if (inputBox) inputBox.classList.toggle('is-disabled', !cfgMinRewardOn.checked);
    cfgMinRewardVal.disabled = !cfgMinRewardOn.checked;
    persistSettings(false);
  });
  cfgMinRewardVal.addEventListener('input', () => scheduleAutoSave(false));
  cfgMinRewardVal.addEventListener('change', () => persistSettings(true));

  const dF = document.getElementById('cfgFollowOn');
  const dL = document.getElementById('cfgLikeOn');
  const dC = document.getElementById('cfgCommentOn');
  const dLH = document.getElementById('cfgLikeHour');
  const dLD = document.getElementById('cfgLikeDay');
  const dCH = document.getElementById('cfgCommentHour');
  const dCD = document.getElementById('cfgCommentDay');
  [dF, dL, dC].forEach(sw => {
    if (!sw) return;
    sw.addEventListener('change', () => {
      if (!(dF?.checked || dL?.checked || dC?.checked)) {
        sw.checked = true;
        return;
      }
      persistSettings(false);
    });
  });
  [dLH, dLD, dCH, dCD].forEach(inp => {
    if (!inp) return;
    inp.addEventListener('input', () => scheduleAutoSave(false));
    inp.addEventListener('change', () => persistSettings(true));
  });

  const cfgMonitorOn = document.getElementById('cfgMonitorOn');
  const cfgMonitorTokenRow = document.getElementById('cfgMonitorTokenRow');
  const cfgMonitorTokenField = document.getElementById('cfgMonitorTokenField');
  const cfgBtnCopyToken = document.getElementById('cfgBtnCopyToken');
  if (cfgMonitorOn && cfgMonitorTokenRow && cfgMonitorTokenField && cfgBtnCopyToken) {
    sendExt({ type: 'GET_MONITOR' }).then(monRes => {
      if (monRes?.ok) {
        cfgMonitorOn.checked = !!monRes.enabled;
        cfgMonitorTokenField.value = monRes.token || '';
        cfgMonitorTokenRow.classList.toggle('hidden', !monRes.enabled);
      }
    });
    cfgMonitorOn.addEventListener('change', async () => {
      const res = await sendExt({ type: 'SET_MONITOR', enabled: cfgMonitorOn.checked });
      if (res?.ok) cfgMonitorTokenRow.classList.toggle('hidden', !res.enabled);
    });
    cfgBtnCopyToken.addEventListener('click', () => {
      copyTextToClipboard(cfgMonitorTokenField.value || '', cfgBtnCopyToken);
    });
  }

  if (btnCheckUpdate) {
    let dashResetTimer = null;
    btnCheckUpdate.addEventListener('click', async () => {
      if (dashResetTimer) clearTimeout(dashResetTimer);
      localDismissedUpdateVer = '';
      btnCheckUpdate.disabled = true;
      btnCheckUpdate.textContent = 'Memeriksa...';
      const res = await sendExt({ type: 'CHECK_UPDATE' });
      btnCheckUpdate.disabled = false;
      if (res?.ok && res.update) {
        renderUpdateBanner(res.update);
        btnCheckUpdate.textContent = res.update.lastError
          ? 'Gagal cek'
          : (res.update.hasUpdate ? 'Update ada!' : 'Sudah terbaru');
      } else {
        btnCheckUpdate.textContent = 'Gagal cek';
      }
      dashResetTimer = setTimeout(() => {
        btnCheckUpdate.textContent = 'Cek update';
      }, 3000);
    });
  }
} else {
  // Mode Localhost HTTP + SSE (http://localhost:8787)
  if (btnCheckUpdate) btnCheckUpdate.classList.add('hidden');
  modeBadge.textContent = 'LIVE · LOCALHOST';
  modeBadge.classList.remove('hidden');

  btnStart.disabled        = true;
  btnStop.disabled         = true;
  btnClearLogs.disabled    = true;
  cfgHour.disabled         = true;
  cfgHourNum.disabled      = true;
  cfgDay.disabled          = true;
  cfgDayNum.disabled       = true;
  cfgMinRewardOn.disabled  = true;
  cfgMinRewardVal.disabled = true;
  ['cfgFollowOn', 'cfgLikeOn', 'cfgLikeHour', 'cfgLikeDay', 'cfgCommentOn', 'cfgCommentHour', 'cfgCommentDay', 'cfgMonitorOn'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.disabled = true;
  });
  syncNote.textContent     = 'Read-Only (Kontrol lewat Ekstensi)';

  updateSliderFill(cfgHour, 10, 1, 20, '#187a69');
  updateSliderFill(cfgDay, 100, 50, 200, '#4eb69e');

  fetch('/api/state' + MON_QS).then(r => r.json()).then(data => {
    renderState(data);
    syncSettingsForm(data);
  }).catch(() => {});

  const es = new EventSource('/api/stream' + MON_QS);
  es.onmessage = (ev) => {
    try {
      const data = JSON.parse(ev.data);
      renderState(data);
      syncSettingsForm(data);
    } catch {}
  };
  es.onerror = () => {
    modeBadge.textContent = 'RECONNECTING...';
    modeBadge.classList.add('reconnecting');
  };
  es.onopen = () => {
    modeBadge.textContent = 'LIVE · LOCALHOST';
    modeBadge.classList.remove('reconnecting');
  };
}

setInterval(updateTimers, 1000);

if (btnDismissUpdate) {
  btnDismissUpdate.addEventListener('click', async () => {
    const latest = currentState?.update?.latestVersion || '';
    if (latest) localDismissedUpdateVer = latest;
    if (updateBanner) updateBanner.classList.add('hidden');
    if (isExtMode) await sendExt({ type: 'DISMISS_UPDATE' });
  });
}
