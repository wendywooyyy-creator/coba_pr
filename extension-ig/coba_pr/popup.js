/**
 * PR.Social IG Follow Bot — Popup Script (popup.js)
 */

const send = msg => chrome.runtime.sendMessage(msg).catch(() => null);

// ── DOM Refs ──────────────────────────────────────────────────────────────────
const statusCard      = document.getElementById('statusCard');
const statusDot       = document.getElementById('statusDot');
const statusLabel     = document.getElementById('statusLabel');
const alertBox        = document.getElementById('alertBox');
const cooldownBox     = document.getElementById('cooldownBox');
const cooldownTag     = document.getElementById('cooldownTag');
const cooldownSub     = document.getElementById('cooldownSub');
const cooldownTimer   = document.getElementById('cooldownTimer');
const recheckBox      = document.getElementById('recheckBox');
const recheckDot      = document.getElementById('recheckDot');
const recheckText     = document.getElementById('recheckText');

const gaugeWrap       = document.getElementById('gaugeWrap');
const gaugeOuterArc   = document.getElementById('gaugeOuterArc');
const gaugeInnerArc   = document.getElementById('gaugeInnerArc');
const statFollows     = document.getElementById('statFollows');
const statHour        = document.getElementById('statHour');
const progressDayHint = document.getElementById('progressDayHint');
const statErrors      = document.getElementById('statErrors');
const statEarnedTotal = document.getElementById('statEarnedTotal');
const statEarnedSub   = document.getElementById('statEarnedSub');

const btnStart        = document.getElementById('btnStart');
const btnStop         = document.getElementById('btnStop');
const btnMonitor      = document.getElementById('btnMonitor');

const settingsCard    = document.querySelector('.settings-card');
const settingsHeader  = document.getElementById('settingsHeader');
const settingsBody    = document.getElementById('settingsBody');

const sliderMax       = document.getElementById('sliderMax');
const inputMax        = document.getElementById('inputMax');
const sliderMaxDay    = document.getElementById('sliderMaxDay');
const inputMaxDay     = document.getElementById('inputMaxDay');
const toggleMinReward = document.getElementById('toggleMinReward');
const inputMinReward  = document.getElementById('inputMinReward');
const rewardRow       = document.getElementById('rewardRow');
const saveStatus      = document.getElementById('saveStatus');
const settingsLockNotice = document.getElementById('settingsLockNotice');

const updateBanner     = document.getElementById('updateBanner');
const updateBadgeText  = document.getElementById('updateBadgeText');
const updateCurrentVer = document.getElementById('updateCurrentVer');
const updateChangelog  = document.getElementById('updateChangelog');
const btnDownloadUpdate = document.getElementById('btnDownloadUpdate');
const linkReleaseNotes = document.getElementById('linkReleaseNotes');
const btnDismissUpdate = document.getElementById('btnDismissUpdate');
const btnCheckUpdate   = document.getElementById('btnCheckUpdate');
const appVersionLabel  = document.getElementById('appVersionLabel');

// ── Consts & State ────────────────────────────────────────────────────────────
const OUTER_CIRC = 2 * Math.PI * 59; // ~370.71
const INNER_CIRC = 2 * Math.PI * 48; // ~301.59

const PHASE_LABELS = {
  idle:               'Siap dijalankan',
  clicking_start:     'Mengambil task IG...',
  waiting_link:       'Membaca link & instruksi...',
  opening_instagram:  'Membuka tab Instagram...',
  waiting_follow:     'Menjalankan aksi di Instagram...',
  returning_prsocial: 'Kembali ke PR.Social...',
  clicking_check:     'Verifikasi bukti / Check...',
  paused:             'Dalam masa jeda kuota',
  reconnecting:       'Koneksi terputus',
};

let currentMaxHour = 12;
let absMaxHour     = 20;
let currentMaxDay  = 100;
let absMinDay      = 50;
let absMaxDay      = 200;

let activePauseType  = null;
let activePauseUntil = 0;
let activeRunning    = false;

let autoSaveTimer  = null;
let savedBadgeTimer = null;

