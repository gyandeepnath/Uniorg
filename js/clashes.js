/**
 * UniOrg — clashes.js
 * ====================
 * Rule-based clash and crunch warnings. No AI, no network, no storage.
 *
 * Looks only at open tasks (not done, not cancelled, not archived) whose
 * deadline is today or later, and finds:
 *   - time clashes: two tasks on the same date whose times are under
 *     CLASH_MINUTES apart (an invigilation at 10:00 and a meeting at 10:30)
 *   - busy days:  BUSY_DAY_TASKS or more open tasks, or BUSY_DAY_HIGH or
 *     more high-priority ones, due on one date
 *   - busy weeks: BUSY_WEEK_TASKS or more, or BUSY_WEEK_HIGH or more high,
 *     in one Monday–Sunday week
 *
 * Creates UniOrg.clashes:
 *   analyse(tasks, [today])  pure; returns the full picture (see below)
 *   update(tasks)            analyse and keep the result as the current one
 *   current()                the last result from update()
 *   forTask(id)              [{ task, minutes }] clashes for one task
 *   day(iso) / week(iso)     busy-day / busy-week info for a date
 *   alerts(fromIso, toIso)   clash and busy-day alerts in a date range
 *   describe(alert)          one plain sentence for an alert
 *
 * After a task is saved or changed, it waits a moment (so a batch of
 * extracted tasks is summed up once), re-reads the task store, and shows
 * one toast if the change created a clash or a busy day that wasn't there.
 *
 * Observer module: the dashboard asks it questions; nothing depends on it.
 * Deleting this file and its script tag removes the feature cleanly.
 */

