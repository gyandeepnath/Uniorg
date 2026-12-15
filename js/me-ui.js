/**
 * UniOrg — me-ui.js
 * ==================
 * Quick-add bar (sticky bottom of dashboard) + slide-over panel.
 *
 * Architecture:
 *   - A single-line text bar fixed to the bottom of every dashboard view.
 *   - Press Enter → AI parses and shows a preview inline above the bar.
 *   - Press Enter again (or click ✓) → saves immediately.
 *   - Press N or click the topbar "Add" button → opens the full slide-over panel.
 *   - Slide-over panel is a lightweight version of manual-entry.html,
 *     rendered inside the dashboard DOM without a page navigation.
 *   - Keyboard shortcut N works from anywhere on the dashboard.
 *
 * Depends on:
 *   UniOrg.api          — tasks.create
 *   UniOrg.profile      — getApiKey, get, getField
 *   UniOrg.changelog    — logTaskCreate (optional)
 *   UniOrg.events       — for emitting and receiving events
 *   UniOrg.toast        — toast notifications
 *   UNIORG_CONFIG       — aiLoop.debounceMs, extraction.model
 *
 * Events emitted:
 *   meUI:task-saved    { task }
 *   meUI:opened        {}
 *   meUI:closed        {}
 *
 * Exposes: UniOrg.meUI = {
 *   init()
 *   openQuickAdd()
 *   closeQuickAdd()
 *   openPanel()
 *   closePanel()
 * }
 */