// ── Helpers ───────────────────────────────────────────────────────────────────
function formatCountdown(ms) {
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  return [h, m, s].map(v => String(v).padStart(2, '0')).join(':');
}

function setArcProgress(el, circ, ratio) {
  const clamped = Math.max(0, Math.min(1, ratio));
  el.style.strokeDashoffset = (circ * (1 - clamped)).toFixed(2);
  el.style.opacity = clamped > 0 ? '1' : '0';
}

function fmtQuotaWithWait(item, isRunning) {
  if (!item || !item.enabled) return 'nonaktif';
  const base = `jam ${item.hour}/${item.hourMax} · hari ${item.day}/${item.dayMax}`;
  if (isRunning && item.nextReadyAt && item.nextReadyAt > Date.now()) {
    const rem = item.nextReadyAt - Date.now();
    const totalSec = Math.max(1, Math.ceil(rem / 1000));
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    const tag = m >= 60
      ? `${Math.floor(m / 60)}j ${String(m % 60).padStart(2, '0')}m`
      : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    return `${base} · jeda ${tag}`;
  }
  return base;
}

function updateCooldownDisplay() {
  if (window.__quotaState) {
    statHour.textContent        = fmtQuotaWithWait(window.__quotaState.follow, activeRunning);
    progressDayHint.textContent = fmtQuotaWithWait(window.__quotaState.like, activeRunning);
    const cqEl = document.getElementById('statCommentQuota');
    if (cqEl) cqEl.textContent = fmtQuotaWithWait(window.__quotaState.comment, activeRunning);
  }
  if (activeRunning && activePauseUntil) {
    const remaining = activePauseUntil - Date.now();
    cooldownBox.classList.remove('hidden');

    const isDaily = activePauseType === 'daily';
    cooldownTag.textContent = isDaily ? 'JEDA 24 JAM (KUOTA HARIAN)' : 'JEDA 1 JAM (KUOTA PER JAM)';

    const targetDate = new Date(activePauseUntil);
    const timeStr = targetDate.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });
    cooldownSub.textContent = isDaily ? `Lanjut otomatis besok pkl ${timeStr}` : `Lanjut otomatis pkl ${timeStr}`;
    cooldownTimer.textContent = formatCountdown(remaining);

    if (remaining <= 0) {
      send({ type: 'GET_STATE' }).then(res => { if (res?.state) renderState(res.state); });
    }
    return;
  }

  const fcUntil = window.__followCooldownUntil || 0;
  if (fcUntil > Date.now()) {
    const remaining = fcUntil - Date.now();
    const remMin = Math.max(1, Math.ceil(remaining / 60000));
    const reasonText = window.__followCooldownReason === 'ig_warning' ? 'Peringatan limit Instagram' : 'Batas per jam tercapai';
    cooldownBox.classList.remove('hidden');
    cooldownTag.textContent = `Follow IG cooldown, ${remMin}m tersisa`;
    cooldownSub.textContent = reasonText;
    cooldownTimer.textContent = formatCountdown(remaining);
    return;
  }

  const followPaceUntil = window.__quotaState?.follow?.nextReadyAt || 0;
  if (activeRunning && followPaceUntil > Date.now()) {
    const remaining = followPaceUntil - Date.now();
    cooldownBox.classList.remove('hidden');
    cooldownTag.textContent = 'Jeda antar Follow IG';
    cooldownSub.textContent = window.__waitReason || 'Menyebar kuota · pantau Like & Komen';
    cooldownTimer.textContent = formatCountdown(remaining);
    return;
  }

  const waitUntilTs = window.__waitUntilTs || 0;
  if (activeRunning && waitUntilTs > Date.now()) {
    const remaining = waitUntilTs - Date.now();
    cooldownBox.classList.remove('hidden');
    cooldownTag.textContent = 'Jeda sementara';
    cooldownSub.textContent = window.__waitReason || 'Menunggu siklus berikutnya';
    cooldownTimer.textContent = formatCountdown(remaining);
    return;
  }

  cooldownBox.classList.add('hidden');
}

