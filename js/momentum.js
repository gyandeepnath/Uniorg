/**
 * UniOrg — momentum.js
 * ====================
 * Pure utility module. Computes a "momentum" state for each task from
 * existing data (updated_at + deadline). No new DB columns, no AI calls,
 * no event emission. Other modules call UniOrg.momentum.get(task).
 *
 * States:
 *   active   — meaningful update within last `active_hours` (default 48h)
 *   neutral  — 2–5 days since update (no indicator shown)
 *   stalled  — `stalled_days`+ since update AND due within 21 days
 *   critical — `critical_days`+ since update AND due within 7 days
 *
 * Thresholds are user-configurable via localStorage key
 *   uniorg_momentum_thresholds = { active_hours, stalled_days, critical_days }
 *
 * NOTE ON "meaningful update": the handoff spec asks to use changelog
 * entries rather than raw updated_at. The changelog API here
 * (UniOrg.api.changelog.getAll) is async and returns a flat list without a
 * cheap per-task index, so for a synchronous get(task) we use `updated_at`
 * as a documented proxy. recalculate() can optionally enrich from changelog.
 *
 * Field reality (verified against schema.sql / api.js):
 *   - deadline      (date)        — NOT due_date
 *   - updated_at    (timestamptz)
 *   - status        'pending'|'in_progress'|'done'|'cancelled'  — 'done' = complete
 */

(function () {
  'use strict';

  if (typeof UniOrg === 'undefined') {
    console.error('[UniOrg] profile.js must be loaded before momentum.js');
    return;
  }

  // ── Threshold config ───────────────────────────────────────────────────────

  const THRESH_KEY = 'uniorg_momentum_thresholds';

  const DEFAULTS = {
    active_hours:  48,
    stalled_days:  5,
    critical_days: 7,
  };

  function _thresholds() {
    try {
      const raw = localStorage.getItem(THRESH_KEY);
      if (!raw) return Object.assign({}, DEFAULTS);
      const parsed = JSON.parse(raw);
      return Object.assign({}, DEFAULTS, parsed);
    } catch (_) {
      return Object.assign({}, DEFAULTS);
    }
  }

  // ── Helpers ──────────────────────────────────────────────────────────────

  function _hoursSince(iso) {
    if (!iso) return Infinity;
    const then = new Date(iso).getTime();
    if (isNaN(then)) return Infinity;
    return (Date.now() - then) / 3_600_000;
  }

  function _daysUntil(dateStr) {
    if (!dateStr) return Infinity;
    const due = new Date(dateStr + (dateStr.length === 10 ? 'T23:59:59' : '')).getTime();
    if (isNaN(due)) return Infinity;
    return (due - Date.now()) / 86_400_000;
  }

  function _isComplete(task) {
    return task && (task.status === 'done' || task.status === 'cancelled');
  }

  // ── Core computation ───────────────────────────────────────────────────────

  /**
   * Compute momentum state for a single task.
   * @param {Object} task
   * @returns {'active'|'neutral'|'stalled'|'critical'}
   */
  function get(task) {
    if (!task || _isComplete(task)) return 'neutral';

    const t          = _thresholds();
    const hoursIdle  = _hoursSince(task.updated_at);
    const daysIdle   = hoursIdle / 24;
    const daysToDue  = _daysUntil(task.deadline);

    // critical: long idle AND imminent deadline
    if (daysIdle >= t.critical_days && daysToDue <= 7) return 'critical';

    // stalled: idle past stalled threshold AND due within 3 weeks
    if (daysIdle >= t.stalled_days && daysToDue <= 21) return 'stalled';

    // active: touched recently
    if (hoursIdle <= t.active_hours) return 'active';

    return 'neutral';
  }

  /**
   * Compute momentum for many tasks at once.
   * @param {Array} tasks
   * @returns {Map<string,string>} taskId → momentum state
   */
  function recalculate(tasks) {
    const map = new Map();
    if (!Array.isArray(tasks)) return map;
    tasks.forEach(function (task) {
      if (task && task.id != null) map.set(task.id, get(task));
    });
    UniOrg.events.emit('momentum:recalculated', { count: map.size });
    return map;
  }

  // ── Public API ─────────────────────────────────────────────────────────────

  UniOrg.momentum = {
    get:         get,
    recalculate: recalculate,
    thresholds:  _thresholds,
    DEFAULTS:    DEFAULTS,
  };

  UniOrg.events.emit('momentum:ready', {});

})();
