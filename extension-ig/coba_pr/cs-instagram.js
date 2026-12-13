/**
 * PR.Social IG Bot — Content Script: Instagram (cs-instagram.js)
 *
 * Hanya memantau dialog limit Instagram ("Try Again Later" / "Action Blocked")
 * pada tab yang dikonfirmasi milik bot oleh service worker.
 */
(function () {
  'use strict';

  if (window.__prIgBotInstaInjected) return;
  window.__prIgBotInstaInjected = true;

  /** Deteksi dialog peringatan limit Instagram */
  function detectInstagramLimit() {
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"], [aria-modal="true"]'));
    const dialogText = dialogs.map(d => (d.innerText || '') + ' ' + (d.textContent || '')).join(' ');
    return /try again later|we limit how often|action blocked|coba lagi nanti|tindakan diblokir|kami membatasi seberapa sering|silakan coba beberapa saat lagi|kami membatasi aktivitas tertentu/i.test(dialogText);
  }

  let limitReported = false;
  let limitDebounceTimer = null;
  const checkAndReportLimit = () => {
    if (limitReported) return;
    if (limitDebounceTimer) clearTimeout(limitDebounceTimer);
    limitDebounceTimer = setTimeout(() => {
      if (!limitReported && detectInstagramLimit()) {
        limitReported = true;
        chrome.runtime.sendMessage({ type: 'IG_LIMIT_DETECTED' }).catch(() => {});
      }
    }, 500);
  };

  chrome.runtime.sendMessage({ type: 'IG_TAB_HELLO' }, (isBotTab) => {
    if (chrome.runtime.lastError || !isBotTab) return;
    const limitObserver = new MutationObserver(checkAndReportLimit);
    limitObserver.observe(document.body, { childList: true, subtree: true, characterData: true });
    checkAndReportLimit();
  });
})();
