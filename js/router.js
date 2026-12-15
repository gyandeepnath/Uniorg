/**
 * UniOrg — router.js
 * ===================
 * Navigation controller and application boot sequencer.
 * The last script loaded. Kicks everything off.
 *
 * Responsibilities:
 *   1. Route short names to HTML files + container IDs
 *   2. Fetch page HTML on first visit; cache in memory after
 *   3. Inject HTML into the correct #page-* container
 *   4. Show/hide containers by toggling the 'active' class
 *   5. Call each page's init function after mounting
 *   6. Guard all routes: unauthenticated → auth
 *   7. Set up Supabase Realtime subscription for shared tasks
 *   8. Manage meUI and dashboardUI lifecycle
 *   9. Boot sequence on DOMContentLoaded
 *
 * Route table:
 *   auth        → pages/auth.html        → #page-auth
 *   onboard     → pages/onboard.html     → #page-onboard
 *   api-setup   → pages/api-setup.html   → #page-api-setup
 *   dashboard   → pages/dashboard.html   → #page-dashboard
 *   manual-entry → pages/manual-entry.html → #page-manual-entry (dynamic)
 *   /pages/*.html also accepted (full path format)
 *
 * Exposes: UniOrg.router = {
 *   go(destination, params)
 *   current()
 *   back()
 * }
 */

