/**
 * UniOrg — dashboard.js
 * ======================
 * The main dashboard controller. Manages all 7 views, task rendering,
 * document upload pipeline integration, realtime updates, and export.
 *
 * 7 Views:
 *   duties      — Today's duties + overdue + coming-up (default)
 *   all-tasks   — Full task list with filter controls
 *   week        — Weekly grid calendar
 *   upload      — Drag-drop upload + documents list
 *   review      — Low-confidence review queue
 *   changelog   — Audit trail
 *   settings    — Profile summary + data export
 *
 * Uses:
 *   window.UniOrg         — namespace from profile.js
 *   UniOrg.profile        — read user profile + aliases
 *   UniOrg.api            — tasks, documents, changelog, stats, userProfile
 *   UniOrg.events         — listen to extraction:done, extraction:progress,
 *                           api:task-saved, api:task-updated, api:task-deleted
 *   UniOrg.extractor      — extract(file) — called by upload zone
 *   UniOrg.sync           — status polling for sidebar indicator
 *   UNIORG_CONFIG         — version
 *   UniOrg.router.go()    — navigation (graceful if absent)
 *
 * Events listened (via UniOrg.events):
 *   extraction:progress   → update extraction overlay
 *   extraction:done       → show visibility modal, then save tasks
 *   extraction:error      → show error toast + close overlay
 *   extraction:duplicate  → toast "already uploaded"
 *   api:task-saved        → refresh current view
 *   api:task-updated      → refresh current view
 *   api:task-deleted      → refresh current view
 *   sync:status           → update sidebar sync indicator
 *
 * Exposes: UniOrg.dashboardUI = {
 *   init,
 *   switchView(viewId),
 *   focusSearch(),
 *   openTaskDetail(taskId),
 *   refresh(),
 * }
 */

