/**
 * UniOrg — share.js
 *
 * Getting circulars into UniOrg without the file picker:
 *   - registers sw.js, which receives files shared from other apps
 *     (Android share menu → UniOrg, see manifest.json share_target)
 *   - takePending() hands the dashboard whatever was shared, once
 *   - textToFile() wraps a forwarded or pasted message as a .txt file,
 *     which the extractor reads like any other document
 *
 * Exposes: UniOrg.share = { register, takePending, textToFile, checkText,
 *                           isInstalled, canInstall, promptInstall }
 */
(function () {
  'use strict';

  if (typeof UniOrg === 'undefined') {
    console.error('[UniOrg] profile.js must be loaded before share.js');
    return;
  }

  const SHARE_CACHE = 'uniorg-share-v1';
  const MAX_AGE_MS  = 60 * 60 * 1000;   // a share left unread for an hour is dropped
  const MIN_TEXT    = 20;

  function register() {
    try {
      if (!('serviceWorker' in navigator)) return Promise.resolve(null);
      const secure = location.protocol === 'https:' || location.hostname === 'localhost';
      if (!secure) return Promise.resolve(null);
      return navigator.serviceWorker
        .register('sw.js', { scope: './', updateViaCache: 'none' })
        .catch(err => { console.warn('[UniOrg.share] service worker not registered:', err); return null; });
    } catch (_) {
      return Promise.resolve(null);
    }
  }

  function _clearUrlParam() {
    try {
      const url = new URL(window.location.href);
      if (!url.searchParams.has('share')) return;
      url.searchParams.delete('share');
      window.history.replaceState(null, '', url.pathname + (url.search || '') + url.hash);
    } catch (_) {}
  }

  /**
   * Returns { files: File[], text: string } for the newest share, or null.
   * Returns { error: true } when the share page reported a failure.
   * The share is removed from storage as soon as it is read.
   */
  async function takePending() {
    let failed = false;
    try { failed = new URLSearchParams(window.location.search).get('share') === 'error'; } catch (_) {}
    _clearUrlParam();
    if (failed) return { error: true };
    if (typeof caches === 'undefined') return null;

    let cache;
    try { cache = await caches.open(SHARE_CACHE); } catch (_) { return null; }
    const keys = await cache.keys();
    if (!keys.length) return null;

    let manifest = null;
    for (const req of keys) {
      if (!req.url.endsWith('/manifest')) continue;
      try {
        const m = await (await cache.match(req)).json();
        if (!manifest || (m.at || 0) > (manifest.at || 0)) manifest = m;
      } catch (_) {}
    }

    let result = null;
    if (manifest && Date.now() - (manifest.at || 0) <= MAX_AGE_MS) {
      const files = [];
      for (const item of manifest.files || []) {
        const res = await cache.match(item.key);
        if (!res) continue;
        const blob = await res.blob();
        files.push(new File([blob], item.name, { type: item.type || blob.type || '' }));
      }
      result = { files, text: (manifest.text || '').trim() };
    }

    for (const req of keys) { try { await cache.delete(req); } catch (_) {} }
    if (result && !result.files.length && !result.text) return null;
    return result;
  }

  /**
   * Says whether a message is worth sending for extraction.
   * Returns null when it is, or a sentence for the person when it isn't.
   */
  function checkText(text) {
    const t = (text || '').trim();
    if (!t) return 'There was no text in what you shared.';
    if (/^https?:\/\/\S+$/i.test(t)) {
      return 'UniOrg can’t open links yet. Share the file itself, or the text of the message.';
    }
    if (t.length < MIN_TEXT) return 'That message is too short to find a task in.';
    return null;
  }

  function textToFile(text, label) {
    const d   = UniOrg.dates ? UniOrg.dates.today() : new Date().toISOString().slice(0, 10);
    const now = new Date();
    const hm  = String(now.getHours()).padStart(2, '0') + String(now.getMinutes()).padStart(2, '0');
    const name = `${label || 'Message'} ${d} ${hm}.txt`;
    return new File([(text || '').trim()], name, { type: 'text/plain' });
  }

  // ── Install prompt (Chrome on Android) ─────────────────────────────────
  let _installEvent = null;
  try {
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      _installEvent = e;
      if (UniOrg.events) UniOrg.events.emit('share:install-changed', { canInstall: true });
    });
    window.addEventListener('appinstalled', () => {
      _installEvent = null;
      if (UniOrg.events) UniOrg.events.emit('share:install-changed', { installed: true });
    });
  } catch (_) {}

  function canInstall() { return !!_installEvent; }

  async function promptInstall() {
    if (!_installEvent) return 'unavailable';
    const e = _installEvent;
    _installEvent = null;
    try {
      e.prompt();
      const choice = await e.userChoice;
      return (choice && choice.outcome) || 'dismissed';
    } catch (_) {
      return 'dismissed';
    }
  }

  function isInstalled() {
    try {
      return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
    } catch (_) { return false; }
  }

  UniOrg.share = { register, takePending, textToFile, checkText, isInstalled, canInstall, promptInstall, _cacheName: SHARE_CACHE };

  register();
})();
