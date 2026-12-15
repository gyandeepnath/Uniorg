/**
 * UniOrg — supabase/functions/inbound-email/index.ts
 * ===================================================
 * Receives mail sent or forwarded to a person's UniOrg email address.
 *
 * Route: the mail service (Resend, receiving) calls this function with an
 * `email.received` webhook. The webhook carries only who/what/subject, so the
 * function then asks Resend for the body and the attachment download links,
 * copies the attachments into the private `inbox` storage bucket under
 * <user_id>/<item_id>/..., and adds one row to public.inbox_items.
 * The app later reads those files exactly like an upload.
 *
 * Who the mail is for: each person has a secret address token
 * (public.inbox_addresses.token, "u" + 20 hex). Any recipient address whose
 * local part is a known token belongs to that person.
 *
 * Secrets (Supabase Dashboard → Edge Functions → Secrets):
 *   RESEND_API_KEY          the mail service's API key (receiving access)
 *   RESEND_WEBHOOK_SECRET   the webhook's signing secret ("whsec_...")
 *   SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY   auto-injected
 *
 * Deploy with verify_jwt = false: the caller is the mail service, which has no
 * Supabase session. The function checks the webhook signature itself and
 * refuses anything unsigned, stale or wrongly signed.
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const RESEND_API = 'https://api.resend.com';

export const LIMITS = {
  maxFileBytes:      15 * 1024 * 1024,  // matches the bucket's limit
  maxFilesPerMail:   10,
  maxItemsPerDay:    100,
  minInlineBytes:    20 * 1024,          // smaller inline images are logos/signatures
  maxBodyChars:      20000,
  signatureToleranceSec: 5 * 60,
};

const TOKEN_RE = /^u[0-9a-f]{20}$/;

// What UniOrg can read, by MIME type and by extension.
const TYPE_BY_MIME: Record<string, string> = {
  'application/pdf': 'pdf',
  'image/jpeg': 'image', 'image/jpg': 'image', 'image/png': 'image', 'image/webp': 'image',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'word',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'excel',
  'application/vnd.ms-excel': 'excel',
  'text/csv': 'excel',
  'text/plain': 'text',
};
const TYPE_BY_EXT: Record<string, string> = {
  pdf: 'pdf', jpg: 'image', jpeg: 'image', png: 'image', webp: 'image',
  docx: 'word', xlsx: 'excel', xls: 'excel', csv: 'excel', txt: 'text',
};
const MIME_BY_EXT: Record<string, string> = {
  pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xls: 'application/vnd.ms-excel', csv: 'text/csv', txt: 'text/plain',
};

// ── Small helpers (exported for tests) ──────────────────────────────────────

export function extOf(name: string): string {
  const m = /\.([a-z0-9]+)$/i.exec(name || '');
  return m ? m[1].toLowerCase() : '';
}

export function kindOfFile(name: string, mime: string): string | null {
  const m = (mime || '').toLowerCase().split(';')[0].trim();
  return TYPE_BY_MIME[m] ?? TYPE_BY_EXT[extOf(name)] ?? null;
}

export function safeName(name: string): string {
  const base = (name || 'file').normalize('NFKD').replace(/[^\w.\- ]+/g, '').replace(/\s+/g, ' ').trim();
  return (base || 'file').slice(-120);
}

/** Every address the mail was delivered to, lower-cased, bare. */
export function recipientAddresses(event: any, email: any): string[] {
  const out = new Set<string>();
  const add = (v: unknown) => {
    if (!v) return;
    if (Array.isArray(v)) { v.forEach(add); return; }
    String(v).split(',').forEach((part) => {
      const m = /<([^>]+)>/.exec(part);
      const addr = (m ? m[1] : part).trim().toLowerCase();
      if (addr.includes('@')) out.add(addr);
    });
  };
  for (const src of [event, email]) {
    if (!src) continue;
    add(src.to); add(src.cc); add(src.bcc); add(src.received_for);
  }
  const h = email?.headers ?? {};
  for (const key of Object.keys(h)) {
    if (/^(delivered-to|x-original-to|x-forwarded-to|envelope-to)$/i.test(key)) add(h[key]);
  }
  return [...out];
}