function safeHttpUrl(raw) {
  return typeof raw === 'string' && /^https?:\/\//i.test(raw.trim()) ? raw.trim() : '';
}

function renderUpdateBanner(upd) {
  if (appVersionLabel) {
    const manifestVer = chrome.runtime.getManifest?.().version || '1.0.0';
    appVersionLabel.textContent = `v${upd?.currentVersion || manifestVer}`;
  }
  if (!updateBanner) return;

  const show = Boolean(upd && upd.hasUpdate && upd.latestVersion && upd.dismissedVersion !== upd.latestVersion);
  if (!show) {
    updateBanner.classList.add('hidden');
    return;
  }

  updateBadgeText.textContent = `Update v${upd.latestVersion}`;
  updateCurrentVer.textContent = upd.currentVersion ? `dari v${upd.currentVersion}` : '';

  updateChangelog.textContent = '';
  const items = Array.isArray(upd.changelog) ? upd.changelog.slice(0, 4) : [];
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

  const running = !!s.running;
  const phase   = s.phase || 'idle';
  const maxHour = s.maxPerHour ?? currentMaxHour;
  const maxDay  = s.maxPerDay  ?? currentMaxDay;
  const hasLimitError = !running && s.lastError && /limit|try again later/i.test(s.lastError);

  activeRunning    = running;
  activePauseType  = phase === 'paused' ? s.pauseType : null;
  activePauseUntil = phase === 'paused' ? (s.pauseUntil || 0) : 0;

  if (s.absMax) {
    absMaxHour = s.absMax;
    sliderMax.max = absMaxHour;
    inputMax.max  = absMaxHour;
  }
  if (s.absMinDay) {
    absMinDay = s.absMinDay;
    sliderMaxDay.min = absMinDay;
    inputMaxDay.min  = absMinDay;
  }
  if (s.absMaxDay) {
    absMaxDay = s.absMaxDay;
    sliderMaxDay.max = absMaxDay;
    inputMaxDay.max  = absMaxDay;
  }

  // Status Pill
  const stateCls = hasLimitError ? 'error' : (running ? (phase === 'paused' ? 'paused' : 'running') : '');
  statusDot.className   = 'status-dot ' + stateCls;
  statusLabel.className = 'status-label ' + stateCls;
  statusCard.className  = 'status-pill ' + stateCls;
  statusCard.title      = `${PHASE_LABELS[phase] || phase}${s.lastAction ? ' · ' + s.lastAction : ''}`;

  statusLabel.textContent = hasLimitError
    ? 'IG Limit'
    : running
      ? (phase === 'paused' ? 'Bot jeda' : (phase === 'reconnecting' ? 'Koneksi terputus' : (s.isFollowLimited ? 'Like & Komen' : 'Bot bekerja')))
      : 'Bot istirahat';

  if (s.lastError && (hasLimitError || (!running && phase !== 'paused'))) {
    // Tampilkan error di baris terakhir tanpa menimpa status-box
    const lastLine = document.getElementById('lastActionLine');
    if (lastLine) lastLine.textContent = `Terakhir: ${s.lastError}`;
  }

  const workBox = document.getElementById('workStatusBox');
  const workPhaseEl = document.getElementById('workPhaseText');
  const workDurEl = document.getElementById('workDurationText');
  const lastLineEl = document.getElementById('lastActionLine');
  const summaryEl = document.getElementById('settingsSummary');

  renderUpdateBanner(s.update);

  if (workBox && workPhaseEl && workDurEl) {
    if (running && phase === 'paused') {
      workBox.classList.add('hidden');
    } else {
      workBox.classList.remove('hidden');
      workPhaseEl.textContent = running ? `Fase saat ini: ${PHASE_LABELS[phase] || phase}` : 'Bot siap dijalankan';
      if (running && s.startedAt) {
        const sec = Math.max(0, Math.floor((Date.now() - s.startedAt) / 1000));
        const hh = String(Math.floor(sec / 3600)).padStart(2, '0');
        const mm = String(Math.floor((sec % 3600) / 60)).padStart(2, '0');
        const ss = String(sec % 60).padStart(2, '0');
        workDurEl.textContent = `${hh}:${mm}:${ss}`;
      } else {
        workDurEl.textContent = 'Klik Mulai bot untuk menjalankan otomatisasi';
      }
    }
  }

  if (lastLineEl && !(s.lastError && (hasLimitError || (!running && phase !== 'paused')))) {
    lastLineEl.textContent = s.lastAction ? `Terakhir: ${s.lastAction}` : 'Terakhir: belum ada aktivitas.';
  }

  if (summaryEl) {
    summaryEl.textContent = `${maxHour}/jam, ${maxDay}/hari`;
  }

  window.__followCooldownUntil  = s.followCooldownUntil || s.igFollowLimitUntil || 0;
  window.__followCooldownReason = s.followCooldownReason || null;
  window.__waitUntilTs          = s.waitUntilTs || 0;
  window.__waitReason           = s.waitReason || '';
  updateCooldownDisplay();

  // Recheck My Tasks indicator
  const rc = s.recheck;
  if (rc && (rc.active || (running && (phase === 'paused' || s.isFollowLimited) && rc.summary))) {
    recheckBox.classList.remove('hidden');
    recheckDot.classList.toggle('active', !!rc.active);
    if (rc.active) {
      const userPart = rc.currentUser ? ` · @${rc.currentUser}` : '';
      recheckText.textContent = `Recheck My Tasks (${rc.done}/${rc.total})${userPart}`;
    } else {
      recheckText.textContent = rc.summary;
    }
  } else {
    recheckBox.classList.add('hidden');
  }

  // Gauge & Stats (kuota terpisah per tipe dari state.quota)
  const sessionCount = s.taskCount ?? 0;
  const q = s.quota || {
    follow:  { enabled: true, hour: s.followsThisHour ?? 0, hourMax: maxHour, day: s.followsToday ?? 0, dayMax: maxDay },
    like:    { enabled: true, hour: 0, hourMax: 12, day: 0, dayMax: 100 },
    comment: { enabled: true, hour: 0, hourMax: 6,  day: 0, dayMax: 50 },
  };

  window.__quotaState = q;
  statFollows.textContent     = sessionCount;
  statHour.textContent        = fmtQuotaWithWait(q.follow, running);
  progressDayHint.textContent = fmtQuotaWithWait(q.like, running);
  const commentQuotaEl = document.getElementById('statCommentQuota');
  if (commentQuotaEl) commentQuotaEl.textContent = fmtQuotaWithWait(q.comment, running);
  statErrors.textContent      = s.errorCount ?? 0;

  const rowF = document.getElementById('rowQuotaFollow');
  const rowL = document.getElementById('rowQuotaLike');
  const rowC = document.getElementById('rowQuotaComment');
  if (rowF) rowF.style.opacity = q.follow.enabled ? '1' : '0.45';
  if (rowL) rowL.style.opacity = q.like.enabled ? '1' : '0.45';
  if (rowC) rowC.style.opacity = q.comment.enabled ? '1' : '0.45';

  const earnedTotal   = Number(s.earnedTotal ?? 0).toFixed(4);
  const earnedSession = Number(s.earnedSession ?? 0).toFixed(4);
  const earnedToday   = Number(s.earnedToday ?? 0).toFixed(4);
  statEarnedTotal.textContent = `$${earnedTotal}`;
  statEarnedSub.textContent   = `Sesi ini $${earnedSession} · Hari ini $${earnedToday}`;

  const activeTypes = [q.follow, q.like, q.comment].filter(t => t.enabled);
  const maxHourRatio = activeTypes.reduce((m, t) => Math.max(m, t.hourMax > 0 ? t.hour / t.hourMax : 0), 0);
  const maxDayRatio  = activeTypes.reduce((m, t) => Math.max(m, t.dayMax > 0 ? t.day / t.dayMax : 0), 0);
  const isGaugeActive = running || sessionCount > 0 || activeTypes.some(t => t.hour > 0 || t.day > 0);
  gaugeWrap.classList.toggle('active', isGaugeActive);
  gaugeWrap.classList.toggle('working', running && phase !== 'paused');
  gaugeWrap.setAttribute('aria-label', `${sessionCount} task sesi ini, rasio jam tertinggi ${Math.round(maxHourRatio * 100)}%, rasio hari tertinggi ${Math.round(maxDayRatio * 100)}%`);

  const hourPct = Math.min(100, Math.max(0, maxHourRatio * 100));
  const dayPct  = Math.min(100, Math.max(0, maxDayRatio * 100));
  gaugeInnerArc.setAttribute('stroke-dasharray', `${hourPct.toFixed(1)} 100`);
  gaugeOuterArc.setAttribute('stroke-dasharray', `${dayPct.toFixed(1)} 100`);
  gaugeInnerArc.style.opacity = hourPct > 0 ? '1' : '0';
  gaugeOuterArc.style.opacity = dayPct > 0 ? '1' : '0';

  // Controls
  if (running) {
    btnStart.classList.add('hidden');
    btnStop.classList.remove('hidden');
  } else {
    btnStart.classList.remove('hidden');
    btnStop.classList.add('hidden');
  }

  // Penguncian dan Proteksi Input Settings saat Bot Aktif / Jeda
  const followHourCount = s.followsThisHour ?? 0;
  const followDayCount  = s.followsToday ?? 0;
  const isLocked = running || phase === 'paused';
  if (settingsLockNotice) {
    settingsLockNotice.classList.toggle('hidden', !isLocked);
  }

  sliderMax.disabled    = isLocked;
  inputMax.disabled     = isLocked;
  ['toggleFollow', 'toggleLike', 'inputLikeHour', 'inputLikeDay', 'toggleComment', 'inputCommentHour', 'inputCommentDay'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.disabled = isLocked;
  });
  sliderMaxDay.disabled = isLocked;
  inputMaxDay.disabled  = isLocked;

  if (isLocked) {
    inputMax.value     = maxHour;
    sliderMax.value    = maxHour;
    inputMaxDay.value  = maxDay;
    sliderMaxDay.value = maxDay;
    updateSliderFill(sliderMax, maxHour, Number(sliderMax.min) || 1, absMaxHour, '#187a69');
    updateSliderFill(sliderMaxDay, maxDay, Number(sliderMaxDay.min) || absMinDay, absMaxDay, '#4eb69e');
  } else {
    const minH = Math.max(1, followHourCount);
    sliderMax.min = minH;
    inputMax.min  = minH;
    if (document.activeElement !== inputMax && Number(inputMax.value) < minH) {
      inputMax.value  = minH;
      sliderMax.value = minH;
      updateSliderFill(sliderMax, minH, minH, absMaxHour, '#187a69');
    }

    const minD = Math.max(absMinDay, followDayCount, Number(inputMax.value) || 1);
    sliderMaxDay.min = minD;
    inputMaxDay.min  = minD;
    if (document.activeElement !== inputMaxDay && Number(inputMaxDay.value) < minD) {
      inputMaxDay.value  = minD;
      sliderMaxDay.value = minD;
      updateSliderFill(sliderMaxDay, minD, minD, absMaxDay, '#4eb69e');
    }
  }
}