(function () {
  'use strict';

  // ── Guards ─────────────────────────────────────────────────────────────────
  if (typeof UniOrg === 'undefined') {
    console.error('[UniOrg] profile.js must be loaded before router.js');
    return;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  ROUTE TABLE
  //  Maps short names and full paths to { file, containerId }
  // ══════════════════════════════════════════════════════════════════════════

  const ROUTES = {
    'auth':          { file: 'pages/auth.html',         containerId: 'page-auth' },
    'onboard':       { file: 'pages/onboard.html',      containerId: 'page-onboard' },
    'api-setup':     { file: 'pages/api-setup.html',    containerId: 'page-api-setup' },
    'dashboard':     { file: 'pages/dashboard.html',    containerId: 'page-dashboard' },
    'manual-entry':  { file: 'pages/manual-entry.html', containerId: 'page-manual-entry' },
    'graph':         { file: 'pages/graph.html',        containerId: 'page-graph' },
  };

  // Pages that require an authenticated session
  const PROTECTED_ROUTES = new Set(['onboard', 'api-setup', 'dashboard', 'manual-entry', 'graph']);

  // Pages that should redirect away if ALREADY authenticated
  const AUTH_ONLY_ROUTES = new Set(['auth']);

  // ══════════════════════════════════════════════════════════════════════════
  //  STATE
  // ══════════════════════════════════════════════════════════════════════════

  let _currentRoute  = null;   // current short route name
  let _previousRoute = null;
  let _isNavigating  = false;

  // In-memory HTML cache: { [routeName]: htmlString }
  const _htmlCache = {};

  // Supabase realtime channel handle
  let _realtimeChannel = null;

  // ══════════════════════════════════════════════════════════════════════════
  //  DOM HELPERS
  // ══════════════════════════════════════════════════════════════════════════

  function _el(id) { return document.getElementById(id); }

  // ══════════════════════════════════════════════════════════════════════════
  //  SUPABASE CLIENT
  // ══════════════════════════════════════════════════════════════════════════

  let _sb = null;

  function _getSupabase() {
    if (_sb) return _sb;
    if (window.supabase) {
      _sb = window.supabase.createClient(
        UNIORG_CONFIG.supabaseUrl,
        UNIORG_CONFIG.supabaseKey
      );
    }
    return _sb;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  ROUTE RESOLUTION
  //  Accepts: 'dashboard', 'auth', '/pages/dashboard.html', 'pages/auth.html'
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Resolve any input format to a canonical route name.
   * Returns null if unrecognised.
   * @param {string} destination
   * @returns {string|null}
   */
  function _resolveRoute(destination) {
    if (!destination) return null;

    // Already a short name (no slashes, no query string)
    if (ROUTES[destination]) return destination;

    // Strip query string and hash before path matching
    // e.g. '/pages/dashboard.html?upload=1' → 'pages/dashboard.html'
    const withoutQuery = destination.split('?')[0].split('#')[0];
    const normalised   = withoutQuery.replace(/^\//, ''); // strip leading slash

    for (const [name, route] of Object.entries(ROUTES)) {
      if (normalised === route.file) return name;
    }

    return null;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  AUTH GUARD
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Check whether a Supabase session currently exists.
   * Returns true if authenticated.
   */
  async function _isAuthenticated() {
    try {
      const sb = _getSupabase();
      if (!sb) return false;
      const { data: { session } } = await sb.auth.getSession();
      return !!(session && session.user);
    } catch {
      // Offline — check localStorage profile as fallback
      return UniOrg.profile.isAuthenticated();
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  HTML FETCHER
  //  Fetches once, caches in memory, never re-fetches.
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Get page HTML.
   * Since all pages are pre-loaded in the HTML document (inside their containers),
   * this function should rarely be called. It is kept as a fallback for
   * local development servers that serve page files individually.
   *
   * @param {string} routeName
   * @returns {Promise<string>}
   */
  async function _fetchPage(routeName) {
    if (_htmlCache[routeName]) return _htmlCache[routeName];

    // Try embedded <template> tag (previous approach, kept for compatibility)
    const tpl = document.getElementById(`tpl-${routeName}`);
    if (tpl) {
      const html = tpl.innerHTML;
      _htmlCache[routeName] = html;
      return html;
    }

    // Fallback: fetch from file (local dev server)
    const route = ROUTES[routeName];
    if (!route) throw new Error(`Unknown route: ${routeName}`);

    const resp = await fetch(route.file);
    if (!resp.ok) throw new Error(`Could not load ${route.file} (${resp.status})`);

    const html = await resp.text();
    _htmlCache[routeName] = html;
    return html;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  CONTAINER MANAGEMENT
  //  index.html has pre-created containers for core pages.
  //  manual-entry is created dynamically.
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Get or create the container element for a route.
   * @param {string} routeName
   * @returns {HTMLElement}
   */
  function _getOrCreateContainer(routeName) {
    const route = ROUTES[routeName];
    if (!route) return null;

    let container = _el(route.containerId);
    if (container) return container;

    // Dynamic container (manual-entry and any future routes)
    container = document.createElement('div');
    container.id        = route.containerId;
    container.className = 'page';

    const app = _el('uniorg-app');
    if (app) app.appendChild(container);

    return container;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  PAGE ACTIVATION
  //  Hide all pages, then show the target.
  // ══════════════════════════════════════════════════════════════════════════

  function _hideAllPages() {
    document.querySelectorAll('#uniorg-app .page').forEach(page => {
      page.classList.remove('active');
    });
  }

  function _showPage(containerId) {
    const el = _el(containerId);
    if (el) el.classList.add('active');
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  PAGE INIT DISPATCHER
  //  After injecting HTML, call the correct UI init function.
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Call the page's init function if not already initialised.
   * Uses a data attribute to prevent double-init on re-navigation.
   * @param {string} routeName
   * @param {HTMLElement} container
   * @param {Object} [params]
   */
  function _initPage(routeName, container, params) {
    // Mark container as initialised so we don't double-bind events.
    // auth.js sets container.dataset.authBound = 'true' after its first init.
    const alreadyInit = container.dataset.routerInit === routeName;

    switch (routeName) {
      case 'auth':
        if (UniOrg.authUI && UniOrg.authUI.init) {
          // auth.js auto-inits itself at parse time because #page-auth is
          // pre-populated. It sets container.dataset.authBound = 'true'
          // after binding. Only call init() again if it hasn't been done.
          const authBound = container.dataset.authBound === 'true';
          if (!authBound) {
            UniOrg.authUI.init();
          }
          // Always re-check session on auth page visit (safe to call multiple times)
          if (UniOrg.authUI.checkSession) UniOrg.authUI.checkSession();
        }
        break;

      case 'onboard':
        if (UniOrg.onboardUI && UniOrg.onboardUI.init && !alreadyInit) {
          UniOrg.onboardUI.init();
        }
        break;

      case 'api-setup':
        if (UniOrg.apiSetupUI) {
          if (alreadyInit && UniOrg.apiSetupUI.reset) {
            UniOrg.apiSetupUI.reset(); // re-mount safely on revisit
          } else if (!alreadyInit && UniOrg.apiSetupUI.init) {
            UniOrg.apiSetupUI.init();
          }
        }
        break;

      case 'dashboard':
        if (UniOrg.dashboardUI && UniOrg.dashboardUI.init && !alreadyInit) {
          UniOrg.dashboardUI.init();
        }
        // meUI is injected into the dashboard DOM — only init once (BUG-NEW-8 fix)
        if (UniOrg.meUI && UniOrg.meUI.init && !alreadyInit) {
          UniOrg.meUI.init();
        }
        // Handle params: view switch, upload, and PWA shortcut actions
        if (params) {
          if (params.view && UniOrg.dashboardUI && UniOrg.dashboardUI.switchView) {
            UniOrg.dashboardUI.switchView(params.view);
          }
          if (params.upload && UniOrg.dashboardUI && UniOrg.dashboardUI.switchView) {
            UniOrg.dashboardUI.switchView('upload');
          }
          // PWA shortcut: open quick-add panel after a brief render tick
          if (params.shortcut === 'add-task' && UniOrg.meUI) {
            setTimeout(() => {
              if (UniOrg.meUI.openPanel)        UniOrg.meUI.openPanel('');
              else if (UniOrg.meUI.openQuickAdd) UniOrg.meUI.openQuickAdd();
            }, 150);
          }
        }
        break;

      case 'manual-entry':
        if (UniOrg.manualEntry && UniOrg.manualEntry.init && !alreadyInit) {
          UniOrg.manualEntry.init();
        }
        // If text was passed as param, prefill
        if (params && params.text && UniOrg.manualEntry && UniOrg.manualEntry.prefill) {
          UniOrg.manualEntry.prefill(params.text);
        }
        break;

      case 'graph':
        // Graph re-mounts its canvas each visit; init() is idempotent (guards
        // with its own _mounted flag, reset by destroy() on leave).
        if (UniOrg.graph && UniOrg.graph.init) {
          UniOrg.graph.init(container);
        }
        break;
    }

    container.dataset.routerInit = routeName;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  NAVIGATE
  //  The core routing function. Called by go().
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Navigate to a route.
   * @param {string} routeName — canonical route name
   * @param {Object} [params]  — optional { view, upload, text }
   */
  async function _navigate(routeName, params) {
    if (_isNavigating) return;
    _isNavigating = true;

    try {
      const route = ROUTES[routeName];
      if (!route) {
        console.warn(`[UniOrg.router] Unknown route: ${routeName}`);
        _show404();
        return;
      }

      // ── Auth guard ──────────────────────────────────────────────────────
      if (PROTECTED_ROUTES.has(routeName)) {
        const authed = await _isAuthenticated();
        if (!authed) {
          console.info(`[UniOrg.router] Not authenticated — redirecting to auth`);
          _isNavigating = false;
          await _navigate('auth');
          return;
        }
      }

      // ── Get or create container ─────────────────────────────────────────
      const container = _getOrCreateContainer(routeName);
      if (!container) {
        console.error(`[UniOrg.router] Could not get container for ${routeName}`);
        return;
      }

      // ── Fetch and inject HTML (once) ────────────────────────────────────
      const alreadyLoaded = container.innerHTML.trim().length > 0;
      if (!alreadyLoaded) {
        try {
          const html = await _fetchPage(routeName);
          container.innerHTML = html;
        } catch (err) {
          console.error(`[UniOrg.router] Failed to load ${routeName}:`, err);
          if (UniOrg.toast) {
            UniOrg.toast('Could not load this page. Please check your connection.', 'error');
          }
          return;
        }
      }

      // ── Clean up the route we're leaving (modules with destroy) ─────────
      if (_currentRoute === 'graph' && routeName !== 'graph' &&
          UniOrg.graph && UniOrg.graph.destroy) {
        UniOrg.graph.destroy();
      }

      // ── Show this page, hide all others ─────────────────────────────────
      _hideAllPages();
      _showPage(route.containerId);

      // ── Update state ────────────────────────────────────────────────────
      _previousRoute = _currentRoute;
      _currentRoute  = routeName;

      // ── Call page init ──────────────────────────────────────────────────
      _initPage(routeName, container, params);

      // ── Hide splash ─────────────────────────────────────────────────────
      if (window._uniorgHideLoading) window._uniorgHideLoading();

      // ── Emit navigation event ───────────────────────────────────────────
      UniOrg.events.emit('router:navigate', { route: routeName, params });

      console.info(`[UniOrg.router] → ${routeName}`);

    } catch (err) {
      console.error('[UniOrg.router] Navigation error:', err);
      if (UniOrg.toast) {
        UniOrg.toast('Navigation failed. Please refresh the page.', 'error');
      }
    } finally {
      _isNavigating = false;
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  404 HANDLER
  // ══════════════════════════════════════════════════════════════════════════

  function _show404() {
    _hideAllPages();
    _showPage('page-404');
    if (window._uniorgHideLoading) window._uniorgHideLoading();
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  SUPABASE REALTIME
  //  Subscribes to shared task changes.
  //  Emits 'realtime:task-shared' when another user shares tasks.
  // ══════════════════════════════════════════════════════════════════════════

  function _setupRealtime(userId, institutionId) {
    if (!UNIORG_CONFIG.features || !UNIORG_CONFIG.features.realtimeSync) return;

    const sb = _getSupabase();
    if (!sb) return;

    if (_realtimeChannel) {
      sb.removeChannel(_realtimeChannel);
      _realtimeChannel = null;
    }

    if (!institutionId) return;

    const _merge = (task, op) => {
      if (UniOrg.sync) UniOrg.sync.save('tasks', task, op).catch(() => {});
    };

    try {
      _realtimeChannel = sb
        .channel(`tasks-${institutionId}`)
        // INSERT ─────────────────────────────────────────────────────────
        .on('postgres_changes',
          { event: 'INSERT', schema: 'public', table: 'tasks',
            filter: `institution_id=eq.${institutionId}` },
          ({ new: task }) => {
            if (!task) return;
            if (task.visibility === 'private' && task.user_id !== userId) return;
            _merge(task, 'insert');
            if (task.user_id !== userId) {
              UniOrg.events.emit('realtime:task-shared', {
                sharedBy: task.user_id || 'A colleague', taskCount: 1, task,
              });
            } else {
              UniOrg.events.emit('realtime:own-task-changed', { action: 'insert', task });
            }
          }
        )
        // UPDATE ─────────────────────────────────────────────────────────
        .on('postgres_changes',
          { event: 'UPDATE', schema: 'public', table: 'tasks',
            filter: `institution_id=eq.${institutionId}` },
          ({ new: task }) => {
            if (!task) return;
            if (task.visibility === 'private' && task.user_id !== userId) return;
            _merge(task, 'update');
            UniOrg.events.emit('realtime:own-task-changed', { action: 'update', task });
          }
        )
        // DELETE ─────────────────────────────────────────────────────────
        .on('postgres_changes',
          { event: 'DELETE', schema: 'public', table: 'tasks',
            filter: `institution_id=eq.${institutionId}` },
          ({ old }) => {
            if (!old || !old.id) return;
            UniOrg.events.emit('realtime:own-task-changed', { action: 'delete', taskId: old.id });
          }
        )
        .subscribe((status) => {
          if (status === 'SUBSCRIBED') {
            console.info('[UniOrg.router] Realtime active (INSERT + UPDATE + DELETE)');
          }
        });
    } catch (err) {
      console.warn('[UniOrg.router] Realtime setup failed (non-fatal):', err);
    }
  }

  function _teardownRealtime() {
    const sb = _getSupabase();
    if (sb && _realtimeChannel) {
      sb.removeChannel(_realtimeChannel);
      _realtimeChannel = null;
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  APP BOOT SEQUENCE
  //  Called once on DOMContentLoaded.
  //  Determines the correct starting page.
  // ══════════════════════════════════════════════════════════════════════════

  async function _boot() {
    console.info('%c◈ UniOrg — router.js booting', 'color:#c9a84c;font-weight:bold');

    let startRoute = 'auth';
    let params     = null;

    try {
      // ── Check for existing Supabase session ───────────────────────────
      const sb = _getSupabase();
      let session = null;

      if (sb) {
        try {
          const { data } = await sb.auth.getSession();
          session = data.session;
        } catch {
          // Offline — rely on local profile
        }
      }

      if (session && session.user) {
        // Restore profile from session
        UniOrg.profile.setAuthUser(session.user);

        // Pull latest from Supabase (non-blocking)
        if (UniOrg.api && UniOrg.api.userProfile) {
          UniOrg.api.userProfile.pull().catch(() => {});
        }
      } else if (UniOrg.profile.isAuthenticated()) {
        // Offline boot: local profile says we're logged in
        // Nothing to do — proceed with local profile
      } else {
        // No session at all
        startRoute = 'auth';
        await _navigate(startRoute);
        return;
      }

      // ── Determine where to go ─────────────────────────────────────────
      const profile = UniOrg.profile.get();

      if (!UniOrg.profile.isComplete()) {
        startRoute = 'onboard';
      } else if (!UniOrg.profile.hasApiKey() && profile.mode !== 'team_shared') {
        // Onboarding complete but API key not set — go to api-setup
        // (Only for personal and team_individual modes)
        startRoute = 'api-setup';
      } else {
        startRoute = 'dashboard';
      }

      // ── Check URL params for deep linking ────────────────────────────
      try {
        const urlParams = new URLSearchParams(window.location.search);

        // Standard deep-link params
        if (urlParams.get('view') && startRoute === 'dashboard') {
          params = { view: urlParams.get('view') };
        }
        if (urlParams.get('upload') && startRoute === 'dashboard') {
          params = { upload: true };
        }

        // PWA shortcut params — manifest.json uses ?shortcut=<name>
        // Only honoured when the user is already authenticated and
        // the determined startRoute is 'dashboard'.
        const shortcut = urlParams.get('shortcut');
        if (shortcut && startRoute === 'dashboard') {
          switch (shortcut) {
            case 'add-task':
              // Navigate to dashboard first, then open the quick-add panel
              params = { shortcut: 'add-task' };
              break;
            case 'upload':
              params = { upload: true };
              break;
            case 'dashboard':
              // Default dashboard view — no extra params needed
              break;
          }
        }

        // Password reset token in URL — go to auth
        if (urlParams.get('reset')) {
          startRoute = 'auth';
          params = null;
        }
      } catch (_) {}

      // ── Set up realtime if on team mode ──────────────────────────────
      if (profile.institutionId && profile.id) {
        _setupRealtime(profile.id, profile.institutionId);
      }

      // ── Navigate ─────────────────────────────────────────────────────
      await _navigate(startRoute, params);

    } catch (err) {
      console.error('[UniOrg.router] Boot error:', err);
      // Fail safe to auth page
      await _navigate('auth').catch(() => {
        if (window._uniorgHideLoading) window._uniorgHideLoading();
      });
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  SUPABASE AUTH STATE LISTENER
  //  Sign-outs trigger redirect to auth.
  // ══════════════════════════════════════════════════════════════════════════

  function _listenAuthState() {
    const sb = _getSupabase();
    if (!sb) return;

    sb.auth.onAuthStateChange((event, session) => {
      if (event === 'SIGNED_OUT' || event === 'USER_DELETED') {
        _teardownRealtime();
        if (UniOrg.api && UniOrg.api.clearAllLocal) UniOrg.api.clearAllLocal();
        _navigate('auth');
      }
      if (event === 'SIGNED_IN' && session && session.user) {
        UniOrg.profile.setAuthUser(session.user);
        // Set up realtime if institution is known
        const profile = UniOrg.profile.get();
        if (profile.institutionId && profile.id) {
          _setupRealtime(profile.id, profile.institutionId);
        }
      }
      if (event === 'TOKEN_REFRESHED' && session) {
        // Nothing to do — Supabase JS handles the token automatically
      }
    });
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  PUBLIC API
  // ══════════════════════════════════════════════════════════════════════════

  const router = {
    /**
     * Navigate to a page.
     *
     * @param {string} destination
     *   Short name:  'dashboard', 'auth', 'onboard', 'api-setup', 'manual-entry'
     *   Full path:   '/pages/dashboard.html', 'pages/auth.html'
     *
     * @param {Object} [params]
     *   { view: 'changelog' }   — switch to a specific dashboard view
     *   { upload: true }        — open the upload view
     *   { text: 'some task...' } — prefill manual entry
     */
    go(destination, params) {
      const routeName = _resolveRoute(destination);
      if (!routeName) {
        console.warn(`[UniOrg.router] Unrecognised destination: "${destination}"`);
        _show404();
        return;
      }

      // Extract any query params embedded in the destination string
      // e.g. '/pages/dashboard.html?upload=1' → { upload: true }
      // These are merged with any explicitly passed params object.
      let inlineParams = null;
      const qIdx = destination.indexOf('?');
      if (qIdx !== -1) {
        inlineParams = {};
        try {
          new URLSearchParams(destination.slice(qIdx + 1)).forEach((val, key) => {
            // Coerce '1'/'true' to boolean; keep other values as strings
            inlineParams[key] = (val === '1' || val === 'true') ? true : val;
          });
        } catch (_) {}
      }

      const merged = (inlineParams || params)
        ? Object.assign({}, inlineParams || {}, params || {})
        : null;

      _navigate(routeName, merged);
    },

    /** Return the current route name. */
    current() {
      return _currentRoute;
    },

    /** Navigate back to the previous route, or dashboard if none. */
    back() {
      if (_previousRoute) {
        _navigate(_previousRoute);
      } else {
        _navigate('dashboard');
      }
    },
  };

  // ── Attach to global namespace ─────────────────────────────────────────────
  UniOrg.router = router;

  // ── Listen to UniOrg events that trigger navigation ───────────────────────

  // Profile onboarding complete → go to api-setup
  UniOrg.events.on('profile:onboarding-complete', () => {
    // Defer slightly so onboard.js _go('api-setup') fires first.
    // If _go() already set _isNavigating, this defer will see it's already
    // navigating and skip. If _go() failed for any reason, this is the fallback.
    setTimeout(() => _navigate('api-setup'), 50);
  });

  // API setup saved/skipped → go to dashboard
  // Deferred for same reason — api-setup.js calls _go('dashboard') directly.
  UniOrg.events.on('apisetup:saved',   () => setTimeout(() => _navigate('dashboard'), 50));
  UniOrg.events.on('apisetup:skipped', () => setTimeout(() => _navigate('dashboard'), 50));

  // Sync complete toast (already handled by index.html bootstrap, so just re-emit)
  UniOrg.events.on('sync:complete', (data) => {
    // Already handled by index.html — no duplicate toast needed
    // But if sync count > 0 and dashboardUI is active, refresh
    if (_currentRoute === 'dashboard' && data && data.count > 0) {
      if (UniOrg.dashboardUI && UniOrg.dashboardUI.refresh) {
        UniOrg.dashboardUI.refresh();
      }
    }
  });

  // ── Start auth state listener ─────────────────────────────────────────────
  _listenAuthState();

  // ── Boot on DOMContentLoaded ─────────────────────────────────────────────
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', _boot);
  } else {
    // DOM already ready
    _boot();
  }

  UniOrg.events.emit('router:ready', {});

  console.info('%c◈ UniOrg — router.js loaded', 'color:#c9a84c;font-weight:bold');

})();
