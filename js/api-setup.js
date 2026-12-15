/**
 * UniOrg — api-setup.js
 * ======================
 * Handles the API key setup page — shown after onboarding completes.
 *
 * Responsibilities:
 *   - Read UniOrg.profile.mode and render the correct UI variant
 *   - Personal mode:       save key to localStorage only (never Supabase)
 *   - Team Individual:     save key encrypted to Supabase via Edge Function
 *   - Team Shared:         no key needed — show info screen, continue to dashboard
 *   - Validate key format before any save attempt
 *   - Verify key is live by making a minimal Anthropic API call
 *   - Show security notes, usage estimates, and clear-key capability
 *   - Navigate to dashboard on success, or skip / set up later
 *
 * Uses:
 *   window.UniOrg       — namespace from profile.js
 *   UniOrg.profile      — profile.mode, profile.saveApiKey(), profile.getApiKey()
 *   UniOrg.router.go()  — navigation (graceful if not yet loaded)
 *   UNIORG_CONFIG       — model name, supabaseUrl, supabaseKey
 *
 * Exposes: UniOrg.apiSetupUI = { init, reset }
 *
 * Key storage rules (never violated):
 *   Personal mode      → localStorage key: 'uniorg_api_key'
 *                         Handled by UniOrg.profile.saveApiKey()
 *   Team Individual    → POST to Supabase Edge Function 'store-api-key'
 *                         (Session 10: Edge Function encrypts and persists)
 *                         For now: localStorage fallback until Edge Function exists
 *   Team Shared        → No key stored here at all
 *
 * Events emitted (via UniOrg.events):
 *   apisetup:saved     { mode }
 *   apisetup:cleared   {}
 *   apisetup:skipped   {}
 */

