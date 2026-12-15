/**
 * UniOrg — watchlist.js
 * =====================
 * Manages which tasks are "watched" (max 5). Persists the `watched` boolean
 * to Supabase via the existing UniOrg.api.tasks.update() path (which itself
 * mirrors to localStorage through sync.js) AND keeps a local ordered list
 * with timestamps so we can evict the oldest entry.
 *
 * Public API:
 *   UniOrg.watchlist.isWatched(taskId)  → Boolean
 *   UniOrg.watchlist.watch(taskId)      → Promise   (max 5, evict oldest)
 *   UniOrg.watchlist.unwatch(taskId)    → Promise
 *   UniOrg.watchlist.getAll()           → [taskId, ...]   (newest last)
 *   UniOrg.watchlist.getOldest()        → taskId | null
 *
 * Emits:
 *   watchlist:changed { taskId, watched, removed? }
 *
 * Local store shape (localStorage key uniorg_watched_tasks):
 *   [ { id: '...', watchedAt: 1716998400000 }, ... ]  (oldest first)
 */

(function () {
  'use strict';

  if (typeof UniOrg === 'undefined') {
    console.error('[UniOrg] profile.js must be loaded before watchlist.js');
    return;
  }

  const STORE_KEY = 'uniorg_watched_tasks';
  const MAX       = 5;

  // ── Local list (ordered oldest → newest) ───────────────────────────────────

  function _read() {
    try {
      const raw = localStorage.getItem(STORE_KEY);
      if (!raw) return [];
      const arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr : [];
    } catch (_) {
      return [];
    }
  }

  function _write(list) {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(list));
    } catch (err) {
      console.warn('[UniOrg.watchlist] Could not persist local list:', err);
    }
  }

  // ── Queries ────────────────────────────────────────────────────────────────

  function isWatched(taskId) {
    return _read().some(function (e) { return e.id === taskId; });
  }

  function getAll() {
    return _read().map(function (e) { return e.id; });
  }

  function getOldest() {
    const list = _read();
    return list.length ? list[0].id : null;
  }

  // ── Persistence to Supabase (through api → sync → localStorage mirror) ──────

  function _persistRemote(taskId, watched) {
    if (UniOrg.api && UniOrg.api.tasks && UniOrg.api.tasks.update) {
      return UniOrg.api.tasks.update(taskId, { watched: watched }).catch(function (err) {
        console.warn('[UniOrg.watchlist] Remote watched update failed (queued offline):', err);
      });
    }
    return Promise.resolve();
  }

  // ── Mutations ────────────────────────────────────────────────────────────

  async function watch(taskId) {
    if (!taskId) return;
    let list = _read();

    // Already watched → no-op
    if (list.some(function (e) { return e.id === taskId; })) return;

    let removedId = null;

    // Evict oldest if at capacity
    if (list.length >= MAX) {
      removedId = list[0].id;
      list = list.slice(1);
      await _persistRemote(removedId, false);
    }

    list.push({ id: taskId, watchedAt: Date.now() });
    _write(list);
    await _persistRemote(taskId, true);

    UniOrg.events.emit('watchlist:changed', {
      taskId:  taskId,
      watched: true,
      removed: removedId,
    });
  }

  async function unwatch(taskId) {
    if (!taskId) return;
    const list = _read().filter(function (e) { return e.id !== taskId; });
    _write(list);
    await _persistRemote(taskId, false);

    UniOrg.events.emit('watchlist:changed', {
      taskId:  taskId,
      watched: false,
    });
  }

  // ── Reconcile from task data (call once on load) ───────────────────────────
  // Tasks already flagged watched=true in the DB but not in local list get
  // merged in; honours the max-5 cap by keeping the most recently updated.

  function reconcile(tasks) {
    if (!Array.isArray(tasks)) return;
    const local   = _read();
    const localIds = new Set(local.map(function (e) { return e.id; }));

    const remoteWatched = tasks
      .filter(function (t) { return t && t.watched && !localIds.has(t.id); })
      .sort(function (a, b) {
        return new Date(a.updated_at || 0) - new Date(b.updated_at || 0);
      });

    if (remoteWatched.length === 0) return;

    let merged = local.slice();
    remoteWatched.forEach(function (t) {
      merged.push({ id: t.id, watchedAt: new Date(t.updated_at || Date.now()).getTime() });
    });

    // Enforce cap — keep newest MAX
    merged.sort(function (a, b) { return a.watchedAt - b.watchedAt; });
    if (merged.length > MAX) merged = merged.slice(merged.length - MAX);

    _write(merged);
  }

  // ── Public API ─────────────────────────────────────────────────────────────

  UniOrg.watchlist = {
    isWatched: isWatched,
    watch:     watch,
    unwatch:   unwatch,
    getAll:    getAll,
    getOldest: getOldest,
    reconcile: reconcile,
    MAX:       MAX,
  };

  UniOrg.events.emit('watchlist:ready', {});

})();
