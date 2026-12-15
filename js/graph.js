/**
 * UniOrg — graph.js
 * =================
 * Force-directed task graph route. Owns the route lifecycle (init/destroy),
 * builds nodes/links from the real task store (UniOrg.api.tasks.getAll —
 * async), runs the headless layout via UniOrg.graphRenderer.layout, and
 * handles all interaction (hover, click, drag, right-click, filters,
 * detail panel, watchlist, annotations).
 *
 * It may call UniOrg.graphRenderer.*, UniOrg.momentum.get(),
 * UniOrg.watchlist.* directly (utility APIs). All cross-module task changes
 * go through the event bus (api:task-* events).
 *
 * Field reality: deadline, course_code, status done/cancelled=complete.
 * Event reality: api:task-saved | api:task-updated | api:task-deleted.
 *
 * Public API: UniOrg.graph = { init, destroy }
 */

(function () {
  'use strict';

  if (typeof UniOrg === 'undefined') {
    console.error('[UniOrg] profile.js must be loaded before graph.js');
    return;
  }

  // ── Module state ───────────────────────────────────────────────────────────
  let _container = null;
  let _canvas    = null;
  let _ctx       = null;
  let _svg       = null;
  let _panel     = null;
  let _dpr       = 1;

  let _nodes  = [];
  let _links  = [];
  let _tasks  = [];
  let _annotations = {};   // taskId → annotation row
  let _momentumMap = new Map();

  let _hoverId   = null;
  let _dragNode  = null;
  let _downPos   = null;
  let _moved     = false;
  let _menuEl    = null;
  let _selectedTaskId = null;
  let _annoDebounce = null;

  let _filters = { dueSoon: false, watched: false };

  let _scrubberDate = null;  // null = today (show everything)

  let _mounted = false;

  // ── DOM helpers ────────────────────────────────────────────────────────────
  function _esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function _sb() {
    if (window.supabase && UNIORG_CONFIG && UNIORG_CONFIG.supabaseUrl) {
      return window.supabase.createClient(UNIORG_CONFIG.supabaseUrl, UNIORG_CONFIG.supabaseKey);
    }
    return null;
  }

  function _isComplete(t) { return t && (t.status === 'done' || t.status === 'cancelled'); }

  function _daysUntil(d) { return UniOrg.graphRenderer.daysUntil(d); }

  function _radius(t) { return UniOrg.graphRenderer.radius(t); }

  function nodeById(id) {
    for (let i = 0; i < _nodes.length; i++) if (_nodes[i].id === id) return _nodes[i];
    return null;
  }

  // ── Build graph data from tasks ─────────────────────────────────────────────

  function _filteredTasks() {
    let list = _tasks.filter(function (t) { return !_isComplete(t) && !t.archived; });
    if (_filters.dueSoon) {
      list = list.filter(function (t) { return _daysUntil(t.deadline) <= 5; });
    }
    if (_filters.watched) {
      list = list.filter(function (t) { return UniOrg.watchlist.isWatched(t.id); });
    }
    return list;
  }

  function _buildGraph(W, H) {
    const tasks = _filteredTasks();

    // Unique courses (use course_code; fall back to 'General')
    const courseSet = {};
    tasks.forEach(function (t) {
      const c = (t.course_code && t.course_code.trim()) || 'General';
      courseSet[c] = true;
    });
    const courses = Object.keys(courseSet);

    const nodes = [];
    const links = [];

    // Course anchors — pinned in a circle
    const cx = W / 2, cy = H / 2;
    const radius = 0.26 * Math.min(W, H);
    courses.forEach(function (code, i) {
      const ang = (i / Math.max(1, courses.length)) * Math.PI * 2 - Math.PI / 2;
      const x = cx + radius * Math.cos(ang);
      const y = cy + radius * Math.sin(ang);
      nodes.push({ id: 'course_' + code, type: 'course', code: code, x: x, y: y, fx: x, fy: y });
    });

    // Task nodes
    tasks.forEach(function (t) {
      const c = (t.course_code && t.course_code.trim()) || 'General';
      const n = {
        id:   'task_' + t.id,
        type: 'task',
        task: t,
        x:    cx + (Math.random() - 0.5) * 120,
        y:    cy + (Math.random() - 0.5) * 120,
        _momentum:  UniOrg.momentum.get(t),
        _daysToDue: _daysUntil(t.deadline),
      };
      nodes.push(n);
      links.push({ source: n.id, target: 'course_' + c, kind: 'course' });
    });

    // Deadline edges: same course, deadlines within 2 days
    for (let i = 0; i < tasks.length; i++) {
      for (let j = i + 1; j < tasks.length; j++) {
        const a = tasks[i], b = tasks[j];
        const ca = (a.course_code || 'General'), cb = (b.course_code || 'General');
        if (ca !== cb) continue;
        if (!a.deadline || !b.deadline) continue;
        const da = new Date(a.deadline).getTime(), db = new Date(b.deadline).getTime();
        if (isNaN(da) || isNaN(db)) continue;
        if (Math.abs(da - db) <= 2 * 86_400_000) {
          links.push({ source: 'task_' + a.id, target: 'task_' + b.id, kind: 'deadline' });
        }
      }
    }

    _nodes = nodes;
    _links = links;
  }

  // ── Layout + draw ───────────────────────────────────────────────────────────

  function _relayout() {
    if (!_canvas) return;
    const W = _canvas.width / _dpr, H = _canvas.height / _dpr;
    _buildGraph(W, H);
    UniOrg.graphRenderer.layout(_nodes, _links, W, H);
    _redraw();
  }

  function _redraw() {
    if (!_ctx) return;
    UniOrg.graphRenderer.draw(_ctx, _nodes, _links, _tasks, _hoverId, _dpr, _scrubberDate);
    UniOrg.graphRenderer.drawPulses(_svg, _nodes, function (id) {
      return UniOrg.watchlist.isWatched(id);
    });
  }

  // ── Canvas sizing (device pixel ratio aware) ────────────────────────────────

  function _resizeCanvas() {
    if (!_canvas || !_container) return;
    const rect = _container.getBoundingClientRect();
    _dpr = window.devicePixelRatio || 1;
    _canvas.width  = Math.max(1, Math.floor(rect.width  * _dpr));
    _canvas.height = Math.max(1, Math.floor(rect.height * _dpr));
    _canvas.style.width  = rect.width  + 'px';
    _canvas.style.height = rect.height + 'px';
    if (_svg) {
      _svg.setAttribute('width',  rect.width);
      _svg.setAttribute('height', rect.height);
      _svg.setAttribute('viewBox', '0 0 ' + rect.width + ' ' + rect.height);
    }
  }

  // ── Hit testing ──────────────────────────────────────────────────────────

  function _pointerPos(e) {
    const rect = _canvas.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  function _hitTest(mx, my) {
    for (let i = _nodes.length - 1; i >= 0; i--) {
      const n = _nodes[i];
      if (n.type !== 'task' || n._hidden) continue;
      const r = _radius(n.task) + 5;
      if (Math.hypot(n.x - mx, n.y - my) < r) return n;
    }
    return null;
  }

  // ── Tooltip ────────────────────────────────────────────────────────────────

  let _tooltip = null;
  function _showTooltip(node, clientX, clientY) {
    if (!_tooltip) {
      _tooltip = document.createElement('div');
      _tooltip.className = 'graph-tooltip';
      _container.appendChild(_tooltip);
    }
    const t = node.task;
    const anno = _annotations[t.id];
    let html = '<div class="graph-tt-title">' + _esc(t.title) + '</div>' +
               '<div class="graph-tt-meta">' + _esc(t.priority || 'medium') +
               ' · ' + _esc(t.deadline || 'no deadline') + '</div>';
    if (anno && anno.content) {
      html += '<div class="graph-tt-anno">' + _esc(anno.content) + '</div>';
    }
    _tooltip.innerHTML = html;
    const rect = _container.getBoundingClientRect();
    _tooltip.style.left = (clientX - rect.left + 14) + 'px';
    _tooltip.style.top  = (clientY - rect.top + 14) + 'px';
    _tooltip.style.opacity = '1';
  }
  function _hideTooltip() {
    if (_tooltip) _tooltip.style.opacity = '0';
  }

  // ── Detail panel ─────────────────────────────────────────────────────────

  function _openPanel(task) {
    _selectedTaskId = task.id;
    const anno = _annotations[task.id];
    const watched = UniOrg.watchlist.isWatched(task.id);
    const momentum = UniOrg.momentum.get(task);

    _panel.innerHTML =
      '<div class="graph-panel-inner">' +
        '<div class="graph-panel-eyebrow">' + _esc((task.course_code || 'General')) + '</div>' +
        '<div class="graph-panel-title">' + _esc(task.title) + '</div>' +
        '<div class="graph-panel-row"><span>Priority</span><b>' + _esc(task.priority || 'medium') + '</b></div>' +
        '<div class="graph-panel-row"><span>Due</span><b>' + _esc(task.deadline || '—') + '</b></div>' +
        '<div class="graph-panel-row"><span>Momentum</span><b>' + _esc(momentum) + '</b></div>' +
        '<button class="graph-panel-watch" id="graph-watch-btn">' +
          (watched ? 'Unwatch' : 'Watch') + '</button>' +
        '<div class="graph-panel-eyebrow" style="margin-top:18px">Annotation</div>' +
        '<textarea class="graph-panel-anno" id="graph-anno" placeholder="Add a note…">' +
          _esc(anno ? anno.content : '') + '</textarea>' +
      '</div>';

    _panel.classList.add('open');

    const watchBtn = document.getElementById('graph-watch-btn');
    if (watchBtn) watchBtn.addEventListener('click', _onWatchToggle);

    const annoEl = document.getElementById('graph-anno');
    if (annoEl) annoEl.addEventListener('blur', _onAnnoBlur);
    if (annoEl) annoEl.addEventListener('input', function () {
      clearTimeout(_annoDebounce);
      _annoDebounce = setTimeout(_saveAnno, 500);
    });
  }

  function _closePanel() {
    _selectedTaskId = null;
    if (_panel) _panel.classList.remove('open');
  }

  function _onWatchToggle() {
    if (!_selectedTaskId) return;
    const id = _selectedTaskId;
    if (UniOrg.watchlist.isWatched(id)) {
      UniOrg.watchlist.unwatch(id);
    } else {
      UniOrg.watchlist.watch(id);
    }
    UniOrg.events.emit('task:watch-toggled', { taskId: id });
    // re-render panel button
    const task = _tasks.find(function (t) { return t.id === id; });
    if (task) _openPanel(task);
  }

  function _onAnnoBlur() { _saveAnno(); }

  function _saveAnno() {
    if (!_selectedTaskId) return;
    const el = document.getElementById('graph-anno');
    if (!el) return;
    const content = el.value;
    const profile = UniOrg.profile.get();
    const supabase = _sb();
    if (!supabase || !profile.id) return;

    const row = {
      task_id: _selectedTaskId,
      user_id: profile.id,
      content: content,
      updated_at: new Date().toISOString(),
    };
    _annotations[_selectedTaskId] = Object.assign({}, _annotations[_selectedTaskId], row);

    supabase.from('task_annotations')
      .upsert(row, { onConflict: 'task_id,user_id' })
      .then(function () {})
      .catch(function (err) { console.warn('[UniOrg.graph] annotation save failed:', err); });
  }

  // ── Context menu ─────────────────────────────────────────────────────────

  function _showMenu(node, clientX, clientY) {
    _hideMenu();
    const t = node.task;
    const watched = UniOrg.watchlist.isWatched(t.id);
    _menuEl = document.createElement('div');
    _menuEl.className = 'graph-menu';
    _menuEl.innerHTML =
      '<button data-act="watch">' + (watched ? 'Unwatch task' : 'Watch task') + '</button>' +
      '<button data-act="annotate">Add annotation</button>' +
      '<button data-act="detail">Open detail</button>';
    document.body.appendChild(_menuEl);
    _menuEl.style.left = clientX + 'px';
    _menuEl.style.top  = clientY + 'px';
    requestAnimationFrame(function () { _menuEl.classList.add('show'); });

    _menuEl.querySelectorAll('button').forEach(function (b) {
      b.addEventListener('click', function () {
        const act = b.getAttribute('data-act');
        if (act === 'watch') {
          if (watched) UniOrg.watchlist.unwatch(t.id); else UniOrg.watchlist.watch(t.id);
          UniOrg.events.emit('task:watch-toggled', { taskId: t.id });
        } else if (act === 'annotate') {
          _openPanel(t);
          setTimeout(function () { const a = document.getElementById('graph-anno'); if (a) a.focus(); }, 320);
        } else if (act === 'detail') {
          _openPanel(t);
        }
        _hideMenu();
      });
    });
  }

  function _hideMenu() {
    if (_menuEl && _menuEl.parentNode) _menuEl.parentNode.removeChild(_menuEl);
    _menuEl = null;
  }

  // ── Toast ──────────────────────────────────────────────────────────────────

  function _toast(msg) {
    const el = document.createElement('div');
    el.className = 'graph-toast';
    el.textContent = msg;
    _container.appendChild(el);
    requestAnimationFrame(function () { el.classList.add('show'); });
    setTimeout(function () {
      el.classList.remove('show');
      setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, 300);
    }, 2200);
  }

  // ── Pointer handlers (named refs for clean removal) ─────────────────────────

  function _onMouseMove(e) {
    if (_dragNode) {
      const p = _pointerPos(e);
      _dragNode.fx = p.x; _dragNode.fy = p.y;
      _dragNode.x = p.x;  _dragNode.y = p.y;
      _moved = true;
      _redraw();
      return;
    }
    const p = _pointerPos(e);
    const hit = _hitTest(p.x, p.y);
    const newHover = hit ? hit.id : null;
    if (newHover !== _hoverId) {
      _hoverId = newHover;
      _redraw();
    }
    if (hit) _showTooltip(hit, e.clientX, e.clientY);
    else _hideTooltip();
  }

  function _onMouseDown(e) {
    if (e.button !== 0) return;
    const p = _pointerPos(e);
    _downPos = p;
    _moved = false;
    const hit = _hitTest(p.x, p.y);
    if (hit) _dragNode = hit;
  }

  function _onMouseUp(e) {
    const p = _pointerPos(e);
    const wasDrag = _moved && _downPos && Math.hypot(p.x - _downPos.x, p.y - _downPos.y) > 4;
    if (_dragNode && !wasDrag) {
      // treat as click → open detail
      _openPanel(_dragNode.task);
    }
    _dragNode = null;
    _downPos = null;
    _moved = false;
  }

  function _onContext(e) {
    e.preventDefault();
    const p = _pointerPos(e);
    const hit = _hitTest(p.x, p.y);
    if (hit) _showMenu(hit, e.clientX, e.clientY);
  }

  function _onDocClick() { _hideMenu(); }

  function _onResize() {
    _resizeCanvas();
    _relayout();
  }

  // ── Filter chips ───────────────────────────────────────────────────────────

  function _onFilterClick(e) {
    const chip = e.target.closest('[data-filter]');
    if (!chip) return;
    const key = chip.getAttribute('data-filter');
    if (key === 'dueSoon') _filters.dueSoon = !_filters.dueSoon;
    if (key === 'watched') _filters.watched = !_filters.watched;
    chip.classList.toggle('active');
    _relayout();
  }

  function _onBack() {
    if (UniOrg.router && UniOrg.router.go) UniOrg.router.go('dashboard');
  }

  // Semester arc scrubber: dragging forward hides tasks due before that date
  function _onScrubber(e) {
    const days = parseInt(e.target.value, 10) || 0;
    const label = _container.querySelector('#graph-scrubber-label');
    if (days === 0) {
      _scrubberDate = null;
      if (label) label.textContent = 'Today';
    } else {
      const d = new Date();
      d.setHours(0, 0, 0, 0);
      d.setDate(d.getDate() + days);
      _scrubberDate = d;
      if (label) {
        label.textContent = '+' + days + 'd · ' +
          d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
      }
    }
    _redraw();
  }

  function _onScrubberReset() {
    const range = _container.querySelector('#graph-scrubber-range');
    if (range) range.value = '0';
    _scrubberDate = null;
    const label = _container.querySelector('#graph-scrubber-label');
    if (label) label.textContent = 'Today';
    _redraw();
  }

  // ── Event-bus handlers (named for removal) ──────────────────────────────────

  function _onTaskSaved(payload) {
    const t = payload && payload.task;
    if (!t) return;
    _tasks.push(t);
    _relayout();
  }

  function _onTaskUpdated(payload) {
    const t = payload && payload.task;
    if (!t) return;
    const idx = _tasks.findIndex(function (x) { return x.id === t.id; });
    if (idx >= 0) _tasks[idx] = t; else _tasks.push(t);
    // update node in place if present
    const n = nodeById('task_' + t.id);
    if (n) {
      n.task = t;
      n._momentum  = UniOrg.momentum.get(t);
      n._daysToDue = _daysUntil(t.deadline);
      _redraw();
    } else {
      _relayout();
    }
  }

  function _onTaskDeleted(payload) {
    const id = payload && payload.id;
    if (!id) return;
    _tasks = _tasks.filter(function (x) { return x.id !== id; });
    _relayout();
  }

  function _onWatchChanged(payload) {
    // pulses + panel button
    UniOrg.graphRenderer.drawPulses(_svg, _nodes, function (wid) {
      return UniOrg.watchlist.isWatched(wid);
    });
    if (payload && payload.removed) {
      const old = _tasks.find(function (t) { return t.id === payload.removed; });
      if (old) _toast("Replaced '" + old.title + "' in watchlist");
    }
  }

  // ── Annotation load ─────────────────────────────────────────────────────────

  async function _loadAnnotations() {
    const profile = UniOrg.profile.get();
    const supabase = _sb();
    if (!supabase || !profile.id) return;
    try {
      const { data } = await supabase
        .from('task_annotations')
        .select('*')
        .eq('user_id', profile.id);
      _annotations = {};
      (data || []).forEach(function (row) { _annotations[row.task_id] = row; });
    } catch (err) {
      console.warn('[UniOrg.graph] could not load annotations:', err);
    }
  }

  // ── Lifecycle ────────────────────────────────────────────────────────────

  async function init(container) {
    _container = container || document.getElementById('page-graph');
    if (!_container) {
      console.error('[UniOrg.graph] no container');
      return;
    }
    if (_mounted) return;
    _mounted = true;

    _canvas = _container.querySelector('#graph-cv');
    _svg    = _container.querySelector('#graph-pulses');
    _panel  = _container.querySelector('#graph-detail');
    if (!_canvas || !_svg || !_panel) {
      console.error('[UniOrg.graph] missing canvas/svg/panel in container');
      return;
    }
    _ctx = _canvas.getContext('2d');

    // Load tasks (real async API)
    try {
      _tasks = await UniOrg.api.tasks.getAll({ includeArchived: false });
    } catch (_) { _tasks = []; }

    UniOrg.watchlist.reconcile(_tasks);
    _momentumMap = UniOrg.momentum.recalculate(_tasks);
    await _loadAnnotations();

    _resizeCanvas();
    _relayout();

    // Pointer listeners
    _canvas.addEventListener('mousemove', _onMouseMove);
    _canvas.addEventListener('mousedown', _onMouseDown);
    window.addEventListener('mouseup', _onMouseUp);
    _canvas.addEventListener('contextmenu', _onContext);
    document.addEventListener('click', _onDocClick);
    window.addEventListener('resize', _onResize);

    // Filter chips + panel close
    const bar = _container.querySelector('#graph-controls');
    if (bar) bar.addEventListener('click', _onFilterClick);
    const closeBtn = _container.querySelector('#graph-panel-close');
    if (closeBtn) closeBtn.addEventListener('click', _closePanel);
    const backBtn = _container.querySelector('#graph-back-btn');
    if (backBtn) backBtn.addEventListener('click', _onBack);
    const scrubber = _container.querySelector('#graph-scrubber-range');
    if (scrubber) scrubber.addEventListener('input', _onScrubber);
    const scrubReset = _container.querySelector('#graph-scrubber-reset');
    if (scrubReset) scrubReset.addEventListener('click', _onScrubberReset);

    // Event bus
    UniOrg.events.on('api:task-saved',   _onTaskSaved);
    UniOrg.events.on('api:task-updated', _onTaskUpdated);
    UniOrg.events.on('api:task-deleted', _onTaskDeleted);
    UniOrg.events.on('watchlist:changed', _onWatchChanged);

    UniOrg.events.emit('graph:ready', {});
  }

  function destroy() {
    if (!_mounted) return;
    _mounted = false;

    if (_canvas) {
      _canvas.removeEventListener('mousemove', _onMouseMove);
      _canvas.removeEventListener('mousedown', _onMouseDown);
      _canvas.removeEventListener('contextmenu', _onContext);
    }
    window.removeEventListener('mouseup', _onMouseUp);
    document.removeEventListener('click', _onDocClick);
    window.removeEventListener('resize', _onResize);

    const bar = _container && _container.querySelector('#graph-controls');
    if (bar) bar.removeEventListener('click', _onFilterClick);
    const closeBtn = _container && _container.querySelector('#graph-panel-close');
    if (closeBtn) closeBtn.removeEventListener('click', _closePanel);
    const backBtn = _container && _container.querySelector('#graph-back-btn');
    if (backBtn) backBtn.removeEventListener('click', _onBack);
    const scrubber = _container && _container.querySelector('#graph-scrubber-range');
    if (scrubber) scrubber.removeEventListener('input', _onScrubber);
    const scrubReset = _container && _container.querySelector('#graph-scrubber-reset');
    if (scrubReset) scrubReset.removeEventListener('click', _onScrubberReset);

    UniOrg.events.off('api:task-saved',   _onTaskSaved);
    UniOrg.events.off('api:task-updated', _onTaskUpdated);
    UniOrg.events.off('api:task-deleted', _onTaskDeleted);
    UniOrg.events.off('watchlist:changed', _onWatchChanged);

    _hideMenu();
    _hideTooltip();
    if (_tooltip && _tooltip.parentNode) _tooltip.parentNode.removeChild(_tooltip);
    _tooltip = null;
    if (_svg) _svg.innerHTML = '';

    _nodes = []; _links = []; _hoverId = null; _dragNode = null;
    _selectedTaskId = null;
    _scrubberDate = null;
    _filters = { dueSoon: false, watched: false };
  }

  // ── Public API ─────────────────────────────────────────────────────────────

  UniOrg.graph = {
    init:    init,
    destroy: destroy,
  };

  UniOrg.events.emit('graphModule:ready', {});

})();