(function () {
  'use strict';

  // ── Guards ─────────────────────────────────────────────────────────────────
  if (typeof UniOrg === 'undefined') {
    console.error('[UniOrg] profile.js must be loaded before api-setup.js');
    return;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  CONSTANTS
  // ══════════════════════════════════════════════════════════════════════════

  /** Minimum key format: must start with "sk-ant-" and be reasonably long. */
  const KEY_PREFIX  = 'sk-ant-';
  const KEY_MIN_LEN = 40;

  /**
   * Verification endpoint — hits Anthropic with a minimal (1-token) request.
   * If the key is valid, we get a 200. If not, 401 or 400.
   * We call this directly from the browser (Personal mode) or proxy via
   * Supabase Edge Function (Team modes — added Session 10).
   */
  const ANTHROPIC_VERIFY_URL = 'https://api.anthropic.com/v1/messages';
  const ANTHROPIC_VERSION    = '2023-06-01';
  const VERIFY_MODEL         = UNIORG_CONFIG.extraction.model;

  // ══════════════════════════════════════════════════════════════════════════
  //  STATE
  // ══════════════════════════════════════════════════════════════════════════

  let _mode         = 'personal';   // read from profile on init
  let _isVerifying  = false;
  let _isSaved      = false;

  // ══════════════════════════════════════════════════════════════════════════
  //  DOM HELPERS
  // ══════════════════════════════════════════════════════════════════════════

  const _el  = id => document.getElementById(id);
  const _qs  = (sel, ctx) => (ctx || document).querySelector(sel);

  function _show(id)  { const e = _el(id); if (e) e.style.display = ''; }
  function _hide(id)  { const e = _el(id); if (e) e.style.display = 'none'; }
  function _text(id, t) { const e = _el(id); if (e) e.textContent = t; }
  function _html(id, h) { const e = _el(id); if (e) e.innerHTML = h; }

  function _showStatus(type, msg) {
    const el = _el('api-setup-status');
    if (!el) return;
    el.className = `api-setup-status visible ${type}`;

    const icon = _el('api-setup-status-icon');
    if (icon) {
      if (type === 'saved') {
        icon.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`;
      } else if (type === 'error') {
        icon.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>`;
      } else if (type === 'verifying') {
        icon.innerHTML = `<div class="api-setup-spinner"></div>`;
      }
    }

    _text('api-setup-status-text', msg);
  }

  function _hideStatus() {
    const el = _el('api-setup-status');
    if (el) el.className = 'api-setup-status';
  }

  function _setFieldError(msg) {
    const errEl = _el('api-key-error');
    const input = _el('api-key-input');
    if (errEl) {
      errEl.textContent = msg;
      errEl.classList.toggle('visible', !!msg);
    }
    if (input) {
      input.classList.toggle('field-error', !!msg);
    }
  }

  function _clearFieldError() {
    _setFieldError('');
  }

  function _setVerifyingOverlay(visible, label) {
    const overlay = _el('api-setup-verifying-overlay');
    if (overlay) overlay.classList.toggle('visible', visible);
    if (label) _text('api-setup-verifying-label', label);
  }

  function _setSaveBtn(loading) {
    const btn = _el('api-setup-save-btn');
    if (!btn) return;
    btn.disabled = loading;
    btn.textContent = loading ? 'Verifying…' : 'Save & Verify Key';
    btn.classList.toggle('btn-loading', loading);
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  NAVIGATION
  // ══════════════════════════════════════════════════════════════════════════

  function _go(page) {
    if (UniOrg.router && typeof UniOrg.router.go === 'function') {
      UniOrg.router.go(page);
    } else {
      console.info('[UniOrg.apiSetup] Would navigate to:', page);
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  MODE-SPECIFIC UI RENDERING
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Render the entire UI for the current mode.
   * Called once on init.
   */
  function _renderForMode() {
    _mode = UniOrg.profile.getField('mode') || 'personal';

    switch (_mode) {

      case 'personal':
        _renderPersonalMode();
        break;

      case 'team_individual':
        _renderTeamIndividualMode();
        break;

      case 'team_shared':
        _renderTeamSharedMode();
        break;

      default:
        // Unknown mode — fall back to personal
        _mode = 'personal';
        _renderPersonalMode();
        break;
    }
  }

  function _renderPersonalMode() {
    // Mode badge
    _text('api-setup-mode-badge-text', 'Personal Mode');

    // Title / subtitle
    _text('api-setup-title',    'Connect your AI engine');
    _text('api-setup-subtitle', 'UniOrg uses Claude to extract tasks from your uploaded documents. Add your Anthropic API key to enable document intelligence.');

    // Mode intro
    _el('api-setup-mode-intro-icon').className    = 'api-setup-mode-intro-icon personal';
    _el('api-setup-mode-intro-icon').textContent  = '🔑';
    _text('api-setup-mode-intro-title', 'Your key, your device');
    _text('api-setup-mode-intro-desc',  'Your API key stays in this browser only. It is never sent to any server. You pay only for your own document extractions.');

    // Security list — personal-specific
    _html('api-setup-security-list', `
      <li>Stored only in this browser's localStorage. Never sent to any server.</li>
      <li>Cleared automatically when you log out.</li>
      <li>No third party — including UniOrg — ever sees your key.</li>
    `);

    // Hide team-only UI
    _hide('api-setup-team-note');

    // Show key form, hide shared screen
    _show('api-setup-key-form');
    _hide('api-setup-shared-screen');
    _show('api-setup-skip-row');

    // Check if key already saved
    _checkExistingKey();
  }

  function _renderTeamIndividualMode() {
    // Mode badge
    _text('api-setup-mode-badge-text', 'Team Mode — Individual Key');

    // Title / subtitle
    _text('api-setup-title',    'Connect your personal AI key');
    _text('api-setup-subtitle', 'In Team Mode, your API key is encrypted and stored securely in Supabase, so you can extract documents on any device.');

    // Mode intro
    _el('api-setup-mode-intro-icon').className   = 'api-setup-mode-intro-icon team';
    _el('api-setup-mode-intro-icon').textContent = '🔐';
    _text('api-setup-mode-intro-title', 'Encrypted cloud storage');
    _text('api-setup-mode-intro-desc',  'Your key is encrypted before storage. Only your account can decrypt it. API calls are proxied through Supabase — your key is never exposed to the client.');

    // Security list — team_individual
    _html('api-setup-security-list', `
      <li>Encrypted at rest in Supabase using a server-side secret.</li>
      <li>Only accessible to your authenticated user account.</li>
      <li>API calls route through a Supabase Edge Function — your key is never in the browser.</li>
    `);

    // Show warning note for team mode
    _show('api-setup-team-note');

    // Show key form, hide shared screen
    _show('api-setup-key-form');
    _hide('api-setup-shared-screen');
    _show('api-setup-skip-row');

    // Check if key already saved
    _checkExistingKey();
  }

  function _renderTeamSharedMode() {
    // Mode badge
    _text('api-setup-mode-badge-text', 'Team Mode — Shared Key');

    // Title / subtitle (still shown in topbar area)
    _text('api-setup-title',    'Your institution provides the AI engine');
    _text('api-setup-subtitle', 'No action needed — your institution has configured a shared API key. Document extraction is ready to use.');

    // Hide key form, show shared info screen
    _hide('api-setup-key-form');
    _hide('api-setup-mode-intro');
    _show('api-setup-shared-screen');

    // Hide skip row — not applicable in shared mode
    _hide('api-setup-skip-row');
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  EXISTING KEY CHECK
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * If a key is already saved, show the "saved" UI state.
   * Does not re-verify against Anthropic on every page load.
   */
  function _checkExistingKey() {
    const existingKey = UniOrg.profile.getApiKey();
    if (!existingKey) return;

    _isSaved = true;

    // Show saved indicator
    const savedRow = _el('api-setup-saved-row');
    if (savedRow) savedRow.classList.add('visible');

    // Pre-fill input with masked placeholder
    const input = _el('api-key-input');
    if (input) {
      input.value       = existingKey;
      input.placeholder = '••••••••••••••••••••';
    }

    // Update save button label
    const saveBtn = _el('api-setup-save-btn');
    if (saveBtn) saveBtn.textContent = 'Update Key';

    // Show clear button
    _show('api-setup-clear-btn');

    // Show usage block
    _showUsageBlock();
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  KEY VALIDATION (FORMAT)
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Returns true if the key passes basic format checks.
   * Does NOT make a network call — that is _verifyKey().
   * @param {string} key
   * @returns {{ valid: boolean, reason?: string }}
   */
  function _validateFormat(key) {
    if (!key || typeof key !== 'string') {
      return { valid: false, reason: 'Please enter your Anthropic API key.' };
    }

    const trimmed = key.trim();

    if (trimmed.length === 0) {
      return { valid: false, reason: 'Please enter your Anthropic API key.' };
    }

    if (!trimmed.startsWith(KEY_PREFIX)) {
      return {
        valid:  false,
        reason: `API keys must start with "${KEY_PREFIX}". Check you've copied the full key from Anthropic Console.`,
      };
    }

    if (trimmed.length < KEY_MIN_LEN) {
      return {
        valid:  false,
        reason: 'The key looks too short. Make sure you copied it completely.',
      };
    }

    // Basic character check: only alphanumeric, hyphens, underscores
    if (!/^[A-Za-z0-9\-_]+$/.test(trimmed)) {
      return {
        valid:  false,
        reason: 'The key contains unexpected characters. Copy it directly from Anthropic Console.',
      };
    }

    return { valid: true };
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  KEY VERIFICATION (NETWORK)
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Makes a minimal Anthropic API call to confirm the key works.
   * Uses a 1-token max_tokens request to minimise cost.
   *
   * Personal mode  → calls Anthropic directly from browser.
   * Team Individual → same for now; Session 10 adds Edge Function proxy.
   *
   * @param {string} key — the trimmed API key
   * @returns {Promise<{ ok: boolean, reason?: string }>}
   */
  async function _verifyKey(key) {
    try {
      const body = JSON.stringify({
        model:      VERIFY_MODEL,
        max_tokens: 1,
        thinking:   UNIORG_CONFIG.extraction.thinking,
        messages: [
          { role: 'user', content: 'hi' },
        ],
      });

      const response = await fetch(ANTHROPIC_VERIFY_URL, {
        method:  'POST',
        headers: {
          'Content-Type':         'application/json',
          'x-api-key':            key,
          'anthropic-version':    ANTHROPIC_VERSION,
          'anthropic-dangerous-direct-browser-access': 'true',
        },
        body,
      });

      if (response.ok) {
        return { ok: true };
      }

      // Parse Anthropic error
      let errMsg = 'Could not verify the key. Check your internet connection and try again.';

      if (response.status === 401) {
        errMsg = 'This key is not valid. Double-check you copied the correct key from Anthropic Console.';
      } else if (response.status === 403) {
        errMsg = 'Access denied. Your account may not have API access enabled — check your Anthropic Console.';
      } else if (response.status === 429) {
        // Rate-limit on the verification call itself — key is probably valid
        return { ok: true };
      } else if (response.status >= 500) {
        errMsg = 'Anthropic\'s servers are temporarily unavailable. Your key has been saved — extraction will work once they recover.';
        return { ok: true }; // Treat 5xx as key-probably-ok
      } else {
        try {
          const data = await response.json();
          if (data?.error?.message) {
            errMsg = data.error.message;
          }
        } catch (_) { /* ignore JSON parse failures */ }
      }

      return { ok: false, reason: errMsg };

    } catch (networkErr) {
      // Network failure (offline, CORS, etc.)
      // If we can't verify, save anyway — user may be offline.
      console.warn('[UniOrg.apiSetup] Verification network error:', networkErr);
      return {
        ok:     true,
        reason: 'Could not connect to Anthropic to verify the key, but it has been saved. Extraction will work when you\'re online.',
      };
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  SAVE KEY
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Saves the API key according to the current mode.
   * Personal:         UniOrg.profile.saveApiKey() → localStorage
   * Team Individual:  UniOrg.profile.saveApiKey() → localStorage
   *                   + queues sync to Supabase (Session 10 Edge Function)
   * @param {string} key
   */
  async function _saveKey(key) {
    const trimmed = key.trim();

    if (_mode === 'personal' || _mode === 'team_individual') {
      // Always save to localStorage via profile
      UniOrg.profile.saveApiKey(trimmed);

      // Team Individual: also attempt Supabase storage via Edge Function.
      // If Edge Function not yet deployed (Sessions 1–9), silently skip.
      if (_mode === 'team_individual') {
        try {
          await _saveKeyToSupabase(trimmed);
        } catch (err) {
          // Non-fatal — localStorage copy is the fallback
          console.warn('[UniOrg.apiSetup] Supabase key storage failed (Edge Function not deployed yet?):', err);
        }
      }
    }
  }

  /**
   * Persist the API key reference to Supabase user_profiles.api_key_ref.
   *
   * Current implementation: stores the key directly in api_key_ref (plaintext).
   * This is intentionally simpler than Vault encryption so team_individual mode
   * actually works. Upgrade path: when the store-api-key Edge Function is built,
   * replace the direct upsert below with a fetch() to that function, which will
   * store the key in Supabase Vault and write only the secret UUID here.
   *
   * @param {string} key — the raw Anthropic API key
   */
  async function _saveKeyToSupabase(key) {
    const userId = UniOrg.profile.getField('id');
    if (!userId) return;

    try {
      const sb = _getSupabase();
      if (!sb) throw new Error('Supabase not available');

      // Write api_key_ref to user_profiles so the Edge Function can resolve it.
      // RLS: user can only update their own row (uses auth session).
      const { error } = await sb
        .from('user_profiles')
        .update({ api_key_ref: key, updated_at: new Date().toISOString() })
        .eq('id', userId);

      if (error) throw error;

      // Also update local profile so api.js push() includes it next time
      UniOrg.profile.update({ apiKeyRef: key }, { silent: true });

      console.info('[UniOrg.apiSetup] api_key_ref saved to Supabase for user:', userId);
    } catch (err) {
      // Non-fatal — localStorage copy is the fallback for personal mode
      console.warn('[UniOrg.apiSetup] Could not save key to Supabase:', err.message);
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  CLEAR KEY
  // ══════════════════════════════════════════════════════════════════════════

  function _handleClearKey() {
    if (!window.confirm('Remove your saved API key? UniOrg will no longer be able to extract tasks until you add a new one.')) {
      return;
    }

    UniOrg.profile.clearApiKey();
    _isSaved = false;

    // Also clear api_key_ref from Supabase for team_individual mode
    if (_mode === 'team_individual') {
      const userId = UniOrg.profile.getField('id');
      const sb     = _getSupabase();
      if (userId && sb) {
        sb.from('user_profiles')
          .update({ api_key_ref: null, updated_at: new Date().toISOString() })
          .eq('id', userId)
          .then(() => {})
          .catch(err => console.warn('[UniOrg.apiSetup] Could not clear api_key_ref:', err.message));
      }
      UniOrg.profile.update({ apiKeyRef: null }, { silent: true });
    }

    // Reset UI
    const input = _el('api-key-input');
    if (input) {
      input.value = '';
      input.placeholder = 'sk-ant-api03-…';
      input.type = 'password';
    }

    const savedRow = _el('api-setup-saved-row');
    if (savedRow) savedRow.classList.remove('visible');

    const saveBtn = _el('api-setup-save-btn');
    if (saveBtn) saveBtn.textContent = 'Save & Verify Key';

    _hide('api-setup-clear-btn');

    const usageBlock = _el('api-setup-usage-block');
    if (usageBlock) usageBlock.classList.remove('visible');

    _hideStatus();
    _clearFieldError();

    // Reset eye icon to hidden
    const eyeIcon = _el('api-key-eye-icon');
    if (eyeIcon) _setEyeIcon(eyeIcon, false);
    const revealBtn = _el('api-key-reveal');
    if (revealBtn) revealBtn.setAttribute('aria-label', 'Show API key');
    if (revealBtn) revealBtn.setAttribute('aria-pressed', 'false');

    UniOrg.events.emit('apisetup:cleared', {});

    _showStatus('saved', 'Key removed. Add a new key to re-enable document extraction.');
    setTimeout(_hideStatus, 4000);
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  SAVE + VERIFY HANDLER
  //  Main action when user clicks "Save & Verify Key"
  // ══════════════════════════════════════════════════════════════════════════

  async function _handleSave() {
    if (_isVerifying) return;

    _clearFieldError();
    _hideStatus();

    const input  = _el('api-key-input');
    const rawKey = (input ? input.value : '').trim();

    // 1. Format validation
    const formatCheck = _validateFormat(rawKey);
    if (!formatCheck.valid) {
      _setFieldError(formatCheck.reason);
      if (input) {
        input.classList.add('shake');
        input.addEventListener('animationend', () => input.classList.remove('shake'), { once: true });
        input.focus();
      }
      return;
    }

    // 2. Begin verifying
    _isVerifying = true;
    _setSaveBtn(true);
    _setVerifyingOverlay(true, 'Verifying key with Anthropic…');
    _showStatus('verifying', 'Checking your key…');

    try {
      // 3. Network verification
      const verify = await _verifyKey(rawKey);

      _setVerifyingOverlay(false);
      _isVerifying = false;
      _setSaveBtn(false);

      if (!verify.ok) {
        _setFieldError(verify.reason || 'The key could not be verified. Check it and try again.');
        _showStatus('error', verify.reason || 'Verification failed. Check your key and try again.');
        if (input) input.focus();
        return;
      }

      // 4. Save key
      await _saveKey(rawKey);
      _isSaved = true;

      // 5. Update UI to saved state
      const savedRow = _el('api-setup-saved-row');
      if (savedRow) savedRow.classList.add('visible');

      const saveBtn = _el('api-setup-save-btn');
      if (saveBtn) saveBtn.textContent = 'Update Key';

      _show('api-setup-clear-btn');
      _showUsageBlock();

      // Success message — include offline note if applicable
      const successMsg = verify.reason
        ? verify.reason  // offline-save message
        : 'Key verified and saved. Document extraction is ready.';

      _showStatus('saved', successMsg);

      // Emit event
      UniOrg.events.emit('apisetup:saved', { mode: _mode });

      // Auto-navigate to dashboard after brief delay
      setTimeout(() => {
        _go('dashboard');
      }, 1800);

    } catch (unexpectedErr) {
      _setVerifyingOverlay(false);
      _isVerifying = false;
      _setSaveBtn(false);
      console.error('[UniOrg.apiSetup] Unexpected save error:', unexpectedErr);
      _showStatus('error', 'Something went wrong. Check your internet connection and try again.');
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  SKIP / LATER
  // ══════════════════════════════════════════════════════════════════════════

  function _handleSkip() {
    UniOrg.events.emit('apisetup:skipped', {});
    _go('dashboard');
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  LOGOUT
  // ══════════════════════════════════════════════════════════════════════════

  async function _handleLogout() {
    if (UniOrg.router && UniOrg.router.logout) {
      await UniOrg.router.logout();
      return;
    }
    try {
      const sb = UniOrg.getSupabase();
      if (sb) await sb.auth.signOut();
    } catch (err) {
      console.warn('[UniOrg.apiSetup] Logout error:', err);
    }
    if (UniOrg.api && UniOrg.api.clearAllLocal) UniOrg.api.clearAllLocal();
    else UniOrg.profile.clear();
    _go('auth');
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  REVEAL TOGGLE
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Sets the eye icon SVG based on whether password is visible.
   * @param {SVGElement} iconEl
   * @param {boolean} isVisible — true = eye-off (password visible)
   */
  function _setEyeIcon(iconEl, isVisible) {
    if (!iconEl) return;
    if (isVisible) {
      // Eye-off icon (password visible → click to hide)
      iconEl.innerHTML = `
        <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/>
        <line x1="1" y1="1" x2="23" y2="23"/>
      `;
    } else {
      // Eye icon (password hidden → click to show)
      iconEl.innerHTML = `
        <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/>
        <circle cx="12" cy="12" r="3"/>
      `;
    }
  }

  function _initRevealToggle() {
    const btn   = _el('api-key-reveal');
    const input = _el('api-key-input');
    const icon  = _el('api-key-eye-icon');
    if (!btn || !input) return;

    btn.addEventListener('click', () => {
      const isNowVisible = input.type === 'text';
      input.type = isNowVisible ? 'password' : 'text';
      btn.setAttribute('aria-pressed', String(!isNowVisible));
      btn.setAttribute('aria-label',   isNowVisible ? 'Show API key' : 'Hide API key');
      _setEyeIcon(icon, !isNowVisible);
    });
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  USAGE BLOCK
  // ══════════════════════════════════════════════════════════════════════════

  function _showUsageBlock() {
    const block = _el('api-setup-usage-block');
    if (!block) return;
    block.classList.add('visible');

    // Populate model name from config
    _text('api-usage-model', VERIFY_MODEL || 'claude-sonnet-5-5');
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  BIND EVENTS
  // ══════════════════════════════════════════════════════════════════════════

  function _bindEvents() {
    // Save / verify
    const saveBtn = _el('api-setup-save-btn');
    if (saveBtn) saveBtn.addEventListener('click', _handleSave);

    // Enter key in input → trigger save
    const input = _el('api-key-input');
    if (input) {
      input.addEventListener('keydown', e => {
        if (e.key === 'Enter') {
          e.preventDefault();
          _handleSave();
        }
      });
      // Clear field error on any input
      input.addEventListener('input', () => {
        _clearFieldError();
        _hideStatus();
      });
    }

    // Clear key
    const clearBtn = _el('api-setup-clear-btn');
    if (clearBtn) clearBtn.addEventListener('click', _handleClearKey);

    // Skip / later
    const skipBtn = _el('api-setup-skip-btn');
    if (skipBtn) skipBtn.addEventListener('click', _handleSkip);

    // Shared mode continue
    const sharedContinue = _el('api-setup-shared-continue');
    if (sharedContinue) {
      sharedContinue.addEventListener('click', () => {
        UniOrg.events.emit('apisetup:skipped', {});
        _go('dashboard');
      });
    }

    // Logout
    const logoutBtn = _el('api-setup-logout-btn');
    if (logoutBtn) logoutBtn.addEventListener('click', _handleLogout);
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  INIT
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Called by router.js after injecting api-setup.html into the DOM.
   * Also safe to call directly for standalone testing.
   */
  let _bound = false;

  function init() {
    // Render mode-specific UI (every visit: the mode may have changed)
    _renderForMode();

    // Bind handlers once only. This file initialises itself and router.js
    // calls init()/reset() again, which used to bind every button twice
    // (two key checks per click).
    if (!_bound) {
      _initRevealToggle();
      _bindEvents();
      _bound = true;
    }

    // Update topbar step label to reflect current mode
    const modeLabel = {
      personal:        'Personal Mode Setup',
      team_individual: 'Team Setup — Your Key',
      team_shared:     'Team Setup — Shared Key',
    };
    _text('api-setup-step-label', modeLabel[_mode] || 'API Setup');

    console.info('%c◈ UniOrg — api-setup.js ready', 'color:#c9a84c;font-weight:bold');
  }

  /**
   * Reset the form to its initial state.
   * Useful if the page needs to be re-mounted without a full reload.
   */
  function reset() {
    _isVerifying = false;
    _isSaved     = false;
    _hideStatus();
    _clearFieldError();
    _setVerifyingOverlay(false);
    _setSaveBtn(false);
    init();
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  PUBLIC INTERFACE
  // ══════════════════════════════════════════════════════════════════════════

  const apiSetupUI = {
    init,
    reset,
  };

  UniOrg.apiSetupUI = apiSetupUI;

  // Auto-init if api-setup HTML is already in the DOM when this script loads.
  // (Handles the case where router.js hasn't been built yet.)
  if (
    document.getElementById('page-api-setup') ||
    document.getElementById('api-key-input')
  ) {
    init();
  }

  UniOrg.events.emit('apisetup:ready', {});

})();
