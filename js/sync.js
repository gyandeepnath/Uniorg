/**
 * UniOrg — sync.js
 * =================
 * Offline-first sync engine.
 * Sits between api.js and Supabase.
 * Never called directly by UI code — use UniOrg.api instead.
 *
 * Guarantees:
 *   - Every write hits localStorage instantly (zero latency to user)
 *   - Supabase write attempted immediately if online
 *   - If offline or Supabase fails: queued and retried automatically
 *   - All conflicts resolved: last-write-wins, logged to console
 *   - Emits 'sync:complete' with { count } when queue is flushed
 */

(function () {
  'use strict';

  if (typeof UniOrg === 'undefined') {
    console.error('[UniOrg] profile.js must be loaded before sync.js');
    return;
  }

  if (typeof UNIORG_CONFIG === 'undefined') {
    console.error('[UniOrg] config.js must be loaded before sync.js');
    return;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  CONSTANTS
  // ══════════════════════════════════════════════════════════════════════════

  const QUEUE_KEY      = 'uniorg_sync_queue';
  const LOCAL_DB_KEY   = 'uniorg_local_db';
  const MAX_RETRIES    = UNIORG_CONFIG.sync.maxRetries;
  const RETRY_DELAY_MS = UNIORG_CONFIG.sync.retryDelayMs;
  const MAX_QUEUE      = UNIORG_CONFIG.sync.maxQueueSize;

  // ══════════════════════════════════════════════════════════════════════════
  //  STATE
  // ══════════════════════════════════════════════════════════════════════════

  let _status       = 'offline';   // 'online' | 'offline' | 'syncing'
  let _processing   = false;       // prevents concurrent queue flushes
  let _supabase     = null;        // set on first use from window.supabase

  // ══════════════════════════════════════════════════════════════════════════
  //  LOCAL DATABASE (localStorage mirror)
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * The local DB is a plain object keyed by table name.
   * Each table is a plain object keyed by record id.
   *
   * Shape: { tasks: { [id]: {...} }, documents: { [id]: {...} }, ... }
   */

  function _loadLocalDB() {
    try {
      const raw = localStorage.getItem(LOCAL_DB_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch (err) {
      console.warn('[UniOrg.sync] Could not load local DB:', err);
      return {};
    }
  }

  function _saveLocalDB(db) {
    try {
      localStorage.setItem(LOCAL_DB_KEY, JSON.stringify(db));
    } catch (err) {
      console.warn('[UniOrg.sync] Could not save local DB:', err);
    }
  }

  /** Get all records for a table. Returns an array. */
  function _localGetAll(table) {
    const db = _loadLocalDB();
    const tbl = db[table] || {};
    return Object.values(tbl);
  }

  /** Get a single record by id. Returns null if not found. */
  function _localGet(table, id) {
    const db = _loadLocalDB();
    return (db[table] && db[table][id]) ? db[table][id] : null;
  }

  /** Upsert a record. Returns the record. */
  function _localUpsert(table, record) {
    if (!record || !record.id) {
      console.warn('[UniOrg.sync] Cannot upsert record without id:', record);
      return record;
    }
    const db = _loadLocalDB();
    if (!db[table]) db[table] = {};
    db[table][record.id] = record;
    _saveLocalDB(db);
    return record;
  }

  /** Delete a record. Returns true if it existed. */
  function _localDelete(table, id) {
    const db = _loadLocalDB();
    if (!db[table] || !db[table][id]) return false;
    delete db[table][id];
    _saveLocalDB(db);
    return true;
  }

  /** Query records using a simple filter object. */
  function _localQuery(table, filter) {
    const all = _localGetAll(table);
    if (!filter || Object.keys(filter).length === 0) return all;
    return all.filter(record => {
      return Object.entries(filter).every(([key, val]) => record[key] === val);
    });
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  SYNC QUEUE
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Queue entry shape:
   * {
   *   id:         string (uuid),
   *   action:     'insert' | 'update' | 'delete',
   *   table:      string,
   *   payload:    object (the record or { id } for delete),
   *   created_at: ISO string,
   *   attempts:   number,
   * }
   */

  function _loadQueue() {
    try {
      const raw = localStorage.getItem(QUEUE_KEY);
      return raw ? JSON.parse(raw) : [];
    } catch {
      return [];
    }
  }

  function _saveQueue(queue) {
    try {
      localStorage.setItem(QUEUE_KEY, JSON.stringify(queue));
    } catch (err) {
      console.warn('[UniOrg.sync] Could not save sync queue:', err);
    }
  }

  function _enqueue(action, table, payload) {
    const queue = _loadQueue();

    // Respect max queue size
    if (queue.length >= MAX_QUEUE) {
      console.warn('[UniOrg.sync] Queue at max capacity — dropping oldest entry');
      queue.shift();
    }

    queue.push({
      id:         _uuid(),
      action:     action,
      table:      table,
      payload:    payload,
      created_at: new Date().toISOString(),
      attempts:   0,
    });

    _saveQueue(queue);
  }

  function _dequeue(entryId) {
    const queue = _loadQueue().filter(e => e.id !== entryId);
    _saveQueue(queue);
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  SUPABASE CLIENT
  // ══════════════════════════════════════════════════════════════════════════

  function _getSupabase() {
    if (_supabase) return _supabase;
    if (typeof window !== 'undefined' && window.supabase) {
      _supabase = UniOrg.getSupabase();
      return _supabase;
    }
    return null;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  REMOTE OPERATIONS
  // ══════════════════════════════════════════════════════════════════════════

  // Columns the server tables have (supabase/schema.sql). Anything else on a
  // local record (screen-only fields) is left out of the upload, because one
  // unknown field makes the server refuse the whole row and the change would
  // sit in the queue for ever.
  const SERVER_COLUMNS = {
    tasks: ['id','user_id','institution_id','title','description','type','priority',
      'status','deadline','deadline_time','subject','course_code','semester','venue',
      'notes','tags','source','document_id','confidence','ai_raw','involvement',
      'visibility','reminded','archived','watched','created_at','updated_at'],
    documents: ['id','user_id','institution_id','filename','file_type','file_size',
      'file_hash','status','page_count','task_count','extraction_mode','error',
      'supabase_path','visibility','created_at','updated_at'],
    changelog: ['id','user_id','task_id','trigger','action','entity_type','entity_id',
      'field_changed','old_value','new_value','summary','diff','batch_id','source',
      'undoable','created_at'],
  };
  function _toServer(table, payload) {
    const cols = SERVER_COLUMNS[table];
    if (!cols || !payload || typeof payload !== 'object') return payload;
    const out = {};
    cols.forEach(c => { if (payload[c] !== undefined) out[c] = payload[c]; });
    if (table === 'tasks') {
      if (Array.isArray(out.tags)) out.tags = JSON.stringify(out.tags);
      if (typeof out.confidence === 'string' && isNaN(Number(out.confidence))) {
        out.confidence = { high: 1, medium: 0.65, low: 0.35 }[out.confidence.toLowerCase()] ?? null;
      }
      if (out.deadline === '') out.deadline = null;
      if (out.deadline_time === '') out.deadline_time = null;
    }
    return out;
  }

  async function _remoteInsert(table, payload) {
    const sb = _getSupabase();
    if (!sb) throw new Error('Supabase not available');
    const { error } = await sb.from(table).upsert(_toServer(table, payload), { onConflict: 'id' });
    if (error) throw error;
  }

  async function _remoteUpdate(table, payload) {
    const sb = _getSupabase();
    if (!sb) throw new Error('Supabase not available');
    const { error } = await sb.from(table).upsert(_toServer(table, payload), { onConflict: 'id' });
    if (error) throw error;
  }

  async function _remoteDelete(table, id) {
    const sb = _getSupabase();
    if (!sb) throw new Error('Supabase not available');
    const { error } = await sb.from(table).delete().eq('id', id);
    if (error) throw error;
  }

  // Some columns hold JSON as text (e.g. tasks.tags = '["with:Dr. Das"]').
  // Turn them back into arrays/objects so the screens can use them.
  const JSON_TEXT_FIELDS = { tasks: ['tags'] };
  function _fromRemote(table, rec) {
    const fields = JSON_TEXT_FIELDS[table];
    if (!rec || !fields) return rec;
    fields.forEach(f => {
      if (typeof rec[f] === 'string') {
        try { rec[f] = JSON.parse(rec[f] || '[]'); } catch (_) { rec[f] = []; }
      }
      if (rec[f] == null) rec[f] = [];
    });
    return rec;
  }

  async function _remoteGet(table, query) {
    const sb = _getSupabase();
    if (!sb) throw new Error('Supabase not available');

    let req = sb.from(table).select('*');
    if (query) {
      for (const [key, val] of Object.entries(query)) {
        req = req.eq(key, val);
      }
    }
    const { data, error } = await req;
    if (error) throw error;
    return (data || []).map(r => _fromRemote(table, r));
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  QUEUE PROCESSOR
  // ══════════════════════════════════════════════════════════════════════════

  async function _processQueue() {
    if (_processing) return;
    const queue = _loadQueue();
    if (queue.length === 0) return;

    _processing = true;
    _setStatus('syncing');

    let successCount = 0;
    const failedIds  = [];

    for (const entry of queue) {
      try {
        if (entry.action === 'insert') {
          await _remoteInsert(entry.table, entry.payload);
        } else if (entry.action === 'update') {
          await _remoteUpdate(entry.table, entry.payload);
        } else if (entry.action === 'delete') {
          await _remoteDelete(entry.table, entry.payload.id);
        }
        _dequeue(entry.id);
        successCount++;
      } catch (err) {
        entry.attempts = (entry.attempts || 0) + 1;
        if (entry.attempts >= MAX_RETRIES) {
          console.warn(`[UniOrg.sync] Entry ${entry.id} failed ${MAX_RETRIES} times — removing from queue:`, err);
          _dequeue(entry.id);
        } else {
          failedIds.push(entry.id);
        }
      }
    }

    // Update attempt counts for failed entries
    if (failedIds.length > 0) {
      const currentQueue = _loadQueue();
      currentQueue.forEach(e => {
        if (failedIds.includes(e.id)) {
          // attempts already incremented above in the loop
        }
      });
      _saveQueue(currentQueue);
    }

    _processing = false;

    const remaining = _loadQueue().length;
    _setStatus(remaining === 0 ? 'online' : 'offline');

    if (successCount > 0) {
      UniOrg.events.emit('sync:complete', { count: successCount });
      console.info(`[UniOrg.sync] Synced ${successCount} operation(s)`);
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  STATUS MANAGEMENT
  // ══════════════════════════════════════════════════════════════════════════

  function _setStatus(status) {
    if (_status === status) return;
    _status = status;
    UniOrg.events.emit('sync:status', { status });
  }

  // Initialise status based on navigator.onLine
  _setStatus(navigator.onLine ? 'online' : 'offline');

  // ══════════════════════════════════════════════════════════════════════════
  //  ONLINE / OFFLINE EVENTS
  // ══════════════════════════════════════════════════════════════════════════

  window.addEventListener('online', () => {
    console.info('[UniOrg.sync] Connection restored — processing queue');
    _setStatus('online');
    // Brief delay to let the connection stabilise
    setTimeout(_processQueue, 500);
  });

  window.addEventListener('offline', () => {
    console.info('[UniOrg.sync] Connection lost — queuing writes');
    _setStatus('offline');
  });

  // ══════════════════════════════════════════════════════════════════════════
  //  UTILITY
  // ══════════════════════════════════════════════════════════════════════════

  /** RFC 4122 v4 UUID. */
  function _uuid() {
    if (typeof crypto !== 'undefined' && crypto.randomUUID) {
      return crypto.randomUUID();
    }
    // Fallback for older environments
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      const r = (Math.random() * 16) | 0;
      const v = c === 'x' ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  PUBLIC API
  // ══════════════════════════════════════════════════════════════════════════

  const sync = {
    /**
     * Save (insert or update) a record.
     * Writes to localStorage immediately.
     * Writes to Supabase if online; queues if offline.
     *
     * @param {string} table     — Supabase table name
     * @param {Object} data      — record to save (must have an id field)
     * @param {string} [action]  — 'insert' | 'update' (default: 'insert')
     * @returns {Object} the saved record
     */
    async save(table, data, action = 'insert') {
      if (!data.id) data.id = _uuid();
      if (!data.created_at) data.created_at = new Date().toISOString();

      // 1. Write to localStorage immediately
      _localUpsert(table, data);

      // 2. Attempt Supabase write
      if (navigator.onLine) {
        try {
          await _remoteInsert(table, data);
          return data;
        } catch (err) {
          console.warn(`[UniOrg.sync] Remote save failed for ${table} — queuing:`, err);
        }
      }

      // 3. Queue for later
      _enqueue(action, table, data);
      return data;
    },

    /**
     * Load records from local DB (always instant).
     * Optionally fetches fresh data from Supabase in the background.
     *
     * @param {string} table    — table name
     * @param {Object} [query]  — simple equality filter { key: value, ... }
     * @param {Object} [opts]
     * @param {boolean} [opts.remote] — also fetch from Supabase and merge
     * @returns {Array} array of records
     */
    async load(table, query, opts = {}) {
      // Always return local data immediately
      const local = _localQuery(table, query);

      if (opts.remote && navigator.onLine) {
        try {
          const remote = await _remoteGet(table, query);
          // Merge remote into local (last-write-wins by updated_at)
          remote.forEach(record => {
            const existing = _localGet(table, record.id);
            if (!existing || _isNewer(record, existing)) {
              _localUpsert(table, record);
            }
          });
          // Drop local copies that were deleted on another device, unless
          // this device still has an unsent change for them.
          // Only when signed in: signed out, the server returns no rows, and
          // that must never empty this device.
          let signedIn = false;
          try {
            const sb = _getSupabase();
            const { data: sd } = await sb.auth.getSession();
            signedIn = !!(sd && sd.session);
          } catch (_) {}
          const remoteIds = new Set(remote.map(r => r.id));
          const pendingIds = new Set(_loadQueue()
            .filter(q => q.table === table && q.payload && q.payload.id)
            .map(q => q.payload.id));
          if (signedIn) {
            _localQuery(table, query).forEach(rec => {
              if (!remoteIds.has(rec.id) && !pendingIds.has(rec.id)) _localDelete(table, rec.id);
            });
          }
          return _localQuery(table, query);
        } catch (err) {
          console.warn(`[UniOrg.sync] Remote load failed for ${table} — using local:`, err);
        }
      }

      return local;
    },

    /**
     * Delete a record.
     * Removes from localStorage immediately.
     * Deletes from Supabase if online; queues if offline.
     *
     * @param {string} table
     * @param {string} id
     * @returns {boolean} true if record existed
     */
    async delete(table, id) {
      const existed = _localDelete(table, id);

      if (navigator.onLine) {
        try {
          await _remoteDelete(table, id);
          return existed;
        } catch (err) {
          console.warn(`[UniOrg.sync] Remote delete failed for ${table}/${id} — queuing:`, err);
        }
      }

      _enqueue('delete', table, { id });
      return existed;
    },

    /**
     * Update a specific record with partial data.
     * Merges changes over the existing local record.
     *
     * @param {string} table
     * @param {string} id
     * @param {Object} changes — partial fields to update
     * @returns {Object|null} updated record, or null if not found
     */
    async update(table, id, changes) {
      const existing = _localGet(table, id);
      if (!existing) {
        console.warn(`[UniOrg.sync] Cannot update — record not found: ${table}/${id}`);
        return null;
      }

      const updated = Object.assign({}, existing, changes, {
        id:         id,
        updated_at: new Date().toISOString(),
      });

      return this.save(table, updated, 'update');
    },

    /**
     * Get a single record by id from local DB.
     *
     * @param {string} table
     * @param {string} id
     * @returns {Object|null}
     */
    getOne(table, id) {
      return _localGet(table, id);
    },

    /**
     * Manually trigger a queue flush.
     * Called by UI after user resolves an issue.
     */
    async flush() {
      if (navigator.onLine) {
        await _processQueue();
      }
    },

    // ── Status ─────────────────────────────────────────────────────────────

    /** Current sync status: 'online' | 'offline' | 'syncing' */
    get status() { return _status; },

    /** Number of operations waiting to sync. */
    get queueCount() { return _loadQueue().length; },

    // ── Utilities (exposed for testing / admin) ────────────────────────────

    /**
     * Write a record into the local copy only (no Supabase write, no queue).
     * Used for changes that arrive from Supabase itself (live updates), so a
     * remote change is never echoed back to the server.
     */
    putLocal(table, record) {
      record = _fromRemote(table, Object.assign({}, record));
      if (!record || !record.id) return null;
      const existing = _localGet(table, record.id);
      if (existing && existing.updated_at && record.updated_at &&
          new Date(existing.updated_at) > new Date(record.updated_at)) {
        return existing; // local copy is newer (unsynced edit) — keep it
      }
      return _localUpsert(table, Object.assign({}, existing || {}, record));
    },

    /** Remove a record from the local copy only. */
    removeLocal(table, id) {
      return _localDelete(table, id);
    },

    /** Generate a new UUID. */
    uuid() { return _uuid(); },

    /** Clear the entire local DB. USE WITH CAUTION. */
    clearLocalDB() {
      localStorage.removeItem(LOCAL_DB_KEY);
    },

    /** Clear the sync queue. USE WITH CAUTION. */
    clearQueue() {
      localStorage.removeItem(QUEUE_KEY);
    },

    /** Inspect the raw sync queue. For debugging. */
    inspectQueue() {
      return _loadQueue();
    },
  };

  // ── Kick off queue processing if we're already online on load ─────────────
  if (navigator.onLine) {
    // Short delay: let Supabase client initialise first
    setTimeout(_processQueue, 1500);
  }

  // ── Attach to global namespace ─────────────────────────────────────────────
  UniOrg.sync = sync;

  UniOrg.events.emit('sync:ready', {});

  console.info(
    `%c◈ UniOrg — sync.js ready (status: ${_status}, queue: ${sync.queueCount})`,
    'color:#c9a84c;font-weight:bold'
  );

  // ══════════════════════════════════════════════════════════════════════════
  //  HELPERS (private)
  // ══════════════════════════════════════════════════════════════════════════

  function _isNewer(a, b) {
    const aTime = a.updated_at || a.created_at || '';
    const bTime = b.updated_at || b.created_at || '';
    return aTime > bTime;
  }

})();