/** Address tokens found among the recipients, in order, no repeats. */
export function tokensIn(addresses: string[]): string[] {
  const seen: string[] = [];
  for (const a of addresses) {
    const local = a.split('@')[0].split('+')[0];
    if (TOKEN_RE.test(local) && !seen.includes(local)) seen.push(local);
  }
  return seen;
}

/** "Name <addr>" → { name, address } */
export function parseFrom(raw: string | undefined, fallback: string | undefined) {
  const s = (raw || fallback || '').trim();
  const m = /^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/.exec(s);
  if (m) return { name: m[1].trim() || null, address: m[2].trim().toLowerCase() };
  return { name: null, address: s.toLowerCase() || null };
}

/** Plain text from an HTML body, good enough for reading a notice. */
export function htmlToText(html: string): string {
  return (html || '')
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6]|table)>/gi, '\n')
    .replace(/<td[^>]*>/gi, ' \t')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/[ \t ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function bodyTextOf(email: any): string {
  const text = typeof email?.text === 'string' && email.text.trim() ? email.text : htmlToText(email?.html ?? '');
  return text.trim().slice(0, LIMITS.maxBodyChars);
}

/** Gmail's "confirm forwarding" mail, sent when someone adds the address in Gmail. */
export function isGmailConfirm(fromAddress: string | null, subject: string | null): boolean {
  return fromAddress === 'forwarding-noreply@google.com' && /forwarding confirmation/i.test(subject || '');
}

/** Which attachments to keep, and which to list as skipped (with a reason). */
export function sortAttachments(list: any[]) {
  const keep: any[] = [];
  const skipped: Array<{ filename: string; reason: string }> = [];
  for (const a of list || []) {
    const filename = a.filename || 'file';
    const size = Number(a.size ?? 0);
    const inline = (a.content_disposition || '').toLowerCase() === 'inline';
    const kind = kindOfFile(filename, a.content_type);
    if (inline && kind === 'image' && size > 0 && size < LIMITS.minInlineBytes) continue; // logo, signature
    if (!kind) { skipped.push({ filename, reason: 'UniOrg cannot read this kind of file' }); continue; }
    if (size > LIMITS.maxFileBytes) { skipped.push({ filename, reason: 'larger than 15 MB' }); continue; }
    if (keep.length >= LIMITS.maxFilesPerMail) { skipped.push({ filename, reason: 'more than 10 files in one mail' }); continue; }
    keep.push({ ...a, kind });
  }
  return { keep, skipped };
}

// ── Webhook signature (Svix scheme, which Resend uses) ─────────────────────

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function bytesToB64(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

export async function verifySignature(
  secret: string, headers: Headers, body: string, nowSec = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  const id = headers.get('svix-id') ?? headers.get('webhook-id');
  const ts = headers.get('svix-timestamp') ?? headers.get('webhook-timestamp');
  const sigs = headers.get('svix-signature') ?? headers.get('webhook-signature');
  if (!id || !ts || !sigs || !secret) return false;
  const tsNum = Number(ts);
  if (!Number.isFinite(tsNum) || Math.abs(nowSec - tsNum) > LIMITS.signatureToleranceSec) return false;
  const keyBytes = b64ToBytes(secret.startsWith('whsec_') ? secret.slice(6) : secret);
  const key = await crypto.subtle.importKey('raw', keyBytes as BufferSource, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${id}.${ts}.${body}`)));
  const expected = bytesToB64(mac);
  return sigs.split(' ').some((part) => {
    const [ver, sig] = part.split(',');
    return ver === 'v1' && !!sig && timingSafeEqual(sig, expected);
  });
}

// ── Resend API ──────────────────────────────────────────────────────────────

async function resendGet(path: string, apiKey: string, fetchFn: typeof fetch) {
  const resp = await fetchFn(`${RESEND_API}${path}`, { headers: { Authorization: `Bearer ${apiKey}` } });
  if (!resp.ok) throw new Error(`mail service ${resp.status} on ${path.split('/').slice(0, 3).join('/')}`);
  return await resp.json();
}

async function listAttachments(emailId: string, apiKey: string, fetchFn: typeof fetch) {
  const all: any[] = [];
  let after: string | null = null;
  for (let page = 0; page < 5; page++) {
    const q = `?limit=100${after ? `&after=${encodeURIComponent(after)}` : ''}`;
    const res = await resendGet(`/emails/receiving/${encodeURIComponent(emailId)}/attachments${q}`, apiKey, fetchFn);
    const data = Array.isArray(res?.data) ? res.data : [];
    all.push(...data);
    if (!res?.has_more || !data.length) break;
    after = data[data.length - 1].id;
  }
  return all;
}

// ── Handler ─────────────────────────────────────────────────────────────────

type Deps = {
  env: (k: string) => string | undefined;
  fetch: typeof fetch;
  db: any;            // supabase-js client with the service role
  now?: () => number; // ms
  log?: (...a: unknown[]) => void;
};

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

export async function handle(req: Request, deps: Deps): Promise<Response> {
  const log = deps.log ?? console.log;
  const now = deps.now ?? Date.now;

  if (req.method !== 'POST') return json(405, { error: 'POST only' });

  const apiKey = deps.env('RESEND_API_KEY');
  const secret = deps.env('RESEND_WEBHOOK_SECRET');
  if (!apiKey || !secret) {
    log('[inbound-email] not set up: secrets missing');
    return json(503, { error: 'The mail receiver is not set up yet.' });
  }

  const raw = await req.text();
  if (!(await verifySignature(secret, req.headers, raw, Math.floor(now() / 1000)))) {
    return json(401, { error: 'Bad signature' });
  }

  let event: any;
  try { event = JSON.parse(raw); } catch { return json(400, { error: 'Bad JSON' }); }
  if (event?.type !== 'email.received') return json(200, { ignored: 'not a received mail' });

  const data = event.data ?? {};
  const emailId: string | undefined = data.email_id;
  if (!emailId) return json(400, { error: 'No email id' });

  // Quick check before any download: is it for anyone we know?
  let tokens = tokensIn(recipientAddresses(data, null));

  // The full mail: body, display name, and extra delivery headers.
  let email: any;
  try {
    email = await resendGet(`/emails/receiving/${encodeURIComponent(emailId)}?html_format=cid`, apiKey, deps.fetch);
  } catch (e) {
    log('[inbound-email] could not read the mail', String(e));
    return json(502, { error: 'Could not read the mail yet' }); // the mail service will try again
  }
  if (!tokens.length) tokens = tokensIn(recipientAddresses(data, email));
  if (!tokens.length) return json(200, { ignored: 'no UniOrg address among the recipients' });

  const { data: owners, error: ownErr } = await deps.db
    .from('inbox_addresses').select('user_id, token').in('token', tokens);
  if (ownErr) { log('[inbound-email] address lookup failed', ownErr.message); return json(500, { error: 'lookup failed' }); }
  if (!owners?.length) return json(200, { ignored: 'unknown address' });

  const from = parseFrom(email?.headers?.from, email?.from ?? data.from);
  const subject: string | null = (email?.subject ?? data.subject ?? null) || null;
  const kind = isGmailConfirm(from.address, subject) ? 'gmail_confirm' : 'mail';
  const bodyText = bodyTextOf(email);

  // Attachments: the list endpoint gives the download links.
  let attachmentsMeta: any[] = [];
  const declared = (email?.attachments ?? data.attachments ?? []) as any[];
  if (kind === 'mail' && declared.length) {
    try { attachmentsMeta = await listAttachments(emailId, apiKey, deps.fetch); }
    catch (e) { log('[inbound-email] attachment list failed', String(e)); return json(502, { error: 'Could not list attachments yet' }); }
  }
  const { keep, skipped } = sortAttachments(attachmentsMeta);

  const results: unknown[] = [];
  for (const owner of owners) {
    results.push(await storeFor(owner.user_id, { emailId, kind, from, subject, bodyText, keep, skipped }, deps, log, now));
  }
  return json(200, { ok: true, results });
}

async function storeFor(
  userId: string,
  m: { emailId: string; kind: string; from: { name: string | null; address: string | null }; subject: string | null;
       bodyText: string; keep: any[]; skipped: Array<{ filename: string; reason: string }> },
  deps: Deps, log: (...a: unknown[]) => void, now: () => number,
) {
  const db = deps.db;

  // Same mail again (the mail service retries): nothing to do.
  const { data: existing } = await db.from('inbox_items').select('id')
    .eq('user_id', userId).eq('provider_email_id', m.emailId).maybeSingle();
  if (existing) return { user: 'known', duplicate: true };

  // Daily limit per person, so a mail loop can't fill the store.
  const since = new Date(now() - 24 * 3600 * 1000).toISOString();
  const { count } = await db.from('inbox_items').select('id', { count: 'exact', head: true })
    .eq('user_id', userId).gte('received_at', since);
  if ((count ?? 0) >= LIMITS.maxItemsPerDay) {
    log('[inbound-email] daily limit reached');
    return { dropped: 'daily limit' };
  }

  const itemId = crypto.randomUUID();
  const stored: Array<{ path: string; filename: string; content_type: string; kind: string; size: number }> = [];
  const skipped = [...m.skipped];

  for (let i = 0; i < m.keep.length; i++) {
    const a = m.keep[i];
    const filename = safeName(a.filename);
    try {
      const resp = await deps.fetch(a.download_url);
      if (!resp.ok) throw new Error(`download ${resp.status}`);
      const bytes = new Uint8Array(await resp.arrayBuffer());
      if (bytes.byteLength > LIMITS.maxFileBytes) { skipped.push({ filename, reason: 'larger than 15 MB' }); continue; }
      const contentType = (a.content_type || '').split(';')[0].trim() || MIME_BY_EXT[extOf(filename)] || 'application/octet-stream';
      const path = `${userId}/${itemId}/${i + 1}-${filename}`;
      const { error } = await db.storage.from('inbox').upload(path, bytes, { contentType, upsert: true });
      if (error) throw new Error(error.message);
      stored.push({ path, filename, content_type: contentType, kind: a.kind, size: bytes.byteLength });
    } catch (e) {
      log('[inbound-email] attachment failed', String(e));
      skipped.push({ filename, reason: 'could not be copied' });
    }
  }

  const hasBody = m.bodyText.replace(/\s+/g, ' ').trim().length >= 20;
  const status = m.kind === 'gmail_confirm' || stored.length || hasBody ? 'new' : 'skipped';

  const { error: insErr } = await db.from('inbox_items').insert({
    id: itemId,
    user_id: userId,
    provider: 'resend',
    provider_email_id: m.emailId,
    kind: m.kind,
    from_address: m.from.address,
    from_name: m.from.name,
    subject: m.subject,
    body_text: m.bodyText || null,
    attachments: stored,
    skipped_files: skipped,
    status,
    error: status === 'skipped' ? 'The mail had no files or text UniOrg could read.' : null,
  });

  if (insErr) {
    // Lost a race with a retry of the same mail: keep theirs, drop our copies.
    if (stored.length) await db.storage.from('inbox').remove(stored.map((s) => s.path));
    if (/duplicate key|unique/i.test(insErr.message)) return { duplicate: true };
    log('[inbound-email] insert failed', insErr.message);
    throw new Error('insert failed');
  }
  return { stored: stored.length, skipped: skipped.length, status };
}

// ── Entry point (Deno only; tests import handle() directly) ────────────────

declare const Deno: any;
if (typeof Deno !== 'undefined' && Deno?.serve) {
  const db = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    { auth: { persistSession: false } });
  Deno.serve(async (req: Request) => {
    try {
      return await handle(req, { env: (k) => Deno.env.get(k), fetch, db });
    } catch (e) {
      console.error('[inbound-email] failed', e);
      return json(500, { error: 'failed' }); // the mail service will try again
    }
  });
}
