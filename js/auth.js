/**
 * UniOrg — auth.js
 * =================
 * Handles all authentication flows:
 *   - Login (email + password)
 *   - Signup (6-field validated)
 *   - Forgot password (email reset link)
 *   - Session check on page load
 *   - Domain-based institution detection
 *   - Tab switching with keyboard support
 *   - Password show/hide toggle
 *   - Password strength meter
 *   - SSO via Supabase OAuth (Google, Microsoft)
 *
 * Uses:
 *   window.supabase     — Supabase client (loaded from CDN in index.html)
 *   window.UniOrg       — namespace from profile.js
 *   UniOrg.profile      — profile API
 *   UniOrg.router.go()  — navigation (set by router.js, graceful if absent)
 *
 * Error messages match Section 21 of the Master Project Document exactly.
 */

(function () {
  'use strict';

  // ── Guards ─────────────────────────────────────────────────────────────────
  if (typeof UniOrg === 'undefined') {
    console.error('[UniOrg] profile.js must be loaded before auth.js');
    return;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  SUPABASE CLIENT
  // ══════════════════════════════════════════════════════════════════════════

  let _sb = null;

  function _getSupabase() {
    if (_sb) return _sb;
    if (typeof window !== 'undefined' && window.supabase) {
      _sb = UniOrg.getSupabase();
    }
    return _sb;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  KNOWN INSTITUTION DOMAINS
  //  Populated from Supabase on init; hard-coded fallback for AdtU.
  // ══════════════════════════════════════════════════════════════════════════

  let _knownDomains = {
    'adtu.in':          'Assam down town University',
    'adtuniversity.ac.in': 'Assam down town University',
  };

  /**
   * Fetch known domains from the institutions table.
   * Merges into _knownDomains so local fallback always works.
   */
  async function _loadKnownDomains() {
    try {
      const sb = _getSupabase();
      if (!sb) return;
      const { data, error } = await sb
        .from('institutions')
        .select('domain, name')
        .eq('status', 'active');
      if (error || !data) return;
      data.forEach(row => {
        if (row.domain) _knownDomains[row.domain.toLowerCase()] = row.name;
      });
    } catch (_) {
      // Non-fatal — offline fallback works fine
    }
  }

  /**
   * Given an email address, return institution name or null.
   * @param {string} email
   * @returns {string|null}
   */
  function _detectInstitution(email) {
    if (!email || !email.includes('@')) return null;
    const domain = email.split('@')[1].toLowerCase().trim();
    return _knownDomains[domain] || null;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  PASSWORD STRENGTH SCORING
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Returns { score: 0–4, label: string, cssClass: string }
   * Score: 0=empty, 1=weak, 2=fair, 3=good, 4=strong
   */
  function _scorePassword(pwd) {
    if (!pwd || pwd.length === 0) return { score: 0, label: '', cssClass: '' };

    let score = 0;
    if (pwd.length >= 8)  score++;
    if (pwd.length >= 12) score++;
    if (/[A-Z]/.test(pwd) && /[a-z]/.test(pwd)) score++;
    if (/[0-9]/.test(pwd)) score++;
    if (/[^A-Za-z0-9]/.test(pwd)) score++;
    // Cap at 4
    score = Math.min(score, 4);

    const map = {
      1: { label: 'Weak',   cssClass: 'weak' },
      2: { label: 'Fair',   cssClass: 'fair' },
      3: { label: 'Good',   cssClass: 'good' },
      4: { label: 'Strong', cssClass: 'strong' },
    };

    return { score, ...(map[score] || { label: '', cssClass: '' }) };
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  DOM HELPERS
  // ══════════════════════════════════════════════════════════════════════════

  function _el(id) { return document.getElementById(id); }

  /**
   * The address of this app as it is hosted right now (any host, any
   * sub-folder), used for email-confirmation, password-reset and Google /
   * Microsoft return links. Add this exact address to Supabase ->
   * Authentication -> URL Configuration -> Redirect URLs.
   */
  function _appUrl() {
    const path = window.location.pathname.replace(/[^/]*$/, '');
    return window.location.origin + path;
  }

  function _showError(elId, msg) {
    const el = _el(elId);
    if (!el) return;
    el.textContent = msg;
    el.classList.remove('hidden');
  }

  function _hideError(elId) {
    const el = _el(elId);
    if (!el) return;
    el.textContent = '';
    el.classList.add('hidden');
  }

  function _showBanner(elId, msg) {
    const el = _el(elId);
    if (!el) return;
    el.textContent = msg;
    el.classList.remove('hidden');
    el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  function _hideBanner(elId) {
    const el = _el(elId);
    if (!el) return;
    el.textContent = '';
    el.classList.add('hidden');
  }

  function _setLoading(btnId, loading) {
    const btn = _el(btnId);
    if (!btn) return;
    if (loading) {
      btn.disabled = true;
      btn.dataset.origText = btn.textContent;
      btn.textContent = '';
      btn.classList.add('btn-loading');
    } else {
      btn.disabled = false;
      btn.textContent = btn.dataset.origText || btn.textContent;
      btn.classList.remove('btn-loading');
    }
  }

  /** Add shake + red border animation to a field on validation error. */
  function _shakeField(fieldId) {
    const el = _el(fieldId);
    if (!el) return;
    el.classList.add('field-error', 'shake');
    el.addEventListener('animationend', () => el.classList.remove('shake'), { once: true });
  }

  function _clearFieldError(fieldId, errId) {
    const el = _el(fieldId);
    if (el) el.classList.remove('field-error');
    _hideError(errId);
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  NAVIGATION HELPER
  //  Graceful: router may not be loaded yet in early sessions.
  // ══════════════════════════════════════════════════════════════════════════

  function _go(page, params) {
    if (UniOrg.router && typeof UniOrg.router.go === 'function') {
      UniOrg.router.go(page, params);
    } else {
      // Fallback until router.js is built in Session 9
      console.info(`[UniOrg.auth] Would navigate to: ${page}`, params);
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  TAB SWITCHING
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * @param {'login'|'signup'|'forgot'} tab
   */
  function _switchTab(tab) {
    // Hide all panels
    document.querySelectorAll('.auth-panel').forEach(p => {
      p.classList.remove('active');
      p.setAttribute('aria-hidden', 'true');
    });

    // Deactivate all tab buttons
    document.querySelectorAll('.auth-tab-btn').forEach(b => {
      b.classList.remove('active');
      b.setAttribute('aria-selected', 'false');
    });

    // Show target panel
    const panel = _el(`auth-panel-${tab}`);
    if (panel) {
      panel.classList.add('active');
      panel.removeAttribute('aria-hidden');
    }

    // Activate tab button (if it exists — "forgot" has no tab button)
    const btn = _el(`auth-tab-${tab}`);
    if (btn) {
      btn.classList.add('active');
      btn.setAttribute('aria-selected', 'true');
    }

    // Update footer text
    const footer = _el('auth-card-footer');
    if (footer) {
      if (tab === 'login') {
        footer.innerHTML = `Don't have an account? <button type="button" data-tab="signup" class="auth-footer-switch">Create one free</button>`;
      } else if (tab === 'signup') {
        footer.innerHTML = `Already have an account? <button type="button" data-tab="login" class="auth-footer-switch">Sign in</button>`;
      } else {
        footer.innerHTML = `Remembered it? <button type="button" data-tab="login" class="auth-footer-switch">Sign in</button>`;
      }
      // Re-bind footer switch buttons
      footer.querySelectorAll('.auth-footer-switch').forEach(b => {
        b.addEventListener('click', () => _switchTab(b.dataset.tab));
      });
    }

    // Focus first input in the newly active panel
    setTimeout(() => {
      if (panel) {
        const firstInput = panel.querySelector('input:not([type="hidden"]):not([type="checkbox"])');
        if (firstInput) firstInput.focus();
      }
    }, 50);
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  PASSWORD SHOW / HIDE TOGGLE
  // ══════════════════════════════════════════════════════════════════════════

  function _initPasswordToggles() {
    document.addEventListener('click', function (e) {
      const btn = e.target.closest('.password-toggle');
      if (!btn) return;
      const target = _el(btn.dataset.target);
      if (!target) return;

      const isVisible = target.type === 'text';
      target.type = isVisible ? 'password' : 'text';

      // Toggle icon
      const icon = btn.querySelector('svg');
      if (icon) {
        if (!isVisible) {
          // Showing: draw a slash through the eye
          icon.innerHTML = `
            <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/>
            <line x1="1" y1="1" x2="23" y2="23"/>
          `;
        } else {
          icon.innerHTML = `
            <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/>
            <circle cx="12" cy="12" r="3"/>
          `;
        }
      }

      btn.setAttribute('aria-label', isVisible ? 'Show password' : 'Hide password');
    });
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  INSTITUTION DETECTION
  // ══════════════════════════════════════════════════════════════════════════

  function _updateInstitutionDetect(email) {
    const name = _detectInstitution(email);
    const box  = _el('institution-detect');
    const nameEl = _el('institution-detect-name');
    if (!box) return;

    if (name) {
      if (nameEl) nameEl.textContent = name;
      box.classList.remove('hidden');
    } else {
      box.classList.add('hidden');
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  PASSWORD STRENGTH METER
  // ══════════════════════════════════════════════════════════════════════════

  function _updateStrengthMeter(password) {
    const fill  = _el('signup-strength-fill');
    const label = _el('signup-strength-label');
    if (!fill || !label) return;

    const result = _scorePassword(password);
    fill.className  = 'password-strength-fill';
    label.className = 'password-strength-label';

    if (result.cssClass) {
      fill.classList.add(result.cssClass);
      label.classList.add(result.cssClass);
    }

    label.textContent = result.label;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  VALIDATION
  // ══════════════════════════════════════════════════════════════════════════

  function _isValidEmail(email) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
  }

  /**
   * Validate login form. Returns true if valid.
   */
  function _validateLogin() {
    let valid = true;

    const email    = (_el('login-email')    || {}).value || '';
    const password = (_el('login-password') || {}).value || '';

    _clearFieldError('login-email',    'login-email-err');
    _clearFieldError('login-password', 'login-password-err');

    if (!email.trim()) {
      _showError('login-email-err', 'Email address is required.');
      _shakeField('login-email');
      valid = false;
    } else if (!_isValidEmail(email)) {
      _showError('login-email-err', 'Please enter a valid email address.');
      _shakeField('login-email');
      valid = false;
    }

    if (!password) {
      _showError('login-password-err', 'Password is required.');
      _shakeField('login-password');
      valid = false;
    }

    return valid;
  }

  /**
   * Validate signup form. Returns true if all 6 checks pass.
   * Checks: name, email format, password length,
   *         password strength, passwords match, terms accepted.
   */
  function _validateSignup() {
    let valid = true;

    const name     = (_el('signup-name')     || {}).value || '';
    const email    = (_el('signup-email')    || {}).value || '';
    const password = (_el('signup-password') || {}).value || '';
    const confirm  = (_el('signup-confirm')  || {}).value || '';
    const terms    = (_el('signup-terms')    || {}).checked;

    _clearFieldError('signup-name',     'signup-name-err');
    _clearFieldError('signup-email',    'signup-email-err');
    _clearFieldError('signup-password', 'signup-password-err');
    _clearFieldError('signup-confirm',  'signup-confirm-err');
    _hideError('signup-terms-err');

    // 1. Name not empty
    if (!name.trim()) {
      _showError('signup-name-err', 'Please enter your full name.');
      _shakeField('signup-name');
      valid = false;
    }

    // 2. Valid email format
    if (!email.trim()) {
      _showError('signup-email-err', 'Email address is required.');
      _shakeField('signup-email');
      valid = false;
    } else if (!_isValidEmail(email)) {
      _showError('signup-email-err', 'Please enter a valid email address.');
      _shakeField('signup-email');
      valid = false;
    }

    // 3. Password minimum 8 characters
    if (!password) {
      _showError('signup-password-err', 'Please create a password.');
      _shakeField('signup-password');
      valid = false;
    } else if (password.length < 8) {
      _showError('signup-password-err', 'Password must be at least 8 characters.');
      _shakeField('signup-password');
      valid = false;
    } else {
      // 4. Password strength check — at least "fair" (score ≥ 2)
      const strength = _scorePassword(password);
      if (strength.score < 2) {
        _showError('signup-password-err', 'Password is too weak. Add numbers or symbols.');
        _shakeField('signup-password');
        valid = false;
      }
    }

    // 5. Passwords match
    if (password && confirm && password !== confirm) {
      _showError('signup-confirm-err', 'Passwords do not match.');
      _shakeField('signup-confirm');
      valid = false;
    } else if (!confirm) {
      _showError('signup-confirm-err', 'Please confirm your password.');
      _shakeField('signup-confirm');
      valid = false;
    }

    // 6. Terms accepted
    if (!terms) {
      _showError('signup-terms-err', 'You must accept the Terms of Service to continue.');
      valid = false;
    }

    return valid;
  }

  /**
   * Validate forgot-password form.
   */
  function _validateForgot() {
    const email = (_el('forgot-email') || {}).value || '';
    _clearFieldError('forgot-email', 'forgot-email-err');

    if (!email.trim()) {
      _showError('forgot-email-err', 'Email address is required.');
      _shakeField('forgot-email');
      return false;
    }
    if (!_isValidEmail(email)) {
      _showError('forgot-email-err', 'Please enter a valid email address.');
      _shakeField('forgot-email');
      return false;
    }
    return true;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  LOGIN
  // ══════════════════════════════════════════════════════════════════════════

  async function _handleLogin(e) {
    e.preventDefault();
    _hideBanner('login-error');
    if (!_validateLogin()) return;

    const email    = (_el('login-email')    || {}).value.trim();
    const password = (_el('login-password') || {}).value;

    _setLoading('login-submit', true);

    try {
      const sb = _getSupabase();
      if (!sb) throw new Error('Not connected');

      const { data, error } = await sb.auth.signInWithPassword({ email, password });

      if (error) {
        _setLoading('login-submit', false);
        const m = (error.message || '').toLowerCase();
        const code = (error.code || '').toLowerCase();

        if (code === 'email_not_confirmed' || m.includes('email not confirmed')) {
          _showUnconfirmed(email);
        } else if (code === 'invalid_credentials' || m.includes('invalid login') || m.includes('invalid credentials')) {
          _showBanner('login-error', 'Incorrect email or password. Please try again. If you signed up with Google or Microsoft, use that button instead.');
        } else if (m.includes('too many requests') || error.status === 429) {
          _showBanner('login-error', 'Too many login attempts. Please wait a moment and try again.');
        } else {
          _showBanner('login-error', 'Could not sign in. Please check your details and try again.');
        }
        return;
      }

      // Success: load the saved profile, then open the right page
      // (dashboard for a returning user, even on a new device).
      if (UniOrg.router && UniOrg.router.afterSignIn) {
        await UniOrg.router.afterSignIn(data && data.user);
      } else {
        if (data && data.user) UniOrg.profile.setAuthUser(data.user);
        _go(UniOrg.profile.isComplete() ? 'dashboard' : 'onboard');
      }
      _setLoading('login-submit', false);

    } catch (err) {
      _setLoading('login-submit', false);
      console.error('[UniOrg.auth] Login error:', err);
      _showBanner('login-error', 'No internet connection. Your changes are saved locally and will sync when you are back online.');
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  SIGNUP
  // ══════════════════════════════════════════════════════════════════════════

  async function _handleSignup(e) {
    e.preventDefault();
    _hideBanner('signup-error');
    if (!_validateSignup()) return;

    const name     = (_el('signup-name')     || {}).value.trim();
    const email    = (_el('signup-email')    || {}).value.trim().toLowerCase();
    const password = (_el('signup-password') || {}).value;

    _setLoading('signup-submit', true);

    try {
      const sb = _getSupabase();
      if (!sb) throw new Error('Not connected');

      const { data, error } = await sb.auth.signUp({
        email,
        password,
        options: {
          data: { full_name: name },
          // emailRedirectTo must point to the deployed URL, not localhost.
          // window.location.origin resolves to wherever the app is actually hosted
          // (e.g. https://uniorg.netlify.app) so the confirmation link works.
          emailRedirectTo: _appUrl(),
        },
      });

      if (error) {
        _setLoading('signup-submit', false);

        if (error.code === 'user_already_exists' ||
            error.message.toLowerCase().includes('already registered') ||
            error.message.toLowerCase().includes('user already exists')) {
          _showBanner('signup-error', 'An account already exists for this email. Try signing in instead.');
        } else if (error.message.toLowerCase().includes('password')) {
          _showBanner('signup-error', 'Password does not meet requirements. Please choose a stronger password.');
        } else {
          _showBanner('signup-error', 'Could not create your account right now. Please try again in a moment.');
        }
        return;
      }

      // With email confirmation on, Supabase answers a sign-up for an email that
      // already has an account with a user that has no identities (no error).
      if (data && data.user && Array.isArray(data.user.identities) && data.user.identities.length === 0) {
        _setLoading('signup-submit', false);
        _showBanner('signup-error', 'An account already exists for this email. Try signing in instead, or use Forgot password.');
        return;
      }

      // Seed basic profile
      if (data?.user) {
        UniOrg.profile.setAuthUser(data.user);
        UniOrg.profile.update({
          fullName:     name,
          email:        email,
          onboardingStep: 1,
        }, { silent: true });
      }

      _setLoading('signup-submit', false);

      // If Supabase requires email confirmation
      if (data?.user && !data.session) {
        // Show a "check your email" message before navigating
        _showBanner('signup-error', '');
        const panel = _el('auth-panel-signup');
        if (panel) {
          const msg = document.createElement('div');
          msg.className = 'auth-success-msg';
          msg.innerHTML = `
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>
            <div><strong>Check your email.</strong> We've sent a verification link to <strong>${email}</strong>. Click it to activate your account, then sign in.</div>
          `;
          const form = _el('signup-form');
          if (form) form.before(msg);
          const submitBtn = _el('signup-submit');
          if (submitBtn) submitBtn.disabled = true;
        }
        return;
      }

      // Signed in straight away (email confirmation switched off)
      if (UniOrg.router && UniOrg.router.afterSignIn) {
        await UniOrg.router.afterSignIn(data.user);
      } else {
        _go('onboard');
      }

    } catch (err) {
      _setLoading('signup-submit', false);
      console.error('[UniOrg.auth] Signup error:', err);
      _showBanner('signup-error', 'No internet connection. Your changes are saved locally and will sync when you are back online.');
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  FORGOT PASSWORD
  // ══════════════════════════════════════════════════════════════════════════

  async function _handleForgot(e) {
    e.preventDefault();
    _hideBanner('forgot-error');
    _el('forgot-success') && _el('forgot-success').classList.add('hidden');

    if (!_validateForgot()) return;

    const email = (_el('forgot-email') || {}).value.trim().toLowerCase();
    _setLoading('forgot-submit', true);

    try {
      const sb = _getSupabase();
      if (!sb) throw new Error('Not connected');

      const { error } = await sb.auth.resetPasswordForEmail(email, {
        redirectTo: _appUrl(),
      });

      _setLoading('forgot-submit', false);

      if (error) {
        // Don't reveal whether email exists — show generic success
        console.warn('[UniOrg.auth] Reset email error (shown as success):', error);
      }

      // Always show success (don't reveal if email exists)
      const successEl = _el('forgot-success');
      if (successEl) successEl.classList.remove('hidden');

      const form = _el('forgot-form');
      if (form) form.style.display = 'none';

    } catch (err) {
      _setLoading('forgot-submit', false);
      console.error('[UniOrg.auth] Forgot password error:', err);
      _showBanner('forgot-error', 'No internet connection. Please check your connection and try again.');
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  SSO — Google & Microsoft via Supabase OAuth
  //
  //  Prerequisites (one-time Supabase setup):
  //    Google:    Dashboard → Auth → Providers → Google → enable, add Client ID + Secret
  //    Microsoft: Dashboard → Auth → Providers → Azure  → enable, add Client ID + Secret
  //  Both redirect back to this app via the Site URL set in Auth → Settings.
  // ══════════════════════════════════════════════════════════════════════════

  // Which sign-in providers are switched on, read from Supabase's public
  // auth settings: { google: bool, azure: bool }, or null while unknown.
  // A provider that is off would send the browser to a raw error page, so
  // its button is hidden until it is switched on.
  let _ssoProviders = null;
  let _ssoLoading   = null;

  function _loadSSOProviders() {
    if (_ssoLoading) return _ssoLoading;
    _ssoLoading = (async () => {
      const cfg = (typeof UNIORG_CONFIG !== 'undefined') ? UNIORG_CONFIG : null;
      if (!cfg || !cfg.supabaseUrl || !cfg.supabaseKey || typeof fetch !== 'function') return null;
      try {
        const res = await fetch(cfg.supabaseUrl.replace(/\/+$/, '') + '/auth/v1/settings', {
          headers: { apikey: cfg.supabaseKey },
        });
        if (!res.ok) return null;
        const body = await res.json();
        const ext  = body && body.external;
        if (!ext || typeof ext !== 'object') return null;
        _ssoProviders = { google: ext.google === true, azure: ext.azure === true };
        _applySSOVisibility();
        return _ssoProviders;
      } catch (err) {
        console.warn('[UniOrg.auth] Could not read sign-in settings:', err);
        return null;
      } finally {
        // Let a later visit try again if this read failed.
        if (!_ssoProviders) _ssoLoading = null;
      }
    })();
    return _ssoLoading;
  }

  function _applySSOVisibility() {
    if (!_ssoProviders) return;
    const g   = _el('sso-google');
    const m   = _el('sso-microsoft');
    const row = g ? g.closest('.auth-sso-row') : (m ? m.closest('.auth-sso-row') : null);
    const div = row ? row.previousElementSibling : null;
    if (g) g.hidden = !_ssoProviders.google;
    if (m) m.hidden = !_ssoProviders.azure;
    const shown = (_ssoProviders.google ? 1 : 0) + (_ssoProviders.azure ? 1 : 0);
    if (row) {
      row.hidden = shown === 0;
      row.classList.toggle('is-single', shown === 1);
    }
    if (div && div.classList.contains('auth-divider')) div.hidden = shown === 0;
  }

  async function _handleSSO(provider) {
    const providerKey = provider === 'Google' ? 'google' : 'azure';
    const btnId = provider === 'Google' ? 'sso-google' : 'sso-microsoft';
    const btn   = _el(btnId);
    const offMsg = `${provider} sign-in isn't switched on for UniOrg yet. Please sign in with your email and password.`;

    const restore = () => {
      if (btn) { btn.disabled = false; btn.innerHTML = btn.dataset.orig || btn.innerHTML; }
    };

    try {
      const sb = _getSupabase();
      if (!sb) throw new Error('Not connected');

      if (btn) {
        btn.disabled     = true;
        btn.dataset.orig = btn.innerHTML;
        btn.textContent  = `Opening ${provider}…`;
      }

      // Check first: a provider that is off would leave the person on a
      // bare error page from the sign-in server.
      const providers = _ssoProviders || await _loadSSOProviders();
      if (providers && !providers[providerKey]) {
        restore();
        _showBanner('login-error', offMsg);
        return;
      }

      const { data, error } = await sb.auth.signInWithOAuth({
        provider: providerKey,
        options: {
          redirectTo: _appUrl(),
          scopes: provider === 'Google' ? 'email profile' : 'email profile openid',
          skipBrowserRedirect: true,
        },
      });

      if (error || !data || !data.url) {
        restore();
        const msg = error && error.message && error.message.includes('not enabled')
          ? offMsg
          : `${provider} sign-in failed${error && error.message ? ': ' + error.message : ''}. Please try again or use email instead.`;
        _showBanner('login-error', msg);
        return;
      }

      window.location.assign(data.url);

    } catch (err) {
      console.error('[UniOrg.auth] SSO error:', err);
      restore();
      _showBanner('login-error', `${provider} sign-in unavailable. Please use email instead.`);
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  SESSION CHECK ON LOAD
  //  If a session already exists, skip auth and go straight to the right page.
  // ══════════════════════════════════════════════════════════════════════════

  async function _checkExistingSession() {
    // While the new-password form is open, the reset link has already signed
    // the person in; stay here until they save the new password.
    if (_recoveryMode) return;
    try {
      const sb = _getSupabase();
      if (!sb) return;

      const { data: { session } } = await sb.auth.getSession();

      if (session && session.user && !_recoveryMode) {
        if (UniOrg.router && UniOrg.router.afterSignIn) {
          await UniOrg.router.afterSignIn(session.user);
        } else {
          UniOrg.profile.setAuthUser(session.user);
          _go(UniOrg.profile.isComplete() ? 'dashboard' : 'onboard');
        }
      }
    } catch (err) {
      console.info('[UniOrg.auth] Session check failed (offline?):', err.message);
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  EMAIL NOT CONFIRMED
  // ══════════════════════════════════════════════════════════════════════════

  function _showUnconfirmed(email) {
    const el = _el('login-error');
    if (!el) return;
    el.textContent = '';
    el.appendChild(document.createTextNode(
      'This email address has not been confirmed yet. Open the link we emailed to ' +
      email + ' when you signed up (check spam too), then sign in. '));
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'auth-inline-link';
    btn.id = 'login-resend-confirm';
    btn.textContent = 'Send the link again';
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        const sb = _getSupabase();
        const { error } = await sb.auth.resend({ type: 'signup', email, options: { emailRedirectTo: _appUrl() } });
        btn.textContent = error ? 'Could not send. Try again in a minute.' : 'Sent. Check your inbox.';
      } catch (_) {
        btn.textContent = 'Could not send. Check your connection.';
      }
    });
    el.appendChild(btn);
    el.classList.remove('hidden');
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  SET A NEW PASSWORD (arrived from the reset email)
  // ══════════════════════════════════════════════════════════════════════════

  let _recoveryMode = false;

  function _setRecoveryChrome(on) {
    const bar = _el('auth-tab-bar');
    if (bar) bar.style.display = on ? 'none' : '';
    const footer = _el('auth-card-footer');
    if (footer) footer.style.display = on ? 'none' : '';
  }

  function _showRecovery() {
    _recoveryMode = true;
    _switchTab('recovery');
    _setRecoveryChrome(true);
  }

  async function _handleRecovery(e) {
    e.preventDefault();
    _hideBanner('recovery-error');
    _clearFieldError('recovery-password', 'recovery-password-err');
    _clearFieldError('recovery-confirm', 'recovery-confirm-err');

    const pwd     = (_el('recovery-password') || {}).value || '';
    const confirm = (_el('recovery-confirm')  || {}).value || '';
    if (pwd.length < 8) {
      _showError('recovery-password-err', 'Use at least 8 characters.');
      _shakeField('recovery-password');
      return;
    }
    if (pwd !== confirm) {
      _showError('recovery-confirm-err', 'The two passwords do not match.');
      _shakeField('recovery-confirm');
      return;
    }

    _setLoading('recovery-submit', true);
    try {
      const sb = _getSupabase();
      if (!sb) throw new Error('Not connected');
      const { data, error } = await sb.auth.updateUser({ password: pwd });
      if (error) {
        _setLoading('recovery-submit', false);
        const m = (error.message || '').toLowerCase();
        let msg = 'Could not save the new password. Please try again.';
        if (m.includes('session') || m.includes('expired') || m.includes('jwt')) {
          msg = 'This reset link has expired. Go back to sign in and use Forgot password again.';
        } else if (m.includes('different from the old')) {
          msg = 'Choose a password different from your old one.';
        } else if (m.includes('password')) {
          msg = 'Password does not meet requirements. Please choose a stronger password.';
        }
        _showBanner('recovery-error', msg);
        return;
      }
      _recoveryMode = false;
      _setRecoveryChrome(false);
      if (UniOrg.toast) UniOrg.toast('Password updated. You are signed in.', 'success');
      try { history.replaceState(null, '', window.location.pathname); } catch (_) {}
      if (UniOrg.router && UniOrg.router.afterSignIn) {
        await UniOrg.router.afterSignIn(data && data.user);
      }
      _setLoading('recovery-submit', false);
    } catch (err) {
      _setLoading('recovery-submit', false);
      _showBanner('recovery-error', 'No internet connection. Please try again.');
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  BIND ALL EVENT LISTENERS
  // ══════════════════════════════════════════════════════════════════════════

  function _bindEvents() {
    // ── Tab bar buttons ──────────────────────────────────────────────────
    document.querySelectorAll('.auth-tab-btn[data-tab]').forEach(btn => {
      btn.addEventListener('click', () => _switchTab(btn.dataset.tab));
    });

    // ── Footer switch buttons ────────────────────────────────────────────
    document.querySelectorAll('.auth-footer-switch[data-tab]').forEach(btn => {
      btn.addEventListener('click', () => _switchTab(btn.dataset.tab));
    });

    // ── Forgot password ──────────────────────────────────────────────────
    const forgotBtn = _el('auth-forgot-btn');
    if (forgotBtn) forgotBtn.addEventListener('click', () => _switchTab('forgot'));

    const backBtn = _el('auth-back-from-forgot');
    if (backBtn) backBtn.addEventListener('click', () => _switchTab('login'));

    // ── Forms ────────────────────────────────────────────────────────────
    const loginForm = _el('login-form');
    if (loginForm) loginForm.addEventListener('submit', _handleLogin);

    const signupForm = _el('signup-form');
    if (signupForm) signupForm.addEventListener('submit', _handleSignup);

    const forgotForm = _el('forgot-form');
    if (forgotForm) forgotForm.addEventListener('submit', _handleForgot);

    const recoveryForm = _el('recovery-form');
    if (recoveryForm) recoveryForm.addEventListener('submit', _handleRecovery);
    const recoveryPwd = _el('recovery-password');
    if (recoveryPwd) recoveryPwd.addEventListener('input', () => _clearFieldError('recovery-password', 'recovery-password-err'));
    const recoveryConfirm = _el('recovery-confirm');
    if (recoveryConfirm) recoveryConfirm.addEventListener('input', () => _clearFieldError('recovery-confirm', 'recovery-confirm-err'));

    // ── Real-time: clear errors on input ─────────────────────────────────
    const loginEmail = _el('login-email');
    if (loginEmail) {
      loginEmail.addEventListener('input', () => _clearFieldError('login-email', 'login-email-err'));
    }

    const loginPwd = _el('login-password');
    if (loginPwd) {
      loginPwd.addEventListener('input', () => _clearFieldError('login-password', 'login-password-err'));
    }

    const signupName = _el('signup-name');
    if (signupName) {
      signupName.addEventListener('input', () => _clearFieldError('signup-name', 'signup-name-err'));
    }

    const signupEmail = _el('signup-email');
    if (signupEmail) {
      // Domain detection on blur
      signupEmail.addEventListener('blur', () => _updateInstitutionDetect(signupEmail.value));
      signupEmail.addEventListener('input', () => {
        _clearFieldError('signup-email', 'signup-email-err');
        // If email looks complete, show detection immediately
        if (signupEmail.value.includes('@') && signupEmail.value.split('@')[1].includes('.')) {
          _updateInstitutionDetect(signupEmail.value);
        }
      });
    }

    const signupPwd = _el('signup-password');
    if (signupPwd) {
      signupPwd.addEventListener('input', () => {
        _clearFieldError('signup-password', 'signup-password-err');
        _updateStrengthMeter(signupPwd.value);
      });
    }

    const signupConfirm = _el('signup-confirm');
    if (signupConfirm) {
      signupConfirm.addEventListener('input', () => _clearFieldError('signup-confirm', 'signup-confirm-err'));
    }

    const signupTerms = _el('signup-terms');
    if (signupTerms) {
      signupTerms.addEventListener('change', () => _hideError('signup-terms-err'));
    }

    const forgotEmail = _el('forgot-email');
    if (forgotEmail) {
      forgotEmail.addEventListener('input', () => _clearFieldError('forgot-email', 'forgot-email-err'));
    }

    // ── SSO buttons ──────────────────────────────────────────────────────
    const googleBtn = _el('sso-google');
    if (googleBtn) googleBtn.addEventListener('click', () => _handleSSO('Google'));

    const msBtn = _el('sso-microsoft');
    if (msBtn) msBtn.addEventListener('click', () => _handleSSO('Microsoft'));

    // ── Keyboard Enter in tab bar ─────────────────────────────────────────
    document.querySelectorAll('.auth-tab-btn').forEach(btn => {
      btn.addEventListener('keydown', e => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          btn.click();
        }
      });
    });
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  INIT
  // ══════════════════════════════════════════════════════════════════════════
  //  INIT
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Called by router.js after mounting the auth page, OR auto-called below
   * if the page is already in the DOM at parse time (pre-populated index.html).
   * Sets container.dataset.authBound = 'true' so router.js knows not to
   * call init() a second time (fixes BUG-NEW-2 / BUG-NEW-7).
   */
  let _bound = false;

  function init() {
    // Bind once only: auth.js initialises itself and router.js calls init()
    // again on every visit to the sign-in page.
    if (_bound) return;
    _bound = true;

    _initPasswordToggles();
    _bindEvents();
    _loadKnownDomains();
    _loadSSOProviders();

    // Mark the container so router.js won't double-bind
    const container = document.getElementById('page-auth');
    if (container) container.dataset.authBound = 'true';

    // The saved-session check now runs once from router.js when the app boots.

    console.info('%c◈ UniOrg — auth.js ready', 'color:#c9a84c;font-weight:bold');
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  PUBLIC INTERFACE
  // ══════════════════════════════════════════════════════════════════════════

  const authUI = {
    init,
    /** Programmatically switch to a tab. */
    switchTab: _switchTab,
    /** Check and resume existing session. */
    checkSession: _checkExistingSession,
    /** Show the "choose a new password" form (reset-email link). */
    showRecovery: _showRecovery,
    /** Show a sign-in problem passed back by Google / Microsoft / email link. */
    showError(msg) { _switchTab('login'); _showBanner('login-error', msg); },
  };

  UniOrg.authUI = authUI;

  // Auto-init: pages are pre-populated in index.html, so #page-auth exists at
  // parse time. Run init() once now. router.js will see dataset.authBound and
  // skip calling init() again (BUG-NEW-7 fix).
  const _autoInitContainer = document.getElementById('page-auth');
  if (_autoInitContainer && _autoInitContainer.dataset.authBound !== 'true') {
    if (document.getElementById('login-form') || document.getElementById('auth-panel-login')) {
      init();
    }
  }

  UniOrg.events.emit('auth:ready', {});

})();