// ── Collapsible Settings Panel ────────────────────────────────────────────────
function setSettingsOpen(open) {
  settingsCard.classList.toggle('open', open);
  settingsBody.classList.toggle('hidden', !open);
  settingsHeader.setAttribute('aria-expanded', String(open));
  try { localStorage.setItem('pr_ig_settings_open', open ? '1' : '0'); } catch {}
}

settingsHeader.addEventListener('click', () => {
  const isOpen = settingsCard.classList.contains('open');
  setSettingsOpen(!isOpen);
});

// ── Settings & Slider Helpers ─────────────────────────────────────────────────
const clamp = (v, min, max, fallback) => {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
};

function updateSliderFill(el, val, min, max, color) {
  const pct = ((val - min) / Math.max(1, max - min)) * 100;
  el.style.background = `linear-gradient(to right, ${color} 0%, ${color} ${pct}%, #d4e1da ${pct}%, #d4e1da 100%)`;
}

function updateRewardState() {
  const on = toggleMinReward.checked;
  rewardRow.classList.toggle('disabled', !on);
  const box = document.getElementById('rewardInputBox');
  if (box) box.classList.toggle('is-disabled', !on);
  inputMinReward.disabled = !on;
}

// Validasi silang agar harian tidak pernah < per jam & selalu dalam [50..200]
function enforceCrossValidation() {
  const minH = Math.max(1, Number(sliderMax.min) || 1);
  const h    = clamp(inputMax.value, minH, absMaxHour, minH);

  const minD = Math.max(Number(sliderMaxDay.min) || absMinDay, h);
  let d      = clamp(inputMaxDay.value, minD, absMaxDay, Math.max(100, minD));
  if (d < minD) d = minD;

  sliderMaxDay.min = minD;
  inputMaxDay.min  = minD;
  return { h, d };
}

