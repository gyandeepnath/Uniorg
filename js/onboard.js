/**
 * UniOrg — onboard.js
 * ====================
 * 5-step profile builder with validation, tag inputs,
 * department/programme loading from Supabase, panel animations,
 * step dots, progress bar, and completion screen with mode selection.
 *
 * Uses:
 *   window.UniOrg       — namespace from profile.js
 *   UniOrg.profile      — profile read/write API
 *   UniOrg.api          — userProfile.push() to sync to Supabase
 *   UniOrg.sync         — uuid()
 *   UNIORG_CONFIG       — supabaseUrl / supabaseKey
 *   UniOrg.router.go()  — navigation (graceful if router not yet loaded)
 *
 * Exposes: UniOrg.onboardUI = { init, goToStep }
 */

(function () {
  'use strict';

  if (typeof UniOrg === 'undefined') {
    console.error('[UniOrg] profile.js must be loaded before onboard.js');
    return;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  STATE
  // ══════════════════════════════════════════════════════════════════════════

  let _currentStep  = 1;
  const TOTAL_STEPS = 5;

  // Supabase client (lazy)
  let _sb = null;
  function _getSupabase() {
    if (_sb) return _sb;
    if (window.supabase) {
      _sb = UniOrg.getSupabase();
    }
    return _sb;
  }

  // ── Step metadata ─────────────────────────────────────────────────────────
  const STEP_META = [
    {
      num:   1,
      label: 'Step 1 of 5',
      title: 'Tell us who you are',
      sub:   'This information helps UniOrg identify your duties in uploaded documents.',
    },
    {
      num:   2,
      label: 'Step 2 of 5',
      title: 'Department & courses',
      sub:   'Select your department and programme, and list the subjects you teach.',
    },
    {
      num:   3,
      label: 'Step 3 of 5',
      title: 'Your responsibilities',
      sub:   'Check every role you hold — UniOrg extracts tasks relevant to your checked responsibilities only.',
    },
    {
      num:   4,
      label: 'Step 4 of 5',
      title: 'Preferences',
      sub:   'Customise how UniOrg presents and reminds you about tasks.',
    },
    {
      num:   5,
      label: 'Step 5 of 5',
      title: 'Help UniOrg think like you',
      sub:   'Optional context that makes extraction smarter. You can add more any time.',
    },
  ];

  // ══════════════════════════════════════════════════════════════════════════
  //  DOM HELPERS
  // ══════════════════════════════════════════════════════════════════════════

  const _el  = id => document.getElementById(id);
  const _qs  = (sel, ctx) => (ctx || document).querySelector(sel);
  const _qsa = (sel, ctx) => Array.from((ctx || document).querySelectorAll(sel));

  function _showErr(id, msg) {
    const el = _el(id);
    if (!el) return;
    el.textContent = msg;
    el.classList.remove('hidden');
  }
  function _hideErr(id) {
    const el = _el(id);
    if (!el) return;
    el.textContent = '';
    el.classList.add('hidden');
  }
  function _shakeField(id) {
    const el = _el(id);
    if (!el) return;
    el.classList.add('field-error', 'shake');
    el.addEventListener('animationend', () => el.classList.remove('shake'), { once: true });
  }
  function _clearFieldErr(fieldId, errId) {
    const el = _el(fieldId);
    if (el) el.classList.remove('field-error');
    _hideErr(errId);
  }

  function _showStepError(msg) {
    const el = _el('onboard-step-error');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('visible');
    el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    setTimeout(() => el.classList.remove('visible'), 3500);
  }

  function _go(page, params) {
    if (UniOrg.router && typeof UniOrg.router.go === 'function') {
      UniOrg.router.go(page, params);
    } else {
      console.info('[UniOrg.onboard] Would navigate to:', page, params);
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  TAG INPUT SYSTEM
  //  Reusable for aliases, subjects, codes, collaborators, recurring, extras.
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * @typedef TagInput
   * @property {string[]} values  — live array of tag strings
   * @property {Function} refresh — re-renders chips from values[]
   * @property {Function} destroy — removes event listeners
   */

  /**
   * Initialises a tag input widget.
   * @param {string} wrapId   — id of .onboard-tag-wrap container
   * @param {string} inputId  — id of the <input> inside the wrap
   * @param {string[]} initial — prefilled values
   * @returns {TagInput}
   */
  function _makeTagInput(wrapId, inputId, initial) {
    const wrap  = _el(wrapId);
    const input = _el(inputId);
    if (!wrap || !input) return { values: [], refresh: () => {}, destroy: () => {} };

    const state = { values: [...(initial || [])] };

    function _renderChips() {
      // Remove all existing chips
      _qsa('.onboard-tag-chip', wrap).forEach(c => c.remove());
      // Re-insert before the input
      state.values.forEach((val, i) => {
        const chip = document.createElement('span');
        chip.className = 'onboard-tag-chip';
        chip.setAttribute('data-index', i);
        chip.setAttribute('aria-label', val);

        const text = document.createElement('span');
        text.textContent = val;

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'onboard-tag-chip-x';
        btn.setAttribute('aria-label', `Remove ${val}`);
        btn.textContent = '×';
        btn.addEventListener('click', () => {
          state.values.splice(i, 1);
          _renderChips();
        });

        chip.appendChild(text);
        chip.appendChild(btn);
        wrap.insertBefore(chip, input);
      });
    }

    function _addTag(raw) {
      const trimmed = raw.trim().replace(/,+$/, '').trim();
      if (!trimmed) return;
      // Duplicate prevention
      if (state.values.map(v => v.toLowerCase()).includes(trimmed.toLowerCase())) return;
      state.values.push(trimmed);
      _renderChips();
    }

    function _onKeydown(e) {
      if (e.key === 'Enter' || e.key === ',') {
        e.preventDefault();
        _addTag(input.value);
        input.value = '';
      } else if (e.key === 'Backspace' && input.value === '' && state.values.length > 0) {
        state.values.pop();
        _renderChips();
      }
    }

    function _onBlur() {
      if (input.value.trim()) {
        _addTag(input.value);
        input.value = '';
      }
    }

    function _onPaste(e) {
      e.preventDefault();
      const text = (e.clipboardData || window.clipboardData).getData('text');
      if (!text) return;
      // Split by comma or newline
      text.split(/[,\n]+/).forEach(part => _addTag(part));
      input.value = '';
    }

    // Focus wrap → focus input
    wrap.addEventListener('click', () => input.focus());

    input.addEventListener('keydown', _onKeydown);
    input.addEventListener('blur', _onBlur);
    input.addEventListener('paste', _onPaste);

    // Initial render
    _renderChips();

    return {
      get values() { return state.values; },
      set values(v) { state.values = v; _renderChips(); },
      refresh: _renderChips,
      destroy() {
        input.removeEventListener('keydown', _onKeydown);
        input.removeEventListener('blur', _onBlur);
        input.removeEventListener('paste', _onPaste);
      },
    };
  }

  // Tag input instances (created in init())
  let _tagAliases      = null;
  let _tagSubjects     = null;
  let _tagCodes        = null;
  let _tagCollabs      = null;
  let _tagRecurring    = null;
  let _tagExtraAliases = null;

  // ══════════════════════════════════════════════════════════════════════════
  //  SUPABASE: LOAD DEPARTMENTS + PROGRAMMES
  // ══════════════════════════════════════════════════════════════════════════

  let _allDepartments = [];   // [{ id, name, institution_id }]
  let _allProgrammes  = [];   // [{ id, name, department_id }]

  async function _loadDepartments() {
    const deptSel = _el('ob-department');
    if (!deptSel) return;

    const loader = _el('ob-dept-loading');
    if (loader) loader.classList.remove('hidden');

    try {
      const sb = _getSupabase();
      if (!sb) throw new Error('Supabase not available');

      const profile = UniOrg.profile.get();

      // Guard: never load departments without an institution filter.
      // A user with no institutionId is in personal mode — show manual input.
      if (!profile.institutionId) {
        _populateDepartmentFallback();
        if (loader) loader.classList.add('hidden');
        return;
      }

      const { data, error } = await sb
        .from('departments')
        .select('id, name, institution_id')
        .eq('institution_id', profile.institutionId)
        .order('name');

      if (error) throw error;

      _allDepartments = data || [];
      if (!_allDepartments.length) {
        _populateDepartmentFallback();
      } else {
        _populateDepartmentSelect();
      }

    } catch (err) {
      console.warn('[UniOrg.onboard] Could not load departments:', err);
      // Fallback: show manual text input if no data
      _populateDepartmentFallback();
    } finally {
      if (loader) loader.classList.add('hidden');
    }
  }

  function _populateDepartmentSelect() {
    const deptSel = _el('ob-department');
    if (!deptSel) return;

    // Clear existing options
    while (deptSel.options.length > 1) deptSel.remove(1);

    _allDepartments.forEach(dept => {
      const opt = document.createElement('option');
      opt.value = dept.id;
      opt.textContent = dept.name;
      deptSel.appendChild(opt);
    });
    const other = document.createElement('option');
    other.value = '__manual__';
    other.textContent = 'Not listed (type it)';
    deptSel.appendChild(other);
    deptSel.style.display = '';
    const deptText = _el('ob-department-text');
    if (deptText) deptText.style.display = 'none';

    // Pre-select if profile already has a value
    const profile = UniOrg.profile.get();
    if (profile.departmentId) {
      deptSel.value = profile.departmentId;
      _loadProgrammes(profile.departmentId);
    } else if (profile.department) {
      // Try matching by name
      const match = _allDepartments.find(d => d.name === profile.department);
      if (match) {
        deptSel.value = match.id;
        _loadProgrammes(match.id);
      }
    }
  }

  function _populateDepartmentFallback() {
    // Free-text department box so the person is never blocked.
    // Used when: (a) no institution found, (b) offline, (c) no rows returned,
    // (d) they pick "Not listed".
    const deptSel = _el('ob-department');
    const wrap    = deptSel && deptSel.parentElement;
    if (!deptSel || !wrap) return;

    let input = _el('ob-department-text');
    if (!input) {
      input = document.createElement('input');
      input.type        = 'text';
      input.className   = 'field';
      input.id          = 'ob-department-text';
      input.name        = 'department';
      input.placeholder = 'Type your department or faculty name…';
      input.autocomplete = 'off';
      input.setAttribute('aria-label', 'Department / Faculty');
      wrap.insertBefore(input, deptSel.nextSibling);
    }
    input.style.display = '';
    deptSel.style.display = 'none';
    const profile = UniOrg.profile.get();
    if (!input.value && profile.department) input.value = profile.department;

    _populateProgrammeFallback();
  }

  async function _loadProgrammes(departmentId) {
    const progSel = _el('ob-programme');
    if (!progSel) return;

    progSel.disabled = true;
    progSel.innerHTML = '<option value="">Loading…</option>';

    const loader = _el('ob-prog-loading');
    if (loader) loader.classList.remove('hidden');

    try {
      const sb = _getSupabase();
      if (!sb) throw new Error('Supabase not available');
      const profile = UniOrg.profile.get();
      if (!profile.institutionId) throw new Error('No institution');

      // Programmes belong to the institution. If the table also has a
      // department_id column, narrow the list to the chosen department.
      const { data, error } = await sb
        .from('programmes')
        .select('*')
        .eq('institution_id', profile.institutionId)
        .order('name');
      if (error) throw error;

      let rows = data || [];
      const hasDept = rows.some(r => r.department_id !== undefined && r.department_id !== null);
      if (hasDept) {
        const inDept = rows.filter(r => r.department_id === departmentId);
        if (inDept.length) rows = inDept;
      }
      _allProgrammes = rows;
      if (!_allProgrammes.length) throw new Error('No programmes listed');
      _populateProgrammeSelect();

    } catch (err) {
      console.info('[UniOrg.onboard] Programme list unavailable, using free text:', err.message || err);
      _populateProgrammeFallback();
    } finally {
      if (loader) loader.classList.add('hidden');
      progSel.disabled = false;
    }
  }

  function _populateProgrammeSelect() {
    const progSel = _el('ob-programme');
    if (!progSel) return;

    progSel.innerHTML = '<option value="">Select programme…</option>';

    _allProgrammes.forEach(prog => {
      const opt = document.createElement('option');
      opt.value = prog.id;
      opt.textContent = prog.name;
      progSel.appendChild(opt);
    });

    const other = document.createElement('option');
    other.value = '__manual__';
    other.textContent = 'Not listed (type it)';
    progSel.appendChild(other);

    // Pre-select from profile
    const profile = UniOrg.profile.get();
    if (profile.programmeId && _allProgrammes.some(p => p.id === profile.programmeId)) {
      progSel.value = profile.programmeId;
    } else if (profile.programme) {
      const match = _allProgrammes.find(p => p.name === profile.programme);
      if (match) progSel.value = match.id;
    }
  }

  // Free-text programme box, used when the institution has no programme list
  // (or the person picks "Not listed"). Saved as a name only, never as an id.
  function _populateProgrammeFallback() {
    const progSel = _el('ob-programme');
    if (!progSel) return;
    let pi = _el('ob-programme-text');
    if (!pi) {
      pi = document.createElement('input');
      pi.type        = 'text';
      pi.className   = 'field';
      pi.id          = 'ob-programme-text';
      pi.name        = 'programme';
      pi.placeholder = 'Type your programme name…';
      pi.autocomplete = 'off';
      pi.setAttribute('aria-label', 'Programme');
      progSel.parentElement.insertBefore(pi, progSel.nextSibling);
    }
    pi.style.display = '';
    progSel.style.display = 'none';
    const profile = UniOrg.profile.get();
    if (!pi.value && profile.programme) pi.value = profile.programme;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  VALIDATION — PER STEP
  // ══════════════════════════════════════════════════════════════════════════

  function _validateStep1() {
    // No mandatory fields — all steps can be skipped
    return true;
  }

  function _validateStep2() {
    // Optional — users can skip department/programme
    return true;
  }

  function _validateStep3() {
    // Optional — can proceed with no responsibilities selected
    _hideErr('ob-resp-err');
    return true;
  }

  // Steps 4 and 5 have no required fields
  function _validateStep4() { return true; }
  function _validateStep5() { return true; }

  const _validators = {
    1: _validateStep1,
    2: _validateStep2,
    3: _validateStep3,
    4: _validateStep4,
    5: _validateStep5,
  };

  // ══════════════════════════════════════════════════════════════════════════
  //  SAVE STEP DATA → UniOrg.profile
  // ══════════════════════════════════════════════════════════════════════════

  function _saveStep1() {
    const titleEl    = _el('ob-title');
    const nameEl     = _el('ob-full-name');
    const empEl      = _el('ob-employee-id');
    const phoneEl    = _el('ob-phone');

    UniOrg.profile.update({
      title:      titleEl    ? titleEl.value    : '',
      fullName:   nameEl     ? nameEl.value.trim() : '',
      employeeId: empEl      ? empEl.value.trim()  : '',
      phone:      phoneEl    ? phoneEl.value.trim() : '',
      aliases:    _tagAliases ? [..._tagAliases.values] : [],
      onboardingStep: 2,
    });
  }

  function _saveStep2() {
    // Support both <select> (Supabase loaded) and <input type="text"> (fallback)
    const deptTextEl = _el('ob-department-text');
    const progTextEl = _el('ob-programme-text');
    const deptSel    = _el('ob-department');
    const progSel    = _el('ob-programme');

    let deptId   = '';
    let progId   = '';
    let deptName = '';
    let progName = '';

    if (deptTextEl && deptTextEl.style.display !== 'none') {
      // Free-text fallback — no IDs, just names
      deptName = (deptTextEl.value || '').trim();
      deptId   = null;
    } else if (deptSel) {
      const deptObj = _allDepartments.find(d => d.id === deptSel.value);
      deptId   = deptObj ? deptObj.id : null;
      deptName = deptObj ? deptObj.name : '';
    }

    if (progTextEl && progTextEl.style.display !== 'none') {
      progName = (progTextEl.value || '').trim();
      progId   = null;
    } else if (progSel) {
      const progObj = _allProgrammes.find(p => p.id === progSel.value);
      progId   = progObj ? progObj.id : null;
      progName = progObj ? progObj.name : '';
    }

    const sems = _qsa('.onboard-sem-check.checked').map(el => el.dataset.sem);

    UniOrg.profile.update({
      departmentId:    deptId   || null,
      programmeId:     progId   || null,
      department:      deptName || '',
      programme:       progName || '',
      semestersTaught: sems,
      subjects:        _tagSubjects ? [..._tagSubjects.values] : [],
      courseCodes:     _tagCodes    ? [..._tagCodes.values]    : [],
      onboardingStep:  3,
    });
  }

  function _saveStep3() {
    // Build responsibilities object from checked items
    const resp = {};
    _qsa('#ob-resp-grid .onboard-resp-item').forEach(item => {
      const key = item.dataset.key;
      resp[key] = item.classList.contains('checked');
    });

    UniOrg.profile.update({
      responsibilities: resp,
      onboardingStep: 4,
    });
  }

  function _saveStep4() {
    const leadEl     = _el('ob-reminder-lead');
    const visEl      = _el('ob-cross-dept');
    const emailEl    = _el('notif-email');
    const pushEl     = _el('notif-push');
    const inAppEl    = _el('notif-inapp');

    const prioEl = _qs('input[name="taskPriorityOrder"]:checked');

    UniOrg.profile.update({
      preferences: {
        taskPriorityOrder:   prioEl  ? prioEl.value  : 'deadline',
        reminderLeadTime:    leadEl  ? leadEl.value  : '24h',
        crossDeptVisibility: visEl   ? visEl.value   : 'department',
        notifications: {
          email: emailEl ? emailEl.checked : true,
          push:  pushEl  ? pushEl.checked  : false,
          inApp: inAppEl ? inAppEl.checked : true,
        },
      },
      onboardingStep: 5,
    });
  }

  function _saveStep5() {
    const rhythmEl = _el('ob-weekly-rhythm');

    UniOrg.profile.update({
      intelligence: {
        weeklyRhythm:      rhythmEl ? rhythmEl.value.trim() : '',
        collaborators:     _tagCollabs      ? [..._tagCollabs.values]      : [],
        recurringTasks:    _tagRecurring    ? [..._tagRecurring.values]    : [],
        additionalAliases: _tagExtraAliases ? [..._tagExtraAliases.values] : [],
      },
      onboardingStep: 5,
    });
  }

  const _savers = {
    1: _saveStep1,
    2: _saveStep2,
    3: _saveStep3,
    4: _saveStep4,
    5: _saveStep5,
  };

  // ══════════════════════════════════════════════════════════════════════════
  //  PREFILL FIELDS FROM SAVED PROFILE
  // ══════════════════════════════════════════════════════════════════════════

  function _prefillStep1(p) {
    const titleEl  = _el('ob-title');
    const nameEl   = _el('ob-full-name');
    const empEl    = _el('ob-employee-id');
    const emailEl  = _el('ob-email');
    const phoneEl  = _el('ob-phone');

    if (titleEl  && p.title)      titleEl.value  = p.title;
    if (nameEl   && p.fullName)   nameEl.value   = p.fullName;
    if (empEl    && p.employeeId) empEl.value    = p.employeeId;
    if (emailEl  && p.email)      emailEl.value  = p.email;
    if (phoneEl  && p.phone)      phoneEl.value  = p.phone;

    if (_tagAliases && p.aliases && p.aliases.length) {
      _tagAliases.values = [...p.aliases];
    }
  }

  function _prefillStep2(p) {
    if (_tagSubjects && p.subjects && p.subjects.length) {
      _tagSubjects.values = [...p.subjects];
    }
    if (_tagCodes && p.courseCodes && p.courseCodes.length) {
      _tagCodes.values = [...p.courseCodes];
    }

    // Semesters
    const sems = p.semestersTaught || [];
    _qsa('.onboard-sem-check').forEach(el => {
      const cb = el.querySelector('input[type="checkbox"]');
      if (cb) cb.checked = sems.includes(el.dataset.sem);
      _syncBox(el);
    });
  }

  function _prefillStep3(p) {
    if (!p.responsibilities) return;
    Object.entries(p.responsibilities).forEach(([key, val]) => {
      const item = _qs(`.onboard-resp-item[data-key="${key}"]`);
      if (!item) return;
      const cb = item.querySelector('input[type="checkbox"]');
      if (val) {
        item.classList.add('checked');
        if (cb) cb.checked = true;
      } else {
        item.classList.remove('checked');
        if (cb) cb.checked = false;
      }
    });
    _updateRespCount();
  }

  function _prefillStep4(p) {
    if (!p.preferences) return;
    const pref = p.preferences;

    const prioEl = _qs(`input[name="taskPriorityOrder"][value="${pref.taskPriorityOrder || 'deadline'}"]`);
    if (prioEl) prioEl.checked = true;

    const leadEl = _el('ob-reminder-lead');
    if (leadEl && pref.reminderLeadTime) leadEl.value = pref.reminderLeadTime;

    const visEl = _el('ob-cross-dept');
    if (visEl && pref.crossDeptVisibility) visEl.value = pref.crossDeptVisibility;

    if (pref.notifications) {
      const emailEl = _el('notif-email');
      const pushEl  = _el('notif-push');
      const inApp   = _el('notif-inapp');
      if (emailEl) emailEl.checked = pref.notifications.email !== false;
      if (pushEl)  pushEl.checked  = !!pref.notifications.push;
      if (inApp)   inApp.checked   = pref.notifications.inApp !== false;
    }
  }

  function _prefillStep5(p) {
    if (!p.intelligence) return;
    const intel = p.intelligence;

    const rhythmEl = _el('ob-weekly-rhythm');
    if (rhythmEl && intel.weeklyRhythm) rhythmEl.value = intel.weeklyRhythm;

    if (_tagCollabs && intel.collaborators && intel.collaborators.length) {
      _tagCollabs.values = [...intel.collaborators];
    }
    if (_tagRecurring && intel.recurringTasks && intel.recurringTasks.length) {
      _tagRecurring.values = [...intel.recurringTasks];
    }
    if (_tagExtraAliases && intel.additionalAliases && intel.additionalAliases.length) {
      _tagExtraAliases.values = [...intel.additionalAliases];
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  RESPONSIBILITIES — HELPERS
  // ══════════════════════════════════════════════════════════════════════════

  function _updateRespCount() {
    const countEl = _el('ob-resp-count');
    const checked = _qsa('#ob-resp-grid .onboard-resp-item.checked').length;
    if (countEl) countEl.textContent = checked;

    const toggleBtn = _el('ob-resp-select-all');
    const total     = _qsa('#ob-resp-grid .onboard-resp-item').length;
    if (toggleBtn) {
      toggleBtn.textContent = (checked === total) ? 'Deselect all' : 'Select all';
    }
  }

  // Each box is a <label> around a checkbox. The browser toggles the checkbox
  // when the label is clicked or tapped; we only mirror its state onto the
  // label's "checked" class. (Earlier versions toggled on mousedown as well,
  // and with two bindings each click flipped twice, so boxes never stuck.)
  function _syncBox(item) {
    const cb = item.querySelector('input[type="checkbox"]');
    if (cb) item.classList.toggle('checked', cb.checked);
  }

  function _bindToggleBox(item, onChange) {
    const cb = item.querySelector('input[type="checkbox"]');
    if (!cb) return;
    cb.addEventListener('change', () => { _syncBox(item); onChange && onChange(); });
    // Keyboard: Space / Enter on the label itself (the semester checkbox is
    // hidden, so the label is what takes focus)
    item.addEventListener('keydown', e => {
      if (e.target === cb) return; // native checkbox handles Space
      if (e.key === ' ' || e.key === 'Enter') {
        e.preventDefault();
        cb.checked = !cb.checked;
        cb.dispatchEvent(new Event('change', { bubbles: true }));
      }
    });
    if (item.tagName === 'LABEL' && !item.hasAttribute('tabindex')) item.tabIndex = 0;
    _syncBox(item);
  }

  function _bindResponsibilities() {
    _qsa('#ob-resp-grid .onboard-resp-item').forEach(item => {
      _bindToggleBox(item, () => { _updateRespCount(); _hideErr('ob-resp-err'); });
    });

    const toggleBtn = _el('ob-resp-select-all');
    if (toggleBtn) {
      toggleBtn.addEventListener('click', () => {
        const items   = _qsa('#ob-resp-grid .onboard-resp-item');
        const allDone = items.every(i => {
          const cb = i.querySelector('input[type="checkbox"]');
          return cb && cb.checked;
        });
        items.forEach(item => {
          const cb = item.querySelector('input[type="checkbox"]');
          if (cb) cb.checked = !allDone;
          _syncBox(item);
        });
        _updateRespCount();
      });
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  SEMESTER CHECKBOXES
  // ══════════════════════════════════════════════════════════════════════════

  function _bindSemesters() {
    _qsa('.onboard-sem-check').forEach(el => _bindToggleBox(el));
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  PROGRESS + DOTS + HEADER UPDATES
  // ══════════════════════════════════════════════════════════════════════════

  function _updateProgressUI(step) {
    // Progress bar: step/TOTAL
    const pct = Math.round((step / TOTAL_STEPS) * 100);
    const fill = _el('onboard-progress-fill');
    if (fill) {
      fill.style.width = `${pct}%`;
      const wrap = fill.closest('[role="progressbar"]');
      if (wrap) wrap.setAttribute('aria-valuenow', pct);
    }

    // Step label colours
    _qsa('.onboard-step-label').forEach(el => {
      const s = parseInt(el.dataset.step, 10);
      el.classList.remove('active', 'done');
      if (s === step) el.classList.add('active');
      else if (s < step) el.classList.add('done');
    });

    // Morphing dots
    _qsa('.onboard-dot').forEach(dot => {
      const d = parseInt(dot.dataset.dot, 10);
      dot.classList.remove('active', 'done', 'upcoming');
      if (d === step)       dot.classList.add('active');
      else if (d < step)    dot.classList.add('done');
      else                  dot.classList.add('upcoming');
    });

    // Step header text
    const meta = STEP_META[step - 1];
    if (meta) {
      const numEl   = _el('onboard-step-num');
      const titleEl = _el('onboard-step-title');
      const subEl   = _el('onboard-step-sub');
      if (numEl)   numEl.textContent   = meta.label;
      if (titleEl) titleEl.textContent = meta.title;
      if (subEl)   subEl.textContent   = meta.sub;
    }

    // Bottom nav indicator
    const ind = _el('onboard-nav-indicator');
    if (ind) ind.innerHTML = `Step <strong>${step}</strong> of ${TOTAL_STEPS}`;

    // Back button enabled/disabled
    const backBtn = _el('onboard-back-btn');
    if (backBtn) backBtn.disabled = (step === 1);
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  PANEL TRANSITIONS
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * @param {number} fromStep
   * @param {number} toStep
   */
  function _transitionToStep(fromStep, toStep) {
    const fromPanel = _el(`onboard-panel-${fromStep}`);
    const toPanel   = _el(`onboard-panel-${toStep}`);
    if (!toPanel) return;

    const forward = toStep > fromStep;

    if (fromPanel) {
      fromPanel.classList.remove('active');
      fromPanel.classList.add(forward ? 'exit-forward' : 'exit-backward');
      fromPanel.addEventListener('animationend', () => {
        fromPanel.classList.remove('exit-forward', 'exit-backward');
      }, { once: true });
    }

    toPanel.classList.remove('active', 'enter-forward', 'enter-backward');

    // Trigger animation frame to ensure classes are applied
    requestAnimationFrame(() => {
      toPanel.classList.add('active');
      toPanel.scrollIntoView({ behavior: 'smooth', block: 'start' });

      // Focus first focusable element in new panel
      setTimeout(() => {
        const first = toPanel.querySelector(
          'input:not([type="hidden"]):not([readonly]):not(.onboard-tag-input), select, textarea'
        );
        if (first) first.focus();
      }, 80);
    });
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  NAVIGATION: ADVANCE / BACK
  // ══════════════════════════════════════════════════════════════════════════

  function _advance() {
    const validator = _validators[_currentStep];
    if (validator && !validator()) return;

    // Save current step data
    try {
      _savers[_currentStep] && _savers[_currentStep]();
    } catch (e) {
      console.warn('[UniOrg.onboard] Save error (non-blocking):', e);
    }

    if (_currentStep < TOTAL_STEPS) {
      const nextStep = _currentStep + 1;
      _transitionToStep(_currentStep, nextStep);
      _currentStep = nextStep;
      _updateProgressUI(_currentStep);

      // Load departments on step 2 first visit
      if (_currentStep === 2) {
        _loadDepartments();
      }
    } else {
      // Step 5 complete — show completion screen
      _showCompletionScreen();
    }
  }

  function _goBack() {
    if (_currentStep <= 1) return;

    // Save current step data silently (best effort)
    try {
      _savers[_currentStep] && _savers[_currentStep]();
    } catch (e) { /* non-blocking */ }

    const prevStep = _currentStep - 1;
    _transitionToStep(_currentStep, prevStep);
    _currentStep = prevStep;
    _updateProgressUI(_currentStep);

    // Hide completion screen if showing
    const completeEl = _el('onboard-complete');
    if (completeEl) completeEl.classList.remove('active');
    const panel = _el(`onboard-panel-${_currentStep}`);
    if (panel) panel.classList.add('active');

    // Show nav again if hidden
    const navEl = _el('onboard-bottom-nav');
    if (navEl) navEl.style.display = '';
    const headerEl = _el('onboard-step-header');
    if (headerEl) headerEl.style.display = '';
    const dotsEl = _el('onboard-dots');
    if (dotsEl) dotsEl.style.display = '';
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  COMPLETION SCREEN
  // ══════════════════════════════════════════════════════════════════════════

  function _showCompletionScreen() {
    // Hide last step panel
    const lastPanel = _el(`onboard-panel-${TOTAL_STEPS}`);
    if (lastPanel) lastPanel.classList.remove('active');

    // Update dots / progress to show full complete
    _updateProgressUI(TOTAL_STEPS);
    const fill = _el('onboard-progress-fill');
    if (fill) fill.style.width = '100%';
    _qsa('.onboard-dot').forEach(d => {
      d.classList.remove('active', 'upcoming');
      d.classList.add('done');
    });

    // Build profile preview
    const profile = UniOrg.profile.get();
    const avatarEl = _el('ob-preview-avatar');
    const nameEl   = _el('ob-preview-name');
    const roleEl   = _el('ob-preview-role');
    const badgesEl = _el('ob-preview-badges');

    if (avatarEl) {
      const initials = _getInitials(profile.fullName || profile.email || '?');
      avatarEl.textContent = initials;
    }
    if (nameEl) {
      nameEl.textContent = [profile.title, profile.fullName].filter(Boolean).join(' ') || 'Your profile';
    }
    if (roleEl) {
      const parts = [profile.programme, profile.department].filter(Boolean);
      roleEl.textContent = parts.join(' · ') || 'Faculty';
    }
    if (badgesEl) {
      badgesEl.innerHTML = '';
      const respCount = Object.values(profile.responsibilities || {}).filter(Boolean).length;
      if (respCount) {
        const pill = document.createElement('span');
        pill.className = 'pill pill-gold';
        pill.textContent = `${respCount} responsibilities`;
        badgesEl.appendChild(pill);
      }
      if (profile.subjects && profile.subjects.length) {
        const pill = document.createElement('span');
        pill.className = 'pill';
        pill.textContent = `${profile.subjects.length} subject${profile.subjects.length > 1 ? 's' : ''}`;
        badgesEl.appendChild(pill);
      }
    }

    // Show/hide Shared Key mode option based on institution setting
    _selectSavedMode();
    _checkSharedKeyAvailability();

    // Hide nav and step header
    const navEl = _el('onboard-bottom-nav');
    if (navEl) navEl.style.display = 'none';
    const headerEl = _el('onboard-step-header');
    if (headerEl) headerEl.style.display = 'none';
    const dotsEl = _el('onboard-dots');
    if (dotsEl) dotsEl.style.display = 'none';

    // Show completion screen
    const completeEl = _el('onboard-complete');
    if (completeEl) {
      completeEl.classList.add('active');
      completeEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  async function _checkSharedKeyAvailability() {
    try {
      const profile = UniOrg.profile.get();
      if (!profile.institutionId) {
        const sharedOpt = _el('mode-shared-option');
        if (sharedOpt) sharedOpt.style.opacity = '0.4';
        return;
      }

      const sb = _getSupabase();
      if (!sb) return;

      const { data } = await sb
        .from('institutions')
        .select('mode')
        .eq('id', profile.institutionId)
        .single();

      if (data && data.mode !== 'team_shared') {
        const sharedOpt = _el('mode-shared-option');
        if (sharedOpt) {
          sharedOpt.style.opacity = '0.4';
          const desc = sharedOpt.querySelector('.onboard-mode-desc');
          if (desc) desc.textContent = 'Not enabled for your institution.';
          const input = sharedOpt.querySelector('input[type="radio"]');
          if (input) input.disabled = true;
        }
      }
    } catch (_) { /* non-fatal */ }
  }

  function _getInitials(name) {
    const parts = name.trim().split(/\s+/);
    if (parts.length >= 2) return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
    return name.slice(0, 2).toUpperCase();
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  COMPLETE ONBOARDING + NAVIGATE
  // ══════════════════════════════════════════════════════════════════════════

  async function _completeOnboarding() {
    const modeEl = _qs('input[name="onboardMode"]:checked');
    if (!modeEl) {
      const errEl = _el('ob-mode-error');
      if (errEl) errEl.classList.remove('hidden');
      return;
    }
    const mode = modeEl.value;

    const btn = _el('ob-complete-continue');
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Saving…';
    }

    try {
      UniOrg.profile.completeOnboarding(mode);

      // Push to Supabase
      if (UniOrg.api && UniOrg.api.userProfile) {
        await UniOrg.api.userProfile.push();
      }

      if (_editMode || _modeOnly) {
        _editMode = false; _modeOnly = false;
        if (btn) { btn.disabled = false; _updateCompleteButton(); }
        // Back to the dashboard, or to API setup if the chosen mode needs a
        // key that has not been saved yet.
        if (UniOrg.router && UniOrg.router.startRoute) UniOrg.router.startRoute();
        else _go('dashboard');
      } else {
        // AI uses UniOrg's shared key on the server: straight to the dashboard.
        _go('dashboard');
      }

    } catch (err) {
      console.error('[UniOrg.onboard] Complete onboarding error:', err);
      if (btn) {
        btn.disabled = false;
        _updateCompleteButton();
      }
      _showStepError('Could not save your profile. Please check your connection and try again.');
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  SKIP TO END
  //  Saves all steps with partial data — never blocks completion.
  // ══════════════════════════════════════════════════════════════════════════

  async function _skipToEnd() {
    // Save each step silently
    for (let s = 1; s <= TOTAL_STEPS; s++) {
      try {
        if (_savers[s]) _savers[s]();
      } catch (e) { /* partial data is ok */ }
    }
    _showCompletionScreen();
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  BIND ALL EVENTS
  // ══════════════════════════════════════════════════════════════════════════

  function _bindEvents() {
    // Continue button
    const continueBtn = _el('onboard-continue-btn');
    if (continueBtn) continueBtn.addEventListener('click', _advance);

    // Back button
    const backBtn = _el('onboard-back-btn');
    if (backBtn) backBtn.addEventListener('click', _goBack);

    // Skip button
    const skipBtn = _el('onboard-skip-btn');
    if (skipBtn) skipBtn.addEventListener('click', _skipToEnd);

    // Complete / continue on completion screen
    const completeContinue = _el('ob-complete-continue');
    if (completeContinue) completeContinue.addEventListener('click', _completeOnboarding);

    // Mode selection — clear error on change
    _qsa('input[name="onboardMode"]').forEach(radio => {
      radio.addEventListener('change', () => {
        const errEl = _el('ob-mode-error');
        if (errEl) errEl.classList.add('hidden');
      });
    });

    // Department → load programmes
    const deptSel = _el('ob-department');
    if (deptSel) {
      deptSel.addEventListener('change', () => {
        if (deptSel.value === '__manual__') {
          _populateDepartmentFallback();
          const t = _el('ob-department-text');
          if (t) t.focus();
        } else if (deptSel.value) {
          _loadProgrammes(deptSel.value);
        }
        _clearFieldErr('ob-department', 'ob-department-err');
      });
    }

    const progSel = _el('ob-programme');
    if (progSel) {
      progSel.addEventListener('change', () => {
        if (progSel.value === '__manual__') {
          _populateProgrammeFallback();
          const t = _el('ob-programme-text');
          if (t) t.focus();
        }
        _clearFieldErr('ob-programme', 'ob-programme-err');
      });
    }

    // Full name — clear error on input
    const nameEl = _el('ob-full-name');
    if (nameEl) {
      nameEl.addEventListener('input', () => _clearFieldErr('ob-full-name', 'ob-full-name-err'));
    }

    // Keyboard: Enter in single-line fields advances step
    _qsa('.onboard-panel input[type="text"], .onboard-panel input[type="tel"], .onboard-panel input[type="email"]')
      .forEach(input => {
        if (input.classList.contains('onboard-tag-input')) return; // tag inputs handle Enter themselves
        input.addEventListener('keydown', e => {
          if (e.key === 'Enter') {
            e.preventDefault();
            _advance();
          }
        });
      });
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  RESUME FROM SAVED STEP
  // ══════════════════════════════════════════════════════════════════════════

  function _resumeFromProfile() {
    const profile = UniOrg.profile.get();
    const savedStep = Math.min(
      Math.max(profile.onboardingStep || 1, 1),
      TOTAL_STEPS
    );

    // If jumping past step 1, hide all panels except target
    if (savedStep > 1) {
      for (let s = 1; s <= TOTAL_STEPS; s++) {
        const panel = _el(`onboard-panel-${s}`);
        if (!panel) continue;
        panel.classList.remove('active');
      }
      const targetPanel = _el(`onboard-panel-${savedStep}`);
      if (targetPanel) targetPanel.classList.add('active');
    }

    _currentStep = savedStep;
    _updateProgressUI(_currentStep);

    // Prefill all steps with saved data
    _prefillStep1(profile);
    _prefillStep2(profile);
    _prefillStep3(profile);
    _prefillStep4(profile);
    _prefillStep5(profile);

    // If step 2 is active, load departments
    if (_currentStep === 2) {
      _loadDepartments();
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  INIT
  // ══════════════════════════════════════════════════════════════════════════

  let _bound = false;

  /**
   * Set up the onboarding page. Safe to call on every visit: event handlers
   * are bound once, and the fields are refilled from the saved profile each
   * time (so a second sign-in, or "Edit profile", shows the right values).
   * @param {{edit?:boolean, mode?:boolean}} [opts]
   *   edit: start at step 1 to change the profile, then return to the dashboard.
   *   mode: open the "how will you use UniOrg" choice directly.
   */
  function init(opts) {
    opts = opts || {};
    const profile = UniOrg.profile.get();

    const emailEl = _el('ob-email');
    if (emailEl) emailEl.value = profile.email || '';

    if (!_bound) {
      _tagAliases      = _makeTagInput('ob-aliases-wrap',       'ob-aliases-input',       profile.aliases || []);
      _tagSubjects     = _makeTagInput('ob-subjects-wrap',      'ob-subjects-input',      profile.subjects || []);
      _tagCodes        = _makeTagInput('ob-codes-wrap',         'ob-codes-input',         profile.courseCodes || []);
      _tagCollabs      = _makeTagInput('ob-collaborators-wrap', 'ob-collaborators-input', profile.intelligence?.collaborators || []);
      _tagRecurring    = _makeTagInput('ob-recurring-wrap',     'ob-recurring-input',     profile.intelligence?.recurringTasks || []);
      _tagExtraAliases = _makeTagInput('ob-extra-aliases-wrap', 'ob-extra-aliases-input', profile.intelligence?.additionalAliases || []);

      _bindResponsibilities();
      _bindSemesters();
      _bindEvents();
      _bound = true;
    } else {
      // Refill tag inputs from the profile (it may belong to another sign-in)
      if (_tagAliases)      _tagAliases.values      = [...(profile.aliases || [])];
      if (_tagSubjects)     _tagSubjects.values     = [...(profile.subjects || [])];
      if (_tagCodes)        _tagCodes.values        = [...(profile.courseCodes || [])];
      if (_tagCollabs)      _tagCollabs.values      = [...(profile.intelligence?.collaborators || [])];
      if (_tagRecurring)    _tagRecurring.values    = [...(profile.intelligence?.recurringTasks || [])];
      if (_tagExtraAliases) _tagExtraAliases.values = [...(profile.intelligence?.additionalAliases || [])];
    }

    _editMode = !!opts.edit;
    _resetScreens();
    _updateRespCount();

    if (opts.mode) {
      _modeOnly = true;
      _resumeFromProfile();
      _selectSavedMode();
      _showCompletionScreen();
    } else {
      _modeOnly = false;
      if (opts.edit) UniOrg.profile.update({ onboardingStep: 1 }, { silent: true });
      _resumeFromProfile();
    }
    _updateCompleteButton();
  }

  // Put the page back to "steps showing, completion screen hidden".
  function _resetScreens() {
    const completeEl = _el('onboard-complete');
    if (completeEl) completeEl.classList.remove('active');
    const navEl = _el('onboard-bottom-nav');
    if (navEl) navEl.style.display = '';
    const headerEl = _el('onboard-step-header');
    if (headerEl) headerEl.style.display = '';
    const dotsEl = _el('onboard-dots');
    if (dotsEl) dotsEl.style.display = '';
    const btn = _el('ob-complete-continue');
    if (btn) btn.disabled = false;
  }

  function _selectSavedMode() {
    const mode = UniOrg.profile.get().mode;
    if (!mode) return;
    const radio = _qs(`input[name="onboardMode"][value="${mode}"]`);
    if (radio) radio.checked = true;
  }

  // Label of the button on the completion screen, which depends on where it leads.
  function _updateCompleteButton() {
    const btn = _el('ob-complete-continue');
    if (!btn) return;
    btn.textContent = (_editMode || _modeOnly) ? 'Save and return to dashboard →' : 'Go to my dashboard →';
  }

  let _editMode = false;
  let _modeOnly = false;

  // ══════════════════════════════════════════════════════════════════════════
  //  PUBLIC INTERFACE
  // ══════════════════════════════════════════════════════════════════════════

  const onboardUI = {
    init,
    /** Programmatically jump to a specific step (1–5). */
    goToStep(step) {
      if (step < 1 || step > TOTAL_STEPS) return;
      const prev = _currentStep;
      _currentStep = step;
      _transitionToStep(prev, step);
      _updateProgressUI(step);
    },
  };

  UniOrg.onboardUI = onboardUI;

  // Auto-init if onboard HTML is already in DOM
  if (document.getElementById('page-onboard') || document.getElementById('onboard-panel-1')) {
    init();
  }

  UniOrg.events.emit('onboard:ready', {});

})();
