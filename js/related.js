/**
 * UniOrg — related.js
 * ====================
 * Related tasks for the task panel: other open tasks that came from the same
 * document, fall on the same day, or belong to the same course in the next
 * month. Pure lookup; no storage, no network.
 *
 * Creates UniOrg.related:
 *   find(task, allTasks, [opts]) → [{ task, reason }]
 *     reason: 'document' | 'day' | 'course' (first that applies, in that order)
 *     opts.exclude: ids to leave out (the panel lists clashes separately)
 *     opts.limit:   default 6
 *
 * Observer module: deleting this file and its script tag removes the
 * section from the task panel and nothing else.
 */

(function () {
  'use strict';

  if (!window.UniOrg) {
    console.error('[UniOrg.related] profile.js must load first');
    return;
  }

  const COURSE_WINDOW_DAYS = 30;
  const DEFAULT_LIMIT = 6;
  const ORDER = { document: 0, day: 1, course: 2 };

  function _code(s) { return String(s == null ? '' : s).toUpperCase().replace(/[^A-Z0-9]/g, ''); }
  function _norm(s) { return String(s == null ? '' : s).toLowerCase().replace(/\s+/g, ' ').trim(); }
  function _date(d) { return d ? String(d).slice(0, 10) : ''; }

  function _open(t) {
    return t && !t.archived && t.status !== 'done' && t.status !== 'cancelled';
  }

  function _sameCourse(a, b) {
    const ca = _code(a.course_code), cb = _code(b.course_code);
    if (ca && cb) return ca === cb;
    if (ca || cb) return false;
    const sa = _norm(a.subject), sb = _norm(b.subject);
    return !!(sa && sb && sa === sb);
  }

  function find(task, allTasks, opts) {
    opts = opts || {};
    if (!task) return [];
    const exclude = new Set(opts.exclude || []);
    const limit = opts.limit || DEFAULT_LIMIT;
    const today = UniOrg.dates.today();
    const horizon = UniOrg.dates.addDays(today, COURSE_WINDOW_DAYS);
    const day = _date(task.deadline);

    const out = [];
    (allTasks || []).forEach(t => {
      if (!t || t.id === task.id || exclude.has(t.id) || !_open(t)) return;
      let reason = null;
      if (task.document_id && t.document_id === task.document_id) {
        reason = 'document';
      } else if (day && _date(t.deadline) === day) {
        reason = 'day';
      } else if (_sameCourse(task, t)) {
        const d = _date(t.deadline);
        if (!d || (d >= today && d <= horizon)) reason = 'course';
      }
      if (reason) out.push({ task: t, reason });
    });

    out.sort((x, y) => {
      if (x.reason !== y.reason) return ORDER[x.reason] - ORDER[y.reason];
      const dx = _date(x.task.deadline) || '9999', dy = _date(y.task.deadline) || '9999';
      if (dx !== dy) return dx < dy ? -1 : 1;
      return String(x.task.deadline_time || '').localeCompare(String(y.task.deadline_time || ''));
    });
    return out.slice(0, limit);
  }

  function reasonLabel(reason) {
    return { document: 'Same document', day: 'Same day', course: 'Same course' }[reason] || '';
  }

  UniOrg.related = { find, reasonLabel };
})();
