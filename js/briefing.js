/**
 * UniOrg — briefing.js
 * ====================
 * Daily briefing: once per calendar day, a full-screen card intercepts the
 * dashboard. Shows three things — most urgent task, most neglected task, and
 * one AI-generated observation. Dismissed state persists in Supabase
 * (daily_briefings table) so it doesn't reappear across devices that day.
 *
 * Observer module — modifies no existing file. Triggers off the
 * 'dashboardUI:ready' event (the real event that fires after the dashboard
 * mounts and tasks are available; there is no 'tasks:loaded' event in this app).
 *
 * AI observation is cached: the daily_briefings row is checked first; only if
 * ai_observation is null/missing is the Anthropic API called (same call
 * pattern as manual-entry.js).
 *
 * Field reality: deadline (date), updated_at, status 'done'/'cancelled'=complete.
 */

(function () {
  'use strict';

  if (typeof UniOrg === 'undefined') {
    console.error('[UniOrg] profile.js must be loaded before briefing.js');
    return;
  }

  const AI_MODEL   = (UNIORG_CONFIG && UNIORG_CONFIG.extraction && UNIORG_CONFIG.extraction.model) || 'claude-sonnet-5-5';
  const MAX_TOKENS = 256;
  const OVERLAY_ID = 'uniorg-briefing-overlay';

  let _shownThisSession = false;

  // ── Date / supabase helpers ────────────────────────────────────────────────

  function _todayStr() {
    const d = new Date();
    return d.getFullYear() + '-' +
      String(d.getMonth() + 1).padStart(2, '0') + '-' +
      String(d.getDate()).padStart(2, '0');
  }

  function _sb() {
    if (window.supabase && UNIORG_CONFIG && UNIORG_CONFIG.supabaseUrl) {
      return UniOrg.getSupabase();
    }
    return null;
  }

  function _esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function _isComplete(t) {
    return t && (t.status === 'done' || t.status === 'cancelled');
  }

  function _priorityWeight(p) {
    // Schema allows high|medium|low only — 'high' is the top tier.
    return ({ high: 3, medium: 2, low: 1 })[p] || 1;
  }

  function _daysUntil(dateStr) {
    if (!dateStr) return Infinity;
    const due = new Date(dateStr + (dateStr.length === 10 ? 'T23:59:59' : '')).getTime();
    if (isNaN(due)) return Infinity;
    return (due - Date.now()) / 86_400_000;
  }

  // ── Selection logic (pure JS, no AI) ───────────────────────────────────────

  function _topTask(tasks) {
    const open = tasks.filter(function (t) { return !_isComplete(t); });
    open.sort(function (a, b) {
      const pw = _priorityWeight(b.priority) - _priorityWeight(a.priority);
      if (pw !== 0) return pw;
      // earlier deadline first; nulls last
      const da = a.deadline ? new Date(a.deadline).getTime() : Infinity;
      const db = b.deadline ? new Date(b.deadline).getTime() : Infinity;
      return da - db;
    });
    return open[0] || null;
  }

  function _neglectedTask(tasks) {
    const candidates = tasks.filter(function (t) {
      if (_isComplete(t)) return false;
      const d = _daysUntil(t.deadline);
      return d >= 0 && d <= 21;
    });
    candidates.sort(function (a, b) {
      const ua = a.updated_at ? new Date(a.updated_at).getTime() : 0;
      const ub = b.updated_at ? new Date(b.updated_at).getTime() : 0;
      return ua - ub; // untouched longest first
    });
    return candidates[0] || null;
  }

  // ── AI observation ─────────────────────────────────────────────────────────

  function _buildObservationPrompt(changelogEntries) {
    const compact = JSON.stringify(changelogEntries.map(function (e) {
      return {
        action: e.action || e.type || 'change',
        task:   e.task_title || e.title || (e.payload && e.payload.title) || 'task',
        date:   (e.created_at || '').slice(0, 10),
      };
    }));

    return 'You are an assistant analysing a university faculty member\'s task history.\n' +
      'Here are their last 30 task actions as JSON: ' + compact + '\n' +
      'Identify one specific behavioural pattern — something they consistently\n' +
      'do or fail to do. Respond in exactly one sentence. The sentence must\n' +
      'name a specific task type (e.g. "grading", "research", "meetings"),\n' +
      'include a number (count or days), and be actionable in tone.\n' +
      'Do not use vague language. Do not use markdown. Plain text only.';
  }

  async function _callAI(systemPrompt) {
    const profile = UniOrg.profile.get();
    const mode    = profile.mode;

    if (mode === 'personal') {
      const apiKey = UniOrg.profile.getApiKey();
      if (!apiKey) return null;
      const resp = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type':      'application/json',
          'x-api-key':         apiKey,
          'anthropic-version': '2023-06-01',
          'anthropic-dangerous-direct-browser-access': 'true',
        },
        body: JSON.stringify({
          model:      AI_MODEL,
          max_tokens: MAX_TOKENS,
          thinking:   UNIORG_CONFIG.extraction.thinking,
          system:     systemPrompt,
          messages:   [{ role: 'user', content: 'Give me the one-sentence observation.' }],
        }),
      });
      if (!resp.ok) return null;
      const data = await resp.json();
      return ((data.content || []).filter(function (b) { return b && b.type === 'text'; }).map(function (b) { return b.text; }).join('')).trim();
    }

    // team modes → Edge Function
    const supabase = _sb();
    if (!supabase) return null;
    const { data: sessionData } = await supabase.auth.getSession();
    const token = sessionData && sessionData.session && sessionData.session.access_token;
    if (!token) return null;

    const resp = await fetch(UNIORG_CONFIG.supabaseUrl + '/functions/v1/extract-tasks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
      body: JSON.stringify({
        mode:          'parse',
        systemPrompt:  systemPrompt,
        userMessage:   'Give me the one-sentence observation.',
      }),
    });
    if (!resp.ok) return null;
    const data = await resp.json();
    return (data.text || '').trim();
  }

  async function _getObservation(supabase, userId, todayRow) {
    // Cached?
    if (todayRow && todayRow.ai_observation) return todayRow.ai_observation;

    // Build from last 30 changelog entries
    let entries = [];
    try {
      if (UniOrg.api && UniOrg.api.changelog && UniOrg.api.changelog.getAll) {
        entries = await UniOrg.api.changelog.getAll({ limit: 30 });
      } else if (UniOrg.changelog && UniOrg.changelog.getAll) {
        entries = await UniOrg.changelog.getAll({ limit: 30 });
      }
    } catch (_) { entries = []; }

    if (!entries || entries.length === 0) {
      return 'No recent activity yet — add or update a few tasks and patterns will surface here.';
    }

    let observation = null;
    try {
      observation = await _callAI(_buildObservationPrompt(entries.slice(0, 30)));
    } catch (err) {
      console.warn('[UniOrg.briefing] AI observation failed:', err);
    }
    return observation || null;
  }

  // ── Supabase row management ────────────────────────────────────────────────

  async function _fetchTodayRow(supabase, userId) {
    try {
      const { data, error } = await supabase
        .from('daily_briefings')
        .select('*')
        .eq('user_id', userId)
        .eq('date', _todayStr())
        .maybeSingle();
      if (error) return null;
      return data;
    } catch (_) { return null; }
  }

  async function _upsertRow(supabase, row) {
    try {
      await supabase.from('daily_briefings').upsert(row, { onConflict: 'user_id,date' });
    } catch (err) {
      console.warn('[UniOrg.briefing] Could not persist briefing row:', err);
    }
  }

  // ── Rendering ──────────────────────────────────────────────────────────────

  function _fmtDate(dateStr) {
    if (!dateStr) return 'No deadline';
    const d = new Date(dateStr + (dateStr.length === 10 ? 'T00:00:00' : ''));
    if (isNaN(d)) return dateStr;
    return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  }

  function _render(top, neglected, observation, onDismiss) {
    // Remove any stale overlay
    const stale = document.getElementById(OVERLAY_ID);
    if (stale && stale.parentNode) stale.parentNode.removeChild(stale);

    const overlay = document.createElement('div');
    overlay.id = OVERLAY_ID;

    const obsText = observation
      ? _esc(observation)
      : 'Your task patterns will appear here as you use UniOrg.';

    overlay.innerHTML =
      '<div class="ubrief-card" role="dialog" aria-modal="true" aria-label="Daily briefing">' +
        '<div class="ubrief-eyebrow">Daily Briefing · ' + _esc(_fmtDate(_todayStr())) + '</div>' +
        '<div class="ubrief-item">' +
          '<div class="ubrief-label">Most urgent</div>' +
          (top
            ? '<div class="ubrief-task">' + _esc(top.title) + '</div>' +
              '<div class="ubrief-meta">' + _esc((top.priority || 'medium')) + ' · ' + _esc(_fmtDate(top.deadline)) + '</div>'
            : '<div class="ubrief-empty">Nothing urgent. Enjoy the calm.</div>') +
        '</div>' +
        '<div class="ubrief-item">' +
          '<div class="ubrief-label">Most neglected</div>' +
          (neglected
            ? '<div class="ubrief-task">' + _esc(neglected.title) + '</div>' +
              '<div class="ubrief-meta">Due ' + _esc(_fmtDate(neglected.deadline)) + '</div>'
            : '<div class="ubrief-empty">Everything recently touched.</div>') +
        '</div>' +
        '<div class="ubrief-item">' +
          '<div class="ubrief-label">Observation</div>' +
          '<div class="ubrief-obs">' + obsText + '</div>' +
        '</div>' +
        '<button class="ubrief-cta" id="ubrief-dismiss">Start the day</button>' +
      '</div>';

    document.body.appendChild(overlay);

    const btn = document.getElementById('ubrief-dismiss');
    if (btn) {
      btn.addEventListener('click', function () {
        overlay.classList.add('ubrief-hide');
        setTimeout(function () {
          if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
          onDismiss();
        }, 400);
      });
    }

    // entry animation
    requestAnimationFrame(function () { overlay.classList.add('ubrief-show'); });
  }

  // ── Orchestration ──────────────────────────────────────────────────────────

  async function maybeShow() {
    if (_shownThisSession) return;
    _shownThisSession = true;

    const profile = UniOrg.profile.get();
    const userId  = profile && profile.id;
    if (!userId) return;

    const supabase = _sb();

    // Check today's row — if already dismissed, do nothing
    let row = supabase ? await _fetchTodayRow(supabase, userId) : null;
    if (row && row.dismissed_at) return;

    // Load tasks (async — real API)
    let tasks = [];
    try {
      tasks = await UniOrg.api.tasks.getAll({ includeArchived: false });
    } catch (_) { tasks = []; }

    if (!tasks || tasks.length === 0) return; // nothing to brief on

    const top       = _topTask(tasks);
    const neglected = _neglectedTask(tasks);

    // Observation (cached if row already has it)
    let observation = await _getObservation(supabase, userId, row);

    // Persist the row (create or update) with computed picks + observation
    if (supabase) {
      const newRow = {
        user_id:           userId,
        date:              _todayStr(),
        top_task_id:       top ? top.id : null,
        neglected_task_id: neglected ? neglected.id : null,
        ai_observation:    observation || null,
        dismissed_at:      null,
      };
      if (row && row.id) newRow.id = row.id;
      await _upsertRow(supabase, newRow);
    }

    _render(top, neglected, observation, function onDismiss() {
      if (supabase) {
        _upsertRow(supabase, {
          user_id:      userId,
          date:         _todayStr(),
          dismissed_at: new Date().toISOString(),
          // keep prior values
          top_task_id:       top ? top.id : null,
          neglected_task_id: neglected ? neglected.id : null,
          ai_observation:    observation || null,
        });
      }
      UniOrg.events.emit('briefing:dismissed', {});
    });
  }

  // ── Wiring ───────────────────────────────────────────────────────────────

  // Fires after the dashboard mounts. dashboardUI:ready is emitted at the end
  // of dashboard.js init(). We defer slightly so the first render settles.
  UniOrg.events.on('dashboardUI:ready', function () {
    setTimeout(maybeShow, 400);
  });

  UniOrg.briefing = {
    maybeShow: maybeShow,
  };

  UniOrg.events.emit('briefing:ready', {});

})();