async function persistSettings(normalizeInputs = true) {
  if (activeRunning || activePauseType) return; // Jangan ubah kuota jika bot aktif/jeda

  const { h: vHour, d: vDay } = enforceCrossValidation();

  if (normalizeInputs) {
    const minH = Math.max(1, Number(sliderMax.min) || 1);
    const minD = Math.max(absMinDay, Number(sliderMaxDay.min) || absMinDay);
    inputMax.value     = vHour;
    sliderMax.value    = vHour;
    inputMaxDay.value  = vDay;
    sliderMaxDay.value = vDay;
    updateSliderFill(sliderMax, vHour, minH, absMaxHour, '#187a69');
    updateSliderFill(sliderMaxDay, vDay, minD, absMaxDay, '#4eb69e');
  }

  const rawMin = parseFloat(inputMinReward.value);
  const minVal = Number.isFinite(rawMin) && rawMin >= 0 ? Number(rawMin.toFixed(4)) : 0.0019;
  if (normalizeInputs) inputMinReward.value = minVal.toFixed(4);
  const minOn = !!toggleMinReward.checked;

  const tF = document.getElementById('toggleFollow');
  const tL = document.getElementById('toggleLike');
  const tC = document.getElementById('toggleComment');
  const lH = document.getElementById('inputLikeHour');
  const lD = document.getElementById('inputLikeDay');
  const cH = document.getElementById('inputCommentHour');
  const cD = document.getElementById('inputCommentDay');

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

  const res = await send({
    type: 'SET_SETTINGS',
    settings: {
      maxPerHour: vHour,
      maxPerDay: vDay,
      followEnabled: tF ? !!tF.checked : true,
      likeEnabled: tL ? !!tL.checked : true,
      commentEnabled: tC ? !!tC.checked : true,
      likeMaxPerHour: likeHourVal,
      likeMaxPerDay: likeDayVal,
      commentMaxPerHour: commHourVal,
      commentMaxPerDay: commDayVal,
      minRewardEnabled: minOn,
      minRewardValue: minVal,
    },
  });

  if (res?.ok) {
    currentMaxHour = vHour;
    currentMaxDay  = vDay;
    saveStatus.textContent = 'Tersimpan ✓';
    saveStatus.classList.add('saved');
    if (savedBadgeTimer) clearTimeout(savedBadgeTimer);
    savedBadgeTimer = setTimeout(() => {
      saveStatus.textContent = 'Tersimpan otomatis';
      saveStatus.classList.remove('saved');
    }, 1400);
  }
}

