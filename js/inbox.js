/**
 * UniOrg — inbox.js
 *
 * Circulars that arrive by email. Each person has a private UniOrg email
 * address (token@<inbox domain>). Mail sent or forwarded there is received by
 * the inbound-email server function, which keeps the attachments in the
 * private `inbox` storage bucket and lists the mail in public.inbox_items.
 * This module lets the app see those mails, turn each into files the extractor
 * reads like an upload, and tidy up afterwards.
 *
 * Exposes: UniOrg.inbox = {
 *   domain, address, pending, gmailCode, filesFor, mark, discard, codeFrom, textFileFor
 * }
 */
(function () {
  'use strict';

  if (typeof UniOrg === 'undefined') {
    console.error('[UniOrg] profile.js must be loaded before inbox.js');
    return;
  }

  const STALE_PROCESSING_MS = 15 * 60 * 1000;   // a read left half-done (app closed) is offered again
  const BUCKET = 'inbox';

  function _sb() {
    try { return UniOrg.getSupabase ? UniOrg.getSupabase() : null; } catch (_) { return null; }
  }

  /** The receiving domain, e.g. "abc123.resend.app". Empty until the mail service is set up. */
  function domain() {
    try {
      const d = (typeof UNIORG_CONFIG !== 'undefined' && UNIORG_CONFIG.inbox && UNIORG_CONFIG.inbox.domain) || '';
      return String(d).trim().toLowerCase();
    } catch (_) { return ''; }
  }

  /**
   * The person's UniOrg email address, or null when the mail service isn't set up
   * or they're offline. reset = true gives a new address; the old one stops working.
   */
  async function address(reset) {
    const d = domain();
    const sb = _sb();
    if (!d || !sb) return null;
    const { data, error } = await sb.rpc('inbox_address_token', { p_reset: !!reset });
    if (error) throw new Error(error.message || 'Could not get your UniOrg email address.');
    return data ? `${data}@${d}` : null;
  }

  /** Mails waiting to be read, oldest first. */
  async function pending() {
    const sb = _sb();
    if (!sb || !navigator.onLine) return [];
    const { data, error } = await sb.from('inbox_items')
      .select('id, kind, from_address, from_name, subject, body_text, attachments, skipped_files, status, processed_at, received_at')
      .in('status', ['new', 'processing'])
      .eq('kind', 'mail')
      .order('received_at', { ascending: true })
      .limit(50);
    if (error) throw new Error(error.message);
    const cutoff = Date.now() - STALE_PROCESSING_MS;
    return (data || []).filter(it =>
      it.status === 'new' || !it.processed_at || new Date(it.processed_at).getTime() < cutoff);
  }

  /** "(#123456789) Gmail Forwarding Confirmation ..." → "123456789" */
  function codeFrom(subject) {
    const m = /\(#\s*(\d{6,12})\s*\)/.exec(subject || '') || /\b(\d{9})\b/.exec(subject || '');
    return m ? m[1] : null;
  }

  /** The newest unconfirmed Gmail forwarding code, if any: { id, code, received_at }. */
  async function gmailCode() {
    const sb = _sb();
    if (!sb || !navigator.onLine) return null;
    const { data, error } = await sb.from('inbox_items')
      .select('id, subject, received_at')
      .eq('kind', 'gmail_confirm').eq('status', 'new')
      .order('received_at', { ascending: false })
      .limit(1);
    if (error || !data || !data.length) return null;
    const code = codeFrom(data[0].subject);
    return code ? { id: data[0].id, code, received_at: data[0].received_at } : null;
  }

  function _stamp(iso) {
    const d = iso ? new Date(iso) : new Date();
    const p = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}${p(d.getMinutes())}`;
  }

  function _cleanName(s) {
    return String(s || '').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  }

  /** The mail's own text as a .txt file, for a mail with no readable attachment. */
  function textFileFor(item) {
    const who = item.from_name ? `${item.from_name} <${item.from_address || ''}>` : (item.from_address || '');
    const text = [
      who ? `From: ${who}` : '',
      item.subject ? `Subject: ${item.subject}` : '',
      item.received_at ? `Received: ${new Date(item.received_at).toString()}` : '',
      '',
      String(item.body_text || '').trim(),
    ].filter((l, i) => l || i === 3).join('\n');
    const label = _cleanName(item.subject) || 'Email';
    return new File([text], `${label} ${_stamp(item.received_at)}.txt`, { type: 'text/plain' });
  }

  /** The files to read for one mail: its stored attachments, else its text. */
  async function filesFor(item) {
    const sb = _sb();
    const atts = Array.isArray(item.attachments) ? item.attachments : [];
    if (atts.length) {
      if (!sb) throw new Error('You are offline.');
      const files = [];
      for (const a of atts) {
        const { data, error } = await sb.storage.from(BUCKET).download(a.path);
        if (error || !data) throw new Error(`Could not open ${a.filename || 'an attachment'} from the mail.`);
        files.push(new File([data], a.filename || 'attachment', { type: a.content_type || data.type || '' }));
      }
      return files;
    }
    if (String(item.body_text || '').replace(/\s+/g, ' ').trim().length >= 20) return [textFileFor(item)];
    return [];
  }

  /** Change a mail's state: 'processing' | 'done' | 'failed' | 'skipped' | 'new'. */
  async function mark(item, status, extra) {
    const sb = _sb();
    if (!sb) return;
    const patch = Object.assign({ status, processed_at: new Date().toISOString() }, extra || {});
    if (status !== 'failed' && !('error' in patch)) patch.error = null;
    const { error } = await sb.from('inbox_items').update(patch).eq('id', item.id);
    if (error) throw new Error(error.message);
    if (status === 'done' || status === 'skipped') await _removeFiles(item);
  }

  async function _removeFiles(item) {
    const sb = _sb();
    const paths = (Array.isArray(item.attachments) ? item.attachments : []).map(a => a.path).filter(Boolean);
    if (!sb || !paths.length) return;
    try { await sb.storage.from(BUCKET).remove(paths); } catch (_) { /* kept files are private; retried never */ }
  }

  /** Set a mail aside without reading it. */
  function discard(item) { return mark(item, 'skipped'); }

  UniOrg.inbox = { domain, address, pending, gmailCode, filesFor, mark, discard, codeFrom, textFileFor };
})();
