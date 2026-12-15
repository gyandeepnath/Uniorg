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
      _sb = window.supabase.createClient(
        UNIORG_CONFIG.supabaseUrl,
        UNIORG_CONFIG.supabaseKey
      );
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

        // Map Supabase error messages to plain language
        if (error.message.toLowerCase().includes('invalid login') ||
            error.message.toLowerCase().includes('invalid credentials') ||
            error.message.toLowerCase().includes('email not confirmed')) {
          _showBanner('login-error', 'Incorrect email or password. Please try again.');
        } else if (error.message.toLowerCase().includes('too many requests')) {
          _showBanner('login-error', 'Too many login attempts. Please wait a moment and try again.');
        } else {
          _showBanner('login-error', 'Could not sign in. Please check your details and try again.');
        }
        return;
      }

      // Success — seed profile
      if (data?.user) {
        UniOrg.profile.setAuthUser(data.user);
      }

      _setLoading('login-submit', false);

      // Check if onboarding is complete
      const profileComplete = UniOrg.profile.isComplete();

      if (profileComplete) {
        _go('dashboard');
      } else {
        _go('onboard');
      }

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
          emailRedirectTo: window.location.origin + '/index.html',
        },
      });

      if (error) {
        _setLoading('signup-submit', false);

        if (error.message.toLowerCase().includes('already registered') ||
            error.message.toLowerCase().includes('user already exists')) {
          _showBanner('signup-error', 'An account already exists for this email. Try signing in instead.');
        } else if (error.message.toLowerCase().includes('password')) {
          _showBanner('signup-error', 'Password does not meet requirements. Please choose a stronger password.');
        } else {
          _showBanner('signup-error', 'Could not create your account right now. Please try again in a moment.');
        }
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

      // Auto-confirmed (dev mode) — go straight to onboarding
      _go('onboard');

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
        redirectTo: window.location.origin + '/?reset=1',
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

  async function _handleSSO(provider) {
    const providerKey = provider === 'Google' ? 'google' : 'azure';

    try {
      const sb = _getSupabase();
      if (!sb) throw new Error('Not connected');

      // Show brief loading state on the clicked button
      const btnId = provider === 'Google' ? 'sso-google' : 'sso-microsoft';
      const btn   = _el(btnId);
      if (btn) {
        btn.disabled     = true;
        btn.dataset.orig = btn.innerHTML;
        btn.textContent  = `Opening ${provider}…`;
      }

      const { error } = await sb.auth.signInWithOAuth({
        provider: providerKey,
        options: {
          redirectTo: window.location.origin + '/index.html',
          scopes: provider === 'Google' ? 'email profile' : 'email profile openid',
        },
      });

      if (error) {
        if (btn) { btn.disabled = false; btn.innerHTML = btn.dataset.orig || btn.textContent; }
        const msg = error.message && error.message.includes('not enabled')
          ? `${provider} sign-in is not configured. Enable it in Supabase Auth → Providers.`
          : `${provider} sign-in failed: ${error.message}`;
        _showBanner('login-error', msg);
      }
      // On success the browser navigates away — no further client code needed

    } catch (err) {
      console.error('[UniOrg.auth] SSO error:', err);
      _showBanner('login-error', `${provider} sign-in unavailable. Please use email instead.`);
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  SESSION CHECK ON LOAD
  //  If a session already exists, skip auth and go straight to the right page.
  // ══════════════════════════════════════════════════════════════════════════

  async function _checkExistingSession() {
    try {
      const sb = _getSupabase();
      if (!sb) return;

      const { data: { session } } = await sb.auth.getSession();

      if (session && session.user) {
        // Restore profile from auth user
        UniOrg.profile.setAuthUser(session.user);

        // Try to pull latest profile from Supabase
        if (UniOrg.api && UniOrg.api.userProfile) {
          await UniOrg.api.userProfile.pull();
        }

        // Route based on onboarding status
        if (UniOrg.profile.isComplete()) {
          _go('dashboard');
        } else {
          _go('onboard');
        }
      }
    } catch (err) {
      // Offline or Supabase unavailable — stay on auth page
      console.info('[UniOrg.auth] Session check failed (offline?):', err.message);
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
  function init() {
    _initPasswordToggles();
    _bindEvents();
    _loadKnownDomains();

    // Mark the container so router.js won't double-bind
    const container = document.getElementById('page-auth');
    if (container) container.dataset.authBound = 'true';

    // Check for existing session asynchronously
    _checkExistingSession();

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