function scheduleAutoSave(normalizeInputs = false) {
  if (activeRunning || activePauseType) return;
  if (autoSaveTimer) clearTimeout(autoSaveTimer);
  autoSaveTimer = setTimeout(() => persistSettings(normalizeInputs), 200);
}

// Slider / Input Events (Per Jam)
sliderMax.addEventListener('input', () => {
  const min = Math.max(1, Number(sliderMax.min) || 1);
  const v = clamp(sliderMax.value, min, absMaxHour, min);
  inputMax.value = v;
  updateSliderFill(sliderMax, v, min, absMaxHour, '#187a69');
  scheduleAutoSave(false);
});
sliderMax.addEventListener('change', () => persistSettings(true));

inputMax.addEventListener('input', () => {
  const min = Math.max(1, Number(inputMax.min) || 1);
  const v = clamp(inputMax.value, min, absMaxHour, min);
  sliderMax.value = v;
  updateSliderFill(sliderMax, v, min, absMaxHour, '#187a69');
  scheduleAutoSave(false);
});
inputMax.addEventListener('blur', () => persistSettings(true));

// Slider / Input Events (Per Hari)
sliderMaxDay.addEventListener('input', () => {
  const min = Math.max(absMinDay, Number(sliderMaxDay.min) || absMinDay);
  const v = clamp(sliderMaxDay.value, min, absMaxDay, min);
  inputMaxDay.value = v;
  updateSliderFill(sliderMaxDay, v, min, absMaxDay, '#4eb69e');
  scheduleAutoSave(false);
});
sliderMaxDay.addEventListener('change', () => persistSettings(true));

