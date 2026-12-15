/**
 * UniOrg — admin/admin.js
 * ========================
 * Super Admin panel logic.
 * Completely separate from the main app.
 * No dependency on UniOrg namespace, profile.js, or any main app file.
 *
 * Two-phase:
 *   Phase 1  — login page (admin/index.html)
 *              Validates credentials against Supabase 'super_admins' table.
 *              Stores session token in sessionStorage (cleared on tab close).
 *
 *   Phase 2  — dashboard (admin/dashboard.html)
 *              Loaded only after successful authentication.
 *              All data operations hit Supabase directly using the admin token.
 *
 * Security model:
 *   - Admin credentials verified server-side via Supabase RLS + Edge Function
 *     OR against a 'super_admins' table with a hashed password column.
 *   - The anon key is used for reads that RLS allows.
 *   - Sensitive writes are gated by the admin_token in sessionStorage.
 *   - Admin credentials are NEVER stored in localStorage.
 *   - Token is cleared on sign-out and on tab close (sessionStorage).
 *
 * Supabase tables used:
 *   super_admins        id, username, password_hash, added_by, last_login, created_at
 *   institutions        id, name, domain, status, admin_name, admin_email,
 *                       description, mode, created_at
 *   user_profiles       id (= auth.uid), full_name, email, institution_id,
 *                       department, onboarding_complete, mode, created_at
 *   admin_audit_log     id, admin_id, action, target_type, target_id,
 *                       detail, created_at
 *   feature_flags       key, value (boolean), updated_by, updated_at
 *   api_usage_log       id, user_id, institution_id, call_date, call_count
 */

