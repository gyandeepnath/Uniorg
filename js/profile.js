/**
 * UniOrg — profile.js
 * ====================
 * First script loaded. Everything depends on this.
 *
 * Creates:
 *   window.UniOrg            — global namespace
 *   UniOrg.events            — event bus (on / off / emit)
 *   UniOrg.profile           — live user profile object
 *   UniOrg.version           — from UNIORG_CONFIG
 *
 * Profile matches all 5 onboarding steps exactly.
 * Loads from localStorage on init.
 * Saves to localStorage on every update.
 */

(function () {
  'use strict';

  // ── Guard: config must be loaded first ──────────────────────────────────
  if (typeof UNIORG_CONFIG === 'undefined') {
    console.error('[UniOrg] config.js must be loaded before profile.js');
    return;
  }

  // ── Prevent double-init ──────────────────────────────────────────────────
  if (window.UniOrg) {
    console.warn('[UniOrg] profile.js already initialised — skipping');
    return;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  EVENT BUS
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Lightweight pub/sub event bus.
   * Usage:
   *   UniOrg.events.on('sync:complete', handler)
   *   UniOrg.events.emit('sync:complete', { count: 4 })
   *   UniOrg.events.off('sync:complete', handler)
   */
  const _listeners = {};

  const events = {
    /**
     * Subscribe to an event.
     * @param {string} event
     * @param {Function} handler
     */
    on(event, handler) {
      if (typeof handler !== 'function') {
        console.warn(`[UniOrg.events] handler for "${event}" is not a function`);
        return;
      }
      if (!_listeners[event]) _listeners[event] = [];
      // Prevent duplicate subscriptions for the same handler
      if (!_listeners[event].includes(handler)) {
        _listeners[event].push(handler);
      }
    },

    /**
     * Unsubscribe from an event.
     * @param {string} event
     * @param {Function} handler
     */
    off(event, handler) {
      if (!_listeners[event]) return;
      _listeners[event] = _listeners[event].filter(h => h !== handler);
    },

    /**
     * Emit an event to all subscribers.
     * @param {string} event
     * @param {*} data
     */
    emit(event, data) {
      if (!_listeners[event]) return;
      // Iterate a copy so handlers can safely call off() during emission
      [..._listeners[event]].forEach(handler => {
        try {
          handler(data);
        } catch (err) {
          console.error(`[UniOrg.events] Error in handler for "${event}":`, err);
        }
      });
    },

    /**
     * Subscribe to an event exactly once.
     * @param {string} event
     * @param {Function} handler
     */
    once(event, handler) {
      const wrapper = (data) => {
        handler(data);
        this.off(event, wrapper);
      };
      this.on(event, wrapper);
    },
  };

  // ══════════════════════════════════════════════════════════════════════════
  //  PROFILE SCHEMA
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Returns a blank profile object with every field the app ever needs.
   * Matches the 5 onboarding steps exactly.
   * All fields explicitly present — no undefined surprises later.
   */
  function _blankProfile() {
    return {
      // ── Meta ──────────────────────────────────────────────────────────────
      id:                   null,   // Supabase auth UUID, set after login
      institutionId:        null,
      departmentId:         null,
      programmeId:          null,
      role:                 'user', // 'user' | 'institution_admin'
      onboardingComplete:   false,
      onboardingStep:       1,      // resume from here on return visit
      mode:                 null,   // 'personal' | 'team_individual' | 'team_shared'
      createdAt:            null,
      updatedAt:            null,

      // ── Step 1 — Identity ─────────────────────────────────────────────────
      title:                '',     // 'Mr' | 'Ms' | 'Mrs' | 'Dr' | 'Prof'
      fullName:             '',
      employeeId:           '',
      email:                '',     // pre-filled from auth, not editable
      phone:                '',
      aliases:              [],     // ['G. Nath', 'Gyandeep', 'Mr. Nath', …]

      // ── Step 2 — Department and Course ────────────────────────────────────
      department:           '',     // display name
      programme:            '',     // display name
      semestersTaught:      [],     // ['1st', '2nd', '4th', …]
      subjects:             [],     // ['Clinical Optics', 'Contact Lens', …]
      courseCodes:          [],     // ['BOPT401', 'MOPT201', …]

      // ── Step 3 — Responsibilities ─────────────────────────────────────────
      responsibilities: {
        teaching:               false,
        examinationDuty:        false,
        invigilation:           false,
        administrativeWork:     false,
        coordination:           false,
        studentManagement:      false,
        mentorship:             false,
        crossDepartmental:      false,
        syllabusManagement:     false,
        batchManagement:        false,
        classManagement:        false,
        internalMarks:          false,
        attendance:             false,
        vivaConducting:         false,
        practicalSupervision:   false,
        questionPaperSetting:   false,
        resultCompilation:      false,
        externalExaminerHosting:false,
        feeCollectionDuty:      false,
        timetableCoordination:  false,
        committeeMembership:    false,
      },

      // ── Step 4 — Preferences ──────────────────────────────────────────────
      preferences: {
        taskPriorityOrder:    'deadline',  // 'deadline' | 'urgency' | 'type'
        reminderLeadTime:     '24h',       // '1h' | '6h' | '24h' | '48h' | '1w'
        crossDeptVisibility:  'department',// 'private' | 'department' | 'programme' | 'institution'
        notifications: {
          email:              true,
          push:               false,
          inApp:              true,
        },
      },

      // ── Step 5 — Intelligence ─────────────────────────────────────────────
      intelligence: {
        weeklyRhythm:         '',   // free text: "Mondays are light, Thursdays are heavy"
        collaborators:        [],   // names of regular collaborators
        recurringTasks:       [],   // things that happen every semester
        additionalAliases:    [],   // extra name forms found in documents
      },

      // ── API key (Personal mode only — never logged) ───────────────────────
      // Stored in localStorage only. Never sent to Supabase from here.
      apiKey:               null,

      // ── Team Individual API key reference ────────────────────────────────
      // Stores the key (or future Vault secret UUID) in user_profiles.api_key_ref.
      // Written by api-setup.js _saveKeyToSupabase(). Read by Edge Function.
      apiKeyRef:            null,

      // ── Computed / cached (not saved to Supabase) ─────────────────────────
      _institutionName:     '',
      _departmentName:      '',
      _programmeName:       '',
    };
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  PERSISTENCE
  // ══════════════════════════════════════════════════════════════════════════

  const PROFILE_KEY  = 'uniorg_profile';
  const VERSION_KEY  = 'uniorg_profile_version';
  const PROFILE_VER  = '1'; // bump when schema changes to force re-onboard

  /**
   * Load profile from localStorage.
   * Returns a merged object so new schema fields are always present
   * even if the stored profile is from an older build.
   */
  function _loadFromStorage() {
    try {
      const storedVer = localStorage.getItem(VERSION_KEY);
      const raw       = localStorage.getItem(PROFILE_KEY);

      if (!raw) return _blankProfile();

      // Version mismatch → wipe and start fresh
      if (storedVer !== PROFILE_VER) {
        console.info('[UniOrg] Profile schema version changed — clearing stored profile');
        localStorage.removeItem(PROFILE_KEY);
        localStorage.removeItem(VERSION_KEY);
        return _blankProfile();
      }

      const stored = JSON.parse(raw);
      // Deep-merge: blank profile as base, stored values on top
      // This ensures new fields added to _blankProfile() are always present
      return _deepMerge(_blankProfile(), stored);
    } catch (err) {
      console.warn('[UniOrg] Could not load profile from localStorage:', err);
      return _blankProfile();
    }
  }

  /**
   * Save current profile to localStorage.
   * Called automatically by profile.update().
   */
  function _saveToStorage(profileData) {
    try {
      // Never persist the raw API key in the profile blob
      // It lives under a separate localStorage key managed by api-setup.js
      const toStore = Object.assign({}, profileData);
      delete toStore.apiKey;

      localStorage.setItem(PROFILE_KEY, JSON.stringify(toStore));
      localStorage.setItem(VERSION_KEY, PROFILE_VER);
    } catch (err) {
      console.warn('[UniOrg] Could not save profile to localStorage:', err);
    }
  }

  /**
   * Simple deep-merge utility.
   * Objects are merged recursively.
   * Primitives and arrays: source overwrites target.
   */
  function _deepMerge(target, source) {
    if (!source || typeof source !== 'object') return target;

    const result = Object.assign({}, target);
    for (const key of Object.keys(source)) {
      if (
        source[key] !== null &&
        typeof source[key] === 'object' &&
        !Array.isArray(source[key]) &&
        typeof target[key] === 'object' &&
        !Array.isArray(target[key]) &&
        target[key] !== null
      ) {
        result[key] = _deepMerge(target[key], source[key]);
      } else {
        result[key] = source[key];
      }
    }
    return result;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  PROFILE API
  // ══════════════════════════════════════════════════════════════════════════

  // Load saved profile (or blank) on init
  let _profile = _loadFromStorage();

  const profile = {
    // ── Accessors ──────────────────────────────────────────────────────────

    /** Get a copy of the current profile. */
    get() {
      return Object.assign({}, _profile);
    },

    /** Get a single field value. */
    getField(key) {
      return _profile[key];
    },

    // ── Mutators ───────────────────────────────────────────────────────────

    /**
     * Update profile with partial data.
     * Performs a shallow merge at the top level and deep merge for
     * nested objects (responsibilities, preferences, intelligence).
     * Saves to localStorage and emits 'profile:updated'.
     *
     * @param {Object} changes — partial profile data
     * @param {Object} [opts]
     * @param {boolean} [opts.silent] — skip event emission (for internal use)
     */
    update(changes, opts = {}) {
      const prev = Object.assign({}, _profile);
      _profile = _deepMerge(_profile, changes);
      _profile.updatedAt = new Date().toISOString();

      _saveToStorage(_profile);

      if (!opts.silent) {
        events.emit('profile:updated', { profile: _profile, changes, prev });
      }
    },

    /**
     * Set the authenticated user's ID and email from Supabase auth.
     * Called by auth.js after successful login/signup.
     */
    setAuthUser(user) {
      if (!user || !user.id) return;
      // A different account signed in on this device: never carry the previous
      // person's profile, tasks or API key over to the new account.
      if (_profile.id && _profile.id !== user.id) {
        const prevId = _profile.id;
        _profile = _blankProfile();
        _saveToStorage(_profile);
        try {
          if (window.UniOrg && UniOrg.sync) {
            if (UniOrg.sync.clearLocalDB) UniOrg.sync.clearLocalDB();
            if (UniOrg.sync.clearQueue)   UniOrg.sync.clearQueue();
          }
          localStorage.removeItem('uniorg_api_key');
        } catch (_) {}
        events.emit('profile:user-switched', { from: prevId, to: user.id });
      }
      this.update({
        id:        user.id,
        email:     user.email,
        createdAt: user.created_at || new Date().toISOString(),
      }, { silent: true });
      events.emit('profile:auth-set', { userId: user.id });
    },

    /**
     * Mark onboarding complete and set final mode.
     */
    completeOnboarding(mode) {
      const wasComplete = _profile.onboardingComplete === true;
      const prevMode    = _profile.mode;
      this.update({
        onboardingComplete: true,
        mode: mode,
      });
      events.emit('profile:onboarding-complete', { mode, prevMode, wasComplete });
    },

    /**
     * Clear profile entirely (on logout).
     * Does NOT clear the API key stored separately.
     */
    clear() {
      const userId = _profile.id;
      _profile = _blankProfile();
      try {
        localStorage.removeItem(PROFILE_KEY);
        localStorage.removeItem(VERSION_KEY);
      } catch (err) {
        console.warn('[UniOrg] Could not clear profile from localStorage:', err);
      }
      events.emit('profile:cleared', { userId });
    },

    // ── Computed helpers ───────────────────────────────────────────────────

    /** True if the user has completed all 5 onboarding steps. */
    isComplete() {
      return _profile.onboardingComplete === true;
    },

    /** True if a Supabase user ID is present (i.e. logged in). */
    isAuthenticated() {
      return !!_profile.id;
    },

    /**
     * Returns the display name for use in the UI.
     * Falls back gracefully through available fields.
     */
    displayName() {
      if (_profile.fullName) return _profile.fullName;
      if (_profile.email)    return _profile.email.split('@')[0];
      return 'User';
    },

    /**
     * Returns an array of all name aliases for use in extraction prompts.
     * Combines aliases from Steps 1 and 5.
     */
    allAliases() {
      const step1 = Array.isArray(_profile.aliases)              ? _profile.aliases              : [];
      const step5 = Array.isArray(_profile.intelligence?.additionalAliases) ? _profile.intelligence.additionalAliases : [];
      // Always include the full name itself
      const names = [_profile.fullName, ...step1, ...step5].filter(Boolean);
      return [...new Set(names)];
    },

    /**
     * Returns an array of active responsibility keys.
     */
    activeResponsibilities() {
      return Object.entries(_profile.responsibilities || {})
        .filter(([, active]) => active)
        .map(([key]) => key);
    },

    // ── API key helpers (Personal mode) ───────────────────────────────────
    // The key is stored separately in localStorage, not in the profile blob.

    /** Save the personal API key to localStorage. */
    saveApiKey(key) {
      try {
        localStorage.setItem('uniorg_api_key', key);
        events.emit('profile:apikey-saved', {});
      } catch (err) {
        console.warn('[UniOrg] Could not save API key:', err);
      }
    },

    /** Retrieve the personal API key from localStorage. */
    getApiKey() {
      try {
        return localStorage.getItem('uniorg_api_key');
      } catch {
        return null;
      }
    },

    /** Remove the personal API key from localStorage. */
    clearApiKey() {
      try {
        localStorage.removeItem('uniorg_api_key');
        events.emit('profile:apikey-cleared', {});
      } catch (err) {
        console.warn('[UniOrg] Could not clear API key:', err);
      }
    },

    /** True if a personal API key is stored. */
    hasApiKey() {
      return !!this.getApiKey();
    },
  };

  // ══════════════════════════════════════════════════════════════════════════
  //  SHARED SUPABASE CLIENT
  //  One client for the whole page. Separate clients each start their own
  //  auth listener on the same storage key, which races on token refresh and
  //  on reading the session from a sign-in / password-reset link.
  // ══════════════════════════════════════════════════════════════════════════

  // What the address bar said when the page opened. Read before supabase-js
  // starts, because it removes the sign-in details from the address. Used to
  // open the "choose a new password" form after a reset email, and to show a
  // clear message when an email link or Google/Microsoft sign-in failed.
  const landing = (function readLanding() {
    const out = { type: null, recovery: false, error: null };
    try {
      const hash  = new URLSearchParams((window.location.hash || '').replace(/^#/, ''));
      const query = new URLSearchParams(window.location.search || '');
      const get = k => hash.get(k) || query.get(k);
      out.type = get('type');
      // ?reset=1 came from the reset emails of earlier versions
      out.recovery = out.type === 'recovery' || query.get('reset') === '1';
      const err  = get('error_description') || get('error');
      const code = get('error_code') || '';
      if (err) {
        out.recovery = false;
        out.error = (code === 'otp_expired' || /expired|invalid/i.test(err))
          ? 'That email link has expired or was already used. Please request a new one.'
          : 'Sign-in did not finish: ' + String(err).replace(/\+/g, ' ');
      }
    } catch (_) {}
    return out;
  })();

  let _sbClient = null;

  function getSupabase() {
    if (_sbClient) return _sbClient;
    if (typeof window === 'undefined' || !window.supabase || !window.supabase.createClient) return null;
    _sbClient = window.supabase.createClient(
      UNIORG_CONFIG.supabaseUrl,
      UNIORG_CONFIG.supabaseKey,
      { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true } }
    );
    return _sbClient;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  LOCAL DATES
  //  Deadlines are calendar dates in the user's own time zone. toISOString()
  //  gives the UTC date, which is a day off for part of every day in India
  //  (before 5:30 AM) and shifts any local-midnight Date back one day.
  //  Every "what date is it / what date is this" question goes through here.
  // ══════════════════════════════════════════════════════════════════════════

  function _pad2(n) { return (n < 10 ? '0' : '') + n; }

  const dates = {
    /** YYYY-MM-DD of a Date (default now) in local time. */
    iso(d) {
      d = d || new Date();
      return d.getFullYear() + '-' + _pad2(d.getMonth() + 1) + '-' + _pad2(d.getDate());
    },
    /** Today's local date as YYYY-MM-DD. */
    today() { return dates.iso(new Date()); },
    /** Local-midnight Date for a YYYY-MM-DD string (null if malformed). */
    parse(iso) {
      const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
      if (!m) return null;
      return new Date(+m[1], +m[2] - 1, +m[3]);
    },
    /** YYYY-MM-DD shifted by n calendar days. */
    addDays(iso, n) {
      const d = dates.parse(iso);
      if (!d) return iso;
      d.setDate(d.getDate() + n);
      return dates.iso(d);
    },
    /** YYYY-MM-DD of the Monday of the week containing iso. */
    weekStart(iso) {
      const d = dates.parse(iso) || new Date();
      const day = d.getDay();
      d.setDate(d.getDate() + (day === 0 ? -6 : 1 - day));
      return dates.iso(d);
    },
  };

  // ══════════════════════════════════════════════════════════════════════════
  //  ASSEMBLE GLOBAL NAMESPACE
  // ══════════════════════════════════════════════════════════════════════════

  window.UniOrg = {
    version:  UNIORG_CONFIG.version,
    config:   UNIORG_CONFIG,
    events:   events,
    profile:  profile,
    getSupabase: getSupabase,
    landing: landing,
    dates:   dates,

    // Placeholders — filled in by subsequent scripts as they load.
    // Listed here so any script can safely check `typeof UniOrg.sync`
    // without a reference error.
    sync:         null,
    api:          null,
    extractor:    null,
    excel:        null,
    changelog:    null,
    manualEntry:  null,
    meUI:         null,
    dashboardUI:  null,
    authUI:       null,
    onboardUI:    null,
    apiSetupUI:   null,
    router:       null,
  };

  // ── Emit ready event after all synchronous setup is complete ──────────────
  // Other scripts use this to know the namespace is safe to use.
  // (They should listen on DOMContentLoaded which fires after all sync scripts.)
  events.emit('profile:ready', { profile: _profile });

  console.info(
    `%c◈ UniOrg v${UNIORG_CONFIG.version} — profile.js ready`,
    'color:#c9a84c;font-weight:bold'
  );

})();