inputMaxDay.addEventListener('input', () => {
  const min = Math.max(absMinDay, Number(inputMaxDay.min) || absMinDay);
  const raw = Math.round(Number(inputMaxDay.value));
  if (Number.isFinite(raw) && raw >= min && raw <= absMaxDay) {
    sliderMaxDay.value = raw;
    updateSliderFill(sliderMaxDay, raw, min, absMaxDay, '#4eb69e');
    scheduleAutoSave(false);
  }
});
inputMaxDay.addEventListener('blur', () => persistSettings(true));

// Reward filter events
toggleMinReward.addEventListener('change', () => {
  updateRewardState();
  persistSettings(false);
});
inputMinReward.addEventListener('input', () => scheduleAutoSave(false));
inputMinReward.addEventListener('change', () => persistSettings(true));

// ── Init ──────────────────────────────────────────────────────────────────────
async function init() {
  try {
    const savedOpen = localStorage.getItem('pr_ig_settings_open') === '1';
    setSettingsOpen(savedOpen);
  } catch {
    setSettingsOpen(false);
  }

  const resState = await send({ type: 'GET_STATE' });
  if (resState?.state) renderState(resState.state);

  const resSetting = await send({ type: 'GET_SETTINGS' });
  if (resSetting?.ok) {
    absMaxHour     = resSetting.absMax ?? 20;
    absMinDay      = resSetting.absMinDay ?? 50;
    absMaxDay      = resSetting.absMaxDay ?? 200;
    currentMaxHour = clamp(resSetting.settings?.maxPerHour, 1, absMaxHour, 12);
    currentMaxDay  = clamp(resSetting.settings?.maxPerDay, absMinDay, absMaxDay, 100);

    sliderMax.max   = absMaxHour;
    inputMax.max    = absMaxHour;
    sliderMax.value = currentMaxHour;
    inputMax.value  = currentMaxHour;

    sliderMaxDay.min   = absMinDay;
    inputMaxDay.min    = absMinDay;
    sliderMaxDay.max   = absMaxDay;
    inputMaxDay.max    = absMaxDay;
    sliderMaxDay.value = currentMaxDay;
    inputMaxDay.value  = currentMaxDay;

    toggleMinReward.checked = !!resSetting.settings?.minRewardEnabled;
    inputMinReward.value    = (resSetting.settings?.minRewardValue ?? 0.0019).toFixed(4);

    const sCfg = resSetting.settings || {};
    const tF = document.getElementById('toggleFollow');
    const tL = document.getElementById('toggleLike');
    const tC = document.getElementById('toggleComment');
    const lH = document.getElementById('inputLikeHour');
    const lD = document.getElementById('inputLikeDay');
    const cH = document.getElementById('inputCommentHour');
    const cD = document.getElementById('inputCommentDay');
    if (tF) tF.checked = sCfg.followEnabled !== false;
    if (tL) tL.checked = sCfg.likeEnabled !== false;
    if (tC) tC.checked = sCfg.commentEnabled !== false;
    if (lH) lH.value   = sCfg.likeMaxPerHour ?? 12;
    if (lD) lD.value   = sCfg.likeMaxPerDay ?? 100;
    if (cH) cH.value   = sCfg.commentMaxPerHour ?? 6;
    if (cD) cD.value   = sCfg.commentMaxPerDay ?? 50;

    [tF, tL, tC].forEach(sw => {
      if (!sw) return;
      sw.addEventListener('change', () => {
        if (!(tF?.checked || tL?.checked || tC?.checked)) {
          sw.checked = true;
          return;
        }
        persistSettings(false);
      });
    });
    [lH, lD, cH, cD].forEach(inp => {
      if (!inp) return;
      inp.addEventListener('input', () => scheduleAutoSave(false));
      inp.addEventListener('change', () => persistSettings(true));
    });
  }

  updateSliderFill(sliderMax, currentMaxHour, 1, absMaxHour, '#187a69');
  updateSliderFill(sliderMaxDay, currentMaxDay, absMinDay, absMaxDay, '#4eb69e');
  updateRewardState();

  const toggleMonitor = document.getElementById('toggleMonitor');
  const monitorTokenRow = document.getElementById('monitorTokenRow');
  const monitorTokenField = document.getElementById('monitorTokenField');
  const btnCopyToken = document.getElementById('btnCopyToken');
  if (toggleMonitor && monitorTokenRow && monitorTokenField && btnCopyToken) {
    const monRes = await send({ type: 'GET_MONITOR' });
    if (monRes?.ok) {
      toggleMonitor.checked = !!monRes.enabled;
      monitorTokenField.value = monRes.token || '';
      monitorTokenRow.classList.toggle('hidden', !monRes.enabled);
    }
    toggleMonitor.addEventListener('change', async () => {
      const res = await send({ type: 'SET_MONITOR', enabled: toggleMonitor.checked });
      if (res?.ok) monitorTokenRow.classList.toggle('hidden', !res.enabled);
    });
    btnCopyToken.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(monitorTokenField.value || ''); } catch {}
    });
  }
}