(function () {
  'use strict';

  // ── Guards ─────────────────────────────────────────────────────────────────
  if (typeof UniOrg === 'undefined') {
    console.error('[UniOrg] profile.js must be loaded before me-ui.js');
    return;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  CONSTANTS
  // ══════════════════════════════════════════════════════════════════════════

  const DEBOUNCE_MS = (UNIORG_CONFIG && UNIORG_CONFIG.aiLoop && UNIORG_CONFIG.aiLoop.debounceMs) || 800;
  const AI_MODEL    = (UNIORG_CONFIG && UNIORG_CONFIG.extraction && UNIORG_CONFIG.extraction.model) || 'claude-sonnet-5-5';
  const MAX_TOKENS  = 500;

  // ══════════════════════════════════════════════════════════════════════════
  //  STATE
  // ══════════════════════════════════════════════════════════════════════════

  let _parseDebounce    = null;
  let _isParsingNow     = false;
  let _isSaving         = false;
  let _lastParsed       = null;   // AI-parsed object, pending confirmation
  let _previewConfirmed = false;  // true after first Enter → waiting second Enter
  let _panelOpen        = false;
  let _quickAddOpen     = false;

  // ══════════════════════════════════════════════════════════════════════════
  //  DOM HELPERS
  // ══════════════════════════════════════════════════════════════════════════

  const _el  = id  => document.getElementById(id);

  function _esc(str) {
    if (!str) return '';
    return String(str)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  AI CALL
  // ══════════════════════════════════════════════════════════════════════════

  function _buildParsePrompt() {
    const p      = UniOrg.profile.get();
    const name   = p.fullName || 'the faculty member';
    const today  = new Date().toISOString().slice(0, 10);
    const title  = p.title ? `${p.title} ` : '';
    const dept   = p.department || 'their department';
    const prog   = p.programme  || 'their programme';
    const subj   = Array.isArray(p.subjects)      ? p.subjects.join(', ')      : '';
    const sems   = Array.isArray(p.semestersTaught) ? p.semestersTaught.join(', ') : '';

    const RESP_LABELS = {
      teaching:'Teaching', examinationDuty:'Exam duty', invigilation:'Invigilation',
      coordination:'Coordination', internalMarks:'Internal marks',
      questionPaperSetting:'Question paper setting', practicalSupervision:'Practical supervision',
      vivaConducting:'Viva conducting', timetableCoordination:'Timetable coordination',
      committeeMembership:'Committee membership',
    };
    const activeResp = UniOrg.profile.activeResponsibilities
      ? UniOrg.profile.activeResponsibilities().map(k => RESP_LABELS[k] || k).join(', ')
      : '';

    return `You are a quick task parser for ${title}${name}, faculty in ${prog}, ${dept}.
Today: ${today}.${subj ? `
Subjects: ${subj}` : ''}${sems ? `
Semesters: ${sems}` : ''}${activeResp ? `
Responsibilities: ${activeResp}` : ''}

Parse the plain-language task below into JSON. Return ONLY valid JSON, no explanation.
{
  "title":        string (under 80 chars, required),
  "type":         "exam"|"admin"|"teaching"|"coordination"|"invigilation"|"class"|"assignment"|"other",
  "priority":     "high"|"medium"|"low",
  "deadline":     "YYYY-MM-DD" or null,
  "deadline_time":"HH:MM" or null,
  "venue":        string or null,
  "subject":      string or null,
  "semester":     string or null,
  "notes":        string or null,
  "involvement":  "directly_conducts"|"coordinates"|"invigilates"|"awareness"|null
}
Date rules: "Friday"=next Friday, "tomorrow"=next day, "end of month"=last day. No date cue→null.`;
  }

  async function _callAI(userText) {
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
          system:     _buildParsePrompt(),
          messages:   [{ role: 'user', content: userText }],
        }),
      });
      if (!resp.ok) return null;
      const data = await resp.json();
      return (data.content || []).filter(function (b) { return b && b.type === 'text'; }).map(function (b) { return b.text; }).join('') || null;
    }

    // Team mode via Edge Function
    try {
      const sb = window.supabase
        ? UniOrg.getSupabase()
        : null;
      if (!sb) return null;
      const { data: s } = await sb.auth.getSession();
      const token = s?.session?.access_token;
      if (!token) return null;

      const resp = await fetch(`${UNIORG_CONFIG.supabaseUrl}/functions/v1/extract-tasks`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`,
        },
        body: JSON.stringify({
          mode: 'parse',
          systemPrompt: _buildParsePrompt(),
          userMessage:  userText,
        }),
      });
      if (!resp.ok) return null;
      const data = await resp.json();
      return data.text || null;
    } catch {
      return null;
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  QUICK-ADD BAR
  //  The slim bar at the bottom of the dashboard.
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Inject the quick-add bar HTML at the bottom of the dashboard page.
   * Called once by init(); idempotent.
   */
  function _injectQuickAddBar() {
    if (_el('me-quickadd-bar')) return; // already injected

    const bar = document.createElement('div');
    bar.id        = 'me-quickadd-bar';
    bar.className = 'me-quickadd-bar';
    bar.setAttribute('aria-label', 'Quick add task');
    bar.innerHTML = `
      <!-- Preview bubble — shown above bar after AI parses -->
      <div class="me-quickadd-preview" id="me-quickadd-preview" style="display:none" role="status" aria-live="polite"></div>

      <!-- The input row -->
      <div class="me-quickadd-row">
        <div class="me-quickadd-icon" aria-hidden="true">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
            <line x1="12" y1="5" x2="12" y2="19"/>
            <line x1="5"  y1="12" x2="19" y2="12"/>
          </svg>
        </div>
        <input
          class="me-quickadd-input"
          type="text"
          id="me-quickadd-input"
          placeholder="Add a task… (Enter to parse, N to expand)"
          aria-label="Quick add task — type in plain language"
          autocomplete="off"
          spellcheck="false"
          maxlength="300"
        />
        <button class="me-quickadd-expand-btn" id="me-quickadd-expand-btn" type="button" title="Full entry panel (N)" aria-label="Open full task entry panel">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <polyline points="15 3 21 3 21 9"/>
            <polyline points="9 21 3 21 3 15"/>
            <line x1="21" y1="3" x2="14" y2="10"/>
            <line x1="3"  y1="21" x2="10" y2="14"/>
          </svg>
        </button>
      </div>
    `;

    // Inject just before </body> or as last child of dashboard-page
    const dashPage = _el('page-dashboard') || document.body;
    dashPage.appendChild(bar);

    _bindQuickAddEvents();
  }

  function _bindQuickAddEvents() {
    const input      = _el('me-quickadd-input');
    const expandBtn  = _el('me-quickadd-expand-btn');

    if (!input) return;

    // ── Input ─────────────────────────────────────────────────────────────
    input.addEventListener('input', () => {
      _lastParsed       = null;
      _previewConfirmed = false;
      _hideQuickPreview();

      clearTimeout(_parseDebounce);
      const val = input.value.trim();
      if (val.length >= 4) {
        _parseDebounce = setTimeout(() => _runQuickParse(input.value.trim()), DEBOUNCE_MS);
      }
    });

    input.addEventListener('keydown', async (e) => {
      if (e.key === 'Escape') {
        _clearQuickAdd();
        input.blur();
        return;
      }

      if (e.key === 'Enter') {
        e.preventDefault();
        clearTimeout(_parseDebounce);

        const val = input.value.trim();
        if (!val) return;

        if (_previewConfirmed && _lastParsed) {
          // Second Enter → save
          await _saveQuickTask(_lastParsed, val);
        } else if (_lastParsed) {
          // Preview showing → confirm it (one more Enter to save)
          _showQuickConfirmPrompt();
          _previewConfirmed = true;
        } else if (_isParsingNow) {
          // Still parsing — wait
        } else {
          // No preview yet — run parse immediately
          await _runQuickParse(val);
          // After parse, user sees the preview; next Enter will save
        }
      }
    });

    // ── Expand button ─────────────────────────────────────────────────────
    if (expandBtn) {
      expandBtn.addEventListener('click', () => {
        const val = input.value.trim();
        _openPanel(val);
      });
    }
  }

  async function _runQuickParse(text) {
    if (_isParsingNow) return;
    _isParsingNow = true;
    _showQuickLoading();

    try {
      const rawResp = await _callAI(text);
      if (!rawResp) {
        // No AI available — create task directly with title = text
        _lastParsed = { title: text, type: 'other', priority: 'medium' };
        _showQuickRawPreview(_lastParsed);
        return;
      }
      const clean  = rawResp.replace(/```json|```/g, '').trim();
      const parsed = JSON.parse(clean);
      _lastParsed  = parsed;
      _showQuickRawPreview(parsed);
    } catch {
      // Parse failed — use raw text as title
      _lastParsed = { title: text, type: 'other', priority: 'medium' };
      _showQuickRawPreview(_lastParsed);
    } finally {
      _isParsingNow = false;
    }
  }

  function _showQuickLoading() {
    const preview = _el('me-quickadd-preview');
    if (!preview) return;
    preview.style.display = '';
    preview.innerHTML = `
      <div class="me-qp-loading">
        <div class="me-qp-spinner"></div>
        <span>Parsing…</span>
      </div>
    `;
  }

  function _showQuickRawPreview(parsed) {
    const preview = _el('me-quickadd-preview');
    if (!preview) return;
    preview.style.display = '';

    const typeMap = { exam:'Exam', admin:'Admin', teaching:'Teaching', class:'Class', coordination:'Coordination', invigilation:'Invigilation', assignment:'Assignment', other:'Other' };
    const prioMap = { high:'● High', medium:'◐ Med', low:'○ Low' };

    const dlStr = parsed.deadline
      ? (parsed.deadline_time ? `${parsed.deadline} ${parsed.deadline_time}` : parsed.deadline)
      : '';

    preview.innerHTML = `
      <div class="me-qp-row">
        <span class="me-qp-title">${_esc(parsed.title || 'Task')}</span>
        <span class="me-qp-badge type-${_esc(parsed.type || 'other')}">${_esc(typeMap[parsed.type] || 'Other')}</span>
        <span class="me-qp-badge prio-${_esc(parsed.priority || 'medium')}">${_esc(prioMap[parsed.priority] || '◐ Med')}</span>
        ${dlStr ? `<span class="me-qp-badge dl">${_esc(dlStr)}</span>` : ''}
        <span class="me-qp-hint">Press Enter to add ↵</span>
        <button class="me-qp-save-btn" id="me-qp-save-btn" type="button" aria-label="Add task now">✓</button>
        <button class="me-qp-discard-btn" id="me-qp-discard-btn" type="button" aria-label="Discard">✕</button>
      </div>
    `;

    const saveBtn    = _el('me-qp-save-btn');
    const discardBtn = _el('me-qp-discard-btn');
    const rawText    = _el('me-quickadd-input') ? _el('me-quickadd-input').value.trim() : '';

    if (saveBtn)    saveBtn.addEventListener('click',    () => _saveQuickTask(parsed, rawText));
    if (discardBtn) discardBtn.addEventListener('click', _clearQuickAdd);
  }

  function _showQuickConfirmPrompt() {
    const preview = _el('me-quickadd-preview');
    if (!preview || !_lastParsed) return;
    const existing = preview.querySelector('.me-qp-hint');
    if (existing) existing.textContent = 'Enter again to confirm ↵';
  }

  function _hideQuickPreview() {
    const preview = _el('me-quickadd-preview');
    if (preview) { preview.style.display = 'none'; preview.innerHTML = ''; }
    _previewConfirmed = false;
  }

  function _clearQuickAdd() {
    _lastParsed       = null;
    _previewConfirmed = false;
    clearTimeout(_parseDebounce);
    _hideQuickPreview();
    const input = _el('me-quickadd-input');
    if (input) input.value = '';
  }

  async function _saveQuickTask(parsed, rawText) {
    if (_isSaving) return;
    _isSaving = true;

    const input = _el('me-quickadd-input');
    if (input) input.disabled = true;

    try {
      const data = {
        title:          parsed.title         || rawText || 'Untitled task',
        type:           parsed.type          || 'other',
        priority:       parsed.priority      || 'medium',
        deadline:       parsed.deadline      || null,
        deadline_time:  parsed.deadline_time || null,
        venue:          parsed.venue         || '',
        subject:        parsed.subject       || '',
        notes:          parsed.notes         || '',
        involvement:    parsed.involvement   || null,
        source:         'manual',
        status:         'pending',
        ai_raw:         rawText || null,
      };

      const saved = await UniOrg.api.tasks.create(data);

      if (UniOrg.changelog) {
        await UniOrg.changelog.logTaskCreate(saved);
      }

      if (UniOrg.toast) {
        UniOrg.toast(`◈ "${saved.title}" added`, 'success', 2500);
      }

      UniOrg.events.emit('meUI:task-saved', { task: saved });
      _clearQuickAdd();

    } catch (err) {
      if (UniOrg.toast) UniOrg.toast('Could not save task. Please try again.', 'error');
      console.error('[meUI] save error:', err);
    } finally {
      _isSaving = false;
      if (input) input.disabled = false;
      const input2 = _el('me-quickadd-input');
      if (input2) input2.focus();
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  SLIDE-OVER PANEL
  //  Full manual entry panel overlaid on the dashboard.
  // ══════════════════════════════════════════════════════════════════════════

  function _injectPanel() {
    if (_el('me-slideover-backdrop')) return; // already injected

    const backdrop = document.createElement('div');
    backdrop.id        = 'me-slideover-backdrop';
    backdrop.className = 'me-slideover-backdrop';
    backdrop.setAttribute('role', 'dialog');
    backdrop.setAttribute('aria-modal', 'true');
    backdrop.setAttribute('aria-label', 'Add task');

    backdrop.innerHTML = `
      <div class="me-slideover-panel" id="me-slideover-panel">

        <!-- Header -->
        <div class="me-slideover-header">
          <div class="me-slideover-title">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <line x1="12" y1="5" x2="12" y2="19"/>
              <line x1="5"  y1="12" x2="19" y2="12"/>
            </svg>
            Add Task
          </div>
          <button class="me-slideover-close-btn" id="me-slideover-close-btn" type="button" aria-label="Close panel">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <line x1="18" y1="6" x2="6" y2="18"/>
              <line x1="6"  y1="6" x2="18" y2="18"/>
            </svg>
          </button>
        </div>

        <!-- Natural language input -->
        <div class="me-slideover-section">
          <label class="me-slideover-label" for="me-panel-raw-input">
            Describe the task in plain language
            <span class="me-slideover-label-hint">AI will parse it — or fill the form below</span>
          </label>
          <textarea
            class="me-slideover-textarea"
            id="me-panel-raw-input"
            rows="3"
            placeholder="e.g. Prepare question paper for BOPT 4th Sem by Friday 5pm, Room 204"
            aria-label="Task description in plain language"
            autocomplete="off"
            spellcheck="false"
            maxlength="500"
          ></textarea>
          <!-- AI parse result appears here -->
          <div class="me-panel-parse-result" id="me-panel-parse-result" style="display:none" role="status" aria-live="polite"></div>
        </div>

        <div class="me-slideover-divider">— or fill in manually —</div>

        <!-- Manual form -->
        <div class="me-slideover-form" id="me-slideover-form">

          <!-- Title -->
          <div class="me-slideover-field">
            <label class="me-slideover-label" for="me-panel-title">Title <span class="me-field-required">*</span></label>
            <input class="me-slideover-input" type="text" id="me-panel-title" placeholder="Task title" autocomplete="off" maxlength="200" />
          </div>

          <!-- Type + Priority row -->
          <div class="me-slideover-row">
            <div class="me-slideover-field">
              <label class="me-slideover-label" for="me-panel-type">Type</label>
              <select class="me-slideover-select" id="me-panel-type">
                <option value="other">Other</option>
                <option value="exam">Exam</option>
                <option value="admin">Admin</option>
                <option value="teaching">Teaching</option>
                <option value="coordination">Coordination</option>
                <option value="invigilation">Invigilation</option>
              </select>
            </div>
            <div class="me-slideover-field">
              <label class="me-slideover-label" for="me-panel-priority">Priority</label>
              <select class="me-slideover-select" id="me-panel-priority">
                <option value="medium">◐ Medium</option>
                <option value="high">● High</option>
                <option value="low">○ Low</option>
              </select>
            </div>
          </div>

          <!-- Deadline row -->
          <div class="me-slideover-row">
            <div class="me-slideover-field">
              <label class="me-slideover-label" for="me-panel-deadline">Deadline date</label>
              <input class="me-slideover-input" type="date" id="me-panel-deadline" />
            </div>
            <div class="me-slideover-field">
              <label class="me-slideover-label" for="me-panel-deadline-time">Time</label>
              <input class="me-slideover-input" type="time" id="me-panel-deadline-time" />
            </div>
          </div>

          <!-- Venue + Subject row -->
          <div class="me-slideover-row">
            <div class="me-slideover-field">
              <label class="me-slideover-label" for="me-panel-venue">Venue</label>
              <input class="me-slideover-input" type="text" id="me-panel-venue" placeholder="Room, hall…" autocomplete="off" maxlength="120" />
            </div>
            <div class="me-slideover-field">
              <label class="me-slideover-label" for="me-panel-subject">Subject</label>
              <input class="me-slideover-input" type="text" id="me-panel-subject" placeholder="Subject / course" autocomplete="off" maxlength="120" />
            </div>
          </div>

          <!-- Involvement -->
          <div class="me-slideover-field">
            <label class="me-slideover-label" for="me-panel-involvement">My involvement</label>
            <select class="me-slideover-select" id="me-panel-involvement">
              <option value="">— Select —</option>
              <option value="directly_conducts">Directly conducts</option>
              <option value="coordinates">Coordinates</option>
              <option value="invigilates">Invigilates / supervises</option>
              <option value="awareness">Awareness only</option>
            </select>
          </div>

          <!-- Notes -->
          <div class="me-slideover-field">
            <label class="me-slideover-label" for="me-panel-notes">Notes</label>
            <textarea class="me-slideover-textarea small" id="me-panel-notes" rows="2" placeholder="Any extra context…" maxlength="500"></textarea>
          </div>

        </div>
        <!-- end me-slideover-form -->

        <!-- Footer actions -->
        <div class="me-slideover-footer">
          <button class="btn-ghost" id="me-panel-cancel-btn" type="button">Cancel</button>
          <button class="btn-primary" id="me-panel-save-btn" type="button">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <polyline points="20 6 9 17 4 12"/>
            </svg>
            Add Task
          </button>
        </div>

      </div>
      <!-- end me-slideover-panel -->
    `;

    const dashPage = _el('page-dashboard') || document.body;
    dashPage.appendChild(backdrop);

    _bindPanelEvents();
  }

  function _bindPanelEvents() {
    const backdrop   = _el('me-slideover-backdrop');
    const closeBtn   = _el('me-slideover-close-btn');
    const cancelBtn  = _el('me-panel-cancel-btn');
    const saveBtn    = _el('me-panel-save-btn');
    const rawInput   = _el('me-panel-raw-input');

    if (closeBtn)  closeBtn.addEventListener('click', _closePanel);
    if (cancelBtn) cancelBtn.addEventListener('click', _closePanel);

    // Click backdrop to close
    if (backdrop) {
      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) _closePanel();
      });
    }

    // Save button
    if (saveBtn) {
      saveBtn.addEventListener('click', () => _savePanelTask());
    }

    // AI parse on raw textarea
    let panelParseDebounce = null;
    if (rawInput) {
      rawInput.addEventListener('input', () => {
        clearTimeout(panelParseDebounce);
        const val = rawInput.value.trim();
        if (val.length >= 4) {
          panelParseDebounce = setTimeout(() => _runPanelParse(val), DEBOUNCE_MS);
        } else {
          _hidePanelParseResult();
        }
      });
    }

    // Keyboard: Escape to close
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && _panelOpen) _closePanel();
    });
  }

  // ── Panel AI Parse ─────────────────────────────────────────────────────────

  async function _runPanelParse(text) {
    const result = _el('me-panel-parse-result');
    if (!result) return;
    result.style.display = '';
    result.innerHTML = `<div class="me-qp-loading"><div class="me-qp-spinner"></div><span>Parsing…</span></div>`;

    try {
      const rawResp = await _callAI(text);
      if (!rawResp) { _hidePanelParseResult(); return; }
      const clean  = rawResp.replace(/```json|```/g, '').trim();
      const parsed = JSON.parse(clean);
      _applyParsedToPanel(parsed);
      result.innerHTML = `
        <div class="me-panel-parse-applied">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>
          Fields filled from AI. Edit below if needed.
        </div>`;
    } catch {
      _hidePanelParseResult();
    }
  }

  function _hidePanelParseResult() {
    const result = _el('me-panel-parse-result');
    if (result) { result.style.display = 'none'; result.innerHTML = ''; }
  }

  function _applyParsedToPanel(parsed) {
    const _s = (id, v) => { const e = _el(id); if (e) e.value = v || ''; };
    _s('me-panel-title',         parsed.title         || '');
    _s('me-panel-type',          parsed.type          || 'other');
    _s('me-panel-priority',      parsed.priority      || 'medium');
    _s('me-panel-deadline',      parsed.deadline      || '');
    _s('me-panel-deadline-time', parsed.deadline_time || '');
    _s('me-panel-venue',         parsed.venue         || '');
    _s('me-panel-subject',       parsed.subject       || '');
    _s('me-panel-notes',         parsed.notes         || '');
    _s('me-panel-involvement',   parsed.involvement   || '');
  }

  function _clearPanel() {
    ['me-panel-raw-input','me-panel-title','me-panel-venue',
     'me-panel-subject','me-panel-notes'].forEach(id => {
      const e = _el(id); if (e) e.value = '';
    });
    ['me-panel-type','me-panel-priority','me-panel-involvement'].forEach(id => {
      const e = _el(id); if (e) e.selectedIndex = 0;
    });
    _hidePanelParseResult();
  }

  // ── Panel Save ─────────────────────────────────────────────────────────────

  async function _savePanelTask() {
    if (_isSaving) return;

    const titleEl = _el('me-panel-title');
    const title   = titleEl ? titleEl.value.trim() : '';

    if (!title) {
      if (titleEl) {
        titleEl.classList.add('error');
        titleEl.focus();
        titleEl.addEventListener('input', () => titleEl.classList.remove('error'), { once: true });
        if (UniOrg.toast) UniOrg.toast('Please enter a task title.', 'info', 2500);
      }
      return;
    }

    _isSaving = true;
    const saveBtn = _el('me-panel-save-btn');
    if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = 'Saving…'; }

    const _v = id => { const e = _el(id); return e ? e.value : ''; };

    try {
      const data = {
        title:          title,
        type:           _v('me-panel-type')          || 'other',
        priority:       _v('me-panel-priority')      || 'medium',
        deadline:       _v('me-panel-deadline')      || null,
        deadline_time:  _v('me-panel-deadline-time') || null,
        venue:          _v('me-panel-venue')         || '',
        subject:        _v('me-panel-subject')       || '',
        notes:          _v('me-panel-notes')         || '',
        involvement:    _v('me-panel-involvement')   || null,
        source:         'manual',
        status:         'pending',
        ai_raw:         _v('me-panel-raw-input')     || null,
      };

      if (!data.deadline)     data.deadline     = null;
      if (!data.deadline_time) data.deadline_time = null;
      if (!data.involvement)  data.involvement  = null;

      const saved = await UniOrg.api.tasks.create(data);

      if (UniOrg.changelog) {
        await UniOrg.changelog.logTaskCreate(saved);
      }

      if (UniOrg.toast) {
        UniOrg.toast(`◈ "${saved.title}" added`, 'success', 2500);
      }

      UniOrg.events.emit('meUI:task-saved', { task: saved });
      _closePanel();

    } catch (err) {
      if (UniOrg.toast) UniOrg.toast('Could not save task. Please try again.', 'error');
      console.error('[meUI panel] save error:', err);
    } finally {
      _isSaving = false;
      if (saveBtn) {
        saveBtn.disabled    = false;
        saveBtn.innerHTML   = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg> Add Task`;
      }
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  OPEN / CLOSE PANEL
  // ══════════════════════════════════════════════════════════════════════════

  function _openPanel(prefillText) {
    const backdrop = _el('me-slideover-backdrop');
    if (!backdrop) return;

    _clearPanel();
    backdrop.classList.add('open');
    _panelOpen = true;

    // Pre-fill from quick-add bar text
    if (prefillText) {
      const rawInput = _el('me-panel-raw-input');
      if (rawInput) {
        rawInput.value = prefillText;
        if (prefillText.length >= 4) {
          setTimeout(() => _runPanelParse(prefillText), 100);
        }
      }
    }

    // Focus raw input
    setTimeout(() => {
      const rawInput = _el('me-panel-raw-input');
      if (rawInput) rawInput.focus();
    }, 80);

    UniOrg.events.emit('meUI:opened', {});
  }

  function _closePanel() {
    const backdrop = _el('me-slideover-backdrop');
    if (backdrop) backdrop.classList.remove('open');
    _panelOpen = false;
    UniOrg.events.emit('meUI:closed', {});
  }

  // ── Quick-add bar open/close focus helpers ─────────────────────────────────

  function _openQuickAdd() {
    const input = _el('me-quickadd-input');
    if (input) {
      input.focus();
      _quickAddOpen = true;
    }
  }

  function _closeQuickAdd() {
    _clearQuickAdd();
    _quickAddOpen = false;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  INIT
  // ══════════════════════════════════════════════════════════════════════════

  function _init() {
    // Only activate on the dashboard page
    if (!_el('page-dashboard')) return;

    // Idempotency guard — dashboard container carries the flag after first init.
    // router.js now also passes !alreadyInit, but this is a belt-and-braces guard
    // in case _init() is ever called from outside the router (BUG-NEW-8 fix).
    const container = _el('page-dashboard');
    if (container && container.dataset.meUIBound === 'true') return;

    _injectQuickAddBar();
    _injectPanel();

    // ── Wire topbar "Add" button to open panel ────────────────────────────
    const topbarBtn = _el('topbar-quickadd-btn');
    if (topbarBtn) {
      topbarBtn.addEventListener('click', () => _openPanel(''));
    }

    // ── Handle task-saved events → refresh dashboard ──────────────────────
    UniOrg.events.on('meUI:task-saved', () => {
      if (UniOrg.dashboardUI && UniOrg.dashboardUI.refresh) {
        UniOrg.dashboardUI.refresh();
      }
    });

    // ── Keyboard shortcut N handled by index.html bootstrap ──────────────
    // (already wired: N → UniOrg.meUI.openQuickAdd)

    // Mark as bound so repeated calls are no-ops
    if (container) container.dataset.meUIBound = 'true';

    console.info(
      '%c◈ UniOrg — me-ui.js init complete',
      'color:#c9a84c;font-weight:bold'
    );
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  PUBLIC API
  // ══════════════════════════════════════════════════════════════════════════

  const meUI = {
    init:          _init,
    openQuickAdd:  _openQuickAdd,
    closeQuickAdd: _closeQuickAdd,
    openPanel:     _openPanel,
    closePanel:    _closePanel,
  };

  UniOrg.meUI = meUI;

  UniOrg.events.emit('meUI:ready', {});

  console.info(
    '%c◈ UniOrg — me-ui.js loaded',
    'color:#c9a84c;font-weight:bold'
  );

})();