(function () {
  'use strict';

  // Extracted tasks store confidence as a number (1, 0.65, 0.35) and keep the
  // reason, source text and involvement inside ai_raw. Older or hand-made
  // records may use the words high / medium / low. Read both the same way.
  function _confLevel(task) {
    const c = task ? task.confidence : null;
    if (c === null || c === undefined || c === '') return 'high';
    if (typeof c === 'string' && isNaN(Number(c))) return c.toLowerCase();
    const n = Number(c);
    return n >= 0.8 ? 'high' : n >= 0.5 ? 'medium' : 'low';
  }
  function _aiMeta(task) {
    if (!task || !task.ai_raw) return {};
    if (typeof task.ai_raw === 'object') return task.ai_raw;
    try { return JSON.parse(task.ai_raw) || {}; } catch (_) { return {}; }
  }
  function _involvement(task) { return (task && task.involvement) || _aiMeta(task).involvement || null; }


  // ── Guards ─────────────────────────────────────────────────────────────────
  if (typeof UniOrg === 'undefined') {
    console.error('[UniOrg] profile.js must be loaded before dashboard.js');
    return;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  CONSTANTS
  // ══════════════════════════════════════════════════════════════════════════

  const ALL_VIEWS    = ['duties', 'all-tasks', 'week', 'shared', 'upload', 'review', 'changelog', 'settings'];
  const PAGE_SIZE    = 40;    // tasks rendered per page in all-tasks view
  const WEEK_DAYS    = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const DAY_NAMES    = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const MONTH_NAMES  = ['January','February','March','April','May','June',
                        'July','August','September','October','November','December'];

  // Responsibility key → human label map
  const RESP_LABELS = {
    teaching:               'Teaching',
    examinationDuty:        'Examination Duty',
    invigilation:           'Invigilation',
    administrativeWork:     'Administrative Work',
    coordination:           'Coordination',
    studentManagement:      'Student Management',
    mentorship:             'Mentorship',
    crossDepartmental:      'Cross-departmental',
    syllabusManagement:     'Syllabus Management',
    batchManagement:        'Batch Management',
    classManagement:        'Class Management',
    internalMarks:          'Internal Marks',
    attendance:             'Attendance',
    vivaConducting:         'Viva Conducting',
    practicalSupervision:   'Practical Supervision',
    questionPaperSetting:   'Question Paper Setting',
    resultCompilation:      'Result Compilation',
    externalExaminerHosting:'External Examiner Hosting',
    feeCollectionDuty:      'Fee Collection Duty',
    timetableCoordination:  'Timetable Coordination',
    committeeMembership:    'Committee Membership',
  };

  // ══════════════════════════════════════════════════════════════════════════
  //  STATE
  // ══════════════════════════════════════════════════════════════════════════

  let _currentView      = 'duties';
  let _currentTaskId    = null;       // task open in detail panel
  let _allTasksPage     = 1;
  let _allTasksFilters  = { status: '', priority: '', type: '', source: '' };
  let _changelogPage    = 1;
  let _weekOffset       = 0;          // 0 = current week, -1 = prev, +1 = next
  let _searchQuery      = '';
  let _searchDebounce   = null;

  // Batch selection (ephemeral — never persisted)
  const _selectedIds    = new Set();

  // Pending extraction state (tasks + doc waiting for visibility choice)
  let _pendingExtraction = null;      // { tasks, doc }
  let _pendingRevisions  = null;      // Promise of UniOrg.revisions pairs for the last upload

  // Confirm modal callback
  let _confirmCallback   = null;

  // ══════════════════════════════════════════════════════════════════════════
  //  DOM HELPERS
  // ══════════════════════════════════════════════════════════════════════════

  const _el  = id => document.getElementById(id);
  const _qs  = (sel, ctx) => (ctx || document).querySelector(sel);
  const _qsa = (sel, ctx) => Array.from((ctx || document).querySelectorAll(sel));

  function _show(id) { const e = _el(id); if (e) e.style.display = ''; }
  function _hide(id) { const e = _el(id); if (e) e.style.display = 'none'; }
  function _text(id, val) { const e = _el(id); if (e) e.textContent = val; }

  // ══════════════════════════════════════════════════════════════════════════
  //  DATE UTILITIES
  // ══════════════════════════════════════════════════════════════════════════

  function _today() {
    return UniOrg.dates.today();
  }

  function _addDays(isoDate, n) {
    return UniOrg.dates.addDays(isoDate, n);
  }

  function _startOfWeek(date) {
    const d = new Date(date);
    const day = d.getDay();
    const diff = day === 0 ? -6 : 1 - day; // Monday-first
    d.setDate(d.getDate() + diff);
    d.setHours(0, 0, 0, 0);
    return d;
  }

  function _formatDate(iso) {
    if (!iso) return '';
    const d    = new Date(iso + 'T00:00:00');
    const td   = _today();
    if (iso === td)                     return 'Today';
    if (iso === _addDays(td, 1))        return 'Tomorrow';
    if (iso === _addDays(td, -1))       return 'Yesterday';
    return `${d.getDate()} ${MONTH_NAMES[d.getMonth()]} ${d.getFullYear()}`;
  }

  /** Today / Tomorrow / "Fri 19 Dec" (year only when it isn't this year). */
  function _shortDate(iso) {
    const d = UniOrg.dates.parse(iso);
    if (!d) return iso || '';
    const td = _today();
    if (iso === td) return 'Today';
    if (iso === _addDays(td, 1)) return 'Tomorrow';
    const short = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'][d.getDay()] + ' ' + d.getDate() + ' ' + MONTH_NAMES[d.getMonth()].slice(0, 3);
    return d.getFullYear() === UniOrg.dates.parse(td).getFullYear() ? short : short + ' ' + d.getFullYear();
  }

  function _deadlineLabel(iso) {
    if (!iso) return '';
    const today  = _today();
    const diffMs = new Date(iso) - new Date(today);
    const diffD  = Math.round(diffMs / 86400000);
    if (diffD < 0)  return `${Math.abs(diffD)}d overdue`;
    if (diffD === 0) return 'Due today';
    if (diffD === 1) return 'Due tomorrow';
    if (diffD <= 7)  return `Due in ${diffD}d`;
    return _formatDate(iso);
  }

  function _deadlineClass(iso) {
    if (!iso) return '';
    const today = _today();
    if (iso < today) return 'overdue';
    if (iso === today) return 'due-today';
    if (iso <= _addDays(today, 3)) return 'due-soon';
    return '';
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  ESCAPE HTML
  // ══════════════════════════════════════════════════════════════════════════

  function _esc(str) {
    if (!str) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  INITIALS
  // ══════════════════════════════════════════════════════════════════════════

  function _initials(name) {
    if (!name) return '?';
    const parts = name.trim().split(/\s+/);
    if (parts.length === 1) return parts[0][0].toUpperCase();
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  VIEW SWITCHING
  // ══════════════════════════════════════════════════════════════════════════

  // tags may arrive as an array or as JSON text from the server
  function _tagList(tags) {
    if (Array.isArray(tags)) return tags;
    if (typeof tags === 'string' && tags.trim()) {
      try { const v = JSON.parse(tags); return Array.isArray(v) ? v : []; } catch (_) { return []; }
    }
    return [];
  }

  function _switchView(viewId) {
    if (!ALL_VIEWS.includes(viewId)) viewId = 'duties';
    // Clear batch selection when leaving all-tasks
    if (_currentView === 'all-tasks' && viewId !== 'all-tasks' && _selectedIds.size > 0) {
      _clearSelection();
    }
    _currentView = viewId;

    // Toggle view sections
    ALL_VIEWS.forEach(v => {
      const el = _el(`view-${v}`);
      if (el) el.classList.toggle('active', v === viewId);
    });

    // Toggle sidebar active state
    _qsa('.sidebar-nav-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.view === viewId);
    });

    // Close mobile sidebar
    _closeMobileSidebar();

    // Load view-specific data
    switch (viewId) {
      case 'duties':    _loadDutiesView();    break;
      case 'all-tasks': _loadAllTasksView();  break;
      case 'week':      _loadWeekView();      break;
      case 'shared':    _loadSharedView();    break;
      case 'upload':    _loadUploadView();    break;
      case 'review':    _loadReviewView();    break;
      case 'changelog': _loadChangelogView(); break;
      case 'settings':  _loadSettingsView();  break;
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  MOBILE SIDEBAR
  // ══════════════════════════════════════════════════════════════════════════

  function _openMobileSidebar() {
    const sidebar  = _el('dashboard-sidebar');
    const overlay  = _el('sidebar-overlay');
    const menuBtn  = _el('topbar-menu-btn');
    if (sidebar) sidebar.classList.add('mobile-open');
    if (overlay) overlay.classList.add('open');
    if (menuBtn) menuBtn.setAttribute('aria-expanded', 'true');
  }

  function _closeMobileSidebar() {
    const sidebar  = _el('dashboard-sidebar');
    const overlay  = _el('sidebar-overlay');
    const menuBtn  = _el('topbar-menu-btn');
    if (sidebar) sidebar.classList.remove('mobile-open');
    if (overlay) overlay.classList.remove('open');
    if (menuBtn) menuBtn.setAttribute('aria-expanded', 'false');
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  CLASH WARNINGS (UniOrg.clashes, js/clashes.js — optional module)
  // ══════════════════════════════════════════════════════════════════════════

  function _clashesOn() { return !!(UniOrg.clashes && UniOrg.clashes.update); }

  function _noteClashes(tasks) {
    if (_clashesOn()) UniOrg.clashes.update(tasks);
  }

  function _clashBadge(task) {
    if (!_clashesOn()) return '';
    const list = UniOrg.clashes.forTask(task.id);
    if (!list.length) return '';
    const names = list.map(c => `"${c.task.title}" at ${UniOrg.clashes._timeLabel(c.task.deadline_time)}`).join('; ');
    const label = list.length === 1 ? 'Clash' : `${list.length} clashes`;
    return `<span class="task-badge clash-badge" title="${_esc('Clashes with ' + names)}">${label}</span>`;
  }

  function _renderDetailClashes(task) {
    const section = _el('detail-clash-section');
    const list    = _el('detail-clash-list');
    if (!section || !list) return;
    const clashes = _clashesOn() ? UniOrg.clashes.forTask(task.id) : [];
    list.innerHTML = '';
    if (!clashes.length) { section.style.display = 'none'; return; }
    section.style.display = '';
    clashes.forEach(c => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'detail-link-item';
      const gap = c.minutes === 0 ? 'same time' : `${c.minutes} min apart`;
      btn.innerHTML = `<span class="detail-link-title">${_esc(c.task.title || 'Untitled task')}</span>` +
                      `<span class="detail-link-meta">${_esc(UniOrg.clashes._timeLabel(c.task.deadline_time))} · ${_esc(gap)}</span>`;
      btn.addEventListener('click', () => _openTaskDetail(c.task.id));
      list.appendChild(btn);
    });
  }

  async function _renderDetailRelated(task) {
    const section = _el('detail-related-section');
    const list    = _el('detail-related-list');
    if (!section || !list) return;
    section.style.display = 'none';
    list.innerHTML = '';
    if (!UniOrg.related || !UniOrg.related.find) return;

    let all = [];
    try { all = await UniOrg.api.tasks.getAll(); } catch (_) { return; }
    if (_currentTaskId !== task.id) return; // panel moved on while loading

    const clashIds = _clashesOn() ? UniOrg.clashes.forTask(task.id).map(c => c.task.id) : [];
    const items = UniOrg.related.find(task, all, { exclude: clashIds });
    if (!items.length) return;

    items.forEach(({ task: t, reason }) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'detail-link-item';
      const when = t.deadline
        ? _shortDate(String(t.deadline).slice(0, 10)) + (t.deadline_time ? ' ' + String(t.deadline_time).slice(0, 5) : '')
        : 'No date';
      btn.innerHTML = `<span class="detail-link-title">${_esc(t.title || 'Untitled task')}</span>` +
                      `<span class="detail-link-meta">${_esc(UniOrg.related.reasonLabel(reason))} · ${_esc(when)}</span>`;
      btn.addEventListener('click', () => _openTaskDetail(t.id));
      list.appendChild(btn);
    });
    section.style.display = '';
  }

  /** Open the week view on the week that contains iso. */
  function _showWeekOf(iso) {
    const thisMon = UniOrg.dates.parse(UniOrg.dates.weekStart(_today()));
    const thatMon = UniOrg.dates.parse(UniOrg.dates.weekStart(iso));
    if (!thisMon || !thatMon) return;
    _weekOffset = Math.round((thatMon - thisMon) / (7 * 86400000));
    _switchView('week');
  }

  const HEADSUP_DAYS = 14;
  const HEADSUP_MAX  = 3;

  function _renderHeadsUp() {
    const section = _el('headsup-section');
    const list    = _el('headsup-list');
    if (!section || !list) return;
    if (!_clashesOn()) { section.style.display = 'none'; return; }

    const today  = _today();
    const alerts = UniOrg.clashes.alerts(today, _addDays(today, HEADSUP_DAYS - 1));
    list.innerHTML = '';
    if (!alerts.length) { section.style.display = 'none'; return; }

    section.style.display = '';
    _text('headsup-count', alerts.length);
    alerts.slice(0, HEADSUP_MAX).forEach(a => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'headsup-item ' + a.kind;
      btn.innerHTML = `<span class="headsup-tag">${a.kind === 'clash' ? 'Clash' : 'Busy'}</span>` +
                      `<span class="headsup-text">${_esc(UniOrg.clashes.describe(a))}</span>`;
      btn.setAttribute('aria-label', (a.kind === 'clash' ? 'Time clash. ' : 'Busy day. ') + UniOrg.clashes.describe(a) + '. Open that week.');
      btn.addEventListener('click', () => _showWeekOf(a.date));
      list.appendChild(btn);
    });
    if (alerts.length > HEADSUP_MAX) {
      const more = document.createElement('div');
      more.className = 'headsup-more';
      const n = alerts.length - HEADSUP_MAX;
      more.textContent = `${n} more in the next two weeks. The week view marks them all.`;
      list.appendChild(more);
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  TASK CARD RENDERER
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Render a single task card.
   * @param {Object} task
   * @param {Object} [opts]
   * @param {boolean} [opts.showReviewActions] — show confirm/reject buttons
   * @returns {HTMLElement}
   */
  function _renderTaskCard(task, opts = {}) {
    const el    = document.createElement('div');
    const today = _today();
    const dlCls = _deadlineClass(task.deadline);

    el.className = [
      'task-card',
      `priority-${task.priority || 'medium'}`,
      `status-${task.status || 'pending'}`,
      task.status === 'done' ? 'done' : '',
    ].filter(Boolean).join(' ');

    el.dataset.taskId = task.id;

    const typeBadge  = `<span class="task-badge type-${_esc(task.type || 'other')}">${_esc(_typeLabel(task.type))}</span>`;
    const inv        = _involvement(task);
    const invBadge   = inv
      ? `<span class="task-badge inv-${_esc(inv)}">${_esc(_invLabel(inv))}</span>`
      : '';
    const conf       = _confLevel(task);
    const confBadge  = (conf === 'medium' || conf === 'low')
      ? `<span class="task-badge conf-${_esc(conf)}">⚠ verify</span>`
      : '';
    const clashBadge = _clashBadge(task);

    const dlLabel = task.deadline ? _deadlineLabel(task.deadline) : '';
    const dlHtml  = dlLabel
      ? `<span class="task-deadline ${_esc(dlCls)}">
           <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
             <rect x="3" y="4" width="18" height="18" rx="2" ry="2"/>
             <line x1="16" y1="2" x2="16" y2="6"/>
             <line x1="8"  y1="2" x2="8"  y2="6"/>
             <line x1="3"  y1="10" x2="21" y2="10"/>
           </svg>
           ${_esc(dlLabel)}</span>`
      : '';

    const subItems = [];
    if (task.venue)    subItems.push(`<span class="task-card-sub-item"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0118 0z"/><circle cx="12" cy="10" r="3"/></svg>${_esc(task.venue)}</span>`);
    if (task.subject)  subItems.push(`<span class="task-card-sub-item">${_esc(task.subject)}</span>`);
    const subHtml = subItems.length ? `<div class="task-card-sub">${subItems.join('')}</div>` : '';

    const sourceCls  = task.source === 'extracted' ? 'extracted' : (task.source === 'ai_loop' ? 'ai_loop' : 'manual');
    const sourceDot  = `<span class="task-source-dot ${sourceCls}" title="${_esc(task.source || 'manual')}"></span>`;

    // Momentum indicator (uses UniOrg.momentum utility if present)
    let momentumHtml = '';
    if (UniOrg.momentum && UniOrg.momentum.get) {
      const m = UniOrg.momentum.get(task);
      if (m === 'active') {
        momentumHtml = `<span class="task-momentum active" title="Active — recently updated">▲</span>`;
      } else if (m === 'stalled') {
        momentumHtml = `<span class="task-momentum stalled" title="Stalling — not touched recently">▼</span>`;
      } else if (m === 'critical') {
        momentumHtml = `<span class="task-momentum critical" title="Critical — idle and due soon">⚠</span>`;
      }
    }

    // Watched dot (gold) if on the watchlist
    let watchedDot = '';
    if (UniOrg.watchlist && UniOrg.watchlist.isWatched && UniOrg.watchlist.isWatched(task.id)) {
      watchedDot = `<span class="task-watched-dot" title="On watchlist"></span>`;
    }

    const checkCls   = task.status === 'done' ? 'checked' : '';
    const checkIcon  = `<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`;

    let actionsHtml = '';
    if (opts.showReviewActions) {
      actionsHtml = `
        <div class="review-task-actions" style="margin-top:var(--sp-2)">
          <button class="review-confirm-btn" data-task-id="${_esc(task.id)}">Confirm task</button>
          <button class="review-reject-btn"  data-task-id="${_esc(task.id)}">Reject</button>
        </div>`;
    } else {
      actionsHtml = `
        <div class="task-card-actions" aria-hidden="true">
          ${opts.archived ? `<button class="task-action-btn" data-action="restore" data-task-id="${_esc(task.id)}" title="Restore task">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 102.13-9.36L1 10"/></svg>
          </button>` : ''}
          <button class="task-action-btn" data-action="edit"    data-task-id="${_esc(task.id)}" title="Edit task">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
          </button>
          <button class="task-action-btn danger" data-action="delete" data-task-id="${_esc(task.id)}" title="Delete task">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 01-2 2H8a2 2 0 01-2-2L5 6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4a1 1 0 011-1h4a1 1 0 011 1v2"/></svg>
          </button>
        </div>`;
    }

    el.innerHTML = `
      <button class="task-check-btn ${checkCls}" data-task-id="${_esc(task.id)}" aria-label="${task.status === 'done' ? 'Mark pending' : 'Mark done'}">
        ${checkIcon}
      </button>
      ${opts.selectable ? `<button class="task-select-cb ${_selectedIds.has(task.id) ? 'checked' : ''}" data-select-id="${_esc(task.id)}" aria-label="Select task" title="Select for batch action"></button>` : ''}
      <div class="task-card-body">
        <div class="task-card-top">
          <div class="task-card-title">${momentumHtml}${_esc(task.title)}${watchedDot}</div>
          ${dlHtml}
        </div>
        <div class="task-card-meta">
          ${sourceDot}
          ${typeBadge}
          ${invBadge}
          ${confBadge}
          ${clashBadge}
        </div>
        ${subHtml}
        ${opts.showReviewActions ? actionsHtml : ''}
      </div>
      ${!opts.showReviewActions ? actionsHtml : ''}
    `;

    // Click card body → open detail
    el.querySelector('.task-card-body').addEventListener('click', () => {
      _openTaskDetail(task.id);
    });

    // Batch-select checkbox
    if (opts.selectable) {
      el.classList.add('selectable');
      if (_selectedIds.has(task.id)) el.classList.add('selected');
      const selCb = el.querySelector('.task-select-cb');
      if (selCb) selCb.addEventListener('click', (e) => {
        e.stopPropagation();
        if (_selectedIds.has(task.id)) {
          _selectedIds.delete(task.id);
          el.classList.remove('selected');
          selCb.classList.remove('checked');
        } else {
          _selectedIds.add(task.id);
          el.classList.add('selected');
          selCb.classList.add('checked');
        }
        _updateBatchBar();
      });
    }

    // Check button → toggle done
    el.querySelector('.task-check-btn').addEventListener('click', async (e) => {
      e.stopPropagation();
      const newStatus = task.status === 'done' ? 'pending' : 'done';
      try {
        await UniOrg.api.tasks.setStatus(task.id, newStatus);
        if (UniOrg.toast) UniOrg.toast(`Task marked ${newStatus}`, 'success', 2000);
      } catch (err) {
        if (UniOrg.toast) UniOrg.toast('Could not update task status. Please try again.', 'error');
      }
    });

    if (!opts.showReviewActions) {
      // Restore button (archived list only)
      const restoreBtn = el.querySelector('[data-action="restore"]');
      if (restoreBtn) restoreBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        try {
          await UniOrg.api.tasks.restore(task.id);
          if (UniOrg.toast) UniOrg.toast(`"${task.title || 'Task'}" is back in your list`, 'success', 2200);
          _loadAllTasksView();
          _updateBadges();
        } catch (err) {
          if (UniOrg.toast) UniOrg.toast('Could not restore the task. Please try again.', 'error');
        }
      });

      // Edit button
      const editBtn = el.querySelector('[data-action="edit"]');
      if (editBtn) editBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        _editTask(task.id);
      });

      // Delete button
      const delBtn = el.querySelector('[data-action="delete"]');
      if (delBtn) delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        _showConfirm(
          'Delete task?',
          `"${task.title}" will be permanently deleted.`,
          async () => {
            await UniOrg.api.tasks.delete(task.id);
            if (UniOrg.toast) UniOrg.toast('Task deleted', 'default', 2000);
          }
        );
      });
    } else {
      // Review actions
      const confirmBtn = el.querySelector('.review-confirm-btn');
      if (confirmBtn) confirmBtn.addEventListener('click', async () => {
        try {
          await UniOrg.api.tasks.update(task.id, { confidence: 1, status: 'pending' });
          if (UniOrg.toast) UniOrg.toast('Task confirmed', 'success', 2000);
          _loadReviewView();
          _updateBadges();
        } catch (err) {
          if (UniOrg.toast) UniOrg.toast('Could not confirm task. Try again.', 'error');
        }
      });

      const rejectBtn = el.querySelector('.review-reject-btn');
      if (rejectBtn) rejectBtn.addEventListener('click', async () => {
        try {
          await UniOrg.api.tasks.delete(task.id);
          if (UniOrg.toast) UniOrg.toast('Task rejected and removed', 'default', 2000);
          _loadReviewView();
          _updateBadges();
        } catch (err) {
          if (UniOrg.toast) UniOrg.toast('Could not reject task. Try again.', 'error');
        }
      });
    }

    return el;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  LABEL HELPERS
  // ══════════════════════════════════════════════════════════════════════════

  function _typeLabel(t) {
    const MAP = {
      exam: 'Exam', admin: 'Admin', teaching: 'Teaching',
      class: 'Class', coordination: 'Coordination',
      invigilation: 'Invigilation', assignment: 'Assignment', other: 'Other',
    };
    return MAP[t] || (t || 'Other');
  }

  function _invLabel(i) {
    const MAP = {
      directly_conducts: 'Conducts', coordinates: 'Coordinates',
      invigilates: 'Invigilates', awareness: 'Awareness',
    };
    return MAP[i] || (i || '');
  }

  function _priorityLabel(p) {
    const MAP = { high: '● High', medium: '◐ Medium', low: '○ Low' };
    return MAP[p] || p;
  }

  function _visibilityLabel(v) {
    const MAP = {
      private: 'Private (only you)',
      department: 'Department',
      programme: 'Programme',
      institution: 'Institution-wide',
    };
    return MAP[v] || v;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  VIEW 1 — DUTIES
  // ══════════════════════════════════════════════════════════════════════════

  async function _loadDutiesView() {
    // Set date header
    const now  = new Date();
    _text('duties-view-date', `${DAY_NAMES[now.getDay()]}, ${now.getDate()} ${MONTH_NAMES[now.getMonth()]} ${now.getFullYear()}`);

    try {
      const summary = await UniOrg.api.stats.getSummary();

      // Stats
      _text('stat-due-today',      summary.dueToday);
      _text('stat-overdue',        summary.overdue);
      _text('stat-pending',        summary.pending);
      _text('stat-done',           summary.done);
      const fill = _el('stat-progress-fill');
      if (fill) fill.style.width = `${summary.completionPct}%`;

      // Load all tasks
      const tasks  = await UniOrg.api.tasks.getAll();
      const today  = _today();
      const soon   = _addDays(today, 7);

      _noteClashes(tasks);
      _renderHeadsUp();

      const overdue  = tasks.filter(t =>
        t.deadline && t.deadline < today &&
        t.status !== 'done' && t.status !== 'cancelled'
      );
      const dueToday = tasks.filter(t =>
        t.deadline === today && t.status !== 'done' && t.status !== 'cancelled'
      );
      const upcoming = tasks.filter(t =>
        t.deadline && t.deadline > today && t.deadline <= soon &&
        t.status !== 'done' && t.status !== 'cancelled'
      ).sort((a, b) => a.deadline.localeCompare(b.deadline));

      // Render overdue
      const overdueSection = _el('overdue-section');
      if (overdue.length > 0) {
        overdueSection.style.display = '';
        _text('overdue-count', overdue.length);
        const list = _el('overdue-list');
        list.innerHTML = '';
        overdue.sort((a, b) => (a.deadline || '').localeCompare(b.deadline || '')).forEach(t => {
          list.appendChild(_renderTaskCard(t));
        });
      } else {
        overdueSection.style.display = 'none';
      }

      // Render today
      const todayList  = _el('today-list');
      const todayEmpty = _el('today-empty');
      todayList.innerHTML = '';
      if (dueToday.length > 0) {
        _text('today-count', dueToday.length);
        todayEmpty.style.display = 'none';
        dueToday.forEach(t => todayList.appendChild(_renderTaskCard(t)));
      } else {
        _text('today-count', 0);
        todayEmpty.style.display = '';
      }

      // Render upcoming
      const upSection = _el('upcoming-section');
      if (upcoming.length > 0) {
        upSection.style.display = '';
        _text('upcoming-count', upcoming.length);
        const upList = _el('upcoming-list');
        upList.innerHTML = '';
        upcoming.slice(0, 8).forEach(t => upList.appendChild(_renderTaskCard(t)));
      } else {
        upSection.style.display = 'none';
      }

    } catch (err) {
      console.error('[Dashboard] duties view error:', err);
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  VIEW 2 — ALL TASKS
  // ══════════════════════════════════════════════════════════════════════════

  async function _loadAllTasksView() {
    try {
      const { status, priority, type, source } = _allTasksFilters;
      const showArchived = status === 'archived';
      const everything = await UniOrg.api.tasks.getAll({ includeArchived: showArchived });
      const all    = showArchived ? everything.filter(t => !t.archived) : everything;
      let   tasks  = showArchived ? everything.filter(t => t.archived) : all;
      _noteClashes(all);

      // Apply filters
      if (status && !showArchived) tasks = tasks.filter(t => t.status === status);
      if (priority) tasks = tasks.filter(t => t.priority === priority);
      if (type)     tasks = tasks.filter(t => t.type     === type);
      if (source)   tasks = tasks.filter(t => t.source   === source);

      // Apply search
      if (_searchQuery) {
        const q = _searchQuery.toLowerCase();
        tasks = tasks.filter(t =>
          (t.title       || '').toLowerCase().includes(q) ||
          (t.description || '').toLowerCase().includes(q) ||
          (t.notes       || '').toLowerCase().includes(q) ||
          (t.subject     || '').toLowerCase().includes(q) ||
          (t.venue       || '').toLowerCase().includes(q)
        );
      }

      // Sort: pending first, then by deadline, then by created_at
      tasks.sort((a, b) => {
        if (a.status !== b.status) {
          const o = { pending: 0, in_progress: 1, done: 2, cancelled: 3 };
          return (o[a.status] || 0) - (o[b.status] || 0);
        }
        if (a.deadline && b.deadline) return a.deadline.localeCompare(b.deadline);
        if (a.deadline) return -1;
        if (b.deadline) return 1;
        return (b.created_at || '').localeCompare(a.created_at || '');
      });

      // Label
      const label = `${tasks.length}${showArchived ? ' archived' : ''} task${tasks.length !== 1 ? 's' : ''}`;
      _text('all-tasks-count-label', label + (_searchQuery ? ` matching "${_searchQuery}"` : ''));

      // Clear filter button
      const hasFilter = status || priority || type || source || _searchQuery;
      const clearBtn  = _el('filter-clear-btn');
      if (clearBtn) clearBtn.style.display = hasFilter ? '' : 'none';

      const list  = _el('all-tasks-list');
      const empty = _el('all-tasks-empty');
      list.innerHTML = '';

      if (tasks.length === 0) {
        empty.style.display = '';
        _text('all-tasks-empty-title', showArchived ? 'Nothing archived' : hasFilter ? 'No matching tasks' : 'No tasks yet');
        _text('all-tasks-empty-sub', showArchived
          ? 'Tasks you archive appear here, where you can restore them.'
          : hasFilter
          ? 'Try clearing your filters.'
          : 'Upload a document to extract tasks, or add them manually.');
      } else {
        empty.style.display = 'none';
        const page  = tasks.slice(0, _allTasksPage * PAGE_SIZE);
        page.forEach(t => list.appendChild(_renderTaskCard(t, showArchived ? { archived: true } : { selectable: true })));

        // Load more
        const moreWrap = _el('all-tasks-load-more-wrap');
        if (moreWrap) {
          moreWrap.style.display = tasks.length > page.length ? '' : 'none';
        }
      }
    } catch (err) {
      console.error('[Dashboard] all-tasks view error:', err);
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  VIEW 3 — WEEK
  // ══════════════════════════════════════════════════════════════════════════

  async function _loadWeekView() {
    try {
      const today     = _today();
      const weekStart = _startOfWeek(new Date());
      weekStart.setDate(weekStart.getDate() + (_weekOffset * 7));

      // Build 7 date strings (Mon–Sun)
      const dates = [];
      for (let i = 0; i < 7; i++) {
        const d = new Date(weekStart);
        d.setDate(weekStart.getDate() + i);
        dates.push(UniOrg.dates.iso(d));
      }

      // Range label
      const startD = UniOrg.dates.parse(dates[0]);
      const endD   = UniOrg.dates.parse(dates[6]);
      const rangeLabel = startD.getMonth() === endD.getMonth()
        ? `${startD.getDate()}–${endD.getDate()} ${MONTH_NAMES[startD.getMonth()]} ${startD.getFullYear()}`
        : `${startD.getDate()} ${MONTH_NAMES[startD.getMonth()]} – ${endD.getDate()} ${MONTH_NAMES[endD.getMonth()]} ${endD.getFullYear()}`;
      const allTasks = await UniOrg.api.tasks.getAll();
      _noteClashes(allTasks);

      // Busy-week note beside the range
      const wk = _clashesOn() ? UniOrg.clashes.week(dates[0]) : null;
      let weekNote = '';
      if (wk && wk.busy && dates[6] >= today) {
        weekNote = ` · Busy week: ${wk.count} open task${wk.count === 1 ? '' : 's'}` +
                   (wk.high ? `, ${wk.high} high priority` : '');
      }
      _text('week-range-label', rangeLabel + weekNote);

      // Map tasks to dates
      const byDate = {};
      dates.forEach(d => { byDate[d] = []; });
      allTasks.forEach(t => {
        if (t.deadline && byDate[t.deadline]) {
          byDate[t.deadline].push(t);
        }
      });

      const grid  = _el('week-grid');
      const empty = _el('week-empty');
      grid.innerHTML = '';

      let hasAny = false;

      dates.forEach((d, i) => {
        const isToday  = d === today;
        const dayTasks = byDate[d];
        if (dayTasks.length > 0) hasAny = true;

        const col = document.createElement('div');
        col.className = 'week-day-col' + (isToday ? ' today' : '');

        const dObj   = new Date(d + 'T00:00:00');
        const info   = _clashesOn() ? UniOrg.clashes.day(d) : null;
        let flag = '';
        if (info && info.clashes.length) {
          flag = `<div class="week-day-flag clash" title="${_esc(info.clashes.map(p => UniOrg.clashes.describe(Object.assign({ kind: 'clash' }, p))).join('\n'))}">Clash</div>`;
          col.classList.add('has-clash');
        } else if (info && info.busy) {
          flag = `<div class="week-day-flag busy" title="${_esc(UniOrg.clashes.describe({ kind: 'busy', date: d, count: info.count, high: info.high }))}">Busy</div>`;
          col.classList.add('is-busy');
        }
        col.innerHTML = `
          <div class="week-day-header">
            <div class="week-day-name">${WEEK_DAYS[i]}</div>
            <div class="week-day-date">${dObj.getDate()}</div>
            ${flag}
          </div>
        `;

        dayTasks.forEach(t => {
          const chip = document.createElement('div');
          const clashing = _clashesOn() && UniOrg.clashes.forTask(t.id).length > 0;
          chip.className = `week-task-chip priority-${t.priority || 'medium'}` + (clashing ? ' clashing' : '');
          chip.title     = t.title;
          chip.textContent = t.title;
          chip.addEventListener('click', () => _openTaskDetail(t.id));
          col.appendChild(chip);
        });

        grid.appendChild(col);
      });

      if (empty) empty.style.display = hasAny ? 'none' : '';

    } catch (err) {
      console.error('[Dashboard] week view error:', err);
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  VIEW — SHARED (department / programme / institution tasks)
  //  Surfaces tasks colleagues have shared. Grouped by scope. Read-only:
  //  the user does not own these, so no edit/complete actions are shown.
  // ══════════════════════════════════════════════════════════════════════════

  let _sharedScope = 'all';

  async function _loadSharedView() {
    const container = _el('shared-groups');
    const empty     = _el('shared-empty');
    const loading   = _el('shared-loading');
    if (!container) return;

    if (loading) loading.style.display = '';
    container.innerHTML = '';
    if (empty) empty.style.display = 'none';

    let shared = [];
    try {
      shared = await UniOrg.api.tasks.getShared({ scope: _sharedScope });
    } catch (err) {
      console.error('[Dashboard] shared view error:', err);
    }

    if (loading) loading.style.display = 'none';

    if (!shared || shared.length === 0) {
      if (empty) empty.style.display = '';
      return;
    }

    // Group by visibility scope
    const groups = { department: [], programme: [], institution: [] };
    shared.forEach(function (t) {
      if (groups[t.visibility]) groups[t.visibility].push(t);
    });

    const labels = {
      department:  'Department',
      programme:   'Programme',
      institution: 'Institution',
    };
    const order = ['department', 'programme', 'institution'];

    order.forEach(function (scope) {
      const list = groups[scope];
      if (!list || list.length === 0) return;

      // Sort by deadline ascending (nulls last)
      list.sort(function (a, b) {
        const da = a.deadline ? new Date(a.deadline).getTime() : Infinity;
        const db = b.deadline ? new Date(b.deadline).getTime() : Infinity;
        return da - db;
      });

      const section = document.createElement('div');
      section.className = 'shared-group';
      section.innerHTML =
        '<div class="shared-group-header">' +
          '<span class="shared-group-title">' + labels[scope] + '</span>' +
          '<span class="shared-group-count">' + list.length + '</span>' +
        '</div>';

      const grid = document.createElement('div');
      grid.className = 'shared-group-grid';
      list.forEach(function (task) {
        grid.appendChild(_renderSharedCard(task));
      });
      section.appendChild(grid);
      container.appendChild(section);
    });
  }

  // Read-only card for shared tasks (no own-task actions)
  function _renderSharedCard(task) {
    const el = document.createElement('div');
    el.className = 'shared-card priority-' + (task.priority || 'medium');
    const dlLabel = task.deadline ? _deadlineLabel(task.deadline) : '';
    const dlCls   = _deadlineClass(task.deadline);
    const owner   = task.owner_name || ''; // not always available; RLS returns user_id
    el.innerHTML =
      '<div class="shared-card-title">' + _esc(task.title) + '</div>' +
      '<div class="shared-card-meta">' +
        '<span class="task-badge type-' + _esc(task.type || 'other') + '">' + _esc(_typeLabel(task.type)) + '</span>' +
        (task.course_code ? '<span class="shared-card-course">' + _esc(task.course_code) + '</span>' : '') +
        (dlLabel ? '<span class="task-deadline ' + _esc(dlCls) + '">' + _esc(dlLabel) + '</span>' : '') +
      '</div>' +
      (task.subject ? '<div class="shared-card-sub">' + _esc(task.subject) + '</div>' : '');
    return el;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  BATCH OPERATIONS (all-tasks view multi-select)
  // ══════════════════════════════════════════════════════════════════════════

  function _updateBatchBar() {
    const bar = _el('batch-bar');
    if (!bar) return;
    const n = _selectedIds.size;
    if (n > 0) {
      bar.classList.add('visible');
      _text('batch-count', n + ' selected');
    } else {
      bar.classList.remove('visible');
    }
  }

  function _clearSelection() {
    _selectedIds.clear();
    _qsa('.task-card.selected').forEach(c => c.classList.remove('selected'));
    _qsa('.task-select-cb.checked').forEach(c => c.classList.remove('checked'));
    _updateBatchBar();
  }

  async function _batchReschedule() {
    if (_selectedIds.size === 0) return;
    // Native date input via a transient prompt-style popover
    const input = document.createElement('input');
    input.type = 'date';
    input.className = 'field';
    input.style.cssText = 'position:fixed;left:-9999px';
    document.body.appendChild(input);
    input.showPicker ? input.showPicker() : input.click();
    input.addEventListener('change', async () => {
      const newDate = input.value;
      document.body.removeChild(input);
      if (!newDate) return;
      const ids = [..._selectedIds];
      try {
        await UniOrg.api.tasks.bulkUpdate(ids, { deadline: newDate });
        if (UniOrg.changelog && UniOrg.changelog.add) {
          UniOrg.changelog.add({ action: 'task:batch_reschedule', detail: 'Moved ' + ids.length + (ids.length === 1 ? ' task' : ' tasks') + ' to ' + _formatDate(newDate) }).catch(() => {});
        }
        if (UniOrg.toast) UniOrg.toast('Rescheduled ' + ids.length + ' tasks', 'success', 2200);
        _clearSelection();
        _loadAllTasksView();
      } catch (err) {
        if (UniOrg.toast) UniOrg.toast('Could not reschedule tasks.', 'error');
      }
    }, { once: true });
  }

  async function _batchMoveCourse() {
    if (_selectedIds.size === 0) return;
    const all = await UniOrg.api.tasks.getAll();
    const courses = [...new Set(all.map(t => t.course_code).filter(Boolean))];
    if (courses.length === 0) {
      if (UniOrg.toast) UniOrg.toast('No courses available to move to.', 'info');
      return;
    }
    // Build a small select popover
    const sel = _el('batch-course-select');
    if (!sel) return;
    sel.innerHTML = '<option value="">Move to course…</option>' +
      courses.map(c => `<option value="${_esc(c)}">${_esc(c)}</option>`).join('');
    sel.style.display = '';
    sel.focus();
    sel.onchange = async () => {
      const course = sel.value;
      sel.style.display = 'none';
      sel.onchange = null;
      if (!course) return;
      const ids = [..._selectedIds];
      try {
        await UniOrg.api.tasks.bulkUpdate(ids, { course_code: course });
        if (UniOrg.changelog && UniOrg.changelog.add) {
          UniOrg.changelog.add({ action: 'task:batch_move', detail: 'Moved ' + ids.length + (ids.length === 1 ? ' task' : ' tasks') + ' to ' + course }).catch(() => {});
        }
        if (UniOrg.toast) UniOrg.toast('Moved ' + ids.length + ' tasks to ' + course, 'success', 2200);
        _clearSelection();
        _loadAllTasksView();
      } catch (err) {
        if (UniOrg.toast) UniOrg.toast('Could not move tasks.', 'error');
      }
    };
  }

  async function _batchPriority(priority) {
    if (_selectedIds.size === 0) return;
    const ids = [..._selectedIds];
    try {
      await UniOrg.api.tasks.bulkUpdate(ids, { priority: priority });
      if (UniOrg.changelog && UniOrg.changelog.add) {
        UniOrg.changelog.add({ action: 'task:batch_priority', detail: 'Set ' + ids.length + (ids.length === 1 ? ' task' : ' tasks') + ' to ' + priority + ' priority' }).catch(() => {});
      }
      if (UniOrg.toast) UniOrg.toast('Set ' + ids.length + ' tasks to ' + priority, 'success', 2200);
      _clearSelection();
      _loadAllTasksView();
    } catch (err) {
      if (UniOrg.toast) UniOrg.toast('Could not change priority.', 'error');
    }
  }

  async function _batchComplete() {
    if (_selectedIds.size === 0) return;
    const ids = [..._selectedIds];
    if (ids.length >= 3) {
      if (!window.confirm('Mark ' + ids.length + ' tasks as complete?')) return;
    }
    try {
      await UniOrg.api.tasks.bulkUpdate(ids, { status: 'done' });
      if (UniOrg.changelog && UniOrg.changelog.add) {
        UniOrg.changelog.add({ action: 'task:batch_complete', detail: 'Marked ' + ids.length + (ids.length === 1 ? ' task' : ' tasks') + ' done' }).catch(() => {});
      }
      if (UniOrg.toast) UniOrg.toast('Completed ' + ids.length + ' tasks', 'success', 2200);
      _clearSelection();
      _loadAllTasksView();
    } catch (err) {
      if (UniOrg.toast) UniOrg.toast('Could not complete tasks.', 'error');
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  VIEW 4 — UPLOAD
  // ══════════════════════════════════════════════════════════════════════════

  async function _loadUploadView() {
    try {
      const docs = await UniOrg.api.documents.getAll();
      const list = _el('doc-list');

      _text('docs-count', docs.length);
      const clearBtn = _el('docs-clear-btn');
      if (clearBtn) clearBtn.style.display = docs.length > 0 ? '' : 'none';

      const empty = _el('docs-empty');
      if (docs.length === 0) {
        if (list) list.innerHTML = '';
        if (empty) empty.style.display = '';
        return;
      }
      if (empty) empty.style.display = 'none';
      if (!list) return;

      list.innerHTML = '';
      docs.forEach(doc => {   // newest first
        list.appendChild(_renderDocCard(doc));
      });
    } catch (err) {
      console.error('[Dashboard] upload view error:', err);
    }
  }

  /** Render a document card. */
  /** A document's stored error, worded for a faculty member. */
  function _docErrorText(doc) {
    const e = String(doc.error || '');
    // Older uploads failed with a message about a personal key that no
    // longer applies: AI reading now uses UniOrg's own key.
    if (!e || /API Setup|API key|x-anthropic-key/i.test(e)) {
      return 'UniOrg couldn\u2019t read this file at the time.';
    }
    return e;
  }

  function _renderDocCard(doc) {
    const el = document.createElement('div');
    el.className = 'doc-card';
    el.dataset.docId = doc.id;

    const ext       = (doc.filename || '').split('.').pop().toLowerCase();
    const iconType  = ['pdf'].includes(ext) ? 'pdf'
      : ['xlsx','xls','csv'].includes(ext) ? 'excel'
      : ['jpg','jpeg','png','webp'].includes(ext) ? 'image'
      : ['docx'].includes(ext) ? 'word'
      : 'other';
    const iconSvg   = _docIconSvg(iconType);

    // An upload left "reading" for more than ten minutes was interrupted.
    let status = doc.status || 'done';
    const created = doc.created_at ? new Date(doc.created_at) : null;
    if ((status === 'extracting' || status === 'pending') && created &&
        Date.now() - created.getTime() > 10 * 60 * 1000) status = 'failed';
    const pillClass = status === 'extracting' ? 'processing' : status;

    const statusPill = `<span class="doc-status-pill ${_esc(pillClass)}">${_esc(_docStatusLabel(status))}</span>`;
    const taskCount  = status === 'done' && doc.task_count != null
      ? `${doc.task_count} task${doc.task_count !== 1 ? 's' : ''}` : '';
    const uploadedAt = created && !isNaN(created) ? _formatDate(UniOrg.dates.iso(created)) : '';
    const failed     = status === 'failed';

    el.innerHTML = `
      <div class="doc-icon ${iconType}">${iconSvg}</div>
      <div class="doc-meta">
        <div class="doc-filename">${_esc(doc.filename || 'Unnamed document')}</div>
        <div class="doc-submeta">
          ${statusPill}
          ${taskCount ? `<span class="doc-task-count">${_esc(taskCount)}</span>` : ''}
          ${uploadedAt ? `<span>${_esc(uploadedAt)}</span>` : ''}
        </div>
        ${failed ? `<div class="doc-error">${_esc(_docErrorText(doc))}</div>
        <div class="doc-fix-row">
          <button type="button" class="btn-secondary doc-fix-btn" data-action="doc-retry">Try again</button>
          <button type="button" class="btn-ghost doc-fix-btn" data-action="doc-manual">Add tasks by hand</button>
        </div>` : ''}
      </div>
      <div class="doc-actions">
        <button class="task-action-btn danger" data-action="doc-delete" data-doc-id="${_esc(doc.id)}" title="Remove document">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 01-2 2H8a2 2 0 01-2-2L5 6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4a1 1 0 011-1h4a1 1 0 011 1v2"/></svg>
        </button>
      </div>
    `;

    el.querySelector('[data-action="doc-delete"]').addEventListener('click', () => {
      _showConfirm(
        'Remove document?',
        `"${doc.filename}" will be removed. Tasks extracted from it remain.`,
        async () => {
          await UniOrg.api.documents.delete(doc.id);
          _loadUploadView();
        }
      );
    });

    const retryBtn = el.querySelector('[data-action="doc-retry"]');
    if (retryBtn) retryBtn.addEventListener('click', () => _retryDoc(doc));
    const manualBtn = el.querySelector('[data-action="doc-manual"]');
    if (manualBtn) manualBtn.addEventListener('click', () => {
      if (UniOrg.meUI && UniOrg.meUI.openPanel) UniOrg.meUI.openPanel();
    });

    return el;
  }

  /** "Try again" on a document that couldn't be read. */
  async function _retryDoc(doc) {
    if (!UniOrg.extractor) return;
    const kept = UniOrg.extractor.canRetry ? await UniOrg.extractor.canRetry(doc.id) : false;
    if (!kept) {
      // The file isn't stored in this browser: ask for it again. The same
      // file reuses this document's record.
      if (UniOrg.toast) UniOrg.toast(`Choose "${doc.filename}" again to try once more.`, 'info', 4000);
      const input = _el('upload-file-input');
      if (input) input.click();
      return;
    }
    _showExtractionOverlay(doc.filename || 'Document');
    try {
      await UniOrg.extractor.retry(doc.id);
    } finally {
      _hideExtractionOverlay();
      if (_currentView === 'upload') _loadUploadView();
    }
  }

  function _docIconSvg(type) {
    const svgs = {
      pdf:   `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="9" y1="15" x2="15" y2="15"/></svg>`,
      excel: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18M3 15h18M9 3v18"/></svg>`,
      image: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>`,
      word:  `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>`,
      other: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>`,
    };
    return svgs[type] || svgs.other;
  }

  function _docStatusLabel(s) {
    const MAP = { done: 'Read', pending: 'Waiting', failed: 'Couldn\u2019t read', extracting: 'Reading\u2026', processing: 'Reading\u2026' };
    return MAP[s] || 'Read';
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  VIEW 5 — REVIEW QUEUE
  // ══════════════════════════════════════════════════════════════════════════

  async function _loadReviewView() {
    try {
      const all    = await UniOrg.api.tasks.getAll();
      const review = all.filter(t => _confLevel(t) === 'low' && !t.archived);
      const list   = _el('review-list');
      const empty  = _el('review-empty');

      if (!list) return;
      list.innerHTML = '';

      if (review.length === 0) {
        if (empty) empty.style.display = '';
      } else {
        if (empty) empty.style.display = 'none';
        review.forEach(t => {
          list.appendChild(_renderTaskCard(t, { showReviewActions: true }));
        });
      }
    } catch (err) {
      console.error('[Dashboard] review view error:', err);
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  VIEW 6 — CHANGELOG
  // ══════════════════════════════════════════════════════════════════════════

  async function _loadChangelogView() {
    try {
      const filterTrigger = (_el('changelog-filter-trigger') || {}).value || '';
      let entries = await UniOrg.api.changelog.getAll({ limit: _changelogPage * 50 });
      if (filterTrigger) {
        entries = entries.filter(e => e.trigger === filterTrigger || e.source === filterTrigger);
      }

      const list  = _el('changelog-list');
      const empty = _el('changelog-empty');
      if (!list) return;
      list.innerHTML = '';

      if (entries.length === 0) {
        if (empty) empty.style.display = '';
        const mw = _el('changelog-load-more-wrap');
        if (mw) mw.style.display = 'none';
        return;
      }

      if (empty) empty.style.display = 'none';

      entries.forEach(entry => {
        const el     = document.createElement('div');
        el.className = 'changelog-entry';

        const trigger = entry.trigger || entry.action || entry.source || 'system';
        const _DOT = { extract:'extract', extraction:'extract', ai:'extract', manual:'manual', ai_loop:'ai_loop', user_edit:'user_edit', user:'user_edit', system:'system' };
        const dotCls = _DOT[trigger] || 'system';
        const ts         = entry.created_at
          ? new Date(entry.created_at).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })
          : '';

        el.innerHTML = `
          <div class="changelog-dot ${_esc(dotCls)}"></div>
          <div class="changelog-body">
            <div class="changelog-summary">${_esc(entry.summary || entry.action || 'Change recorded')}</div>
            <div class="changelog-meta">
              <span class="changelog-trigger-pill">${_esc(trigger)}</span>
              <span>${_esc(ts)}</span>
            </div>
          </div>
        `;
        list.appendChild(el);
      });

      const moreWrap = _el('changelog-load-more-wrap');
      if (moreWrap) moreWrap.style.display = entries.length >= _changelogPage * 50 ? '' : 'none';

    } catch (err) {
      console.error('[Dashboard] changelog view error:', err);
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  VIEW 7 — SETTINGS
  // ══════════════════════════════════════════════════════════════════════════

  function _loadSettingsView() {
    const p = UniOrg.profile.get();
    _loadInboxSettings();

    _text('s-fullname', p.fullName || '—');
    _text('s-email',    p.email    || '—');
    _text('s-empid',    p.employeeId || '—');
    _text('s-dept',     p.department || '—');
    _text('s-prog',     p.programme  || '—');

    const aliases = UniOrg.profile.allAliases();
    _text('s-aliases', aliases.length > 0 ? aliases.join(', ') : '—');

    // Mode labels
    const modeLabels = {
      personal:        'Personal — key in browser only',
      team_individual: 'Team — Individual keys',
      team_shared:     'Team — Shared key (institution)',
    };
    _text('s-mode', modeLabels[p.mode] || p.mode || '—');

    // API key row
    const apiKeyRow   = _el('s-apikey-row');
    const keyMasked   = _el('s-apikey');
    const keyClearBtn = _el('s-apikey-clear-btn');
    if (false) {   // AI uses UniOrg's shared key: the personal key row stays hidden
      if (apiKeyRow) apiKeyRow.style.display = '';
      const key = UniOrg.profile.getApiKey();
      if (keyMasked) keyMasked.textContent = key ? `sk-ant-…${key.slice(-8)}` : 'Not set';
      if (keyClearBtn) keyClearBtn.style.display = key ? '' : 'none';
    } else {
      if (apiKeyRow) apiKeyRow.style.display = 'none';
    }

    // Responsibilities
    const respContainer = _el('s-responsibilities');
    if (respContainer) {
      const active = UniOrg.profile.activeResponsibilities();
      if (active.length === 0) {
        respContainer.innerHTML = `<span class="settings-row-value muted" style="padding: var(--sp-3) 0">No responsibilities set.</span>`;
      } else {
        respContainer.innerHTML = active
          .map(r => `<span class="responsibility-chip">${_esc(RESP_LABELS[r] || r)}</span>`)
          .join('');
      }
    }

    // ── Wire edit profile button ─────────────────────────────────────────
    const editProfileBtn = _el('s-edit-profile-btn');
    if (editProfileBtn && !editProfileBtn.dataset.wired) {
      editProfileBtn.dataset.wired = 'true';
      editProfileBtn.addEventListener('click', () => {
        // Open the wizard at step 1 with everything filled in. The profile
        // stays "complete", so leaving half-way never locks the person out
        // of the dashboard; finishing returns to the dashboard.
        if (UniOrg.router) UniOrg.router.go('onboard', { edit: true });
      });
    }

    // ── Wire change mode button ──────────────────────────────────────────
    const changeModeBtn = _el('s-change-mode-btn');
    if (changeModeBtn && !changeModeBtn.dataset.wired) {
      changeModeBtn.dataset.wired = 'true';
      changeModeBtn.addEventListener('click', () => {
        // The mode is chosen on the onboarding completion screen.
        if (UniOrg.router) UniOrg.router.go('onboard', { mode: true });
      });
    }

    // ── Wire inline name edit ────────────────────────────────────────────
    const editNameBtn = _el('s-edit-name-btn');
    if (editNameBtn && !editNameBtn.dataset.wired) {
      editNameBtn.dataset.wired = 'true';
      editNameBtn.addEventListener('click', () => _openInlineEdit('fullName', 's-fullname', 'Full name'));
    }

    // ── Wire API key update in settings ─────────────────────────────────
    const updateKeyBtn = _el('s-update-key-btn');
    if (updateKeyBtn && !updateKeyBtn.dataset.wired) {
      updateKeyBtn.dataset.wired = 'true';
      updateKeyBtn.addEventListener('click', () => {
        if (UniOrg.router) UniOrg.router.go('api-setup');
      });
    }

    // ── Wire clear key from settings ────────────────────────────────────
    if (keyClearBtn && !keyClearBtn.dataset.wired) {
      keyClearBtn.dataset.wired = 'true';
      keyClearBtn.addEventListener('click', () => {
        UniOrg.profile.clearApiKey();
        if (keyMasked) keyMasked.textContent = 'Not set';
        keyClearBtn.style.display = 'none';
        if (UniOrg.toast) UniOrg.toast('API key removed.', 'info');
      });
    }
  }

  // ── Inline field editor (used by settings view) ──────────────────────────
  function _openInlineEdit(field, displayId, label) {
    const displayEl = _el(displayId);
    if (!displayEl) return;

    // Replace the display span with an input + save/cancel
    const current = UniOrg.profile.getField ? UniOrg.profile.getField(field) : UniOrg.profile.get()[field];
    const wrapper  = displayEl.parentElement;

    const input = document.createElement('input');
    input.className   = 'settings-inline-input';
    input.value       = current || '';
    input.placeholder = label;
    input.setAttribute('aria-label', label);

    const saveBtn   = document.createElement('button');
    saveBtn.className   = 'btn-primary';
    saveBtn.textContent = 'Save';
    saveBtn.style.cssText = 'height:28px;padding:0 12px;font-size:0.78rem;margin-left:8px;';

    const cancelBtn   = document.createElement('button');
    cancelBtn.className   = 'btn-ghost';
    cancelBtn.textContent = 'Cancel';
    cancelBtn.style.cssText = 'height:28px;padding:0 10px;font-size:0.78rem;margin-left:4px;';

    displayEl.replaceWith(input);
    input.after(saveBtn);
    saveBtn.after(cancelBtn);
    input.focus();

    const _restore = (newVal) => {
      const newSpan = document.createElement('span');
      newSpan.className = 'settings-row-value';
      newSpan.id        = displayId;
      newSpan.textContent = newVal || '—';
      input.replaceWith(newSpan);
      saveBtn.remove();
      cancelBtn.remove();
    };

    saveBtn.addEventListener('click', async () => {
      const val = input.value.trim();
      UniOrg.profile.update({ [field]: val });
      if (UniOrg.api && UniOrg.api.userProfile) await UniOrg.api.userProfile.push().catch(() => {});
      _restore(val);
      if (UniOrg.toast) UniOrg.toast('Saved.', 'success', 2000);
    });

    cancelBtn.addEventListener('click', () => _restore(current));

    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter')  saveBtn.click();
      if (e.key === 'Escape') cancelBtn.click();
    });
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  TASK DETAIL PANEL
  // ══════════════════════════════════════════════════════════════════════════

  async function _openTaskDetail(taskId) {
    const task = UniOrg.api.tasks.getOne(taskId);
    if (!task) return;
    _currentTaskId = taskId;
    // Opening one task from another's clash or related list starts at the top.
    const detailBody = _el('task-detail-body');
    if (detailBody) detailBody.scrollTop = 0;

    // Type + involvement badges
    const typeBadge = _el('detail-type-badge');
    if (typeBadge) {
      typeBadge.className = `task-badge type-${task.type || 'other'}`;
      typeBadge.textContent = _typeLabel(task.type);
    }
    const invBadge = _el('detail-inv-badge');
    if (invBadge) {
      if (_involvement(task)) {
        invBadge.className = `task-badge inv-${_involvement(task)}`;
        invBadge.textContent = _invLabel(_involvement(task));
        invBadge.style.display = '';
      } else {
        invBadge.style.display = 'none';
      }
    }

    // Title
    _text('detail-title', task.title || 'Untitled task');

    // Status buttons
    ['pending', 'in_progress', 'done'].forEach(s => {
      const btn = _el(`status-btn-${s}`);
      if (!btn) return;
      btn.className = `status-btn${task.status === s ? ` active-${s}` : ''}`;
    });

    // Deadline
    const dlRow = _el('detail-deadline-row');
    if (task.deadline) {
      if (dlRow) dlRow.style.display = '';
      const dlStr = `${_formatDate(task.deadline)}${task.deadline_time ? ' at ' + task.deadline_time : ''}`;
      _text('detail-deadline', dlStr);
    } else {
      if (dlRow) dlRow.style.display = 'none';
    }

    // Time clashes with other open tasks, then related tasks
    _renderDetailClashes(task);
    _renderDetailRelated(task);

    // Venue
    const venueRow = _el('detail-venue-row');
    if (task.venue) {
      if (venueRow) venueRow.style.display = '';
      _text('detail-venue', task.venue);
    } else {
      if (venueRow) venueRow.style.display = 'none';
    }

    // Subject
    const subjectRow = _el('detail-subject-row');
    const subjectVal = [task.subject, task.course_code].filter(Boolean).join(' · ');
    if (subjectVal) {
      if (subjectRow) subjectRow.style.display = '';
      _text('detail-subject', subjectVal);
    } else {
      if (subjectRow) subjectRow.style.display = 'none';
    }

    // Collaborators (involved_with is stored in tags or a separate field)
    const collabRow = _el('detail-collab-row');
    const collabs   = Array.isArray(task.involved_with)
      ? task.involved_with
      : _tagList(task.tags).filter(tg => typeof tg === 'string' && tg.startsWith('with:')).map(tg => tg.slice(5));
    if (collabs.length > 0) {
      if (collabRow) collabRow.style.display = '';
      _text('detail-collabs', collabs.join(', '));
    } else {
      if (collabRow) collabRow.style.display = 'none';
    }

    // Priority
    _text('detail-priority', _priorityLabel(task.priority));

    // Visibility
    _text('detail-visibility', _visibilityLabel(task.visibility || 'private'));

    // Sync visibility chips to current value
    const curVis = task.visibility || 'private';
    _qsa('#detail-visibility-select [data-vis]').forEach(chip => {
      chip.classList.toggle('active', chip.dataset.vis === curVis);
    });

    // Notes
    const notesSection = _el('detail-notes-section');
    if (task.notes) {
      if (notesSection) notesSection.style.display = '';
      _text('detail-notes', task.notes);
    } else {
      if (notesSection) notesSection.style.display = 'none';
    }

    // Source text
    const srcSection = _el('detail-source-section');
    const meta = _aiMeta(task);
    const sourceText = task.source_text || meta.source_text || '';
    const confReason = task.confidence_reason || meta.confidence_reason || '';
    if (sourceText) {
      if (srcSection) srcSection.style.display = '';
      _text('detail-source-text', sourceText);
    } else {
      if (srcSection) srcSection.style.display = 'none';
    }

    // Confidence reason (medium or low only)
    const confSection = _el('detail-confidence-section');
    const confLvl = _confLevel(task);
    if ((confLvl === 'medium' || confLvl === 'low') && confReason) {
      if (confSection) confSection.style.display = '';
      _text('detail-confidence-reason', confReason);
    } else {
      if (confSection) confSection.style.display = 'none';
    }

    // Show panel
    const backdrop = _el('task-detail-backdrop');
    if (backdrop) backdrop.classList.add('open');
  }

  /** Open the edit form on a task; falls back to the detail view if the form isn't ready. */
  function _editTask(taskId) {
    if (UniOrg.meUI && typeof UniOrg.meUI.editTask === 'function' && UniOrg.meUI.editTask(taskId)) return;
    _openTaskDetail(taskId);
  }

  function _closeTaskDetail() {
    _currentTaskId = null;
    const backdrop = _el('task-detail-backdrop');
    if (backdrop) backdrop.classList.remove('open');
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  EXTRACTION OVERLAY
  // ══════════════════════════════════════════════════════════════════════════

  function _showExtractionOverlay(filename) {
    _text('extraction-status-msg', 'Preparing document…');
    _text('extraction-filename', filename || '');
    const fill = _el('extraction-progress-fill');
    if (fill) fill.style.width = '4%';
    const overlay = _el('extraction-overlay');
    if (overlay) overlay.classList.add('open');
  }

  function _updateExtractionProgress(pct, msg) {
    const fill = _el('extraction-progress-fill');
    if (fill) fill.style.width = `${Math.max(4, Math.min(99, pct))}%`;
    _text('extraction-status-msg', msg || '');
  }

  function _hideExtractionOverlay() {
    const overlay = _el('extraction-overlay');
    if (overlay) overlay.classList.remove('open');
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  VISIBILITY MODAL
  // ══════════════════════════════════════════════════════════════════════════

  function _showVisibilityModal(tasks, doc) {
    _pendingExtraction = { tasks, doc };

    _text('visibility-task-count', tasks.length);
    _text('visibility-doc-name',   doc ? (doc.filename || 'document') : 'document');

    // Reset selection to 'private'
    _qsa('.visibility-option').forEach(opt => {
      opt.classList.toggle('selected', opt.dataset.visibility === 'private');
      opt.setAttribute('aria-checked', String(opt.dataset.visibility === 'private'));
    });

    const backdrop = _el('visibility-modal-backdrop');
    if (backdrop) backdrop.classList.add('open');
  }

  function _hideVisibilityModal() {
    const backdrop = _el('visibility-modal-backdrop');
    if (backdrop) backdrop.classList.remove('open');
    _pendingExtraction = null;
  }

  function _getSelectedVisibility() {
    const sel = _qs('.visibility-option.selected');
    return sel ? sel.dataset.visibility : 'private';
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  REVISED CIRCULARS (UniOrg.revisions, js/revisions.js — optional module)
  //  After an upload, list each new task that looks like one the user already
  //  has, with what changed, and let them update the old task or keep both.
  // ══════════════════════════════════════════════════════════════════════════

  async function _showRevisionsIfAny() {
    const p = _pendingRevisions;
    _pendingRevisions = null;
    if (!p) return;
    let pairs = [];
    try { pairs = await p; } catch (_) { pairs = []; }
    if (!pairs || !pairs.length) return;
    _showRevisionsModal(pairs);
  }

  function _showRevisionsModal(pairs) {
    const list = _el('revisions-list');
    const backdrop = _el('revisions-modal-backdrop');
    if (!list || !backdrop) return;
    const nUpd = pairs.filter(p => p.kind === 'update').length;
    const nDup = pairs.length - nUpd;
    const bits = [];
    if (nUpd) bits.push(`changes ${nUpd} task${nUpd === 1 ? '' : 's'} you already have`);
    if (nDup) bits.push(`repeats ${nDup} task${nDup === 1 ? '' : 's'} you already have`);
    _text('revisions-modal-sub', `This document ${bits.join(' and ')}. Choose what to keep.`);

    list.innerHTML = '';
    pairs.forEach(pair => list.appendChild(_renderRevisionRow(pair)));
    backdrop.classList.add('open');
  }

  function _hideRevisionsModal() {
    const backdrop = _el('revisions-modal-backdrop');
    if (backdrop) backdrop.classList.remove('open');
  }

  function _renderRevisionRow(pair) {
    const R   = UniOrg.revisions;
    const row = document.createElement('div');
    row.className = 'revision-row ' + pair.kind;

    let body;
    if (pair.kind === 'update') {
      body = pair.changes.map(c =>
        `<div class="revision-change"><span class="revision-field">${_esc(R.fieldLabel(c.field))}</span>` +
        `<span class="revision-from">${_esc(R.valueLabel(c.field, c.from))}</span>` +
        `<span class="revision-arrow" aria-hidden="true">→</span>` +
        `<span class="revision-to">${_esc(R.valueLabel(c.field, c.to))}</span></div>`
      ).join('');
    } else {
      body = `<div class="revision-same">Already in your list with the same date${pair.oldTask.deadline_time ? ', time' : ''}${pair.oldTask.venue ? ' and venue' : ''}.</div>`;
    }
    const oldStatus = pair.oldTask.status === 'in_progress' ? ' (in progress)' : '';
    const primary   = pair.kind === 'update' ? 'Update my task' : 'Remove new copy';

    row.innerHTML = `
      <div class="revision-title">${_esc(pair.oldTask.title || 'Untitled task')}${_esc(oldStatus)}</div>
      ${pair.newTask.title && pair.newTask.title !== pair.oldTask.title
        ? `<div class="revision-newtitle">New document calls it: ${_esc(pair.newTask.title)}</div>` : ''}
      ${body}
      <div class="revision-actions">
        <button type="button" class="btn-secondary revision-keep">Keep both</button>
        <button type="button" class="btn-primary revision-apply">${primary}</button>
      </div>
      <div class="revision-result" aria-live="polite"></div>`;

    const keepBtn  = row.querySelector('.revision-keep');
    const applyBtn = row.querySelector('.revision-apply');
    const result   = row.querySelector('.revision-result');
    const settle   = (msg) => {
      row.classList.add('settled');
      row.querySelector('.revision-actions').remove();
      result.textContent = msg;
    };

    keepBtn.addEventListener('click', () => settle('Kept both.'));
    applyBtn.addEventListener('click', async () => {
      applyBtn.disabled = keepBtn.disabled = true;
      try {
        if (pair.kind === 'update') {
          await R.apply(pair);
          settle('Updated. The new copy was removed.');
        } else {
          await R.removeCopy(pair);
          settle('New copy removed.');
        }
        _updateBadges();
      } catch (err) {
        console.error('[Dashboard] revision apply error:', err);
        applyBtn.disabled = keepBtn.disabled = false;
        result.textContent = 'That didn\'t work. Please try again.';
      }
    });
    return row;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  CONFIRM MODAL
  // ══════════════════════════════════════════════════════════════════════════

  function _showConfirm(title, msg, onConfirm) {
    _text('confirm-modal-title', title);
    _text('confirm-modal-msg',   msg);
    _confirmCallback = onConfirm;
    const backdrop = _el('confirm-modal-backdrop');
    if (backdrop) backdrop.classList.add('open');
  }

  function _hideConfirm() {
    _confirmCallback = null;
    const backdrop = _el('confirm-modal-backdrop');
    if (backdrop) backdrop.classList.remove('open');
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  BADGE UPDATES
  // ══════════════════════════════════════════════════════════════════════════

  async function _updateBadges() {
    try {
      const all     = await UniOrg.api.tasks.getAll();
      const today   = _today();
      const overdue = all.filter(t =>
        t.deadline && t.deadline < today &&
        t.status !== 'done' && t.status !== 'cancelled'
      );
      const review  = all.filter(t => _confLevel(t) === 'low' && !t.archived);

      const overdueBadge = _el('badge-overdue');
      if (overdueBadge) {
        overdueBadge.textContent = overdue.length;
        overdueBadge.style.display = overdue.length > 0 ? '' : 'none';
      }

      const reviewBadge = _el('badge-review');
      if (reviewBadge) {
        reviewBadge.textContent = review.length;
        reviewBadge.style.display = review.length > 0 ? '' : 'none';
      }

      const totalBadge = _el('badge-total');
      if (totalBadge) {
        const active = all.filter(t => t.status !== 'done' && t.status !== 'cancelled');
        totalBadge.textContent = active.length;
        totalBadge.style.display = active.length > 0 ? '' : 'none';
      }
    } catch (_) {}
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  PROFILE DROPDOWN
  // ══════════════════════════════════════════════════════════════════════════

  function _populateProfileDropdown() {
    const p = UniOrg.profile.get();
    _text('topbar-avatar-initials', _initials(p.fullName || p.email));
    _text('pd-name',  p.fullName || p.email || 'User');
    _text('pd-email', p.email    || '');
    _text('pd-mode',  p.mode     || 'personal');
  }

  function _toggleProfileDropdown() {
    const dropdown = _el('topbar-profile-dropdown');
    const btn      = _el('topbar-avatar-btn');
    if (!dropdown) return;
    const isOpen = !dropdown.hidden;
    dropdown.hidden = isOpen;
    if (btn) btn.setAttribute('aria-expanded', String(!isOpen));
    if (!isOpen) {
      // Close on outside click
      const close = (e) => {
        if (!dropdown.contains(e.target) && e.target !== btn) {
          dropdown.hidden = true;
          if (btn) btn.setAttribute('aria-expanded', 'false');
          document.removeEventListener('click', close, true);
        }
      };
      setTimeout(() => document.addEventListener('click', close, true), 50);
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  SYNC STATUS INDICATOR
  // ══════════════════════════════════════════════════════════════════════════

  function _updateSyncStatus(status) {
    const dot  = _el('sidebar-sync-dot');
    const text = _el('sidebar-sync-text');
    const MAP  = {
      online:  ['status-dot-online',  'Online'],
      offline: ['status-dot-offline', 'Offline'],
      syncing: ['status-dot-syncing', 'Syncing…'],
      error:   ['status-dot-error',   'Sync error'],
    };
    const [cls, label] = MAP[status] || MAP.offline;
    if (dot) {
      dot.className = `status-dot ${cls}`;
    }
    if (text) text.textContent = label;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  EXPORT
  // ══════════════════════════════════════════════════════════════════════════

  async function _exportTasks(format) {
    try {
      const tasks = await UniOrg.api.tasks.getAll({ includeArchived: true });
      let blob, filename;

      if (format === 'json') {
        blob     = new Blob([JSON.stringify(tasks, null, 2)], { type: 'application/json' });
        filename = `uniorg-tasks-${_today()}.json`;
      } else {
        // CSV
        const cols   = ['id','title','type','priority','status','deadline','subject','course_code','venue','notes','source','created_at'];
        const header = cols.join(',');
        const rows   = tasks.map(t =>
          cols.map(c => {
            const v = t[c] || '';
            return `"${String(v).replace(/"/g, '""')}"`;
          }).join(',')
        );
        blob     = new Blob([[header, ...rows].join('\n')], { type: 'text/csv' });
        filename = `uniorg-tasks-${_today()}.csv`;
      }

      const url = URL.createObjectURL(blob);
      const a   = document.createElement('a');
      a.href     = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);

      if (UniOrg.toast) UniOrg.toast(`Exported ${tasks.length} tasks as ${format.toUpperCase()}`, 'success', 2500);
    } catch (err) {
      if (UniOrg.toast) UniOrg.toast('Export failed. Please try again.', 'error');
    }
  }

  async function _exportChangelog() {
    try {
      const entries = await UniOrg.api.changelog.getAll({ limit: 2000 });
      const blob     = new Blob([JSON.stringify(entries, null, 2)], { type: 'application/json' });
      const filename = `uniorg-changelog-${_today()}.json`;
      const url = URL.createObjectURL(blob);
      const a   = document.createElement('a');
      a.href     = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      if (UniOrg.toast) UniOrg.toast('Changelog exported', 'success', 2500);
    } catch (err) {
      if (UniOrg.toast) UniOrg.toast('Export failed. Please try again.', 'error');
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  UPLOAD HANDLER
  // ══════════════════════════════════════════════════════════════════════════

  async function _handleFiles(fileList) {
    if (!fileList || fileList.length === 0) return;
    // Copy first: the file input's own list empties when the input is reset
    // straight after this call, which used to drop every file after the first.
    const files = Array.from(fileList);

    // One at a time. Each file's review window (visibility, revisions) is
    // closed before the next file starts, so no file's choices are lost.
    for (const file of files) {
      await _waitForModalsClosed();
      await _processFile(file);
    }
  }

  /** Resolves once no extraction overlay or review window is open. */
  function _waitForModalsClosed() {
    if (!_anyModalOpen()) return Promise.resolve();
    return new Promise(resolve => {
      const t = setInterval(() => {
        if (!_anyModalOpen()) { clearInterval(t); resolve(); }
      }, 250);
    });
  }

  async function _processFile(file) {
    if (!UniOrg.extractor) {
      if (UniOrg.toast) UniOrg.toast('Extraction engine not loaded yet. Try again in a moment.', 'error');
      return { ok: false, error: 'Extraction engine not loaded yet.' };
    }
    if (!UniOrg.extractor.isSupported(file)) {
      if (UniOrg.toast) UniOrg.toast(`File type not supported: ${file.name}. Use PDF, Excel, CSV, JPG, PNG, or DOCX.`, 'error');
      return { ok: false, error: `File type not supported: ${file.name}` };
    }

    _showExtractionOverlay(file.name);

    try {
      // Results also arrive via the extraction:done event, which opens review.
      const res = await UniOrg.extractor.extract(file);
      _hideExtractionOverlay();   // finished either way; never leave the progress screen up
      return res;
    } catch (err) {
      _hideExtractionOverlay();
      const msg = err && err.message ? err.message : 'Extraction failed. Please try again.';
      if (UniOrg.toast) UniOrg.toast(msg, 'error');
      return { ok: false, error: msg };
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  SHARED AND PASTED ITEMS (WhatsApp share menu, Ctrl+V on laptops)
  // ══════════════════════════════════════════════════════════════════════════

  async function _handleText(text, label) {
    const problem = UniOrg.share ? UniOrg.share.checkText(text) : null;
    if (problem) {
      if (UniOrg.toast) UniOrg.toast(problem, 'error');
      return;
    }
    const file = UniOrg.share
      ? UniOrg.share.textToFile(text, label)
      : new File([String(text).trim()], (label || 'Message') + '.txt', { type: 'text/plain' });
    await _processFile(file);
  }

  /** Picks up anything shared to UniOrg from another app (see js/share.js). */
  async function _consumeShare() {
    if (!UniOrg.share || !UniOrg.share.takePending) return;
    let shared = null;
    try { shared = await UniOrg.share.takePending(); } catch (_) { shared = null; }
    if (!shared) return;
    if (shared.error) {
      if (UniOrg.toast) UniOrg.toast('UniOrg couldn\u2019t receive what you shared. Please try sharing it again.', 'error');
      return;
    }
    _switchView('upload');
    if (shared.files && shared.files.length) {
      await _handleFiles(shared.files);
    } else if (shared.text) {
      await _handleText(shared.text, 'Shared message');
    }
  }

  function _anyModalOpen() {
    return ['extraction-overlay', 'confirm-modal-backdrop', 'visibility-modal-backdrop',
            'revisions-modal-backdrop', 'task-detail-backdrop']
      .some(id => { const el = _el(id); return el && el.classList.contains('open'); });
  }

  /** Ctrl+V on the Upload view: a copied photo, file or message text. */
  function _onPaste(e) {
    if (_currentView !== 'upload') return;
    const page = _el('page-dashboard');
    if (page && !page.classList.contains('active')) return;   // signed out, or on another page
    const t = e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName || ''))) return;
    if (_anyModalOpen()) return;

    const cd = e.clipboardData;
    if (!cd) return;
    const files = Array.from(cd.files || []).filter(f => f && f.size > 0);
    if (files.length) {
      e.preventDefault();
      _handleFiles(files);
      return;
    }
    const text = cd.getData('text/plain');
    if (text && text.trim()) {
      e.preventDefault();
      _handleText(text, 'Pasted message');
    }
  }

  /** The line under the upload box that says how to bring circulars in from WhatsApp. */
  function _renderShareHint() {
    const box = _el('upload-share-hint');
    if (!box) return;
    const ua        = navigator.userAgent || '';
    const isAndroid = /Android/i.test(ua);
    const isIOS     = /iPhone|iPad|iPod/i.test(ua) ||
                      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const isMac     = /Macintosh/i.test(ua) && !isIOS;
    const installed = UniOrg.share && UniOrg.share.isInstalled && UniOrg.share.isInstalled();
    const canPrompt = UniOrg.share && UniOrg.share.canInstall && UniOrg.share.canInstall();

    let text;
    if (isAndroid && installed) {
      text = 'From WhatsApp: open the circular, tap Share and pick UniOrg.';
    } else if (isAndroid) {
      text = canPrompt
        ? 'From WhatsApp: install UniOrg on this phone, and it will appear when you tap Share on a circular.'
        : 'From WhatsApp: in Chrome\u2019s menu, tap Add to home screen or Install app. UniOrg then appears when you tap Share on a circular.';
    } else if (isIOS) {
      text = 'From WhatsApp: tap Share on the circular, then Save to Files or Save to Photos, and upload it here.';
    } else {
      text = `From WhatsApp or mail on this computer: drag the file here, or copy a photo or message and press ${isMac ? '\u2318V' : 'Ctrl+V'}.`;
    }

    const msg = box.querySelector('.upload-share-text');
    if (msg) msg.textContent = text;
    const btn = box.querySelector('.upload-install-btn');
    if (btn) btn.hidden = !(isAndroid && !installed && canPrompt);
    box.hidden = false;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  CIRCULARS THAT ARRIVED BY EMAIL (js/inbox.js)
  // ══════════════════════════════════════════════════════════════════════════

  const INBOX_POLL_MS = 5 * 60 * 1000;
  let _inboxItems     = [];
  let _inboxHiddenIds = new Set();   // "Not now" hides these until a new mail arrives
  let _inboxBusy      = false;
  let _inboxTimer     = null;

  function _inboxReady() {
    return !!(UniOrg.inbox && UniOrg.inbox.domain && UniOrg.inbox.domain());
  }

  async function _refreshInbox() {
    if (!_inboxReady()) { _inboxItems = []; _renderInboxBanner(); return; }
    if (_inboxBusy) return;
    try {
      _inboxItems = await UniOrg.inbox.pending();
    } catch (err) {
      console.warn('[Dashboard] inbox check failed:', err);
      return;
    }
    _renderInboxBanner();
  }

  function _inboxLabel(it) {
    const subject = (it.subject || '').trim() || 'A mail with no subject';
    const from    = (it.from_name || it.from_address || '').trim();
    return from ? `${subject} · ${from}` : subject;
  }

  function _renderInboxBanner() {
    const box = _el('inbox-banner');
    if (!box) return;
    const shown = _inboxReady() ? _inboxItems.filter(it => !_inboxHiddenIds.has(it.id)) : [];
    if (!shown.length) { box.hidden = true; return; }

    const n = shown.length;
    _text('inbox-banner-title', n === 1 ? '1 circular arrived by email' : `${n} circulars arrived by email`);
    const list = _el('inbox-banner-list');
    if (list) {
      list.innerHTML = '';
      shown.slice(0, 3).forEach(it => {
        const li = document.createElement('li');
        const span = document.createElement('span');
        span.className = 'inbox-item-text';
        span.textContent = _inboxLabel(it);
        li.appendChild(span);
        if (!_inboxBusy) {
          const rm = document.createElement('button');
          rm.type = 'button';
          rm.className = 'inbox-item-remove';
          rm.textContent = 'Remove';
          rm.setAttribute('aria-label', `Remove ${_inboxLabel(it)} without reading it`);
          rm.addEventListener('click', () => _discardInboxItem(it));
          li.appendChild(rm);
        }
        list.appendChild(li);
      });
      if (n > 3) {
        const li = document.createElement('li');
        li.textContent = `and ${n - 3} more`;
        list.appendChild(li);
      }
    }
    const read = _el('inbox-read-btn');
    if (read) { read.disabled = _inboxBusy; read.textContent = _inboxBusy ? 'Reading\u2026' : 'Read them'; }
    const later = _el('inbox-later-btn');
    if (later) later.hidden = _inboxBusy;
    box.hidden = false;
  }

  async function _discardInboxItem(it) {
    try {
      await UniOrg.inbox.discard(it);
      _inboxItems = _inboxItems.filter(x => x.id !== it.id);
      _renderInboxBanner();
    } catch (err) {
      if (UniOrg.toast) UniOrg.toast('Could not remove that mail. Please try again.', 'error');
    }
  }

  function _isDuplicateResult(res) {
    return !!(res && !res.ok && /already uploaded/i.test(res.error || ''));
  }

  /** Reads every waiting mail, one at a time, like an upload of its files. */
  async function _readInbox() {
    if (_inboxBusy || !_inboxReady()) return;
    let items;
    try { items = await UniOrg.inbox.pending(); } catch (_) { items = _inboxItems; }
    if (!items.length) { _inboxItems = []; _renderInboxBanner(); return; }

    _inboxBusy  = true;
    _inboxHiddenIds.clear();
    _inboxItems = items;
    _renderInboxBanner();
    _switchView('upload');

    let read = 0, failed = 0;
    for (const it of items) {
      try {
        await UniOrg.inbox.mark(it, 'processing');
        const files = await UniOrg.inbox.filesFor(it);
        if (!files.length) {
          await UniOrg.inbox.mark(it, 'skipped', { error: 'The mail had no files or text UniOrg could read.' });
          continue;
        }
        const docIds = [];
        let problem = null;
        for (const f of files) {
          await _waitForModalsClosed();
          const res = await _processFile(f);
          if (res && res.ok) { if (res.docId) docIds.push(res.docId); }
          else if (!_isDuplicateResult(res)) problem = problem || (res && res.error) || 'Could not read this mail.';
        }
        if (problem) {
          failed++;
          await UniOrg.inbox.mark(it, 'failed', { error: String(problem).slice(0, 500), document_ids: docIds });
        } else {
          read++;
          await UniOrg.inbox.mark(it, 'done', { document_ids: docIds });
        }
      } catch (err) {
        failed++;
        try { await UniOrg.inbox.mark(it, 'failed', { error: String((err && err.message) || err).slice(0, 500) }); } catch (_) {}
      } finally {
        _inboxItems = _inboxItems.filter(x => x.id !== it.id);
        _renderInboxBanner();
      }
    }

    _inboxBusy = false;
    await _refreshInbox();
    if (failed && UniOrg.toast) {
      UniOrg.toast(failed === 1
        ? 'One mail couldn\u2019t be read. Open it in your mail and upload the circular here instead.'
        : `${failed} mails couldn\u2019t be read. Open them in your mail and upload the circulars here instead.`, 'error', 7000);
    } else if (read && UniOrg.toast && !_anyModalOpen()) {
      UniOrg.toast(read === 1 ? 'Read the mail.' : `Read ${read} mails.`, 'success', 3000);
    }
    if (_currentView === 'upload') _loadUploadView();
  }

  function _startInboxWatch() {
    const read  = _el('inbox-read-btn');
    const later = _el('inbox-later-btn');
    if (read)  read.addEventListener('click', _readInbox);
    if (later) later.addEventListener('click', () => {
      _inboxItems.forEach(it => _inboxHiddenIds.add(it.id));
      const box = _el('inbox-banner');
      if (box) box.hidden = true;
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') _refreshInbox();
    });
    window.addEventListener('online', _refreshInbox);
    if (_inboxTimer) clearInterval(_inboxTimer);
    _inboxTimer = setInterval(() => {
      if (document.visibilityState === 'visible') _refreshInbox();
    }, INBOX_POLL_MS);
    _refreshInbox();
  }

  // ── Settings card ─────────────────────────────────────────────────────────

  let _inboxCodeItem = null;

  async function _loadInboxSettings() {
    const row   = _el('s-inbox-row');
    const steps = _el('s-inbox-steps');
    const intro = _el('s-inbox-intro');
    const code  = _el('s-inbox-code');
    if (!_inboxReady()) {
      if (row)   row.hidden = true;
      if (steps) steps.hidden = true;
      if (code)  code.hidden = true;
      if (intro) intro.textContent = 'Your UniOrg email address will show here once email is switched on for UniOrg.';
      return;
    }
    if (intro) intro.textContent = 'Forward a circular mail to your UniOrg email address, and UniOrg reads it the next time you open the app.';
    if (row)   row.hidden = false;
    if (steps) steps.hidden = false;
    _text('s-inbox-address', 'Loading\u2026');
    try {
      const addr = await UniOrg.inbox.address(false);
      _text('s-inbox-address', addr || 'Connect to the internet to see it.');
    } catch (err) {
      _text('s-inbox-address', 'Could not load it. Please try again.');
    }
    try {
      _inboxCodeItem = await UniOrg.inbox.gmailCode();
    } catch (_) { _inboxCodeItem = null; }
    if (code) code.hidden = !_inboxCodeItem;
    if (_inboxCodeItem) _text('s-inbox-code-value', _inboxCodeItem.code);
  }

  async function _copyInboxAddress() {
    const addr = (_el('s-inbox-address') || {}).textContent || '';
    if (!addr.includes('@')) return;
    let ok = false;
    try { await navigator.clipboard.writeText(addr); ok = true; } catch (_) {
      try {
        const r = document.createRange();
        r.selectNodeContents(_el('s-inbox-address'));
        const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(r);
        ok = document.execCommand && document.execCommand('copy');
      } catch (_) { ok = false; }
    }
    if (UniOrg.toast) UniOrg.toast(ok ? 'Address copied.' : 'Select the address and copy it.', ok ? 'success' : 'info', 2500);
  }

  function _resetInboxAddress() {
    _showConfirm(
      'Get a new email address?',
      'Your current UniOrg email address will stop working. Update any Gmail forwarding to the new one.',
      async () => {
        try {
          const addr = await UniOrg.inbox.address(true);
          _text('s-inbox-address', addr || '\u2014');
          if (UniOrg.toast) UniOrg.toast('New address ready. The old one no longer works.', 'success', 4000);
        } catch (err) {
          if (UniOrg.toast) UniOrg.toast('Could not change the address. Please try again.', 'error');
        }
      }
    );
  }

  async function _inboxCodeDone() {
    if (!_inboxCodeItem) return;
    try {
      await UniOrg.inbox.mark(_inboxCodeItem, 'done');
      _inboxCodeItem = null;
      const code = _el('s-inbox-code');
      if (code) code.hidden = true;
    } catch (_) {
      if (UniOrg.toast) UniOrg.toast('Could not update that. Please try again.', 'error');
    }
  }

  function _bindInboxSettings() {
    const copy  = _el('s-inbox-copy-btn');
    const reset = _el('s-inbox-reset-btn');
    const done  = _el('s-inbox-code-done');
    if (copy)  copy.addEventListener('click', _copyInboxAddress);
    if (reset) reset.addEventListener('click', _resetInboxAddress);
    if (done)  done.addEventListener('click', _inboxCodeDone);
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  LOGOUT
  // ══════════════════════════════════════════════════════════════════════════

  async function _logout() {
    try {
      if (UniOrg.router && UniOrg.router.logout) {
        await UniOrg.router.logout();
        return;
      }
      const sb = UniOrg.getSupabase();
      if (sb) await sb.auth.signOut();
      UniOrg.api.clearAllLocal();
      window.location.reload();
    } catch (err) {
      if (UniOrg.toast) UniOrg.toast('Could not sign out completely. Please refresh the page.', 'error');
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  FULL REFRESH
  // ══════════════════════════════════════════════════════════════════════════

  function _refresh() {
    _switchView(_currentView);
    _updateBadges();
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  INITIALISE EVENTS
  // ══════════════════════════════════════════════════════════════════════════

  function _initEventListeners() {

    // ── Sidebar navigation ────────────────────────────────────────────────
    _qsa('.sidebar-nav-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        if (btn.dataset.view) _switchView(btn.dataset.view);
      });
    });

    // ── Graph route (separate page, not a dashboard view) ─────────────────
    const navGraph = _el('nav-graph');
    if (navGraph) navGraph.addEventListener('click', () => {
      if (UniOrg.router && UniOrg.router.go) UniOrg.router.go('graph');
    });

    // ── Shared view scope filter ──────────────────────────────────────────
    const sharedFilter = _el('shared-scope-filter');
    if (sharedFilter) sharedFilter.addEventListener('click', (e) => {
      const chip = e.target.closest('[data-scope]');
      if (!chip) return;
      _sharedScope = chip.dataset.scope;
      _qsa('#shared-scope-filter [data-scope]').forEach(c => {
        c.classList.toggle('active', c === chip);
      });
      _loadSharedView();
    });

    // ── Batch action bar ───────────────────────────────────────────────────
    const batchReschedule = _el('batch-reschedule-btn');
    if (batchReschedule) batchReschedule.addEventListener('click', _batchReschedule);
    const batchMove = _el('batch-move-btn');
    if (batchMove) batchMove.addEventListener('click', _batchMoveCourse);
    const batchComplete = _el('batch-complete-btn');
    if (batchComplete) batchComplete.addEventListener('click', _batchComplete);
    const batchCancel = _el('batch-cancel-btn');
    if (batchCancel) batchCancel.addEventListener('click', _clearSelection);
    _qsa('.batch-btn.priority').forEach(btn => {
      btn.addEventListener('click', () => _batchPriority(btn.dataset.priority));
    });

    // ── Mobile sidebar ────────────────────────────────────────────────────
    const menuBtn = _el('topbar-menu-btn');
    if (menuBtn) menuBtn.addEventListener('click', _openMobileSidebar);

    const overlay = _el('sidebar-overlay');
    if (overlay) overlay.addEventListener('click', _closeMobileSidebar);

    // ── Brand link ────────────────────────────────────────────────────────
    const brandLink = _el('dashboard-brand-link');
    if (brandLink) brandLink.addEventListener('click', (e) => {
      e.preventDefault();
      _switchView('duties');
    });

    // ── Top bar buttons ───────────────────────────────────────────────────
    const uploadBtn = _el('topbar-upload-btn');
    if (uploadBtn) uploadBtn.addEventListener('click', () => _switchView('upload'));

    const quickAddBtn = _el('topbar-quickadd-btn');
    if (quickAddBtn) quickAddBtn.addEventListener('click', () => {
      if (UniOrg.meUI && UniOrg.meUI.openQuickAdd) {
        UniOrg.meUI.openQuickAdd();
      } else if (UniOrg.router && UniOrg.router.go) {
        UniOrg.router.go('/pages/manual-entry.html');
      }
    });

    // Avatar / profile dropdown
    const avatarBtn = _el('topbar-avatar-btn');
    if (avatarBtn) avatarBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      _toggleProfileDropdown();
    });

    // Dropdown items
    const pdSettings = _el('pd-settings-btn');
    if (pdSettings) pdSettings.addEventListener('click', () => {
      const dd = _el('topbar-profile-dropdown');
      if (dd) dd.hidden = true;
      _switchView('settings');
    });

    const pdExport = _el('pd-export-btn');
    if (pdExport) pdExport.addEventListener('click', () => {
      const dd = _el('topbar-profile-dropdown');
      if (dd) dd.hidden = true;
      _exportTasks('json');
    });

    const pdLogout = _el('pd-logout-btn');
    if (pdLogout) pdLogout.addEventListener('click', () => {
      const dd = _el('topbar-profile-dropdown');
      if (dd) dd.hidden = true;
      _showConfirm('Sign out?', 'You will be returned to the login page.', _logout);
    });

    // ── Search ────────────────────────────────────────────────────────────
    const searchInput = _el('dashboard-search-input');
    if (searchInput) {
      searchInput.addEventListener('input', () => {
        clearTimeout(_searchDebounce);
        _searchDebounce = setTimeout(() => {
          _searchQuery = searchInput.value.trim();
          if (_currentView !== 'all-tasks') _switchView('all-tasks');
          else _loadAllTasksView();
        }, 280);
      });
    }

    // ── Duties view ───────────────────────────────────────────────────────
    const refreshBtn = _el('duties-refresh-btn');
    if (refreshBtn) refreshBtn.addEventListener('click', _refresh);

    const upcomingAll = _el('upcoming-see-all-btn');
    if (upcomingAll) upcomingAll.addEventListener('click', () => _switchView('all-tasks'));

    // ── All-tasks view ────────────────────────────────────────────────────
    ['filter-status', 'filter-priority', 'filter-type', 'filter-source'].forEach(id => {
      const el = _el(id);
      if (!el) return;
      el.addEventListener('change', () => {
        _allTasksFilters[id.replace('filter-', '')] = el.value;
        _allTasksPage = 1;
        _loadAllTasksView();
      });
    });

    const filterClear = _el('filter-clear-btn');
    if (filterClear) filterClear.addEventListener('click', () => {
      _allTasksFilters = { status: '', priority: '', type: '', source: '' };
      _searchQuery = '';
      const si = _el('dashboard-search-input');
      if (si) si.value = '';
      ['filter-status', 'filter-priority', 'filter-type', 'filter-source'].forEach(id => {
        const el = _el(id);
        if (el) el.value = '';
      });
      _allTasksPage = 1;
      _loadAllTasksView();
    });

    const loadMoreBtn = _el('all-tasks-load-more-btn');
    if (loadMoreBtn) loadMoreBtn.addEventListener('click', () => {
      _allTasksPage++;
      _loadAllTasksView();
    });

    const exportBtn = _el('all-tasks-export-btn');
    if (exportBtn) exportBtn.addEventListener('click', () => _exportTasks('csv'));

    // ── Week view ─────────────────────────────────────────────────────────
    const weekPrev  = _el('week-prev-btn');
    const weekNext  = _el('week-next-btn');
    const weekToday = _el('week-today-btn');
    if (weekPrev)  weekPrev.addEventListener('click',  () => { _weekOffset--; _loadWeekView(); });
    if (weekNext)  weekNext.addEventListener('click',  () => { _weekOffset++; _loadWeekView(); });
    if (weekToday) weekToday.addEventListener('click', () => { _weekOffset = 0; _loadWeekView(); });

    // ── Upload zone ───────────────────────────────────────────────────────
    const uploadZone  = _el('upload-zone');
    const fileInput   = _el('upload-file-input');
    const browseBtn   = _el('upload-browse-btn');

    if (browseBtn) browseBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (fileInput) fileInput.click();
    });

    if (uploadZone) {
      uploadZone.addEventListener('click', () => { if (fileInput) fileInput.click(); });
      uploadZone.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          if (fileInput) fileInput.click();
        }
      });
      uploadZone.addEventListener('dragover', (e) => {
        e.preventDefault();
        uploadZone.classList.add('drag-over');
      });
      uploadZone.addEventListener('dragleave', (e) => {
        if (!uploadZone.contains(e.relatedTarget)) {
          uploadZone.classList.remove('drag-over');
        }
      });
      uploadZone.addEventListener('drop', (e) => {
        e.preventDefault();
        uploadZone.classList.remove('drag-over');
        _handleFiles(e.dataTransfer.files);
      });
    }

    if (fileInput) {
      fileInput.addEventListener('change', () => {
        _handleFiles(fileInput.files);
        fileInput.value = ''; // allow re-upload of same file
      });
    }

    document.addEventListener('paste', _onPaste);

    const installBtn = _el('upload-install-btn');
    if (installBtn) installBtn.addEventListener('click', async () => {
      if (!UniOrg.share || !UniOrg.share.promptInstall) return;
      const outcome = await UniOrg.share.promptInstall();
      if (outcome === 'accepted' && UniOrg.toast) {
        UniOrg.toast('UniOrg is on your home screen. In WhatsApp, tap Share on a circular and pick UniOrg.', 'success');
      }
      _renderShareHint();
    });
    UniOrg.events.on('share:install-changed', _renderShareHint);

    // ── Changelog filters ─────────────────────────────────────────────────
    const clFilter = _el('changelog-filter-trigger');
    if (clFilter) clFilter.addEventListener('change', () => {
      _changelogPage = 1;
      _loadChangelogView();
    });

    const clExport = _el('changelog-export-btn');
    if (clExport) clExport.addEventListener('click', _exportChangelog);

    const clLoadMore = _el('changelog-load-more-btn');
    if (clLoadMore) clLoadMore.addEventListener('click', () => {
      _changelogPage++;
      _loadChangelogView();
    });

    // ── Task detail panel ─────────────────────────────────────────────────
    const detailClose = _el('task-detail-close-btn');
    if (detailClose) detailClose.addEventListener('click', _closeTaskDetail);

    const detailBackdrop = _el('task-detail-backdrop');
    if (detailBackdrop) detailBackdrop.addEventListener('click', (e) => {
      if (e.target === detailBackdrop) _closeTaskDetail();
    });

    // Visibility chips in detail panel → set task visibility (share / unshare)
    const visSelect = _el('detail-visibility-select');
    if (visSelect) visSelect.addEventListener('click', async (e) => {
      const chip = e.target.closest('[data-vis]');
      if (!chip || !_currentTaskId) return;
      const vis = chip.dataset.vis;
      try {
        await UniOrg.api.tasks.setVisibility(_currentTaskId, vis);
        _qsa('#detail-visibility-select [data-vis]').forEach(c => {
          c.classList.toggle('active', c === chip);
        });
        _text('detail-visibility', _visibilityLabel(vis));
        if (UniOrg.toast) {
          UniOrg.toast(vis === 'private' ? 'Task set to private' : 'Task shared at ' + vis + ' level', 'success', 2200);
        }
      } catch (err) {
        if (UniOrg.toast) UniOrg.toast('Could not update visibility.', 'error');
      }
    });

    // Status buttons in detail panel
    ['pending', 'in_progress', 'done'].forEach(s => {
      const btn = _el(`status-btn-${s}`);
      if (!btn) return;
      btn.addEventListener('click', async () => {
        if (!_currentTaskId) return;
        try {
          await UniOrg.api.tasks.setStatus(_currentTaskId, s);
          if (UniOrg.toast) UniOrg.toast(`Status set to ${s.replace('_', ' ')}`, 'success', 1800);
          _closeTaskDetail();
        } catch (err) {
          if (UniOrg.toast) UniOrg.toast('Could not update status. Please try again.', 'error');
        }
      });
    });

    const detailEdit = _el('detail-edit-btn');
    if (detailEdit) detailEdit.addEventListener('click', () => {
      if (!_currentTaskId) return;
      const id = _currentTaskId;
      _closeTaskDetail();
      _editTask(id);
    });

    const detailDelete = _el('detail-delete-btn');
    if (detailDelete) detailDelete.addEventListener('click', () => {
      if (!_currentTaskId) return;
      const t = UniOrg.api.tasks.getOne(_currentTaskId);
      _showConfirm(
        'Delete task?',
        `"${t ? t.title : 'This task'}" will be permanently deleted.`,
        async () => {
          await UniOrg.api.tasks.delete(_currentTaskId);
          _closeTaskDetail();
          if (UniOrg.toast) UniOrg.toast('Task deleted', 'default', 2000);
        }
      );
    });

    const detailArchive = _el('detail-archive-btn');
    if (detailArchive) detailArchive.addEventListener('click', async () => {
      if (!_currentTaskId) return;
      await UniOrg.api.tasks.archive(_currentTaskId);
      _closeTaskDetail();
      if (UniOrg.toast) UniOrg.toast('Task archived', 'default', 2000);
    });

    // ── Visibility modal ──────────────────────────────────────────────────
    _qsa('.visibility-option').forEach(opt => {
      opt.addEventListener('click', () => {
        _qsa('.visibility-option').forEach(o => {
          o.classList.remove('selected');
          o.setAttribute('aria-checked', 'false');
        });
        opt.classList.add('selected');
        opt.setAttribute('aria-checked', 'true');
      });
      opt.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          opt.click();
        }
      });
    });

    const revDoneBtn = _el('revisions-done-btn');
    if (revDoneBtn) revDoneBtn.addEventListener('click', _hideRevisionsModal);

    const visCancelBtn  = _el('visibility-cancel-btn');
    if (visCancelBtn) visCancelBtn.addEventListener('click', () => {
      // The extractor has already saved the tasks (as private); this button
      // keeps them that way rather than pretending to discard them.
      _hideVisibilityModal();
      if (UniOrg.toast) UniOrg.toast('Saved as private. You can change who sees a task in its panel.', 'default', 3500);
      _switchView('duties');
      _showRevisionsIfAny();
    });

    const visConfirmBtn = _el('visibility-confirm-btn');
    if (visConfirmBtn) visConfirmBtn.addEventListener('click', async () => {
      if (!_pendingExtraction) return;
      const { tasks, doc } = _pendingExtraction;
      const visibility     = _getSelectedVisibility();
      _hideVisibilityModal();

      try {
        // The extractor has already saved these tasks (and logged the
        // extraction); here only the chosen visibility is applied.
        const ids = tasks.filter(t => t && t.id && (t.visibility || 'private') !== visibility).map(t => t.id);
        if (ids.length) await UniOrg.api.tasks.bulkUpdate(ids, { visibility });

        if (UniOrg.toast) UniOrg.toast(`◈ ${tasks.length} task${tasks.length !== 1 ? 's' : ''} extracted and saved`, 'success', 4000);

        // Switch to duties view and refresh
        _switchView('duties');
        _updateBadges();

      } catch (err) {
        console.error('[Dashboard] save extracted tasks error:', err);
        if (UniOrg.toast) UniOrg.toast('Could not set who sees these tasks. They are saved as private.', 'error');
      }
      _showRevisionsIfAny();
    });

    // ── Confirm modal ─────────────────────────────────────────────────────
    const confirmOk     = _el('confirm-ok-btn');
    const confirmCancel = _el('confirm-cancel-btn');

    if (confirmOk) confirmOk.addEventListener('click', async () => {
      const cb = _confirmCallback;
      _hideConfirm();
      if (cb) {
        try {
          await cb();
          _refresh();
        } catch (err) {
          if (UniOrg.toast) UniOrg.toast('Action failed. Please try again.', 'error');
        }
      }
    });

    if (confirmCancel) confirmCancel.addEventListener('click', _hideConfirm);

    const confirmBackdrop = _el('confirm-modal-backdrop');
    if (confirmBackdrop) confirmBackdrop.addEventListener('click', (e) => {
      if (e.target === confirmBackdrop) _hideConfirm();
    });

    // ── Settings ──────────────────────────────────────────────────────────
    const sLogout = _el('settings-logout-btn');
    if (sLogout) sLogout.addEventListener('click', () => {
      _showConfirm('Sign out?', 'You will be returned to the login page.', _logout);
    });

    const exportJson      = _el('export-json-btn');
    const exportCsv       = _el('export-csv-btn');
    const exportChangelog = _el('export-changelog-btn');
    if (exportJson)      exportJson.addEventListener('click',      () => _exportTasks('json'));
    if (exportCsv)       exportCsv.addEventListener('click',       () => _exportTasks('csv'));
    if (exportChangelog) exportChangelog.addEventListener('click', _exportChangelog);

    const clearLocalBtn = _el('clear-local-data-btn');
    if (clearLocalBtn) clearLocalBtn.addEventListener('click', () => {
      _showConfirm(
        'Clear all local data?',
        'All tasks and documents will be removed from this device. Cloud data in Supabase is unaffected.',
        () => {
          UniOrg.sync.clearLocalDB();
          UniOrg.sync.clearQueue();
          if (UniOrg.toast) UniOrg.toast('Local data cleared', 'success', 2500);
          _refresh();
        }
      );
    });

    const sApiClear = _el('s-apikey-clear-btn');
    if (sApiClear) sApiClear.addEventListener('click', () => {
      UniOrg.profile.clearApiKey();
      _loadSettingsView();
      if (UniOrg.toast) UniOrg.toast('API key cleared', 'default', 2000);
    });

    // ── Keyboard shortcuts ────────────────────────────────────────────────
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        // Close modals in order of priority
        if (_el('extraction-overlay') && _el('extraction-overlay').classList.contains('open')) return;
        if (_el('confirm-modal-backdrop') && _el('confirm-modal-backdrop').classList.contains('open')) {
          _hideConfirm(); return;
        }
        if (_el('visibility-modal-backdrop') && _el('visibility-modal-backdrop').classList.contains('open')) {
          _hideVisibilityModal(); _showRevisionsIfAny(); return;
        }
        if (_el('revisions-modal-backdrop') && _el('revisions-modal-backdrop').classList.contains('open')) {
          _hideRevisionsModal(); return;
        }
        if (_el('task-detail-backdrop') && _el('task-detail-backdrop').classList.contains('open')) {
          _closeTaskDetail(); return;
        }
        _closeMobileSidebar();
      }
    });

  }

  // ══════════════════════════════════════════════════════════════════════════
  //  BIND UNIORG EVENTS
  // ══════════════════════════════════════════════════════════════════════════

  function _bindUniOrgEvents() {

    // Extraction progress
    UniOrg.events.on('extraction:progress', (data) => {
      _updateExtractionProgress(data.pct || 0, data.message || '');
    });

    // Extraction done → show visibility modal
    UniOrg.events.on('extraction:done', (data) => {
      _hideExtractionOverlay();
      const tasks = data.tasks || [];
      const doc   = data.document || null;
      const docId = data.docId || (doc && doc.id) || null;
      _pendingRevisions = (UniOrg.revisions && docId)
        ? UniOrg.revisions.forDocument(docId).catch(() => [])
        : null;
      if (tasks.length === 0) {
        if ((data.review || []).length === 0) {
          if (UniOrg.toast) UniOrg.toast('No tasks found in this document for your profile.', 'info', 4000);
        }
        _showRevisionsIfAny();
        return;
      }
      _showVisibilityModal(tasks, doc);
      // Refresh docs list in background
      if (_currentView === 'upload') _loadUploadView();
    });

    // Extraction error
    UniOrg.events.on('extraction:error', (data) => {
      _hideExtractionOverlay();
      const msg = data && data.error ? data.error : 'Extraction failed. Please try again.';
      const hint = data && data.docId ? ' It\u2019s kept under Upload, where you can try again or add the tasks by hand.' : '';
      if (UniOrg.toast) UniOrg.toast(msg + hint, 'error', 7000);
      if (_currentView === 'upload') _loadUploadView();
    });

    // Duplicate document
    UniOrg.events.on('extraction:duplicate', (data) => {
      _hideExtractionOverlay();
      const d = data && data.firstSeen ? new Date(data.firstSeen) : null;
      const when = d && !isNaN(d) ? ` on ${_formatDate(UniOrg.dates.iso(d))}` : '';
      const msg = (data && data.message) || 'This document was already read.';
      if (UniOrg.toast) UniOrg.toast(msg.replace(/^This document was already read/, `This document was already read${when}`), 'info', 5000);
    });

    // Amendment detection — extractor found the document updates an existing task (M8 fix)
    UniOrg.events.on('extraction:amendment', (data) => {
      // js/revisions.js compares the new tasks with existing ones and asks
      // about each real change after the upload, so this filename-only hint
      // would only repeat it less precisely.
      if (UniOrg.revisions) return;
      const count = data && data.count ? data.count : 1;
      const msg   = count === 1
        ? 'This document may update an existing task. Review the extracted results.'
        : `This document may update ${count} existing tasks. Review the extracted results.`;
      if (UniOrg.toast) UniOrg.toast(`⚠ ${msg}`, 'info', 6000);
      // Switch to the review view so the user sees the low-confidence tasks
      setTimeout(() => _switchView('review'), 300);
    });

    // Task saved / updated / deleted → refresh current view
    ['api:task-saved', 'api:task-updated', 'api:task-deleted'].forEach(ev => {
      UniOrg.events.on(ev, () => {
        _refresh();
        _updateBadges();
      });
    });

    // Sync status → sidebar indicator
    UniOrg.events.on('sync:status', (data) => {
      _updateSyncStatus(data.status || 'offline');
    });

    // Realtime: own task changed from another device/tab → silent refresh
    UniOrg.events.on('realtime:own-task-changed', ({ action, task, taskId }) => {
      // Already merged into local store by router.js — just refresh the view
      _refresh();
      _updateBadges();
    });

    // Realtime: colleague shared a task → toast + refresh
    UniOrg.events.on('realtime:task-shared', (data) => {
      const task  = data.task || {};
      const who   = data.sharedBy || 'A colleague';
      // Try to get a display name from the task title
      const title = task.title ? `: "${task.title.slice(0, 40)}${task.title.length > 40 ? '…' : ''}"` : '';
      if (UniOrg.toast) {
        UniOrg.toast(`◈ New shared task${title}`, 'info', 5000);
      }
      _refresh();
    });

  }

  // ══════════════════════════════════════════════════════════════════════════
  //  INIT
  // ══════════════════════════════════════════════════════════════════════════

  function init() {
    // Guard: must be on the dashboard page
    if (!_el('page-dashboard')) {
      console.warn('[Dashboard] #page-dashboard not found — dashboard.js not activating');
      return;
    }

    // Populate profile info
    _populateProfileDropdown();

    // Version
    _text('sidebar-version', `UniOrg v${(UNIORG_CONFIG && UNIORG_CONFIG.version) || '1.0.0'}`);

    // Sync status
    if (UniOrg.sync) {
      _updateSyncStatus(UniOrg.sync.status || 'offline');
    }

    // Wire events
    _initEventListeners();
    _bindUniOrgEvents();

    // Check URL params / hash for initial view
    let startView = 'duties';
    try {
      const params = new URLSearchParams(window.location.search);
      if (params.get('view'))   startView = params.get('view');
      if (params.get('upload')) startView = 'upload';
      if (window.location.hash) {
        const h = window.location.hash.replace('#', '');
        if (ALL_VIEWS.includes(h)) startView = h;
      }
    } catch (_) {}

    _switchView(startView);
    _updateBadges();
    _renderShareHint();
    _consumeShare();
    _bindInboxSettings();
    _startInboxWatch();

    console.info(
      '%c◈ UniOrg — dashboard.js ready',
      'color:#c9a84c;font-weight:bold'
    );
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  PUBLIC API
  // ══════════════════════════════════════════════════════════════════════════

  const dashboardUI = {
    init,
    switchView: _switchView,
    focusSearch() {
      const si = _el('dashboard-search-input');
      if (si) si.focus();
    },
    openTaskDetail: _openTaskDetail,
    refresh: _refresh,
  };

  UniOrg.dashboardUI = dashboardUI;

  UniOrg.events.emit('dashboardUI:ready', {});

  console.info(
    '%c◈ UniOrg — dashboard.js loaded',
    'color:#c9a84c;font-weight:bold'
  );

})();