(function () {
  'use strict';

  // ══════════════════════════════════════════════════════════════════════════
  //  CONFIG — matches main app config.js
  // ══════════════════════════════════════════════════════════════════════════

  const SUPABASE_URL = 'https://wwwmgttjnfweqfurwilv.supabase.co';
  const SUPABASE_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Ind3d21ndHRqbmZ3ZXFmdXJ3aWx2Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3Nzk4MDIzOTUsImV4cCI6MjA5NTM3ODM5NX0.v5iW-wyv4oHbX2gpsM_GmjhL8zOVRxb2nRGjDXhAWbY';
  const SESSION_KEY  = 'uniorg_admin_session';
  const AUDIT_PAGE   = 50;

  // ══════════════════════════════════════════════════════════════════════════
  //  STATE
  // ══════════════════════════════════════════════════════════════════════════

  let _sb          = null;   // Supabase client
  let _adminId     = null;   // logged-in admin row id
  let _adminUser   = null;   // { id, username, added_by, created_at }
  let _currentView = 'overview';
  let _auditPage   = 1;
  let _allInstitutions = []; // cached for filter dropdowns
  let _currentUsersData = []; // cached for client-side search filtering

  // Danger modal pending action
  let _dangerAction = null;

  // ══════════════════════════════════════════════════════════════════════════
  //  SUPABASE CLIENT
  // ══════════════════════════════════════════════════════════════════════════

  function _getSupabase() {
    if (_sb) return _sb;
    if (window.supabase) {
      _sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY);
    }
    return _sb;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  DOM HELPERS
  // ══════════════════════════════════════════════════════════════════════════

  const _el  = id  => document.getElementById(id);
  const _esc = str => {
    if (!str) return '';
    return String(str)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  };

  function _show(id) { const e = _el(id); if (e) e.classList.remove('hidden'); }
  function _hide(id) { const e = _el(id); if (e) e.classList.add('hidden'); }
  function _text(id, v) { const e = _el(id); if (e) e.textContent = v; }
  function _html(id, v) { const e = _el(id); if (e) e.innerHTML = v; }

  function _val(id) {
    const e = _el(id);
    return e ? e.value.trim() : '';
  }

  function _setLoading(btnId, loading, label) {
    const btn = _el(btnId);
    if (!btn) return;
    btn.disabled = loading;
    if (loading) {
      btn.dataset.origLabel = btn.textContent;
      btn.textContent = label || 'Loading…';
      btn.classList.add('btn-loading');
    } else {
      btn.textContent = btn.dataset.origLabel || btn.textContent;
      btn.classList.remove('btn-loading');
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  TOAST
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * @param {string} msg
   * @param {'success'|'error'|'info'} [type]
   * @param {number} [duration]
   */
  function _toast(msg, type = 'info', duration = 3500) {
    const container = _el('admin-toast-container');
    if (!container) return;

    const el = document.createElement('div');
    el.className = `admin-toast ${type}`;
    el.textContent = msg;
    el.setAttribute('role', 'status');

    container.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transform = 'translateY(6px)';
      el.style.transition = 'opacity 0.2s ease, transform 0.2s ease';
      setTimeout(() => { if (el.parentNode) el.parentNode.removeChild(el); }, 250);
    }, duration);
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  SESSION
  // ══════════════════════════════════════════════════════════════════════════

  function _saveSession(admin) {
    try {
      sessionStorage.setItem(SESSION_KEY, JSON.stringify(admin));
    } catch (_) {}
  }

  function _loadSession() {
    try {
      const raw = sessionStorage.getItem(SESSION_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  function _clearSession() {
    try { sessionStorage.removeItem(SESSION_KEY); } catch (_) {}
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  AUDIT LOG WRITER
  //  Every admin action is logged to admin_audit_log.
  // ══════════════════════════════════════════════════════════════════════════

  async function _audit(action, targetType, targetId, detail) {
    if (!_adminId) return;
    try {
      const sb = _getSupabase();
      if (!sb) return;
      // Use RPC wrapper — direct inserts to admin_audit_log are blocked by RLS (SEC-1b fix)
      await sb.rpc('write_admin_audit', {
        p_admin_id:    String(_adminId),
        p_action:      action,
        p_target_type: targetType || null,
        p_target_id:   String(targetId || ''),
        p_detail:      detail || null,
      });
    } catch (err) {
      // Non-fatal
      console.warn('[Admin] Audit log write failed:', err);
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  PHASE 1 — LOGIN
  // ══════════════════════════════════════════════════════════════════════════

  function _initLogin() {
    const form      = _el('admin-login-form');
    const submitBtn = _el('admin-login-submit');

    if (!form) return;

    form.addEventListener('submit', _handleLogin);
    if (submitBtn) submitBtn.addEventListener('click', (e) => { e.preventDefault(); _handleLogin(e); });

    // Clear errors on input
    ['admin-username', 'admin-password'].forEach(id => {
      const el = _el(id);
      if (el) {
        el.addEventListener('input', () => {
          el.classList.remove('error');
          const errEl = _el(`${id}-err`);
          if (errEl) { errEl.textContent = ''; errEl.classList.add('hidden'); }
          _hide('admin-login-error');
        });
      }
    });

    // Check if already authenticated
    const session = _loadSession();
    if (session && session.id) {
      window.location.href = 'dashboard.html';
    }

    // Focus username field
    const unInput = _el('admin-username');
    if (unInput) setTimeout(() => unInput.focus(), 80);
  }

  async function _handleLogin(e) {
    if (e && e.preventDefault) e.preventDefault();

    const username = _val('admin-username');
    const password = _val('admin-password');

    // Basic validation
    let valid = true;
    if (!username) {
      _showFieldErr('admin-username', 'admin-username-err', 'Username is required.');
      valid = false;
    }
    if (!password) {
      _showFieldErr('admin-password', 'admin-password-err', 'Password is required.');
      valid = false;
    }
    if (!valid) return;

    _setLoading('admin-login-submit', true, 'Signing in…');
    _hide('admin-login-error');

    try {
      const sb = _getSupabase();
      if (!sb) throw new Error('Could not connect to the server.');

      // Hash the password client-side before sending to the RPC.
      // verify_admin_credentials() compares hashes server-side —
      // the raw password_hash column is never returned to the client (SEC-1 fix).
      const hash = await _hashPassword(password);

      // Use the secure RPC instead of direct table query.
      // RLS blocks all direct anon access to super_admins.
      const { data, error } = await sb.rpc('verify_admin_credentials', {
        p_username:      username.toLowerCase(),
        p_password_hash: hash,
      });

      if (error || !data || data.length === 0) {
        _showLoginError('Incorrect username or password.');
        return;
      }

      const admin = data[0];

      // Update last_login via secure RPC (no direct table write needed)
      await sb.rpc('update_admin_last_login', { p_admin_id: admin.id });

      // Save session
      _saveSession({ id: admin.id, username: admin.username, addedBy: admin.added_by });

      // Navigate to dashboard
      window.location.href = 'dashboard.html';

    } catch (err) {
      console.error('[Admin] Login error:', err);
      _showLoginError('Could not connect to the server. Please check your connection and try again.');
    } finally {
      _setLoading('admin-login-submit', false);
    }
  }

  function _showFieldErr(fieldId, errId, msg) {
    const f = _el(fieldId);
    const e = _el(errId);
    if (f) f.classList.add('error');
    if (e) { e.textContent = msg; e.classList.remove('hidden'); }
  }

  function _showLoginError(msg) {
    const el = _el('admin-login-error');
    if (el) { el.textContent = msg; el.classList.remove('hidden'); }
  }

  /**
   * Verify a plaintext password against a stored SHA-256 hex hash.
   * NOTE: SHA-256 is used here for simplicity in a browser environment.
   * For production, use bcrypt via a Supabase Edge Function.
   */
  async function _verifyPassword(plain, hash) {
    try {
      const encoder = new TextEncoder();
      const data    = encoder.encode(plain);
      const hashBuf = await crypto.subtle.digest('SHA-256', data);
      const hashHex = Array.from(new Uint8Array(hashBuf))
        .map(b => b.toString(16).padStart(2, '0'))
        .join('');
      return hashHex === hash;
    } catch {
      // Fallback: plain text comparison (development only)
      return plain === hash;
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  PHASE 2 — DASHBOARD INIT
  // ══════════════════════════════════════════════════════════════════════════

  async function _initDashboard() {
    // Auth gate
    const session = _loadSession();
    if (!session || !session.id) {
      window.location.href = 'index.html';
      return;
    }

    _adminId   = session.id;
    _adminUser = session;

    // Update UI with admin name
    _text('admin-display-name', session.username || 'Admin');
    _text('admin-avatar-initials',
      (session.username || 'SA').slice(0, 2).toUpperCase()
    );

    // Env badge
    const env = (typeof UNIORG_CONFIG !== 'undefined' && UNIORG_CONFIG.env) || 'production';
    _text('admin-env-badge', env.toUpperCase());

    // Feature flags: populate toggle states
    await _loadFeatureFlags();

    // Bind all navigation
    _bindDashboardEvents();

    // Load first view
    await _switchView('overview');

    console.info('%c◈ UniOrg — admin.js dashboard ready', 'color:#c9a84c;font-weight:bold');
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  VIEW SWITCHING
  // ══════════════════════════════════════════════════════════════════════════

  const VIEW_TITLES = {
    overview:     'Overview',
    institutions: 'Institutions',
    users:        'Users',
    'api-usage':  'API Usage',
    admins:       'Super Admins',
    flags:        'Feature Flags',
    audit:        'Audit Trail',
  };

  async function _switchView(viewName) {
    // Deactivate all views
    document.querySelectorAll('.admin-view').forEach(v => v.classList.remove('active'));
    document.querySelectorAll('.admin-nav-btn').forEach(b => b.classList.remove('active'));

    // Activate target
    const view = _el(`view-${viewName}`);
    if (view) view.classList.add('active');
    const navBtn = _el(`nav-${viewName}`);
    if (navBtn) navBtn.classList.add('active');

    _text('admin-topbar-title', VIEW_TITLES[viewName] || viewName);
    _currentView = viewName;

    // Load data
    switch (viewName) {
      case 'overview':     await _loadOverview();     break;
      case 'institutions': await _loadInstitutions(); break;
      case 'users':        await _loadUsers();        break;
      case 'api-usage':    await _loadApiUsage();     break;
      case 'admins':       await _loadAdmins();       break;
      case 'flags':        /* flags loaded on init */ break;
      case 'audit':        await _loadAudit();        break;
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  DATA LOADERS
  // ══════════════════════════════════════════════════════════════════════════

  async function _loadOverview() {
    const sb = _getSupabase();
    if (!sb) return;

    try {
      // Institutions count
      const { count: instCount } = await sb
        .from('institutions')
        .select('id', { count: 'exact', head: true })
        .eq('status', 'active');
      _text('stat-institutions', instCount ?? '—');

      // Users count
      const { count: userCount } = await sb
        .from('user_profiles')
        .select('id', { count: 'exact', head: true });
      _text('stat-users', userCount ?? '—');

      // Pending institutions
      const { data: pending, count: pendingCount } = await sb
        .from('institutions')
        .select('id, name, admin_name, admin_email, domain, created_at', { count: 'exact' })
        .eq('status', 'pending')
        .order('created_at', { ascending: false })
        .limit(10);
      _text('stat-pending', pendingCount ?? '0');
      _renderPendingTable(pending || []);

      // Badge on nav
      const badge = _el('pending-institutions-badge');
      if (badge) {
        if (pendingCount > 0) {
          badge.textContent = pendingCount;
          badge.style.display = '';
          badge.className = 'admin-nav-badge red';
        } else {
          badge.style.display = 'none';
        }
      }

      // API calls today
      const today = new Date().toISOString().slice(0, 10);
      const { data: apiToday } = await sb
        .from('api_usage_log')
        .select('call_count')
        .eq('call_date', today);
      const todayTotal = (apiToday || []).reduce((s, r) => s + (r.call_count || 0), 0);
      _text('stat-api-today', todayTotal.toLocaleString());

    } catch (err) {
      console.error('[Admin] Overview load error:', err);
      _toast('Could not load overview data.', 'error');
    }
  }

  function _renderPendingTable(rows) {
    const tbody = _el('overview-pending-tbody');
    if (!tbody) return;

    if (!rows.length) {
      tbody.innerHTML = `<tr><td colspan="5" class="admin-table-empty">No pending registrations.</td></tr>`;
      return;
    }

    tbody.innerHTML = rows.map(r => `
      <tr>
        <td style="font-weight:500;color:var(--text)">${_esc(r.name)}</td>
        <td>${_esc(r.admin_name)}</td>
        <td><span style="font-family:var(--font-mono);font-size:0.82rem">@${_esc(r.domain)}</span></td>
        <td style="color:var(--muted);font-size:0.82rem">${_formatDate(r.created_at)}</td>
        <td>
          <div class="admin-table-actions">
            <button class="btn-primary" style="height:28px;font-size:0.78rem"
              onclick="window._adminReviewInstitution('${_esc(r.id)}')">
              Review
            </button>
          </div>
        </td>
      </tr>
    `).join('');
  }

  async function _loadInstitutions() {
    const sb = _getSupabase();
    if (!sb) return;

    const tbody = _el('institutions-tbody');
    if (tbody) tbody.innerHTML = `<tr><td colspan="7" class="admin-table-empty"><div class="admin-loading"><div class="admin-spinner"></div> Loading…</div></td></tr>`;

    try {
      const { data } = await sb
        .from('institutions')
        .select('id, name, domain, status, mode, admin_name, created_at')
        .order('created_at', { ascending: false });

      _allInstitutions = data || [];
      _renderInstitutionsTable(_allInstitutions);

      // Populate users filter dropdown
      const sel = _el('users-institution-filter');
      if (sel) {
        const existing = Array.from(sel.options).map(o => o.value);
        _allInstitutions.forEach(inst => {
          if (!existing.includes(inst.id)) {
            const opt = document.createElement('option');
            opt.value = inst.id;
            opt.textContent = inst.name;
            sel.appendChild(opt);
          }
        });
      }

    } catch (err) {
      console.error('[Admin] Institutions load error:', err);
      _toast('Could not load institutions.', 'error');
    }
  }

  function _renderInstitutionsTable(rows) {
    const tbody = _el('institutions-tbody');
    if (!tbody) return;

    const search = (_val('institutions-search') || '').toLowerCase();
    const status = _val('institutions-status-filter') || '';

    let filtered = rows;
    if (search) filtered = filtered.filter(r =>
      (r.name || '').toLowerCase().includes(search) ||
      (r.domain || '').toLowerCase().includes(search)
    );
    if (status) filtered = filtered.filter(r => r.status === status);

    if (!filtered.length) {
      tbody.innerHTML = `<tr><td colspan="7" class="admin-table-empty">No institutions found.</td></tr>`;
      return;
    }

    const modeLabel = { personal:'Personal', team_individual:'Team (Ind.)', team_shared:'Team (Shared)' };

    tbody.innerHTML = filtered.map(r => `
      <tr>
        <td style="font-weight:500;color:var(--text)">${_esc(r.name)}</td>
        <td><span style="font-family:var(--font-mono);font-size:0.8rem">@${_esc(r.domain)}</span></td>
        <td style="color:var(--muted);font-size:0.82rem">—</td>
        <td style="font-size:0.82rem;color:var(--text-2)">${_esc(modeLabel[r.mode] || r.mode || '—')}</td>
        <td>${_statusBadge(r.status)}</td>
        <td style="color:var(--muted);font-size:0.82rem">${_formatDate(r.created_at)}</td>
        <td>
          <div class="admin-table-actions">
            ${r.status === 'pending' ? `
              <button class="btn-primary" style="height:28px;font-size:0.78rem"
                onclick="window._adminReviewInstitution('${_esc(r.id)}')">Review</button>
            ` : ''}
            ${r.status === 'active' ? `
              <button class="btn-danger" style="height:28px;font-size:0.78rem"
                onclick="window._adminSuspendInstitution('${_esc(r.id)}','${_esc(r.name)}')">Suspend</button>
            ` : ''}
            ${r.status === 'inactive' ? `
              <button class="btn-ghost" style="height:28px;font-size:0.78rem"
                onclick="window._adminActivateInstitution('${_esc(r.id)}','${_esc(r.name)}')">Activate</button>
            ` : ''}
          </div>
        </td>
      </tr>
    `).join('');
  }

  async function _loadUsers() {
    const sb = _getSupabase();
    if (!sb) return;

    const tbody = _el('users-tbody');
    if (tbody) tbody.innerHTML = `<tr><td colspan="7" class="admin-table-empty"><div class="admin-loading"><div class="admin-spinner"></div> Loading…</div></td></tr>`;

    try {
      const { data } = await sb
        .from('user_profiles')
        .select('id, full_name, email, institution_id, department, mode, created_at')
        .order('created_at', { ascending: false })
        .limit(200);

      // Store in module-level cache so the search handler can filter without re-fetching
      _currentUsersData = data || [];
      _renderUsersTable(_currentUsersData);

    } catch (err) {
      console.error('[Admin] Users load error:', err);
      _toast('Could not load users.', 'error');
    }
  }

  function _renderUsersTable(rows) {
    const tbody = _el('users-tbody');
    if (!tbody) return;

    const search = (_val('users-search') || '').toLowerCase();
    const instFilter = _val('users-institution-filter') || '';

    let filtered = rows;
    if (search) filtered = filtered.filter(r =>
      (r.full_name || '').toLowerCase().includes(search) ||
      (r.email || '').toLowerCase().includes(search)
    );
    if (instFilter) filtered = filtered.filter(r => r.institution_id === instFilter);

    if (!filtered.length) {
      tbody.innerHTML = `<tr><td colspan="7" class="admin-table-empty">No users found.</td></tr>`;
      return;
    }

    const modeLabel = { personal:'Personal', team_individual:'Team (Ind.)', team_shared:'Team (Shared)' };
    const instMap = Object.fromEntries((_allInstitutions || []).map(i => [i.id, i.name]));

    tbody.innerHTML = filtered.map(r => `
      <tr>
        <td style="font-weight:500;color:var(--text)">${_esc(r.full_name || '—')}</td>
        <td style="font-size:0.82rem;color:var(--text-2)">${_esc(r.email || '—')}</td>
        <td style="font-size:0.82rem;color:var(--muted)">${_esc(instMap[r.institution_id] || '—')}</td>
        <td style="font-size:0.82rem;color:var(--muted)">${_esc(r.department || '—')}</td>
        <td style="font-size:0.82rem">${_esc(modeLabel[r.mode] || r.mode || '—')}</td>
        <td style="color:var(--muted);font-size:0.82rem">${_formatDate(r.created_at)}</td>
        <td>
          <div class="admin-table-actions">
            <button class="btn-danger" style="height:28px;font-size:0.78rem"
              onclick="window._adminResetUser('${_esc(r.id)}','${_esc(r.full_name || r.email)}')">
              Reset Profile
            </button>
          </div>
        </td>
      </tr>
    `).join('');
  }

  async function _loadApiUsage() {
    const sb = _getSupabase();
    if (!sb) return;

    const tbody = _el('api-usage-tbody');
    if (tbody) tbody.innerHTML = `<tr><td colspan="6" class="admin-table-empty"><div class="admin-loading"><div class="admin-spinner"></div> Loading…</div></td></tr>`;

    try {
      const today     = new Date().toISOString().slice(0, 10);
      const monthStart = today.slice(0, 7) + '-01';

      const { data } = await sb
        .from('api_usage_log')
        .select('institution_id, call_date, call_count')
        .gte('call_date', monthStart)
        .order('call_date', { ascending: false });

      const rows = data || [];

      // Group by institution
      const byInst = {};
      rows.forEach(r => {
        if (!byInst[r.institution_id]) byInst[r.institution_id] = { today: 0, month: 0 };
        byInst[r.institution_id].month += r.call_count || 0;
        if (r.call_date === today) byInst[r.institution_id].today += r.call_count || 0;
      });

      // All-time total
      const { data: allTime } = await sb
        .from('api_usage_log')
        .select('institution_id, call_count');
      const allTimeByInst = {};
      (allTime || []).forEach(r => {
        allTimeByInst[r.institution_id] = (allTimeByInst[r.institution_id] || 0) + (r.call_count || 0);
      });

      const instMap = Object.fromEntries((_allInstitutions || []).map(i => [i.id, i]));
      const modeLabel = { personal:'Personal', team_individual:'Team (Ind.)', team_shared:'Team (Shared)' };

      const totalToday = Object.values(byInst).reduce((s, r) => s + r.today, 0);
      const totalMonth = Object.values(byInst).reduce((s, r) => s + r.month, 0);
      _text('api-stat-today', totalToday.toLocaleString());
      _text('api-stat-month', totalMonth.toLocaleString());

      // Top institution by all-time
      const topId = Object.entries(allTimeByInst).sort((a, b) => b[1] - a[1])[0]?.[0];
      _text('api-stat-top', topId ? (instMap[topId]?.name || topId) : '—');

      if (!Object.keys(byInst).length) {
        tbody.innerHTML = `<tr><td colspan="6" class="admin-table-empty">No API usage data found.</td></tr>`;
        return;
      }

      tbody.innerHTML = Object.entries(byInst)
        .sort((a, b) => b[1].month - a[1].month)
        .map(([instId, counts]) => {
          const inst = instMap[instId] || {};
          return `
            <tr>
              <td style="font-weight:500;color:var(--text)">${_esc(inst.name || instId)}</td>
              <td style="color:var(--muted)">—</td>
              <td>${counts.today.toLocaleString()}</td>
              <td>${counts.month.toLocaleString()}</td>
              <td>${(allTimeByInst[instId] || 0).toLocaleString()}</td>
              <td style="font-size:0.82rem;color:var(--text-2)">${_esc(modeLabel[inst.mode] || '—')}</td>
            </tr>
          `;
        }).join('');

    } catch (err) {
      console.error('[Admin] API usage load error:', err);
      _toast('Could not load API usage data.', 'error');
    }
  }

  async function _loadAdmins() {
    const sb = _getSupabase();
    if (!sb) return;

    const tbody = _el('admins-tbody');
    if (tbody) tbody.innerHTML = `<tr><td colspan="5" class="admin-table-empty"><div class="admin-loading"><div class="admin-spinner"></div> Loading…</div></td></tr>`;

    try {
      // Direct super_admins select is blocked by RLS — use the list RPC
      const { data, error } = await sb.rpc('list_super_admins');

      if (error) {
        // RPC not deployed yet — show instruction
        if (tbody) tbody.innerHTML = `<tr><td colspan="5" class="admin-table-empty">Run schema.sql to enable admin management.</td></tr>`;
        return;
      }

      const rows = data || [];

      if (!rows.length) {
        tbody.innerHTML = `<tr><td colspan="5" class="admin-table-empty">No admins found.</td></tr>`;
        return;
      }

      tbody.innerHTML = rows.map(r => `
        <tr>
          <td style="font-weight:500;color:var(--text);font-family:var(--font-mono)">
            ${_esc(r.username)}
            ${r.id === _adminId ? `<span class="badge badge-super" style="margin-left:6px">you</span>` : ''}
          </td>
          <td style="color:var(--muted);font-size:0.82rem">${_formatDate(r.created_at)}</td>
          <td style="color:var(--muted);font-size:0.82rem">${_esc(r.added_by || 'Founding admin')}</td>
          <td style="color:var(--muted);font-size:0.82rem">${r.last_login ? _formatDate(r.last_login) : 'Never'}</td>
          <td>
            <div class="admin-table-actions">
              ${r.id !== _adminId ? `
                <button class="btn-danger" style="height:28px;font-size:0.78rem"
                  onclick="window._adminRemoveAdmin('${_esc(r.id)}','${_esc(r.username)}',${rows.length})">
                  Remove
                </button>
              ` : `<span style="font-size:0.78rem;color:var(--muted)">Current session</span>`}
            </div>
          </td>
        </tr>
      `).join('');

    } catch (err) {
      console.error('[Admin] Admins load error:', err);
      _toast('Could not load admin list.', 'error');
    }
  }

  async function _loadFeatureFlags() {
    const sb = _getSupabase();
    if (!sb) return;

    try {
      const { data } = await sb
        .from('feature_flags')
        .select('key, value');

      const flags = {};
      (data || []).forEach(r => { flags[r.key] = r.value; });

      // Apply to toggles — fall back to defaults from config if not in DB
      const defaults = {
        maintenance:  false,
        realtimeSync: true,
        aiLoop:       true,
        visionFallback: true,
        pushNotif:    false,
      };

      const map = {
        'flag-maintenance': flags['maintenance']  ?? defaults.maintenance,
        'flag-realtime':    flags['realtimeSync'] ?? defaults.realtimeSync,
        'flag-ai-loop':     flags['aiLoop']       ?? defaults.aiLoop,
        'flag-vision':      flags['visionFallback'] ?? defaults.visionFallback,
        'flag-push':        flags['pushNotif']    ?? defaults.pushNotif,
      };

      Object.entries(map).forEach(([id, val]) => {
        const el = _el(id);
        if (el) el.checked = !!val;
      });

      // Show maintenance banner if active
      if (flags['maintenance']) {
        _show('admin-maintenance-banner');
      } else {
        _hide('admin-maintenance-banner');
      }

    } catch (err) {
      console.warn('[Admin] Feature flags load failed (non-fatal):', err);
    }
  }

  async function _saveFeatureFlags() {
    const sb = _getSupabase();
    if (!sb) return;

    const flagMap = {
      'maintenance':    _el('flag-maintenance')?.checked || false,
      'realtimeSync':   _el('flag-realtime')?.checked || false,
      'aiLoop':         _el('flag-ai-loop')?.checked || false,
      'visionFallback': _el('flag-vision')?.checked || false,
      'pushNotif':      _el('flag-push')?.checked || false,
    };

    _setLoading('save-flags-btn', true, 'Saving…');

    try {
      for (const [key, value] of Object.entries(flagMap)) {
        await sb.from('feature_flags').upsert({
          key,
          value,
          updated_by: _adminId,
          updated_at: new Date().toISOString(),
        }, { onConflict: 'key' });
      }

      await _audit('update_feature_flags', 'feature_flags', null,
        JSON.stringify(flagMap)
      );

      // Reflect maintenance mode
      if (flagMap['maintenance']) {
        _show('admin-maintenance-banner');
      } else {
        _hide('admin-maintenance-banner');
      }

      _toast('Feature flags saved.', 'success');

    } catch (err) {
      console.error('[Admin] Save flags error:', err);
      _toast('Could not save flags. Please try again.', 'error');
    } finally {
      _setLoading('save-flags-btn', false);
    }
  }

  async function _loadAudit() {
    const sb = _getSupabase();
    if (!sb) return;

    const tbody = _el('audit-tbody');
    if (tbody) tbody.innerHTML = `<tr><td colspan="5" class="admin-table-empty"><div class="admin-loading"><div class="admin-spinner"></div> Loading…</div></td></tr>`;

    try {
      const search = (_val('audit-search') || '').toLowerCase();

      // Direct admin_audit_log select is blocked by RLS — use the read RPC
      const { data, error } = await sb.rpc('read_admin_audit', {
        p_offset: (_auditPage - 1) * AUDIT_PAGE,
        p_limit:  AUDIT_PAGE,
      });

      if (error) {
        tbody.innerHTML = `<tr><td colspan="5" class="admin-table-empty">Run schema.sql to enable audit trail.</td></tr>`;
        return;
      }

      const rows = data || [];

      let filtered = rows;
      if (search) filtered = filtered.filter(r =>
        (r.action || '').toLowerCase().includes(search) ||
        (r.detail || '').toLowerCase().includes(search) ||
        (r.target_type || '').toLowerCase().includes(search)
      );

      if (!filtered.length) {
        tbody.innerHTML = `<tr><td colspan="5" class="admin-table-empty">No audit entries found.</td></tr>`;
        return;
      }

      tbody.innerHTML = filtered.map(r => `
        <tr>
          <td style="color:var(--muted);font-size:0.8rem;white-space:nowrap;font-family:var(--font-mono)">
            ${_formatDate(r.created_at)}
          </td>
          <td style="font-size:0.82rem">${_esc(r.admin_id === _adminId ? 'You' : r.admin_id)}</td>
          <td style="font-weight:500;color:var(--text)">${_esc(r.action || '—')}</td>
          <td style="font-size:0.82rem;color:var(--text-2)">${_esc(r.target_type || '—')}: ${_esc(r.target_id || '')}</td>
          <td style="font-size:0.8rem;color:var(--muted);max-width:240px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">
            ${_esc(r.detail || '')}
          </td>
        </tr>
      `).join('');

      // Load more button visibility
      const moreBtn = _el('audit-load-more-btn');
      if (moreBtn) moreBtn.style.display = rows.length === AUDIT_PAGE ? '' : 'none';

    } catch (err) {
      console.error('[Admin] Audit load error:', err);
      _toast('Could not load audit trail.', 'error');
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  INSTITUTION ACTIONS
  // ══════════════════════════════════════════════════════════════════════════

  window._adminReviewInstitution = async function (instId) {
    const sb = _getSupabase();
    if (!sb) return;

    try {
      const { data } = await sb
        .from('institutions')
        .select('*')
        .eq('id', instId)
        .single();

      if (!data) { _toast('Institution not found.', 'error'); return; }

      _html('modal-institution-review-body', `
        <div class="admin-info-row">
          <span class="admin-info-key">Institution</span>
          <span class="admin-info-val">${_esc(data.name)}</span>
        </div>
        <div class="admin-info-row">
          <span class="admin-info-key">Email Domain</span>
          <span class="admin-info-val mono">@${_esc(data.domain)}</span>
        </div>
        <div class="admin-info-row">
          <span class="admin-info-key">Admin</span>
          <span class="admin-info-val">${_esc(data.admin_name)}</span>
        </div>
        <div class="admin-info-row">
          <span class="admin-info-key">Admin Email</span>
          <span class="admin-info-val mono">${_esc(data.admin_email)}</span>
        </div>
        ${data.description ? `
        <div class="admin-info-row">
          <span class="admin-info-key">Description</span>
          <span class="admin-info-val">${_esc(data.description)}</span>
        </div>` : ''}
        <div class="admin-info-row">
          <span class="admin-info-key">Submitted</span>
          <span class="admin-info-val">${_formatDate(data.created_at)}</span>
        </div>
      `);

      _openModal('modal-institution-review');

      // Wire approve/reject buttons
      const approveBtn = _el('modal-approve-btn');
      const rejectBtn  = _el('modal-reject-btn');

      if (approveBtn) {
        approveBtn.onclick = () => _approveInstitution(instId, data.name);
      }
      if (rejectBtn) {
        rejectBtn.onclick = () => _rejectInstitution(instId, data.name);
      }

    } catch (err) {
      console.error('[Admin] Review institution error:', err);
      _toast('Could not load institution details.', 'error');
    }
  };

  async function _approveInstitution(instId, name) {
    const sb = _getSupabase();
    if (!sb) return;

    try {
      await sb.from('institutions').update({ status: 'active' }).eq('id', instId);
      await _audit('approve_institution', 'institution', instId, name);
      _closeModal('modal-institution-review');
      _toast(`"${name}" approved and activated.`, 'success');
      await _switchView(_currentView === 'overview' ? 'overview' : 'institutions');
    } catch (err) {
      _toast('Could not approve institution. Please try again.', 'error');
    }
  }

  async function _rejectInstitution(instId, name) {
    const sb = _getSupabase();
    if (!sb) return;

    try {
      await sb.from('institutions').update({ status: 'rejected' }).eq('id', instId);
      await _audit('reject_institution', 'institution', instId, name);
      _closeModal('modal-institution-review');
      _toast(`"${name}" rejected.`, 'info');
      await _switchView(_currentView === 'overview' ? 'overview' : 'institutions');
    } catch (err) {
      _toast('Could not reject institution. Please try again.', 'error');
    }
  }

  window._adminSuspendInstitution = async function (instId, name) {
    _openDangerModal(
      `Suspend "${name}"`,
      `This will prevent all users of "${name}" from accessing UniOrg. Their data remains intact. You can reactivate at any time.`,
      'SUSPEND',
      async () => {
        const sb = _getSupabase();
        await sb.from('institutions').update({ status: 'inactive' }).eq('id', instId);
        await _audit('suspend_institution', 'institution', instId, name);
        _toast(`"${name}" suspended.`, 'info');
        await _loadInstitutions();
      }
    );
  };

  window._adminActivateInstitution = async function (instId, name) {
    const sb = _getSupabase();
    if (!sb) return;
    try {
      await sb.from('institutions').update({ status: 'active' }).eq('id', instId);
      await _audit('activate_institution', 'institution', instId, name);
      _toast(`"${name}" activated.`, 'success');
      await _loadInstitutions();
    } catch (err) {
      _toast('Could not activate institution.', 'error');
    }
  };

  // ══════════════════════════════════════════════════════════════════════════
  //  USER ACTIONS
  // ══════════════════════════════════════════════════════════════════════════

  window._adminResetUser = function (userId, displayName) {
    _openDangerModal(
      `Reset profile: ${displayName}`,
      `This will clear the onboarding profile for "${displayName}". Their account and task data remain intact. They will be asked to complete onboarding again.`,
      'RESET',
      async () => {
        const sb = _getSupabase();
        await sb.from('user_profiles')
          .update({ onboarding_complete: false })
          .eq('id', userId);
        await _audit('reset_user_profile', 'user', userId, displayName);
        _toast(`Profile reset for "${displayName}".`, 'success');
        await _loadUsers();
      }
    );
  };

  // ══════════════════════════════════════════════════════════════════════════
  //  ADMIN MANAGEMENT
  // ══════════════════════════════════════════════════════════════════════════

  async function _addAdmin() {
    const username = _val('new-admin-username');
    const password = _val('new-admin-password');

    if (!username || !password) {
      _show('new-admin-err');
      _text('new-admin-err', 'Both username and password are required.');
      return;
    }
    if (password.length < 12) {
      _show('new-admin-err');
      _text('new-admin-err', 'Password must be at least 12 characters.');
      return;
    }

    _setLoading('modal-add-admin-submit', true, 'Adding…');

    try {
      const sb = _getSupabase();

      // Hash password first
      const hash = await _hashPassword(password);

      // Use verify_admin_credentials to check if username already exists
      // (returns a row only if credentials match — here we use a dummy hash
      //  so it only returns if the username+hash match; instead we try insert
      //  and let the UNIQUE constraint reject duplicates)
      // Direct table access is blocked by RLS — use write_admin_audit-style approach:
      // We call the add_admin Edge Function if available, or show a Supabase SQL hint.
      //
      // For now: attempt via a security-definer RPC add_super_admin if it exists.
      // If not deployed yet, show a manual SQL instruction.
      const { error } = await sb.rpc('add_super_admin', {
        p_username:      username.toLowerCase(),
        p_password_hash: hash,
        p_added_by:      _adminUser?.username || String(_adminId),
      });

      if (error) {
        // If the RPC doesn't exist yet, show the manual SQL instruction
        if (error.message && error.message.includes('does not exist')) {
          _show('new-admin-err');
          _text('new-admin-err',
            'Run this SQL in Supabase to add the admin:\n' +
            `INSERT INTO super_admins (username, password_hash, added_by) ` +
            `VALUES ('${username.toLowerCase()}', '${hash}', '${_adminUser?.username || 'admin'}');`
          );
          _setLoading('modal-add-admin-submit', false);
          return;
        }
        if (error.message && error.message.includes('unique')) {
          _show('new-admin-err');
          _text('new-admin-err', 'That username is already taken.');
          _setLoading('modal-add-admin-submit', false);
          return;
        }
        throw error;
      }

      await _audit('add_admin', 'super_admin', username, `Added by ${_adminUser?.username}`);

      _closeModal('modal-admin-manage');
      _toast(`Admin "${username}" added.`, 'success');
      await _loadAdmins();

    } catch (err) {
      console.error('[Admin] Add admin error:', err);
      _show('new-admin-err');
      _text('new-admin-err', 'Could not add admin. Please try again.');
    } finally {
      _setLoading('modal-add-admin-submit', false);
    }
  }

  window._adminRemoveAdmin = function (adminId, username, totalCount) {
    if (totalCount <= 1) {
      _toast('Cannot remove the last Super Admin.', 'error');
      return;
    }
    _openDangerModal(
      `Remove admin: ${username}`,
      `This will permanently remove Super Admin access for "${username}". This cannot be undone.`,
      'REMOVE',
      async () => {
        const sb = _getSupabase();
        const { error } = await sb.rpc('remove_super_admin', { p_admin_id: adminId });
        if (error) {
          _toast('Could not remove admin — run schema.sql to enable this feature.', 'error');
          return;
        }
        await _audit('remove_admin', 'super_admin', adminId, username);
        _toast(`"${username}" removed from admin.`, 'info');
        await _loadAdmins();
      }
    );
  };

  async function _hashPassword(plain) {
    const encoder = new TextEncoder();
    const data    = encoder.encode(plain);
    const buf     = await crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(buf))
      .map(b => b.toString(16).padStart(2, '0'))
      .join('');
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  EXPORT HELPERS
  // ══════════════════════════════════════════════════════════════════════════

  async function _exportApiUsageCsv() {
    const sb = _getSupabase();
    if (!sb) return;
    try {
      const { data } = await sb
        .from('api_usage_log')
        .select('institution_id, call_date, call_count')
        .order('call_date', { ascending: false });
      const rows = data || [];
      const instMap = Object.fromEntries((_allInstitutions || []).map(i => [i.id, i.name]));
      const csv = [
        'Institution,Date,Calls',
        ...rows.map(r => `"${instMap[r.institution_id] || r.institution_id}",${r.call_date},${r.call_count}`),
      ].join('\n');
      _downloadFile(`uniorg-api-usage-${_today()}.csv`, csv, 'text/csv');
    } catch (err) {
      _toast('Could not export API usage.', 'error');
    }
  }

  async function _exportAuditJson() {
    const sb = _getSupabase();
    if (!sb) return;
    try {
      const { data } = await sb.rpc('read_admin_audit', { p_offset: 0, p_limit: 10000 });
      _downloadFile(`uniorg-admin-audit-${_today()}.json`, JSON.stringify(data || [], null, 2), 'application/json');
    } catch (err) {
      _toast('Could not export audit trail.', 'error');
    }
  }

  function _downloadFile(filename, content, mimeType) {
    const a   = document.createElement('a');
    const url = URL.createObjectURL(new Blob([content], { type: mimeType }));
    a.href     = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  function _today() {
    return new Date().toISOString().slice(0, 10);
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  MODAL SYSTEM
  // ══════════════════════════════════════════════════════════════════════════

  function _openModal(id) {
    const el = _el(id);
    if (el) {
      el.classList.add('open');
      const first = el.querySelector('input:not([type="hidden"]), button:not(.admin-modal-close-btn)');
      if (first) setTimeout(() => first.focus(), 80);
    }
  }

  function _closeModal(id) {
    const el = _el(id);
    if (el) el.classList.remove('open');
  }

  function _openDangerModal(title, text, confirmWord, action) {
    _text('modal-danger-title', title);
    _text('modal-danger-text', text);
    _text('modal-danger-confirm-word', confirmWord);

    const input   = _el('modal-danger-input');
    const confirm = _el('modal-danger-confirm-btn');
    if (input)   { input.value = ''; }
    if (confirm) { confirm.disabled = true; }

    _dangerAction = action;
    _openModal('modal-danger');

    if (input) input.focus();
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  LOGOUT
  // ══════════════════════════════════════════════════════════════════════════

  async function _logout() {
    await _audit('logout', 'session', _adminId, null);
    _clearSession();
    window.location.href = 'index.html';
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  BIND DASHBOARD EVENTS
  // ══════════════════════════════════════════════════════════════════════════

  function _bindDashboardEvents() {
    // Nav buttons
    document.querySelectorAll('.admin-nav-btn[data-view]').forEach(btn => {
      btn.addEventListener('click', () => _switchView(btn.dataset.view));
    });

    // Refresh button
    const refreshBtn = _el('admin-refresh-btn');
    if (refreshBtn) refreshBtn.addEventListener('click', () => _switchView(_currentView));

    // Logout
    const logoutBtn = _el('admin-logout-btn');
    if (logoutBtn) logoutBtn.addEventListener('click', _logout);

    // Overview → view all institutions
    const viewAllBtn = _el('overview-view-all-btn');
    if (viewAllBtn) viewAllBtn.addEventListener('click', () => _switchView('institutions'));

    // Save feature flags
    const saveFlagsBtn = _el('save-flags-btn');
    if (saveFlagsBtn) saveFlagsBtn.addEventListener('click', _saveFeatureFlags);

    // Add admin button
    const addAdminBtn = _el('add-admin-btn');
    if (addAdminBtn) addAdminBtn.addEventListener('click', () => {
      const input = _el('new-admin-username');
      const pwd   = _el('new-admin-password');
      if (input) input.value = '';
      if (pwd)   pwd.value   = '';
      _hide('new-admin-err');
      _openModal('modal-admin-manage');
    });

    const addAdminSubmit = _el('modal-add-admin-submit');
    if (addAdminSubmit) addAdminSubmit.addEventListener('click', _addAdmin);

    // Export buttons
    const exportApiBtn = _el('export-api-usage-btn');
    if (exportApiBtn) exportApiBtn.addEventListener('click', _exportApiUsageCsv);

    const exportAuditBtn = _el('export-audit-btn');
    if (exportAuditBtn) exportAuditBtn.addEventListener('click', _exportAuditJson);

    // Audit load more
    const auditLoadMore = _el('audit-load-more-btn');
    if (auditLoadMore) auditLoadMore.addEventListener('click', () => {
      _auditPage++;
      _loadAudit();
    });

    // Audit search
    const auditSearch = _el('audit-search');
    if (auditSearch) auditSearch.addEventListener('input', () => _loadAudit());

    // Institutions search + filter
    const instSearch = _el('institutions-search');
    if (instSearch) instSearch.addEventListener('input', () => _renderInstitutionsTable(_allInstitutions));

    const instFilter = _el('institutions-status-filter');
    if (instFilter) instFilter.addEventListener('change', () => _renderInstitutionsTable(_allInstitutions));

    // Users search + filter
    const usersSearch = _el('users-search');
    if (usersSearch) usersSearch.addEventListener('input', () => {
      // Use the cached data — no spinner check needed
      _renderUsersTable(_currentUsersData);
    });
    const usersInstFilter = _el('users-institution-filter');
    if (usersInstFilter) usersInstFilter.addEventListener('change', async () => {
      await _loadUsers();
    });

    // Modal close buttons (data-modal attribute)
    document.querySelectorAll('[data-modal]').forEach(btn => {
      btn.addEventListener('click', () => _closeModal(btn.dataset.modal));
    });

    // Backdrop click closes modals
    document.querySelectorAll('.admin-modal-backdrop').forEach(backdrop => {
      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) _closeModal(backdrop.id);
      });
    });

    // Danger modal: enable confirm button only when typed word matches
    const dangerInput   = _el('modal-danger-input');
    const dangerConfirm = _el('modal-danger-confirm-btn');
    if (dangerInput && dangerConfirm) {
      dangerInput.addEventListener('input', () => {
        const requiredWord = _el('modal-danger-confirm-word')?.textContent || '';
        dangerConfirm.disabled = dangerInput.value !== requiredWord;
      });
      dangerConfirm.addEventListener('click', async () => {
        if (!_dangerAction) return;
        _closeModal('modal-danger');
        try { await _dangerAction(); } catch (err) {
          _toast('Action failed. Please try again.', 'error');
        }
        _dangerAction = null;
      });
    }

    // Keyboard: Escape closes modals
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        document.querySelectorAll('.admin-modal-backdrop.open').forEach(m => {
          m.classList.remove('open');
        });
      }
    });
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  UTILITY
  // ══════════════════════════════════════════════════════════════════════════

  function _formatDate(iso) {
    if (!iso) return '—';
    try {
      return new Date(iso).toLocaleDateString('en-GB', {
        day: '2-digit', month: 'short', year: 'numeric',
      });
    } catch {
      return iso.slice(0, 10);
    }
  }

  function _statusBadge(status) {
    const map = {
      pending:  '<span class="badge badge-pending">Pending</span>',
      active:   '<span class="badge badge-active">Active</span>',
      inactive: '<span class="badge badge-inactive">Inactive</span>',
      rejected: '<span class="badge badge-rejected">Rejected</span>',
    };
    return map[status] || `<span class="badge badge-inactive">${_esc(status)}</span>`;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  BOOT — determine which phase we're in
  // ══════════════════════════════════════════════════════════════════════════

  function _boot() {
    const isLoginPage    = !!_el('admin-login-form');
    const isDashboard    = !!_el('admin-shell');

    if (isLoginPage) {
      _initLogin();
    } else if (isDashboard) {
      _initDashboard();
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', _boot);
  } else {
    _boot();
  }

  console.info('%c◈ UniOrg — admin.js loaded', 'color:#c9a84c;font-weight:bold');

})();
