/**
 * UniOrg — manual-entry.js
 * =========================
 * Full manual task entry page controller.
 * Powers pages/manual-entry.html.
 *
 * Features:
 *   - Plain-language task input with AI parsing
 *   - Shows structured parse preview before saving
 *   - Inline field editing after AI parse
 *   - AI conflict/overload detection after every save
 *   - Full form fallback if AI parse fails
 *   - Changelog entry on every save
 *
 * AI Loop:
 *   - Debounced 800ms after last keystroke
 *   - Sends raw task text to Claude
 *   - Returns structured task preview
 *   - User confirms or edits before saving
 *   - Post-save: sends full task graph to Claude
 *     to detect conflicts/overloads
 *
 * Events emitted:
 *   manualEntry:saved      { task }
 *   manualEntry:ai-parsed  { parsed }
 *   manualEntry:cancelled  {}
 *
 * Exposes: UniOrg.manualEntry = {
 *   init()
 *   reset()
 *   prefill(text)
 * }
 */

(function () {
  'use strict';

  // ── Guards ─────────────────────────────────────────────────────────────────
  if (typeof UniOrg === 'undefined') {
    console.error('[UniOrg] profile.js must be loaded before manual-entry.js');
    return;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  CONSTANTS
  // ══════════════════════════════════════════════════════════════════════════

  const DEBOUNCE_MS   = (UNIORG_CONFIG && UNIORG_CONFIG.aiLoop && UNIORG_CONFIG.aiLoop.debounceMs) || 800;
  const AI_MODEL      = (UNIORG_CONFIG && UNIORG_CONFIG.extraction && UNIORG_CONFIG.extraction.model) || 'claude-sonnet-5-5';
  const MAX_TOKENS    = 600;   // parse response is small

  // ══════════════════════════════════════════════════════════════════════════
  //  STATE
  // ══════════════════════════════════════════════════════════════════════════

  let _parseDebounce  = null;   // setTimeout handle
  let _conflictDebounce = null;
  let _aiParsed       = null;   // last parsed result from AI
  let _lastRawInput   = '';
  let _isParsingNow   = false;
  let _isSaving       = false;

  // ══════════════════════════════════════════════════════════════════════════
  //  DOM HELPERS
  // ══════════════════════════════════════════════════════════════════════════

  const _el  = id  => document.getElementById(id);

  function _hide(id) { const e = _el(id); if (e) e.style.display = 'none'; }
  function _val(id)  { const e = _el(id); return e ? e.value : ''; }
  function _set(id, v) { const e = _el(id); if (e) e.value = v; }
  function _text(id, v) { const e = _el(id); if (e) e.textContent = v; }
  function _html(id, v) { const e = _el(id); if (e) e.innerHTML = v; }
  function _esc(str) {
    if (!str) return '';
    return String(str)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  GUARD: page must be loaded
  // ══════════════════════════════════════════════════════════════════════════

  function _isOnPage() {
    return !!_el('me-raw-input');
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  AI PARSE CALL
  //  Sends the raw text to Claude, returns structured task object.
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Build the system prompt for AI parse.
   */
  function _buildParsePrompt() {
    const p    = UniOrg.profile.get();
    const name = p.fullName || p.email || 'the faculty member';
    const today = UniOrg.dates.today();
    const tomorrow = UniOrg.dates.addDays(today, 1);

    const title      = p.title      ? `${p.title} ` : '';
    const dept       = p.department || 'their department';
    const prog       = p.programme  || 'their programme';
    const inst       = p._institutionName || 'their institution';
    const subjects   = Array.isArray(p.subjects)     ? p.subjects.join(', ')     : '';
    const codes      = Array.isArray(p.courseCodes)  ? p.courseCodes.join(', ')  : '';
    const semesters  = Array.isArray(p.semestersTaught) ? p.semestersTaught.join(', ') : '';

    // Active responsibilities
    const RESP_LABELS = {
      teaching:'Teaching', examinationDuty:'Examination duty',
      invigilation:'Invigilation', administrativeWork:'Administrative work',
      coordination:'Coordination', studentManagement:'Student management',
      mentorship:'Mentorship', crossDepartmental:'Cross-departmental work',
      syllabusManagement:'Syllabus management', batchManagement:'Batch management',
      classManagement:'Class management', internalMarks:'Internal marks',
      attendance:'Attendance management', vivaConducting:'Viva conducting',
      practicalSupervision:'Practical supervision', questionPaperSetting:'Question paper setting',
      resultCompilation:'Result compilation', externalExaminerHosting:'External examiner hosting',
      feeCollectionDuty:'Fee collection duty', timetableCoordination:'Timetable coordination',
      committeeMembership:'Committee membership',
    };
    const activeResp = UniOrg.profile.activeResponsibilities
      ? UniOrg.profile.activeResponsibilities().map(k => RESP_LABELS[k] || k)
      : [];
    const respContext = activeResp.length > 0
      ? activeResp.join(', ')
      : 'general faculty duties';

    // Aliases
    const aliases = UniOrg.profile.allAliases ? UniOrg.profile.allAliases() : [name];
    const aliasStr = aliases.length > 0 ? aliases.map(a => `"${a}"`).join(', ') : `"${name}"`;

    return `You are a task parser for ${title}${name}, a faculty member in ${prog} at ${inst}, ${dept}.
Today is ${today}.

Their profile:
  Subjects: ${subjects || 'not specified'}
  Course codes: ${codes || 'not specified'}
  Semesters taught: ${semesters || 'not specified'}
  Active responsibilities: ${respContext}
  Name aliases (they may refer to themselves as): ${aliasStr}

Parse the following plain-language task description into a structured JSON object.
Use the profile above to infer missing context (e.g. which subject, which semester).
Return ONLY a valid JSON object — no explanation, no preamble, no code blocks.

{
  "title":        string  — concise task title (under 80 chars),
  "type":         "exam"|"admin"|"teaching"|"coordination"|"invigilation"|"class"|"assignment"|"other",
  "priority":     "high"|"medium"|"low",
  "deadline":     "YYYY-MM-DD" or null,
  "deadline_time":"HH:MM" or null,
  "venue":        string or null,
  "subject":      string or null (infer from subjects list if mentioned),
  "semester":     string or null (infer from semesters taught if relevant),
  "notes":        string or null,
  "involvement":  "directly_conducts"|"coordinates"|"invigilates"|"awareness"|null
}

Deadline inference rules:
  - "Friday" = nearest upcoming Friday from ${today}
  - "tomorrow" = ${tomorrow}
  - "end of month" = last day of current month
  - "next week" = Monday of next week
  - If no date cue → null

Priority inference:
  - "urgent", "ASAP", "immediately" → high
  - Deadline within 2 days → high
  - Deadline within 7 days → medium
  - Otherwise → low`;
  }

  /**
   * Build the conflict detection prompt.
   */
  function _buildConflictPrompt(newTask, allTasks) {
    const tasksJson = JSON.stringify(allTasks.map(t => ({
      id:       t.id,
      title:    t.title,
      deadline: t.deadline,
      deadline_time: t.deadline_time,
      type:     t.type,
      status:   t.status,
    })), null, 1);

    return `You are checking for scheduling conflicts for a university faculty member.

Newly added task:
${JSON.stringify({ title: newTask.title, deadline: newTask.deadline, deadline_time: newTask.deadline_time, type: newTask.type }, null, 1)}

Existing tasks:
${tasksJson}

Identify:
1. CONFLICTS: Two tasks with same deadline AND deadline_time (exact time clash)
2. OVERLOADS: More than 4 tasks on the same day
3. DEPENDENCIES: Tasks that logically must happen before others

Return ONLY a JSON object:
{
  "conflicts":    [{ "task_ids": [id1, id2], "message": "plain explanation" }],
  "overloads":    [{ "date": "YYYY-MM-DD", "count": N, "message": "plain explanation" }],
  "dependencies": [{ "first": "task title", "then": "task title", "message": "plain explanation" }],
  "warnings":     string[] — any other concerns in plain language
}

If no issues, return: {"conflicts":[],"overloads":[],"dependencies":[],"warnings":[]}`;
  }

  /**
   * Call Anthropic API (personal mode = direct, team = via Edge Function).
   * @param {string} systemPrompt
   * @param {string} userMessage
   * @returns {Promise<string>} raw text response
   */
  async function _callAI(systemPrompt, userMessage) {
    const profile = UniOrg.profile.get();
    const mode    = profile.mode;

    // ── Personal mode: direct API call ──────────────────────────────────
    if (mode === 'personal') {
      const apiKey = UniOrg.profile.getApiKey();
      if (!apiKey) throw new Error('No API key found. Please set your Anthropic API key in settings.');

      const resp = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type':         'application/json',
          'x-api-key':            apiKey,
          'anthropic-version':    '2023-06-01',
          'anthropic-dangerous-direct-browser-access': 'true',
        },
        body: JSON.stringify({
          model:      AI_MODEL,
          max_tokens: MAX_TOKENS,
          thinking:   UNIORG_CONFIG.extraction.thinking,
          system:     systemPrompt,
          messages:   [{ role: 'user', content: userMessage }],
        }),
      });

      if (!resp.ok) {
        const err = await resp.json().catch(() => ({}));
        throw new Error(err.error?.message || `API error ${resp.status}`);
      }

      const data = await resp.json();
      return (data.content || []).filter(function (b) { return b && b.type === 'text'; }).map(function (b) { return b.text; }).join('');
    }

    // ── Team mode: via Supabase Edge Function ────────────────────────────
    const { supabaseUrl } = UNIORG_CONFIG;
    const supabase = window.supabase
      ? UniOrg.getSupabase()
      : null;

    if (!supabase) throw new Error('Supabase client not available.');

    const { data: sessionData } = await supabase.auth.getSession();
    const token = sessionData?.session?.access_token;
    if (!token) throw new Error('Not authenticated. Please sign in again.');

    const resp = await fetch(`${supabaseUrl}/functions/v1/extract-tasks`, {
      method: 'POST',
      headers: {
        'Content-Type':  'application/json',
        'Authorization': `Bearer ${token}`,
      },
      body: JSON.stringify({
        mode:         'parse',
        systemPrompt,
        userMessage,
      }),
    });

    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      throw new Error(err.error || `Server error ${resp.status}`);
    }

    const data = await resp.json();
    return data.text || '';
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  PARSE FLOW
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Trigger AI parse on the current raw input (debounced).
   */
  function _scheduleParse() {
    clearTimeout(_parseDebounce);
    const raw = _val('me-raw-input').trim();
    if (!raw || raw.length < 4) {
      _hideParsePreview();
      return;
    }
    _showParseLoading();
    _parseDebounce = setTimeout(() => _runParse(raw), DEBOUNCE_MS);
  }

  async function _runParse(raw) {
    if (_isParsingNow) return;
    _isParsingNow = true;
    _lastRawInput = raw;

    try {
      const systemPrompt = _buildParsePrompt();
      const rawResponse  = await _callAI(systemPrompt, raw);

      // Strip any accidental code fences
      const clean = rawResponse.replace(/```json|```/g, '').trim();
      let parsed;
      try {
        parsed = JSON.parse(clean);
      } catch {
        throw new Error('Could not parse AI response. Please fill in the form manually.');
      }

      _aiParsed = parsed;
      _showParsePreview(parsed);
      UniOrg.events.emit('manualEntry:ai-parsed', { parsed });

    } catch (err) {
      _aiParsed = null;
      _showParseError(err.message || 'AI parse failed. Fill in the form manually.');
    } finally {
      _isParsingNow = false;
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  PARSE PREVIEW UI
  // ══════════════════════════════════════════════════════════════════════════

  function _showParseLoading() {
    const preview = _el('me-parse-preview');
    if (!preview) return;
    preview.style.display = '';
    _html('me-parse-preview', `
      <div class="me-parse-loading">
        <div class="me-parse-spinner"></div>
        <span>Reading your task…</span>
      </div>
    `);
  }

  function _showParseError(msg) {
    const preview = _el('me-parse-preview');
    if (!preview) return;
    preview.style.display = '';
    preview.innerHTML = `
      <div class="me-parse-error">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="10"/>
          <line x1="12" y1="8" x2="12" y2="12"/>
          <line x1="12" y1="16" x2="12.01" y2="16"/>
        </svg>
        <span>${_esc(msg)}</span>
      </div>
      <div class="me-parse-fallback-hint">
        You can still fill in the form below manually.
      </div>
    `;
    _showManualForm(null);
  }

  function _hideParsePreview() {
    const preview = _el('me-parse-preview');
    if (preview) { preview.style.display = 'none'; preview.innerHTML = ''; }
    _hide('me-manual-form');
  }

  function _showParsePreview(parsed) {
    const preview = _el('me-parse-preview');
    if (!preview) return;
    preview.style.display = '';

    const dlLabel = parsed.deadline
      ? (parsed.deadline_time
          ? `${parsed.deadline} at ${parsed.deadline_time}`
          : parsed.deadline)
      : 'No deadline';

    const typeMap  = { exam:'Exam', admin:'Admin', teaching:'Teaching', coordination:'Coordination', invigilation:'Invigilation', other:'Other' };
    const prioMap  = { high:'● High', medium:'◐ Medium', low:'○ Low' };
    const invMap   = { directly_conducts:'Conducts', coordinates:'Coordinates', invigilates:'Invigilates', awareness:'Awareness' };
    const typeLabel = typeMap[parsed.type]  || parsed.type  || 'Other';
    const prioLabel = prioMap[parsed.priority] || 'Medium';
    const invLabel  = parsed.involvement ? (invMap[parsed.involvement] || parsed.involvement) : null;

    preview.innerHTML = `
      <div class="me-parse-card">
        <div class="me-parse-card-header">
          <div class="me-parse-card-icon">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <polyline points="20 6 9 17 4 12"/>
            </svg>
          </div>
          <span class="me-parse-card-label">AI understood this as:</span>
          <button class="me-parse-edit-btn" id="me-parse-edit-btn" type="button" title="Edit manually">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"/>
              <path d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z"/>
            </svg>
            Edit
          </button>
        </div>
        <div class="me-parse-title">${_esc(parsed.title || 'Untitled task')}</div>
        <div class="me-parse-fields">
          <span class="me-parse-field type-${_esc(parsed.type || 'other')}">${_esc(typeLabel)}</span>
          <span class="me-parse-field prio-${_esc(parsed.priority || 'medium')}">${_esc(prioLabel)}</span>
          ${invLabel ? `<span class="me-parse-field inv-${_esc(parsed.involvement)}">${_esc(invLabel)}</span>` : ''}
          <span class="me-parse-field dl">
            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <rect x="3" y="4" width="18" height="18" rx="2" ry="2"/>
              <line x1="16" y1="2" x2="16" y2="6"/>
              <line x1="8"  y1="2" x2="8"  y2="6"/>
              <line x1="3"  y1="10" x2="21" y2="10"/>
            </svg>
            ${_esc(dlLabel)}
          </span>
          ${parsed.venue ? `<span class="me-parse-field venue">
            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0118 0z"/><circle cx="12" cy="10" r="3"/></svg>
            ${_esc(parsed.venue)}
          </span>` : ''}
          ${parsed.subject ? `<span class="me-parse-field subject">${_esc(parsed.subject)}</span>` : ''}
        </div>
        ${parsed.notes ? `<div class="me-parse-notes">${_esc(parsed.notes)}</div>` : ''}
        <div class="me-parse-actions">
          <button class="btn-primary" id="me-confirm-btn" type="button">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <polyline points="20 6 9 17 4 12"/>
            </svg>
            Add Task
          </button>
          <button class="btn-ghost" id="me-discard-btn" type="button">Discard</button>
        </div>
      </div>
    `;

    // Bind action buttons
    const confirmBtn = _el('me-confirm-btn');
    if (confirmBtn) confirmBtn.addEventListener('click', () => _saveTask(parsed));

    const discardBtn = _el('me-discard-btn');
    if (discardBtn) discardBtn.addEventListener('click', _resetForm);

    const editBtn = _el('me-parse-edit-btn');
    if (editBtn) editBtn.addEventListener('click', () => _showManualForm(parsed));
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  MANUAL FORM
  //  Falls back to this when: AI fails, user clicks Edit, or no API key set.
  // ══════════════════════════════════════════════════════════════════════════

  function _showManualForm(prefill) {
    const form = _el('me-manual-form');
    if (!form) return;
    form.style.display = '';

    // Populate with AI-parsed values (or raw input title if no parse)
    if (prefill) {
      _set('me-title',         prefill.title        || '');
      _set('me-type',          prefill.type         || 'other');
      _set('me-priority',      prefill.priority     || 'medium');
      _set('me-deadline',      prefill.deadline     || '');
      _set('me-deadline-time', prefill.deadline_time || '');
      _set('me-venue',         prefill.venue        || '');
      _set('me-subject',       prefill.subject      || '');
      _set('me-semester',      prefill.semester     || '');
      _set('me-notes',         prefill.notes        || '');
      _set('me-involvement',   prefill.involvement  || '');
    } else if (_val('me-title') === '') {
      // Use first line of raw input as title fallback
      const raw = _val('me-raw-input');
      if (raw) _set('me-title', raw.split('\n')[0].slice(0, 100));
    }

    // Focus title if empty
    const titleField = _el('me-title');
    if (titleField && !titleField.value) {
      setTimeout(() => titleField.focus(), 50);
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  SAVE TASK
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Save the task (from AI preview or manual form).
   * @param {Object|null} parsed — if null, reads from manual form fields
   */
  async function _saveTask(parsed) {
    if (_isSaving) return;
    _isSaving = true;
    _setSubmitState(true);

    try {
      // Gather data — prefer manual form values if the form is visible
      const formVisible = _el('me-manual-form') && _el('me-manual-form').style.display !== 'none';

      const title = formVisible ? _val('me-title').trim() : (parsed && parsed.title) ? parsed.title : '';
      if (!title) {
        _showFieldError('me-title', 'Please enter a task title.');
        _isSaving = false;
        _setSubmitState(false);
        return;
      }

      const data = formVisible ? {
        title:          title,
        type:           _val('me-type')         || 'other',
        priority:       _val('me-priority')     || 'medium',
        deadline:       _val('me-deadline')     || null,
        deadline_time:  _val('me-deadline-time') || null,
        venue:          _val('me-venue')        || '',
        subject:        _val('me-subject')      || '',
        semester:       _val('me-semester')     || '',
        notes:          _val('me-notes')        || '',
        involvement:    _val('me-involvement')  || null,
      } : {
        title:         parsed.title         || title,
        type:          parsed.type          || 'other',
        priority:      parsed.priority      || 'medium',
        deadline:      parsed.deadline      || null,
        deadline_time: parsed.deadline_time || null,
        venue:         parsed.venue         || '',
        subject:       parsed.subject       || '',
        semester:      parsed.semester      || '',
        notes:         parsed.notes         || '',
        involvement:   parsed.involvement   || null,
      };

      // Strip empty strings to null where appropriate
      if (!data.deadline)      data.deadline      = null;
      if (!data.deadline_time) data.deadline_time = null;
      if (!data.involvement)   data.involvement   = null;

      data.source  = 'manual';
      data.status  = 'pending';
      data.ai_raw  = _lastRawInput || null;

      // Save via UniOrg.api
      const saved = await UniOrg.api.tasks.create(data);

      // Log to changelog
      if (UniOrg.changelog) {
        await UniOrg.changelog.logTaskCreate(saved);
      }

      // Show success toast
      if (UniOrg.toast) {
        UniOrg.toast(`◈ Task added: "${saved.title}"`, 'success', 3000);
      }

      UniOrg.events.emit('manualEntry:saved', { task: saved });

      // Trigger AI conflict check (debounced)
      _scheduleConflictCheck(saved);

      // Reset form
      _resetForm();

    } catch (err) {
      console.error('[ManualEntry] save error:', err);
      const msg = err.message || 'Could not save task. Please try again.';
      if (UniOrg.toast) UniOrg.toast(msg, 'error');
    } finally {
      _isSaving = false;
      _setSubmitState(false);
    }
  }

  function _setSubmitState(loading) {
    const btn = _el('me-confirm-btn') || _el('me-form-submit-btn');
    if (!btn) return;
    btn.disabled    = loading;
    btn.textContent = loading ? 'Saving…' : 'Add Task';
  }

  function _showFieldError(fieldId, msg) {
    const field = _el(fieldId);
    if (!field) return;
    field.classList.add('error');
    field.focus();

    // Remove existing error
    const existing = field.parentNode.querySelector('.me-field-error');
    if (existing) existing.remove();

    const err = document.createElement('div');
    err.className   = 'me-field-error';
    err.textContent = msg;
    field.parentNode.appendChild(err);

    field.addEventListener('input', () => {
      field.classList.remove('error');
      const e = field.parentNode.querySelector('.me-field-error');
      if (e) e.remove();
    }, { once: true });
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  AI CONFLICT / OVERLOAD CHECK
  //  Runs 800ms after a task is saved.
  // ══════════════════════════════════════════════════════════════════════════

  function _scheduleConflictCheck(newTask) {
    if (!UNIORG_CONFIG.features || !UNIORG_CONFIG.features.aiLoop) return;
    // js/clashes.js checks time clashes and busy days on every save, by rule,
    // with no API call. The AI check looked for the same two things, so with
    // clashes.js loaded it would only repeat the warning (and spend a call).
    if (UniOrg.clashes && UniOrg.clashes.analyse) return;
    clearTimeout(_conflictDebounce);
    _conflictDebounce = setTimeout(() => _runConflictCheck(newTask), DEBOUNCE_MS);
  }

  async function _runConflictCheck(newTask) {
    try {
      const allTasks = await UniOrg.api.tasks.getAll();
      if (allTasks.length < 2) return; // nothing to conflict with

      const systemPrompt = _buildConflictPrompt(newTask, allTasks);
      const rawResponse  = await _callAI(
        'You are a scheduling assistant. Return ONLY valid JSON.',
        systemPrompt
      );

      const clean = rawResponse.replace(/```json|```/g, '').trim();
      let result;
      try { result = JSON.parse(clean); } catch { return; }

      const warnings = [];
      if (result.conflicts && result.conflicts.length > 0) {
        result.conflicts.forEach(c => warnings.push(c.message));
      }
      if (result.overloads && result.overloads.length > 0) {
        result.overloads.forEach(o => warnings.push(o.message));
      }
      if (result.dependencies && result.dependencies.length > 0) {
        // Silently log dependencies
      }
      if (result.warnings && result.warnings.length > 0) {
        result.warnings.forEach(w => warnings.push(w));
      }

      if (warnings.length > 0 && UniOrg.toast) {
        // Show first warning only (avoid toast spam)
        UniOrg.toast(`⚠ ${warnings[0]}`, 'info', 6000);
        UniOrg.events.emit('manualEntry:conflict-detected', { warnings, task: newTask });
      }

    } catch (err) {
      // Conflict check is non-critical — silently fail
      console.warn('[ManualEntry] conflict check failed (non-critical):', err);
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  RESET
  // ══════════════════════════════════════════════════════════════════════════

  function _resetForm() {
    _aiParsed    = null;
    _lastRawInput = '';
    clearTimeout(_parseDebounce);

    const rawInput = _el('me-raw-input');
    if (rawInput) { rawInput.value = ''; rawInput.focus(); }

    _hideParsePreview();
    _hide('me-manual-form');

    // Clear form fields
    ['me-title','me-type','me-priority','me-deadline','me-deadline-time',
     'me-venue','me-subject','me-semester','me-notes','me-involvement'].forEach(id => {
      const el = _el(id);
      if (el) {
        if (el.tagName === 'SELECT') el.selectedIndex = 0;
        else el.value = '';
      }
    });

    UniOrg.events.emit('manualEntry:cancelled', {});
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  PREFILL (called from quick-add bar)
  // ══════════════════════════════════════════════════════════════════════════

  function _prefill(text) {
    if (!_isOnPage()) return;
    const rawInput = _el('me-raw-input');
    if (rawInput) {
      rawInput.value = text;
      rawInput.dispatchEvent(new Event('input'));
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  INIT
  // ══════════════════════════════════════════════════════════════════════════

  function _init() {
    if (!_isOnPage()) {
      // Not on the manual-entry page — no-op
      return;
    }

    // ── Raw input (natural language) ──────────────────────────────────────
    const rawInput = _el('me-raw-input');
    if (rawInput) {
      rawInput.addEventListener('input', _scheduleParse);
      rawInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          clearTimeout(_parseDebounce);
          const raw = rawInput.value.trim();
          if (raw.length >= 4) _runParse(raw);
        }
        if (e.key === 'Escape') _resetForm();
      });
      rawInput.focus();
    }

    // ── Manual form submit ────────────────────────────────────────────────
    const manualForm = _el('me-manual-form');
    if (manualForm) {
      const submitBtn = _el('me-form-submit-btn');
      if (submitBtn) {
        submitBtn.addEventListener('click', (e) => {
          e.preventDefault();
          _saveTask(null);
        });
      }
    }

    // ── Cancel / back button ──────────────────────────────────────────────
    const cancelBtn = _el('me-cancel-btn');
    if (cancelBtn) {
      cancelBtn.addEventListener('click', () => {
        _resetForm();
        if (UniOrg.router) {
          UniOrg.router.go('/pages/dashboard.html');
        } else {
          window.history.back();
        }
      });
    }

    // ── Toggle manual form from "add manually" link ───────────────────────
    const showFormLink = _el('me-show-form-link');
    if (showFormLink) {
      showFormLink.addEventListener('click', (e) => {
        e.preventDefault();
        _showManualForm(_aiParsed);
      });
    }

    // ── Load recent tasks list (last 5) for context ───────────────────────
    _loadRecentTasks();

    console.info(
      '%c◈ UniOrg — manual-entry.js init complete',
      'color:#c9a84c;font-weight:bold'
    );
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  RECENT TASKS (sidebar context, last 5)
  // ══════════════════════════════════════════════════════════════════════════

  async function _loadRecentTasks() {
    const container = _el('me-recent-tasks');
    if (!container) return;

    try {
      const all    = await UniOrg.api.tasks.getAll();
      const recent = all
        .filter(t => t.status !== 'done' && t.status !== 'cancelled')
        .sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''))
        .slice(0, 5);

      if (recent.length === 0) {
        container.innerHTML = `<div class="me-recent-empty">No tasks yet.</div>`;
        return;
      }

      container.innerHTML = recent.map(t => `
        <div class="me-recent-task-item">
          <div class="me-recent-task-title">${_esc(t.title)}</div>
          ${t.deadline ? `<div class="me-recent-task-dl">${_esc(t.deadline)}</div>` : ''}
        </div>
      `).join('');
    } catch {
      container.innerHTML = '';
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  PUBLIC API
  // ══════════════════════════════════════════════════════════════════════════

  const manualEntry = {
    init:    _init,
    reset:   _resetForm,
    prefill: _prefill,
  };

  UniOrg.manualEntry = manualEntry;

  UniOrg.events.emit('manualEntry:ready', {});

  console.info(
    '%c◈ UniOrg — manual-entry.js loaded',
    'color:#c9a84c;font-weight:bold'
  );

})();