(function () {
  'use strict';

  if (!window.UniOrg) {
    console.error('[UniOrg.clashes] profile.js must load first');
    return;
  }

  const CLASH_MINUTES    = 60;
  const BUSY_DAY_TASKS   = 3;
  const BUSY_DAY_HIGH    = 2;
  const BUSY_WEEK_TASKS  = 6;
  const BUSY_WEEK_HIGH   = 3;
  const TOAST_DEBOUNCE   = 1500;

  const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const DAYS   = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];

  // ── Helpers ────────────────────────────────────────────────────────────────

  function _dates() { return UniOrg.dates; }

  function _isOpen(t, today) {
    return !!(t && t.deadline &&
      String(t.deadline).slice(0, 10) >= today &&
      !t.archived &&
      t.status !== 'done' && t.status !== 'cancelled');
  }

  /** "HH:MM" or "HH:MM:SS" → minutes after midnight; null if absent/bad. */
  function _minutes(time) {
    const m = /^(\d{1,2}):(\d{2})/.exec(String(time || ''));
    if (!m) return null;
    const h = +m[1], mm = +m[2];
    if (h > 23 || mm > 59) return null;
    return h * 60 + mm;
  }

  function _timeLabel(time) {
    const m = _minutes(time);
    if (m === null) return '';
    return _pad(Math.floor(m / 60)) + ':' + _pad(m % 60);
  }

  function _pad(n) { return (n < 10 ? '0' : '') + n; }

  function _dayLabel(iso) {
    const d = _dates().parse(iso);
    if (!d) return iso;
    const today = _dates().today();
    if (iso === today) return 'Today';
    if (iso === _dates().addDays(today, 1)) return 'Tomorrow';
    return DAYS[d.getDay()] + ' ' + d.getDate() + ' ' + MONTHS[d.getMonth()];
  }

  function _short(title) {
    const s = String(title || 'Untitled task').trim();
    return s.length > 48 ? s.slice(0, 46).trimEnd() + '…' : s;
  }

  // ── Analysis ───────────────────────────────────────────────────────────────

  /**
   * @param {Array} tasks — the user's tasks (any status)
   * @param {string} [today] — YYYY-MM-DD, default local today
   * @returns {{ today, days, weeks, pairs, byTask }}
   *   days[iso]  = { date, count, high, tasks, busy, clashes: [pair] }
   *   weeks[mon] = { start, count, high, busy }
   *   pairs      = [{ key, date, a, b, minutes }]  (a earlier than b)
   *   byTask[id] = [{ task, minutes }]
   */
  function analyse(tasks, today) {
    today = today || _dates().today();
    const open = (Array.isArray(tasks) ? tasks : []).filter(t => _isOpen(t, today));

    const days = {};
    const weeks = {};
    open.forEach(t => {
      const iso = String(t.deadline).slice(0, 10);
      if (!days[iso]) days[iso] = { date: iso, count: 0, high: 0, tasks: [], busy: false, clashes: [] };
      const day = days[iso];
      day.count++;
      if (t.priority === 'high') day.high++;
      day.tasks.push(t);

      const mon = _dates().weekStart(iso);
      if (!weeks[mon]) weeks[mon] = { start: mon, count: 0, high: 0, busy: false };
      weeks[mon].count++;
      if (t.priority === 'high') weeks[mon].high++;
    });

    const pairs = [];
    const byTask = {};
    Object.keys(days).forEach(iso => {
      const day = days[iso];
      day.busy = day.count >= BUSY_DAY_TASKS || day.high >= BUSY_DAY_HIGH;

      const timed = day.tasks
        .map(t => ({ t, m: _minutes(t.deadline_time) }))
        .filter(x => x.m !== null)
        .sort((x, y) => x.m - y.m);

      for (let i = 0; i < timed.length; i++) {
        for (let j = i + 1; j < timed.length; j++) {
          const gap = timed[j].m - timed[i].m;
          if (gap >= CLASH_MINUTES) break; // sorted: later ones are further away
          const a = timed[i].t, b = timed[j].t;
          const key = 'c:' + [a.id, b.id].sort().join('|');
          const pair = { key, date: iso, a, b, minutes: gap };
          pairs.push(pair);
          day.clashes.push(pair);
          (byTask[a.id] = byTask[a.id] || []).push({ task: b, minutes: gap });
          (byTask[b.id] = byTask[b.id] || []).push({ task: a, minutes: gap });
        }
      }
    });

    Object.keys(weeks).forEach(mon => {
      const w = weeks[mon];
      w.busy = w.count >= BUSY_WEEK_TASKS || w.high >= BUSY_WEEK_HIGH;
    });

    pairs.sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : 0));
    return { today, days, weeks, pairs, byTask };
  }

  // ── Current state ──────────────────────────────────────────────────────────

  let _current = null;
  // What the user has already been warned about (or had before saving).
  // Views refresh on every save, so _current can't be the comparison point:
  // the baseline only moves when no save is waiting to be checked.
  let _baselineKeys = null;
  let _pendingIds = new Set();
  let _timer = null;

  function update(tasks) {
    _current = analyse(tasks);
    if (_pendingIds.size === 0) _baselineKeys = _keysFor(_current);
    return _current;
  }

  function current() { return _current; }

  function forTask(id) {
    if (!_current || !id) return [];
    return _current.byTask[id] || [];
  }

  function day(iso) {
    return (_current && _current.days[iso]) || null;
  }

  function week(iso) {
    if (!_current || !iso) return null;
    return _current.weeks[_dates().weekStart(iso)] || null;
  }

  /**
   * Clash and busy-day alerts with dates in [fromIso, toIso], soonest first.
   * Within a day, clashes come before the busy-day note.
   * Each: { kind: 'clash', key, date, a, b, minutes } or
   *       { kind: 'busy',  key, date, count, high }
   */
  function alerts(fromIso, toIso, result) {
    const r = result || _current;
    if (!r) return [];
    const out = [];
    Object.keys(r.days).sort().forEach(iso => {
      if (fromIso && iso < fromIso) return;
      if (toIso && iso > toIso) return;
      const d = r.days[iso];
      d.clashes.forEach(p => out.push(Object.assign({ kind: 'clash' }, p)));
      if (d.busy) out.push({ kind: 'busy', key: 'd:' + iso, date: iso, count: d.count, high: d.high });
    });
    return out;
  }

  function describe(alert) {
    if (!alert) return '';
    const when = _dayLabel(alert.date);
    if (alert.kind === 'clash') {
      const ta = _timeLabel(alert.a.deadline_time), tb = _timeLabel(alert.b.deadline_time);
      return `${when}: "${_short(alert.a.title)}" at ${ta} and "${_short(alert.b.title)}" at ${tb}`;
    }
    const parts = [`${alert.count} task${alert.count === 1 ? '' : 's'} due`];
    if (alert.high) parts.push(`${alert.high} high priority`);
    return `${when}: ${parts.join(', ')}`;
  }

  // ── Toast after a save that creates something new ──────────────────────────

  function _keysFor(result) {
    const keys = new Set();
    if (!result) return keys;
    result.pairs.forEach(p => keys.add(p.key));
    Object.keys(result.days).forEach(iso => { if (result.days[iso].busy) keys.add('d:' + iso); });
    return keys;
  }

  function _queue(task) {
    if (!task || !task.id) return;
    _pendingIds.add(task.id);
    clearTimeout(_timer);
    _timer = setTimeout(_checkNew, TOAST_DEBOUNCE);
  }

  async function _checkNew() {
    const ids = _pendingIds;
    _pendingIds = new Set();
    if (!UniOrg.api || !UniOrg.api.tasks) return;

    const oldKeys = _baselineKeys;
    let all;
    try { all = await UniOrg.api.tasks.getAll(); } catch (_) { return; }
    const after = update(all);
    _baselineKeys = _keysFor(after);

    // No earlier picture to compare against: this one becomes the baseline.
    if (!oldKeys) return;

    const fresh = alerts(after.today, null, after).filter(a => {
      if (oldKeys.has(a.key)) return false;
      if (a.kind === 'clash') return ids.has(a.a.id) || ids.has(a.b.id);
      return (after.days[a.date].tasks || []).some(t => ids.has(t.id));
    });
    if (!fresh.length) return;

    UniOrg.events.emit('clashes:new', { alerts: fresh });
    if (!UniOrg.toast) return;

    let msg;
    if (fresh.length === 1) {
      msg = fresh[0].kind === 'clash'
        ? 'Time clash. ' + describe(fresh[0]) + '.'
        : 'Busy day. ' + describe(fresh[0]) + '.';
    } else {
      const nClash = fresh.filter(a => a.kind === 'clash').length;
      const nBusy  = fresh.length - nClash;
      const bits = [];
      if (nClash) bits.push(`${nClash} time clash${nClash === 1 ? '' : 'es'}`);
      if (nBusy)  bits.push(`${nBusy} busy day${nBusy === 1 ? '' : 's'}`);
      msg = `Heads-up: ${bits.join(' and ')}, starting ${_dayLabel(fresh[0].date)}. See Today's Duties.`;
    }
    UniOrg.toast(msg, 'info', 7000);
  }

  UniOrg.events.on('api:task-saved',   d => _queue(d && d.task));
  UniOrg.events.on('api:task-updated', d => _queue(d && d.task));
  UniOrg.events.on('api:task-deleted', () => {
    // Deleting can only remove clashes; refresh the picture quietly.
    if (_current && UniOrg.api && UniOrg.api.tasks) {
      UniOrg.api.tasks.getAll().then(update).catch(() => {});
    }
  });

  UniOrg.clashes = {
    analyse, update, current, forTask, day, week, alerts, describe,
    // exposed for tests and the dashboard's labels
    _timeLabel, _dayLabel,
    limits: { CLASH_MINUTES, BUSY_DAY_TASKS, BUSY_DAY_HIGH, BUSY_WEEK_TASKS, BUSY_WEEK_HIGH },
  };
})();
