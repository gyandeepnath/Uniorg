/**
 * UniOrg — changelog.js
 * ======================
 * Immutable audit trail for every change to every task.
 *
 * Rules:
 *   - Every entry is permanent (no deletes, only eviction)
 *   - Rolling eviction: oldest removed when cap (2000) is reached
 *   - Undo supported for: status changes, task creation, date changes
 *   - All entries persisted via UniOrg.api.changelog + localStorage
 *   - Batch ID groups related changes (e.g. bulk extraction)
 *
 * Schema per entry:
 *   id              string (uuid)
 *   task_id         string | null
 *   user_id         string
 *   trigger         'manual' | 'extraction' | 'ai_loop' | 'user_edit' |
 *                   'system' | 'delegation'
 *   action          string  — what happened ('create','update','delete',
 *                            'status_change','extract','archive')
 *   entity_type     'task' | 'document' | 'profile'
 *   entity_id       string
 *   field_changed   string | null
 *   old_value       any | null
 *   new_value       any | null
 *   summary         string  — human-readable plain language description
 *   diff            Object | null  — { before, after }
 *   batch_id        string | null  — groups related changes
 *   source          'user' | 'ai' | 'system'
 *   undoable        boolean
 *   created_at      string (ISO)
 *
 * Events emitted:
 *   changelog:entry-added    { entry }
 *   changelog:undo-done      { entry, restored }
 *   changelog:cleared        {}
 *
 * Exposes: UniOrg.changelog = {
 *   add(data)           → Promise<entry>
 *   getAll(opts)        → Promise<entry[]>
 *   getForTask(taskId)  → Promise<entry[]>
 *   undo(entryId)       → Promise<{ok, message}>
 *   search(query)       → Promise<entry[]>
 *   export(format)      → string  ('json' | 'text')
 *   clear()             → void
 * }
 */