// ── Listeners ─────────────────────────────────────────────────────────────────
chrome.runtime.onMessage.addListener(msg => {
  if (msg.type === 'STATE_UPDATE' && msg.state) renderState(msg.state);
});

btnStart.addEventListener('click', async () => {
  btnStart.disabled = true;
  await send({ type: 'START_BOT' });
  btnStart.disabled = false;
});

btnStop.addEventListener('click', async () => {
  btnStop.disabled = true;
  await send({ type: 'STOP_BOT' });
  btnStop.disabled = false;
});

btnMonitor.addEventListener('click', () => {
  send({ type: 'OPEN_DASHBOARD' });
});

if (btnDismissUpdate) {
  btnDismissUpdate.addEventListener('click', async () => {
    if (updateBanner) updateBanner.classList.add('hidden');
    await send({ type: 'DISMISS_UPDATE' });
  });
}

if (btnCheckUpdate) {
  let resetLabelTimer = null;
  btnCheckUpdate.addEventListener('click', async () => {
    if (resetLabelTimer) clearTimeout(resetLabelTimer);
    btnCheckUpdate.disabled = true;
    btnCheckUpdate.textContent = 'Memeriksa...';
    const res = await send({ type: 'CHECK_UPDATE' });
    btnCheckUpdate.disabled = false;
    if (res?.ok && res.update) {
      renderUpdateBanner(res.update);
      btnCheckUpdate.textContent = res.update.lastError
        ? 'Gagal cek'
        : (res.update.hasUpdate ? 'Update ada!' : 'Sudah terbaru');
    } else {
      btnCheckUpdate.textContent = 'Gagal cek';
    }
    resetLabelTimer = setTimeout(() => {
      btnCheckUpdate.textContent = 'Cek update';
    }, 3000);
  });
}

// Tick hitung mundur setiap 1 detik di popup
setInterval(updateCooldownDisplay, 1000);

// Poll status lengkap setiap 2 detik
setInterval(async () => {
  const res = await send({ type: 'GET_STATE' });
  if (res?.state) renderState(res.state);
}, 2000);

init();
