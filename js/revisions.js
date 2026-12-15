/**
 * UniOrg — revisions.js
 * ======================
 * Revised circulars. When a new document's tasks look like tasks the user
 * already has (same kind of task, same course, nearly the same title), this
 * finds the pairs and says what changed: date, time or venue. With nothing
 * changed, the new task is a duplicate.
 *
 * Rule-based; no AI call. Matching is deliberately strict: a wrong match
 * would offer to move the wrong task, so when in doubt it finds nothing.
 *
 * Creates UniOrg.revisions:
 *   match(newTasks, existingTasks)  pure; returns [{ kind, newTask, oldTask, changes, score }]
 *   forDocument(docId)              reads the task store; matches that document's
 *                                   tasks against every other open task
 *   apply(pair)                     move the changes onto the old task, delete the new copy
 *   removeCopy(pair)                delete the new copy only
 *   fieldLabel(field) / valueLabel(field, value)
 *
 * The dashboard shows the pairs after an upload and calls apply/removeCopy
 * on the user's choice. Nothing here changes a task by itself.
 */

(function () {
  'use strict';

  if (!window.UniOrg) {
    console.error('[UniOrg.revisions] profile.js must load first');
    return;
  }

  // Titles must share this much (Jaccard on word sets) to count as the same task.
  const MIN_SIMILARITY_SAME_COURSE = 0.5;   // course code or subject agrees
  const MIN_SIMILARITY_NO_COURSE   = 0.75;  // neither task names a course
  const LOOKBACK_DAYS = 30;                 // an old date this far back can still be revised

  const COMPARED = ['deadline', 'deadline_time', 'venue'];

  const STOP = new Set([
    'the','a','an','of','for','to','in','on','at','and','or','by','with','from','as','is','be',
    'will','shall','all','its','this','that','your','you','are','per','via','re',
    'jan','feb','mar','apr','may','jun','jul','aug','sep','sept','oct','nov','dec',
    'january','february','march','april','june','july','august','september','october','november','december',
    'mon','tue','wed','thu','fri','sat','sun','monday','tuesday','wednesday','thursday','friday','saturday','sunday',
    'revised','revision','updated','update','amended','amendment','rescheduled','postponed','preponed','new','notice',
    'circular','corrigendum',
  ]);

  // ── Normalisers ────────────────────────────────────────────────────────────

  function _norm(s) {
    return String(s == null ? '' : s).toLowerCase().replace(/\s+/g, ' ').trim();
  }

  function _code(s) {
    return String(s == null ? '' : s).toUpperCase().replace(/[^A-Z0-9]/g, '');
  }

  function _time(t) {
    const m = /^(\d{1,2}):(\d{2})/.exec(String(t || ''));
    return m ? (m[1].padStart(2, '0') + ':' + m[2]) : '';
  }

  function _date(d) {
    return d ? String(d).slice(0, 10) : '';
  }

  function _value(field, task) {
    if (field === 'deadline') return _date(task.deadline);
    if (field === 'deadline_time') return _time(task.deadline_time);
    return _norm(task[field]);
  }

  /** Day-of-month numbers of a task's own deadline, so "12 Dec" in a title doesn't block a match. */
  function _ownDayNumbers(task) {
    const d = _date(task.deadline);
    return d ? [String(+d.slice(8, 10))] : [];
  }

  function _tokens(task) {
    const skip = new Set(_ownDayNumbers(task));
    const words = _norm(task.title)
      .replace(/(\d+)(st|nd|rd|th)\b/g, '$1')
      .split(/[^a-z0-9]+/)
      .filter(w => w && !STOP.has(w) && !skip.has(w) && (w.length > 1 || /\d/.test(w)));
    return new Set(words);
  }

  function _numbers(set) {
    return [...set].filter(w => /^\d+$/.test(w)).sort().join(',');
  }

  function _jaccard(a, b) {
    if (!a.size || !b.size) return 0;
    let inter = 0;
    a.forEach(w => { if (b.has(w)) inter++; });
    return inter / (a.size + b.size - inter);
  }

  // ── Matching ───────────────────────────────────────────────────────────────

  /** Score how likely `b` is the same duty as `a` (0 = not the same). */
  function _score(a, b) {
    if ((a.type || 'other') !== (b.type || 'other')) return 0;

    // Semester, when both give one, must agree.
    if (a.semester && b.semester && _norm(a.semester) !== _norm(b.semester)) return 0;

    const ca = _code(a.course_code), cb = _code(b.course_code);
    const sa = _norm(a.subject),     sb = _norm(b.subject);
    let sameCourse = false;
    if (ca && cb) {
      if (ca !== cb) return 0;
      sameCourse = true;
    } else if (sa && sb) {
      if (sa !== sb) return 0;
      sameCourse = true;
    } else if ((ca || sa) && (cb || sb)) {
      // One gives only a code, the other only a subject: can't compare them.
      return 0;
    }

    const ta = _tokens(a), tb = _tokens(b);
    // Different section, semester or paper numbers in the titles: different duties.
    if (_numbers(ta) !== _numbers(tb)) return 0;

    const sim = _jaccard(ta, tb);
    const min = sameCourse ? MIN_SIMILARITY_SAME_COURSE : MIN_SIMILARITY_NO_COURSE;
    return sim >= min ? sim : 0;
  }

  function _changes(oldTask, newTask) {
    const out = [];
    COMPARED.forEach(f => {
      const from = _value(f, oldTask), to = _value(f, newTask);
      // A blank in the new circular is "not mentioned", not "removed".
      if (to && from !== to) out.push({ field: f, from: oldTask[f] || null, to: newTask[f] });
    });
    return out;
  }

  function _isCandidate(t, cutoff) {
    if (!t || t.archived) return false;
    if (t.status === 'done' || t.status === 'cancelled') return false;
    if (t.deadline && _date(t.deadline) < cutoff) return false;
    return true;
  }

  /**
   * Pair each new task with at most one existing task, best matches first.
   * @returns {Array<{ kind: 'update'|'duplicate', newTask, oldTask, changes, score }>}
   */
  function match(newTasks, existingTasks) {
    const cutoff = UniOrg.dates.addDays(UniOrg.dates.today(), -LOOKBACK_DAYS);
    const olds = (existingTasks || []).filter(t => _isCandidate(t, cutoff));
    const news = (newTasks || []).filter(t => t && !t.archived);

    const scored = [];
    news.forEach(n => {
      olds.forEach(o => {
        if (o.id === n.id) return;
        if (n.document_id && o.document_id === n.document_id) return; // same circular
        const s = _score(o, n);
        if (s > 0) scored.push({ n, o, s });
      });
    });
    scored.sort((x, y) => y.s - x.s);

    const usedNew = new Set(), usedOld = new Set(), pairs = [];
    scored.forEach(({ n, o, s }) => {
      if (usedNew.has(n.id) || usedOld.has(o.id)) return;
      usedNew.add(n.id); usedOld.add(o.id);
      const changes = _changes(o, n);
      pairs.push({ kind: changes.length ? 'update' : 'duplicate', newTask: n, oldTask: o, changes, score: s });
    });

    // Order: updates first, then by the new task's date.
    pairs.sort((x, y) => {
      if (x.kind !== y.kind) return x.kind === 'update' ? -1 : 1;
      return _date(x.newTask.deadline).localeCompare(_date(y.newTask.deadline));
    });
    return pairs;
  }

  async function forDocument(docId) {
    if (!docId || !UniOrg.api || !UniOrg.api.tasks) return [];
    const all = await UniOrg.api.tasks.getAll();
    const mine   = all.filter(t => t.document_id === docId);
    const others = all.filter(t => t.document_id !== docId);
    return match(mine, others);
  }

  // ── Acting on the user's choice ───────────────────────────────────────────

  /**
   * Move the revised date, time and venue onto the task the user already has
   * (keeping its status, notes and watch), point it at the new circular, and
   * delete the new copy.
   */
  async function apply(pair) {
    const { oldTask, newTask, changes } = pair;
    const update = {};
    changes.forEach(c => { update[c.field] = c.to; });
    if (update.deadline || update.deadline_time) update.reminded = false;
    if (newTask.document_id) update.document_id = newTask.document_id;
    if (newTask.ai_raw) update.ai_raw = newTask.ai_raw;
    if (newTask.description && !oldTask.description) update.description = newTask.description;

    const saved = await UniOrg.api.tasks.update(oldTask.id, update);
    if (UniOrg.changelog && UniOrg.changelog.logTaskUpdate && saved) {
      for (const c of changes) {
        try { await UniOrg.changelog.logTaskUpdate(saved, c.field, c.from); } catch (_) {}
      }
    }
    await UniOrg.api.tasks.delete(newTask.id);
    UniOrg.events.emit('revisions:applied', { oldTaskId: oldTask.id, removedId: newTask.id, changes });
    return saved;
  }

  async function removeCopy(pair) {
    await UniOrg.api.tasks.delete(pair.newTask.id);
    UniOrg.events.emit('revisions:removed', { oldTaskId: pair.oldTask.id, removedId: pair.newTask.id });
  }

  // ── Labels ─────────────────────────────────────────────────────────────────

  const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const DAYS   = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];

  function fieldLabel(field) {
    return { deadline: 'Date', deadline_time: 'Time', venue: 'Venue' }[field] || field;
  }

  function valueLabel(field, value) {
    if (value == null || value === '') return 'not set';
    if (field === 'deadline') {
      const d = UniOrg.dates.parse(value);
      return d ? `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}` : String(value);
    }
    if (field === 'deadline_time') return _time(value) || String(value);
    return String(value);
  }

  UniOrg.revisions = {
    match, forDocument, apply, removeCopy, fieldLabel, valueLabel,
    _score, _tokens,
  };
})();