(function () {
  'use strict';

  // ── Guards ─────────────────────────────────────────────────────────────────
  if (typeof UniOrg === 'undefined') {
    console.error('[UniOrg] profile.js must be loaded before changelog.js');
    return;
  }
  if (!UniOrg.api) {
    console.error('[UniOrg] api.js must be loaded before changelog.js');
    return;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  CONSTANTS
  // ══════════════════════════════════════════════════════════════════════════

  const MAX_ENTRIES  = (UNIORG_CONFIG && UNIORG_CONFIG.changelog && UNIORG_CONFIG.changelog.maxEntries) || 2000;
  const LOCAL_KEY    = 'uniorg_changelog';

  // ══════════════════════════════════════════════════════════════════════════
  //  LOCAL STORAGE LAYER
  //  We maintain a lightweight localStorage mirror for instant reads.
  //  UniOrg.api.changelog.add() also writes to Supabase via sync.js.
  // ══════════════════════════════════════════════════════════════════════════

  function _loadLocal() {
    try {
      const raw = localStorage.getItem(LOCAL_KEY);
      return raw ? JSON.parse(raw) : [];
    } catch {
      return [];
    }
  }

  function _saveLocal(entries) {
    try {
      localStorage.setItem(LOCAL_KEY, JSON.stringify(entries));
    } catch (err) {
      console.warn('[UniOrg.changelog] Could not save to localStorage:', err);
    }
  }

  /**
   * Evict oldest entries when over MAX_ENTRIES.
   * The log is sorted newest-first internally; slice keeps newest.
   */
  function _evictIfNeeded(entries) {
    if (entries.length <= MAX_ENTRIES) return entries;
    // Keep the newest MAX_ENTRIES; entries already sorted desc by created_at
    const trimmed = entries.slice(0, MAX_ENTRIES);
    console.info(`[UniOrg.changelog] Evicted ${entries.length - MAX_ENTRIES} old entries`);
    return trimmed;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  HELPERS
  // ══════════════════════════════════════════════════════════════════════════

  function _uuid() {
    if (typeof crypto !== 'undefined' && crypto.randomUUID) {
      return crypto.randomUUID();
    }
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
      const r = (Math.random() * 16) | 0;
      return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
    });
  }

  function _uid() {
    return UniOrg.profile.getField('id');
  }

  /**
   * Determine if a changelog entry is undo-able.
   * Undo supported for: status changes, task creation (same session),
   * date changes.
   */
  function _isUndoable(data) {
    if (data.undoable === false) return false;
    const undoableTriggers = ['user_edit', 'manual'];
    const undoableActions  = ['status_change', 'create', 'update'];
    return (
      undoableTriggers.includes(data.trigger || 'manual') &&
      undoableActions.includes(data.action   || 'update')
    );
  }

  /**
   * Build a plain-language summary from raw data when none is provided.
   */
  const _FIELD_LABELS = {
    title: 'Title', type: 'Type', priority: 'Priority', deadline: 'Deadline date',
    deadline_time: 'Deadline time', venue: 'Venue', subject: 'Subject', notes: 'Notes',
    involvement: 'Involvement', visibility: 'Who can see it', status: 'Status',
  };
  function _fieldLabel(f) { return _FIELD_LABELS[f] || String(f).replace(/_/g, ' '); }
  const _STATUS_LABELS = { pending: 'To do', in_progress: 'In progress', done: 'Done', cancelled: 'Cancelled' };
  function _statusLabel(s) { return _STATUS_LABELS[s] || s; }

  function _buildSummary(data) {
    if (data.summary) return data.summary;
    if (data.detail)  return data.detail;
    const action = data.action || 'changed';
    const entity = data.entity_type || 'item';
    if (action === 'create')        return `Created new ${entity}`;
    if (action === 'delete')        return `Deleted ${entity}`;
    if (action === 'archive')       return `Archived ${entity}`;
    if (action === 'status_change') {
      const from = data.old_value || (data.diff && data.diff.before && data.diff.before.status) || '';
      const to   = data.new_value || (data.diff && data.diff.after  && data.diff.after.status)  || '';
      return from && to
        ? `Status changed: ${from} → ${to}`
        : 'Status updated';
    }
    if (action === 'extract') return `Extracted tasks from document`;
    if (action === 'restore') return `Restored ${entity} from archive`;
    if (data.field_changed)   return `${_fieldLabel(data.field_changed)} changed`;
    return `${entity.charAt(0).toUpperCase() + entity.slice(1)} updated`;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  CORE OPERATIONS
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Add a new changelog entry.
   * @param {Object} data — partial entry data
   * @returns {Promise<Object>} the saved entry
   */
  async function _add(data) {
    const now   = new Date().toISOString();
    const entry = {
      id:            _uuid(),
      task_id:       data.task_id       || null,
      user_id:       _uid()             || null,
      trigger:       data.trigger       || 'manual',
      action:        data.action        || 'update',
      entity_type:   data.entity_type   || 'task',
      entity_id:     data.entity_id     || data.task_id || '',
      field_changed: data.field_changed || null,
      old_value:     data.old_value     !== undefined ? data.old_value : null,
      new_value:     data.new_value     !== undefined ? data.new_value : null,
      summary:       _buildSummary(data),
      diff:          data.diff          || null,
      batch_id:      data.batch_id      || null,
      source:        data.source        || 'user',
      undoable:      _isUndoable(data),
      created_at:    now,
    };

    try {
      // 1. Write to Supabase via api.js / sync.js
      await UniOrg.api.changelog.add(entry);
    } catch (err) {
      // api.changelog.add does its own error handling; we still want
      // the local write to succeed, so we continue.
      console.warn('[UniOrg.changelog] Supabase write failed, local only:', err);
    }

    // 2. Write to local mirror (prepend = newest first)
    let entries = _loadLocal();
    entries.unshift(entry);
    entries = _evictIfNeeded(entries);
    _saveLocal(entries);

    UniOrg.events.emit('changelog:entry-added', { entry });
    return entry;
  }

  /**
   * Get all changelog entries (from local mirror — instant).
   * @param {Object} [opts]
   * @param {number}   [opts.limit]   — max entries (default: all)
   * @param {string}   [opts.trigger] — filter by trigger type
   * @param {string}   [opts.action]  — filter by action
   * @param {string}   [opts.from]    — ISO date string, inclusive
   * @param {string}   [opts.to]      — ISO date string, inclusive
   * @returns {Promise<Object[]>}
   */
  async function _getAll(opts = {}) {
    let entries = _loadLocal(); // already newest-first

    if (opts.trigger) {
      entries = entries.filter(e => e.trigger === opts.trigger);
    }
    if (opts.action) {
      entries = entries.filter(e => e.action === opts.action);
    }
    if (opts.from) {
      entries = entries.filter(e => e.created_at >= opts.from);
    }
    if (opts.to) {
      // add one day to make 'to' inclusive
      const toEnd = opts.to + 'T23:59:59.999Z';
      entries = entries.filter(e => e.created_at <= toEnd);
    }

    if (opts.limit) {
      entries = entries.slice(0, opts.limit);
    }

    return entries;
  }

  /**
   * Get all changelog entries for a specific task.
   * @param {string} taskId
   * @returns {Promise<Object[]>}
   */
  async function _getForTask(taskId) {
    const entries = _loadLocal();
    return entries.filter(e => e.task_id === taskId || e.entity_id === taskId);
  }

  /**
   * Full-text search across changelog summaries.
   * @param {string} query
   * @returns {Promise<Object[]>}
   */
  async function _search(query) {
    if (!query || !query.trim()) return _getAll();
    const q = query.toLowerCase().trim();
    const entries = _loadLocal();
    return entries.filter(e =>
      (e.summary       || '').toLowerCase().includes(q) ||
      (e.field_changed || '').toLowerCase().includes(q) ||
      (e.trigger       || '').toLowerCase().includes(q) ||
      (e.action        || '').toLowerCase().includes(q) ||
      String(e.old_value || '').toLowerCase().includes(q) ||
      String(e.new_value || '').toLowerCase().includes(q)
    );
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  UNDO
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Undo an entry by restoring the previous state.
   * @param {string} entryId
   * @returns {Promise<{ok: boolean, message: string}>}
   */
  async function _undo(entryId) {
    const entries = _loadLocal();
    const entry   = entries.find(e => e.id === entryId);

    if (!entry) {
      return { ok: false, message: 'Change not found. It may have been evicted from the log.' };
    }
    if (!entry.undoable) {
      return { ok: false, message: 'This change cannot be undone.' };
    }

    const taskId = entry.task_id || entry.entity_id;

    try {
      if (entry.action === 'create') {
        // Undo task creation → delete the task
        if (taskId) {
          await UniOrg.api.tasks.delete(taskId);
          await _add({
            task_id:    taskId,
            trigger:    'user_edit',
            action:     'delete',
            entity_type:'task',
            entity_id:  taskId,
            summary:    `Undid task creation (task removed)`,
            source:     'user',
            undoable:   false,
          });
          UniOrg.events.emit('changelog:undo-done', { entry, restored: null });
          return { ok: true, message: 'Task creation undone — task removed.' };
        }
      }

      if (entry.action === 'status_change') {
        const oldStatus = entry.old_value
          || (entry.diff && entry.diff.before && entry.diff.before.status);
        if (!oldStatus || !taskId) {
          return { ok: false, message: 'Cannot undo: previous status not recorded.' };
        }
        const updated = await UniOrg.api.tasks.update(taskId, { status: oldStatus });
        if (!updated) {
          return { ok: false, message: 'Task not found. It may have been deleted.' };
        }
        await _add({
          task_id:       taskId,
          trigger:       'user_edit',
          action:        'status_change',
          entity_type:   'task',
          entity_id:     taskId,
          field_changed: 'status',
          old_value:     entry.new_value || (entry.diff && entry.diff.after && entry.diff.after.status),
          new_value:     oldStatus,
          summary:       `Undid status change → restored to "${oldStatus}"`,
          source:        'user',
          undoable:      false,
        });
        UniOrg.events.emit('changelog:undo-done', { entry, restored: updated });
        return { ok: true, message: `Status restored to "${_statusLabel(oldStatus)}".` };
      }

      if (entry.action === 'update') {
        const field    = entry.field_changed;
        const oldValue = entry.old_value !== undefined ? entry.old_value
          : (entry.diff && entry.diff.before ? entry.diff.before[field] : undefined);

        if (field === undefined || oldValue === undefined) {
          return { ok: false, message: 'Cannot undo: not enough information recorded.' };
        }
        if (!taskId) {
          return { ok: false, message: 'Cannot undo: task reference missing.' };
        }
        const restored = await UniOrg.api.tasks.update(taskId, { [field]: oldValue });
        if (!restored) {
          return { ok: false, message: 'Task not found. It may have been deleted.' };
        }
        await _add({
          task_id:       taskId,
          trigger:       'user_edit',
          action:        'update',
          entity_type:   'task',
          entity_id:     taskId,
          field_changed: field,
          old_value:     entry.new_value,
          new_value:     oldValue,
          summary:       `Undid change to ${_fieldLabel(field).toLowerCase()}`,
          source:        'user',
          undoable:      false,
        });
        UniOrg.events.emit('changelog:undo-done', { entry, restored });
        return { ok: true, message: `${_fieldLabel(field)} change undone.` };
      }

      return { ok: false, message: 'This type of change cannot be automatically undone.' };

    } catch (err) {
      console.error('[UniOrg.changelog] Undo error:', err);
      return { ok: false, message: 'Undo failed. Please try again.' };
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  EXPORT
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Export changelog as JSON string or plain text.
   * @param {string} format — 'json' | 'text'
   * @returns {string}
   */
  function _export(format = 'json') {
    const entries = _loadLocal();

    if (format === 'json') {
      return JSON.stringify(entries, null, 2);
    }

    // Plain text — human readable
    const lines = ['UniOrg Changelog Export', '========================', ''];
    entries.forEach(e => {
      const date = e.created_at ? new Date(e.created_at).toLocaleString() : 'Unknown time';
      lines.push(`[${date}] ${e.summary}`);
      if (e.field_changed) {
        lines.push(`  Field:  ${e.field_changed}`);
        if (e.old_value !== null && e.old_value !== undefined) {
          lines.push(`  Before: ${String(e.old_value)}`);
        }
        if (e.new_value !== null && e.new_value !== undefined) {
          lines.push(`  After:  ${String(e.new_value)}`);
        }
      }
      lines.push(`  Trigger: ${e.trigger} | Action: ${e.action} | Source: ${e.source}`);
      lines.push('');
    });

    return lines.join('\n');
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  SYNC FROM SUPABASE
  //  Merge remote entries into local mirror on startup or reconnect.
  // ══════════════════════════════════════════════════════════════════════════

  async function _syncFromRemote() {
    if (!navigator.onLine) return;
    try {
      const uid = _uid();
      if (!uid) return;

      // Use api.changelog.getAll which reads from sync.js / Supabase
      const remote = await UniOrg.api.changelog.getAll();
      if (!remote || remote.length === 0) return;

      const local     = _loadLocal();
      const localIds  = new Set(local.map(e => e.id));

      // Add any remote entries not yet in local
      let added = 0;
      remote.forEach(e => {
        if (!localIds.has(e.id)) {
          local.push(e);
          added++;
        }
      });

      if (added > 0) {
        // Re-sort newest-first and evict if needed
        local.sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
        _saveLocal(_evictIfNeeded(local));
        console.info(`[UniOrg.changelog] Synced ${added} entries from remote`);
      }
    } catch (err) {
      // Non-fatal — local log still works
      console.warn('[UniOrg.changelog] Remote sync failed (non-fatal):', err);
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  CLEAR (admin/testing only)
  // ══════════════════════════════════════════════════════════════════════════

  function _clear() {
    localStorage.removeItem(LOCAL_KEY);
    UniOrg.events.emit('changelog:cleared', {});
    console.info('[UniOrg.changelog] Local changelog cleared');
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  PUBLIC API
  // ══════════════════════════════════════════════════════════════════════════

  const changelog = {
    /**
     * Add a new entry to the changelog.
     * @param {Object} data
     * @returns {Promise<Object>} saved entry
     */
    add: _add,

    /**
     * Get all entries, newest first.
     * @param {Object} [opts] — limit, trigger, action, from, to
     * @returns {Promise<Object[]>}
     */
    getAll: _getAll,

    /**
     * Get all entries for a specific task.
     * @param {string} taskId
     * @returns {Promise<Object[]>}
     */
    getForTask: _getForTask,

    /**
     * Undo a specific changelog entry.
     * @param {string} entryId
     * @returns {Promise<{ok: boolean, message: string}>}
     */
    undo: _undo,

    /**
     * Full-text search across changelog.
     * @param {string} query
     * @returns {Promise<Object[]>}
     */
    search: _search,

    /**
     * Export the changelog.
     * @param {string} format — 'json' | 'text'
     * @returns {string}
     */
    export: _export,

    /**
     * Clear the local changelog. USE WITH CAUTION.
     */
    clear: _clear,

    // ── Convenience methods (match what api.js changelog uses) ────────────

    /**
     * Log a task creation.
     * @param {Object} task
     */
    async logTaskCreate(task) {
      return _add({
        task_id:     task.id,
        trigger:     task.source === 'extracted' ? 'extraction'
                   : task.source === 'ai_loop'   ? 'ai_loop'
                   : 'manual',
        action:      'create',
        entity_type: 'task',
        entity_id:   task.id,
        summary:     `Created task: "${task.title}"`,
        diff:        { after: task },
        source:      task.source === 'extracted' ? 'ai' : 'user',
      });
    },

    /**
     * Log a task update.
     * @param {Object} task  — the updated task
     * @param {string} field — the field that changed
     * @param {*}      prev  — previous value
     */
    async logTaskUpdate(task, field, prev) {
      return _add({
        task_id:       task.id,
        trigger:       'user_edit',
        action:        'update',
        entity_type:   'task',
        entity_id:     task.id,
        field_changed: field,
        old_value:     prev,
        new_value:     task[field],
        summary:       `${_fieldLabel(field)} changed on "${task.title}"`,
        diff:          { before: { [field]: prev }, after: { [field]: task[field] } },
        source:        'user',
      });
    },

    /**
     * Log a status change.
     * @param {Object} task
     * @param {string} fromStatus
     */
    async logStatusChange(task, fromStatus) {
      return _add({
        task_id:       task.id,
        trigger:       'user_edit',
        action:        'status_change',
        entity_type:   'task',
        entity_id:     task.id,
        field_changed: 'status',
        old_value:     fromStatus,
        new_value:     task.status,
        summary:       `"${task.title}": ${_statusLabel(fromStatus)} → ${_statusLabel(task.status)}`,
        diff:          { before: { status: fromStatus }, after: { status: task.status } },
        source:        'user',
      });
    },

    /**
     * Log a document extraction.
     * @param {Object} doc
     * @param {number} taskCount
     * @param {string} [batchId]
     */
    async logExtraction(doc, taskCount, batchId) {
      return _add({
        trigger:     'extraction',
        action:      'extract',
        entity_type: 'document',
        entity_id:   doc.id || '',
        summary:     `Extracted ${taskCount} task${taskCount !== 1 ? 's' : ''} from "${doc.filename || 'document'}"`,
        batch_id:    batchId || null,
        source:      'ai',
        undoable:    false,
      });
    },

    /**
     * Log a task deletion.
     * @param {Object} task
     */
    async logTaskDelete(task) {
      return _add({
        task_id:     task.id,
        trigger:     'user_edit',
        action:      'delete',
        entity_type: 'task',
        entity_id:   task.id,
        summary:     `Deleted task: "${task.title}"`,
        diff:        { before: task },
        source:      'user',
        undoable:    false,
      });
    },

    /**
     * Count of entries in local log.
     * @returns {number}
     */
    get count() { return _loadLocal().length; },
  };

  // ── Attach to global namespace ─────────────────────────────────────────────
  UniOrg.changelog = changelog;

  // ── Sync from remote on startup ──────────────────────────────────────────
  if (navigator.onLine) {
    setTimeout(_syncFromRemote, 2500);
  }
  window.addEventListener('online', () => setTimeout(_syncFromRemote, 1000));

  UniOrg.events.emit('changelog:ready', {});

  console.info(
    `%c◈ UniOrg — changelog.js ready (${changelog.count} entries)`,
    'color:#c9a84c;font-weight:bold'
  );

})();
