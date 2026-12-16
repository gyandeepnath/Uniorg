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
  const MAX_TOKENS  = 500;

  // ══════════════════════════════════════════════════════════════════════════
  //  STATE
  // ══════════════════════════════════════════════════════════════════════════

  let _parseDebounce    = null;
  let _isParsingNow     = false;
  let _isSaving         = false;
  let _editingTask      = null;   // task being edited in the panel, or null when adding

  const _SAVE_ICON = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>';
  function _setPanelMode(editing) {
    const heading = _el('me-panel-heading');
    if (heading) heading.textContent = editing ? 'Edit task' : 'Add Task';
    const saveBtn = _el('me-panel-save-btn');
    if (saveBtn) saveBtn.innerHTML = `${_SAVE_ICON} ${editing ? 'Save changes' : 'Add Task'}`;
    const backdrop = _el('me-slideover-backdrop');
    if (backdrop) backdrop.setAttribute('aria-label', editing ? 'Edit task' : 'Add task');
  }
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
    const today  = UniOrg.dates.today();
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

  /**
   * Read a date and time from plain words without the AI, so quick add keeps
   * "by Friday" or "on 18 Dec at 10am" even when AI is unavailable.
   * @returns {{title, deadline, deadline_time, type, priority}}
   */
  function _localParse(text) {
    const D = UniOrg.dates;
    const today = D.today();
    const MONTHS = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];
    const DAYS   = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday'];
    let t = ' ' + String(text || '') + ' ';
    let deadline = null, time = null;
    const take = (re) => { const m = re.exec(t); if (m) t = t.slice(0, m.index) + ' ' + t.slice(m.index + m[0].length); return m; };
    const PREP = '(?:\\b(?:by|on|before|due|for|this|coming)\\s+)*';
    const valid = (y, mo, d) => { const x = new Date(y, mo, d); return x.getMonth() === mo && x.getDate() === d ? D.iso(x) : null; };
    const nearYear = (mo, d) => {   // no year given: this year, or next if it's more than 2 months past
      const y = new Date().getFullYear();
      const iso = valid(y, mo, d);
      if (iso && iso < D.addDays(today, -60)) return valid(y + 1, mo, d);
      return iso;
    };

    // time: "at 10am", "10:30 am", "14:00"
    let m = take(/\b(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)(?=\W)/i) ||
            take(/\b(?:at\s+)?([01]?\d|2[0-3]):([0-5]\d)\b/);
    if (m) {
      let h = +m[1]; const mi = m[2] ? +m[2] : 0; const ap = (m[3] || '').toLowerCase();
      if (ap.startsWith('p') && h < 12) h += 12;
      if (ap.startsWith('a') && h === 12) h = 0;
      if (h < 24 && mi < 60) time = (h < 10 ? '0' : '') + h + ':' + (mi < 10 ? '0' : '') + mi;
    }

    if ((m = take(new RegExp(PREP + '\\b(\\d{4})-(\\d{2})-(\\d{2})\\b', 'i')))) {
      deadline = valid(+m[1], +m[2] - 1, +m[3]);
    } else if ((m = take(new RegExp(PREP + '\\b(\\d{1,2})[/.-](\\d{1,2})(?:[/.-](\\d{2,4}))?\\b', 'i')))) {
      const y = m[3] ? (m[3].length === 2 ? 2000 + +m[3] : +m[3]) : null;
      deadline = y ? valid(y, +m[2] - 1, +m[1]) : nearYear(+m[2] - 1, +m[1]);   // day/month, as written in India
    } else if ((m = take(new RegExp(PREP + '\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(' + MONTHS.join('|') + ')[a-z]*\\.?(?:,?\\s+(\\d{4}))?\\b', 'i')))) {
      const mo = MONTHS.indexOf(m[2].toLowerCase().slice(0, 3));
      deadline = m[3] ? valid(+m[3], mo, +m[1]) : nearYear(mo, +m[1]);
    } else if ((m = take(new RegExp(PREP + '\\b(' + MONTHS.join('|') + ')[a-z]*\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?\\b', 'i')))) {
      const mo = MONTHS.indexOf(m[1].toLowerCase().slice(0, 3));
      deadline = m[3] ? valid(+m[3], mo, +m[2]) : nearYear(mo, +m[2]);
    } else if ((m = take(new RegExp(PREP + '\\b(day after tomorrow|tomorrow|tmrw|today|tonight)\\b', 'i')))) {
      const w = m[1].toLowerCase();
      deadline = w === 'day after tomorrow' ? D.addDays(today, 2) : (w === 'tomorrow' || w === 'tmrw') ? D.addDays(today, 1) : today;
    } else if ((m = take(new RegExp(PREP + '\\b(next\\s+)?(' + DAYS.map(d => d.slice(0, 3)).join('|') + ')[a-z]*\\b', 'i')))) {
      const target = DAYS.findIndex(d => d.startsWith(m[2].toLowerCase()));
      const now = D.parse(today).getDay();
      let diff = (target - now + 7) % 7;
      if (diff === 0) diff = 7;              // "Friday" said on a Friday means next week
      deadline = D.addDays(today, diff);
    } else if ((m = take(new RegExp(PREP + '\\bend of (?:the )?month\\b', 'i')))) {
      const d = D.parse(today); deadline = D.iso(new Date(d.getFullYear(), d.getMonth() + 1, 0));
    }

    const title = t.replace(/\s+(?:by|on|before|due|at|for)\s*$/i, '').replace(/\s{2,}/g, ' ').replace(/\s+([,.;:])/g, '$1').trim().replace(/[,;:-]+$/, '').trim();
    const lower = String(text || '').toLowerCase();
    const type = /invigilat/.test(lower) ? 'invigilation' : /\bexam|viva|practical exam|question paper/.test(lower) ? 'exam'
      : /\bclass|lecture|teach/.test(lower) ? 'class' : /meeting|committee|coordinat/.test(lower) ? 'coordination'
      : /submit|report|form|marks|attendance/.test(lower) ? 'admin' : 'other';
    const priority = /urgent|asap|important|!{1,}/.test(lower) ? 'high' : 'medium';
    return { title: title || String(text || '').trim(), deadline, deadline_time: time, type, priority };
  }

  async function _callAI(userText) {
    // Returns null when the AI can't answer; quick add then reads dates itself.
    try {
      return (await UniOrg.ai.ask(_buildParsePrompt(), userText, MAX_TOKENS)) || null;
    } catch (_) {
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
        // No AI available: read the date and time from the words ourselves.
        _lastParsed = _localParse(text);
        _showQuickRawPreview(_lastParsed);
        return;
      }
      const clean  = rawResp.replace(/```json|```/g, '').trim();
      const parsed = JSON.parse(clean.slice(clean.indexOf('{'), clean.lastIndexOf('}') + 1));
      if (!parsed || !parsed.title) throw new Error('no title');
      _lastParsed  = parsed;
      _showQuickRawPreview(parsed);
    } catch {
      _lastParsed = _localParse(text);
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
            <span id="me-panel-heading">Add Task</span>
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
      if (!rawResp) {
        // No AI: fill what we can read from the words.
        _applyParsedToPanel(_localParse(text));
        result.innerHTML = `<div class="me-panel-parse-applied">Date and time filled from your words. Check the fields below.</div>`;
        return;
      }
      const clean  = rawResp.replace(/```json|```/g, '').trim();
      const parsed = JSON.parse(clean.slice(clean.indexOf('{'), clean.lastIndexOf('}') + 1));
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

      if (_editingTask) {
        const orig = _editingTask;
        const fields = ['title','type','priority','deadline','deadline_time','venue','subject','notes','involvement'];
        const norm = (f, v) => {
          if (v === undefined || v === null) return f === 'deadline' || f === 'deadline_time' || f === 'involvement' ? null : '';
          if (f === 'deadline') return String(v).slice(0, 10) || null;
          if (f === 'deadline_time') return String(v).slice(0, 5) || null;
          return v;
        };
        const changes = {};
        fields.forEach(f => {
          const before = norm(f, f === 'involvement' ? (orig.involvement || null) : orig[f]);
          const after  = norm(f, data[f]);
          if (before !== after) changes[f] = after;
        });
        if (Object.keys(changes).length === 0) {
          if (UniOrg.toast) UniOrg.toast('No changes to save.', 'info', 2000);
          _closePanel();
          return;
        }
        const updated = await UniOrg.api.tasks.update(orig.id, changes);
        if (!updated) throw new Error('Task not found');
        if (UniOrg.changelog && UniOrg.changelog.logTaskUpdate) {
          for (const f of Object.keys(changes)) {
            try { await UniOrg.changelog.logTaskUpdate(updated, f, norm(f, orig[f])); } catch (_) {}
          }
        }
        if (UniOrg.toast) UniOrg.toast('Changes saved', 'success', 2200);
        UniOrg.events.emit('meUI:task-saved', { task: updated, edited: true });
        _closePanel();
        return;
      }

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
      if (UniOrg.toast) UniOrg.toast(_editingTask ? 'Could not save your changes. Please try again.' : 'Could not save task. Please try again.', 'error');
      console.error('[meUI panel] save error:', err);
    } finally {
      _isSaving = false;
      if (saveBtn) {
        saveBtn.disabled    = false;
        saveBtn.innerHTML   = `${_SAVE_ICON} ${_editingTask ? 'Save changes' : 'Add Task'}`;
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
    _editingTask = null;
    _setPanelMode(false);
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

  /**
   * Open the panel on an existing task, with its fields filled in.
   * Saving updates that task instead of making a new one.
   * @param {Object|string} taskOrId
   */
  function _editTask(taskOrId) {
    const task = typeof taskOrId === 'string' ? UniOrg.api.tasks.getOne(taskOrId) : taskOrId;
    const backdrop = _el('me-slideover-backdrop');
    if (!task || !backdrop) return false;
    _clearPanel();
    _editingTask = Object.assign({}, task);
    let involvement = task.involvement || null;
    if (!involvement && task.ai_raw) {
      try { const m = typeof task.ai_raw === 'string' ? JSON.parse(task.ai_raw) : task.ai_raw; involvement = (m && m.involvement) || null; } catch (_) {}
    }
    _editingTask.involvement = involvement;
    _applyParsedToPanel({
      title:         task.title || '',
      type:          task.type || 'other',
      priority:      task.priority || 'medium',
      deadline:      task.deadline ? String(task.deadline).slice(0, 10) : '',
      deadline_time: task.deadline_time ? String(task.deadline_time).slice(0, 5) : '',
      venue:         task.venue || '',
      subject:       task.subject || '',
      notes:         task.notes || '',
      involvement:   involvement || '',
    });
    _setPanelMode(true);
    backdrop.classList.add('open');
    _panelOpen = true;
    setTimeout(() => { const t = _el('me-panel-title'); if (t) t.focus(); }, 80);
    UniOrg.events.emit('meUI:opened', { editing: task.id });
    return true;
  }

  function _closePanel() {
    const backdrop = _el('me-slideover-backdrop');
    if (backdrop) backdrop.classList.remove('open');
    _panelOpen = false;
    _editingTask = null;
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
    editTask:      _editTask,
    closePanel:    _closePanel,
  };

  meUI.parseWords = _localParse;   // also used by tests
  UniOrg.meUI = meUI;

  UniOrg.events.emit('meUI:ready', {});

  console.info(
    '%c◈ UniOrg — me-ui.js loaded',
    'color:#c9a84c;font-weight:bold'
  );

})();
