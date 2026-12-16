/**
 * UniOrg — supabase/functions/extract-tasks/index.ts
 * =====================================================
 * Supabase Edge Function. Deno runtime.
 *
 * Every AI feature in UniOrg (reading uploaded documents, quick add,
 * manual entry, the daily briefing) calls this one function. The AI key
 * never reaches the browser.
 *
 * Two modes:
 *   mode = 'extract'  Full document extraction pipeline.
 *   mode = 'parse'    Lightweight task parsing (manual-entry / me-ui / briefing).
 *
 * Request body (JSON):
 * {
 *   mode?:        'extract' | 'parse'   default 'extract'
 *   max_tokens?:  number                capped on the server
 *   system:       string                system prompt   (or systemPrompt)
 *   messages:     { role, content }[]   Claude messages (or userMessage)
 * }
 * Who is calling comes from the Authorization: Bearer <session token>
 * header, never from the body.
 *
 * Response:
 *   200 { text, provider }       the model's answer, and 'claude' or 'gemini'
 *   4xx/5xx { error, code }      code is one of:
 *        ai_not_configured  no AI key is set on the server yet
 *        cap_reached        this month's spending cap is used up
 *        daily_limit        this person used today's allowance
 *        key_invalid        the key on the server was refused
 *        no_credit          the AI account has no credit left
 *        busy               rate limited by the AI provider
 *        too_large          the document is too big
 *        refused            the AI declined the request
 *        unreachable        the AI service could not be reached
 *        auth               sign in again
 *        bad_request        malformed request
 *
 * Secrets (Supabase Dashboard → Edge Functions → Secrets):
 *   ANTHROPIC_API_KEY       the one shared key every user's AI calls use
 *   MONTHLY_CAP_USD         optional, default 5. Spending cap for all users
 *                           together, per calendar month (UTC).
 *   DAILY_CALLS_PER_USER    optional, default 150. AI calls per person per day.
 *   ANTHROPIC_MODEL         optional, default claude-haiku-5-5
 *   GEMINI_API_KEY          optional. A Google Gemini key, used as a stand-in
 *                           only while Claude can't answer: when no Claude key
 *                           is set, or the Claude account has no credit left.
 *                           Claude is always tried first, so UniOrg goes back
 *                           to Claude by itself once credit is added.
 *   GEMINI_MODEL            optional, default gemini-3.1-flash-lite (free tier)
 *   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY   auto-injected
 *
 * If ANTHROPIC_API_KEY is not set, an institution's shared key or a
 * person's own saved key is used when one exists (older set-ups).
 *
 * Gemini calls are logged with a call count but zero cost units, because
 * the free tier costs nothing; they still count toward the daily limit.
 *
 * Deploy:
 *   supabase functions deploy extract-tasks --no-verify-jwt
 *   (safe: the function checks the caller's session token itself)
 */

import { serve }        from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
const ANTHROPIC_VER = '2023-06-01';
const MODEL         = Deno.env.get('ANTHROPIC_MODEL') || 'claude-haiku-5-5';
const GEMINI_URL    = 'https://generativelanguage.googleapis.com/v1beta/models/';
const GEMINI_MODEL  = Deno.env.get('GEMINI_MODEL') || 'gemini-3.1-flash-lite';

const MAX_TOKENS_EXTRACT = 8000;
const MAX_TOKENS_PARSE   = 800;
const MAX_TOKENS_LIMIT   = 8000;

const MONTHLY_CAP_USD      = _num(Deno.env.get('MONTHLY_CAP_USD'), 5);
const DAILY_CALLS_PER_USER = _num(Deno.env.get('DAILY_CALLS_PER_USER'), 150);

// Usage is recorded in api_usage_log.tokens_used as "cost units": one unit is
// what one token costs at $0.50 per million. So 2,000,000 units = $1.
// claude-haiku-5-5: $0.10 in / $0.50 out per million tokens for prompts up to
// 100K tokens, $0.50 / $2.50 beyond that.
const UNITS_PER_USD = 2_000_000;

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin':  '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-anthropic-key',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function getAdminClient() {
  return createClient(
    Deno.env.get('SUPABASE_URL')              ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    { auth: { persistSession: false } }
  );
}

serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: CORS_HEADERS });
  if (req.method !== 'POST')    return _err('Method not allowed', 405, 'bad_request');

  // ── Parse body ────────────────────────────────────────────────────────────
  let body: {
    mode?: string; max_tokens?: number;
    system?: string; systemPrompt?: string;
    messages?: Array<{ role: string; content: unknown }>; userMessage?: string;
  };
  try { body = await req.json(); }
  catch { return _err('Invalid JSON in request body', 400, 'bad_request'); }

  const mode     = body.mode === 'parse' ? 'parse' : 'extract';
  const system   = body.system ?? body.systemPrompt ?? '';
  const messages = body.messages ?? (body.userMessage ? [{ role: 'user', content: body.userMessage }] : []);
  const wanted   = Number(body.max_tokens) || (mode === 'parse' ? MAX_TOKENS_PARSE : MAX_TOKENS_EXTRACT);
  const max_tokens = Math.max(1, Math.min(MAX_TOKENS_LIMIT, Math.floor(wanted)));

  if (!system) return _err('system prompt is required', 400, 'bad_request');
  if (!Array.isArray(messages) || !messages.length) return _err('messages array is required', 400, 'bad_request');

  // ── Who is calling ────────────────────────────────────────────────────────
  const supabase = getAdminClient();
  const jwt = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
  if (!jwt) return _err('Please sign in again.', 401, 'auth');
  const { data: authData, error: authErr } = await supabase.auth.getUser(jwt);
  const user_id = authData?.user?.id;
  if (authErr || !user_id) return _err('Your session has ended. Please sign in again.', 401, 'auth');

  // ── Which key ─────────────────────────────────────────────────────────────
  let apiKey: string | null = Deno.env.get('ANTHROPIC_API_KEY') || null;
  let instId: string | null = null;
  try {
    const { data: profile } = await supabase
      .from('user_profiles')
      .select('institution_id, api_key_ref')
      .eq('id', user_id)
      .maybeSingle();
    instId = profile?.institution_id ?? null;

    if (!apiKey && instId) {
      const { data: inst } = await supabase
        .from('institutions').select('shared_api_key, status').eq('id', instId).maybeSingle();
      if (inst?.status === 'active' && inst.shared_api_key) apiKey = inst.shared_api_key;
    }
    if (!apiKey && profile?.api_key_ref) apiKey = await _readKeyRef(supabase, profile.api_key_ref);
    if (!apiKey) apiKey = req.headers.get('x-anthropic-key') || null;
  } catch (e) {
    console.error('[extract-tasks] key lookup failed:', e);
  }
  const geminiKey: string | null = Deno.env.get('GEMINI_API_KEY') || null;
  if (!apiKey && !geminiKey) {
    return _err('AI reading is not switched on yet. The UniOrg admin needs to add the AI key on the server.', 503, 'ai_not_configured');
  }

  // ── Limits ────────────────────────────────────────────────────────────────
  try {
    const lim = await _checkLimits(supabase, user_id);
    if (lim === 'cap')   return _err('This month\'s AI allowance for UniOrg is used up. It resets on the 1st. You can still add tasks by hand.', 429, 'cap_reached');
    if (lim === 'daily') return _err('You have used today\'s AI allowance. It resets at midnight (UTC). You can still add tasks by hand.', 429, 'daily_limit');
  } catch (e) {
    // Fail closed: if usage can't be read, don't spend.
    console.error('[extract-tasks] limit check failed:', e);
    return _err('Could not check the AI allowance just now. Please try again in a minute.', 503, 'unreachable');
  }

  // ── Call the AI: Claude first, Gemini only as a stand-in ─────────────────
  let r: AiResult | null = null;
  if (apiKey) r = await _callClaude(apiKey, { system, messages, max_tokens });
  if (geminiKey && (!r || r.code === 'no_credit')) {
    if (r) console.log('[extract-tasks] Claude has no credit; using Gemini');
    r = await _callGemini(geminiKey, { system, messages, max_tokens });
  }
  if (!r) return _err('AI reading is not switched on yet. The UniOrg admin needs to add the AI key on the server.', 503, 'ai_not_configured');

  // Record usage before deciding the answer, so refused calls still count.
  if (r.billed) {
    await supabase.rpc('increment_api_usage', {
      p_user_id: user_id, p_institution_id: instId, p_tokens: r.units,
    }).then(() => {}, (err: unknown) => console.error('[extract-tasks] usage log failed:', err));
  }
  if (r.code) return _err(r.message ?? 'The AI service had a problem. Please try again.', r.status ?? 502, r.code);
  const text = r.text ?? '';
  console.log('[extract-tasks] answered by', r.provider);

  return new Response(JSON.stringify({ text, provider: r.provider }), {
    status: 200, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
  });
});

// ── Helpers ───────────────────────────────────────────────────────────────────

type AiResult = {
  provider: 'claude' | 'gemini';
  text?: string;
  code?: string; status?: number; message?: string;
  billed: boolean;   // a call reached the model and should be logged
  units: number;     // cost units for api_usage_log
};
type AiReq = { system: string; messages: Array<{ role: string; content: unknown }>; max_tokens: number };

async function _callClaude(apiKey: string, q: AiReq): Promise<AiResult> {
  const fail = (code: string, status: number, message: string): AiResult =>
    ({ provider: 'claude', code, status, message, billed: false, units: 0 });
  try {
    const resp = await fetch(ANTHROPIC_URL, {
      method: 'POST',
      headers: {
        'Content-Type':      'application/json',
        'x-api-key':         apiKey,
        'anthropic-version': ANTHROPIC_VER,
      },
      body: JSON.stringify({ model: MODEL, max_tokens: q.max_tokens, system: q.system, messages: q.messages, ..._thinkingOff(MODEL) }),
    });

    if (!resp.ok) {
      const e = await resp.json().catch(() => ({})) as { error?: { message?: string } };
      const msg = e?.error?.message ?? '';
      console.error('[extract-tasks] Anthropic', resp.status, msg);
      if (resp.status === 401 || resp.status === 403) return fail('key_invalid', 502, 'The AI key on the server was refused. The UniOrg admin needs to check it.');
      if (resp.status === 402 || /credit balance|billing|purchase credits/i.test(msg)) {
        return fail('no_credit', 402, 'The AI account has no credit left. The UniOrg admin needs to add credit in the Claude Console.');
      }
      if (resp.status === 429 || resp.status === 529) return fail('busy', 429, 'The AI service is busy. Please try again in a few minutes.');
      if (resp.status === 413 || (resp.status === 400 && /too (large|long)|prompt is too long|exceeds/i.test(msg))) {
        return fail('too_large', 413, 'This document is too large to read in one go. Try splitting it into smaller files.');
      }
      return fail('unreachable', 502, 'The AI service had a problem (' + resp.status + '). Please try again.');
    }

    const data = await resp.json() as {
      content?: Array<{ type: string; text?: string }>;
      stop_reason?: string;
      usage?: { input_tokens?: number; output_tokens?: number;
                cache_creation_input_tokens?: number; cache_read_input_tokens?: number };
    };
    const text = (data.content ?? []).filter((b) => b.type === 'text').map((b) => b.text ?? '').join('');
    const u = data.usage ?? {};
    const inTok  = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
    const units  = _costUnits(inTok, u.output_tokens ?? 0);
    if (!text && data.stop_reason === 'refusal') {
      return { provider: 'claude', code: 'refused', status: 422, message: 'The AI declined this request. Try rewording it.', billed: true, units };
    }
    return { provider: 'claude', text, billed: true, units };
  } catch (e) {
    console.error('[extract-tasks] Anthropic call error:', e);
    return fail('unreachable', 503, 'Could not reach the AI service. Check your connection and try again.');
  }
}

/** Claude-style messages → Gemini contents. Text and base64 images/PDFs carry over. */
function _toGemini(messages: AiReq['messages']): Array<{ role: string; parts: unknown[] }> {
  return messages.map((m) => {
    const blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }]
                 : Array.isArray(m.content) ? m.content as Array<Record<string, any>> : [];
    const parts: unknown[] = [];
    for (const b of blocks) {
      if (b?.type === 'text' && typeof b.text === 'string') parts.push({ text: b.text });
      else if ((b?.type === 'image' || b?.type === 'document') && b.source?.type === 'base64' && b.source.data) {
        parts.push({ inline_data: { mime_type: b.source.media_type || 'image/jpeg', data: b.source.data } });
      }
    }
    if (!parts.length) parts.push({ text: '' });
    return { role: m.role === 'assistant' ? 'model' : 'user', parts };
  });
}

async function _callGemini(key: string, q: AiReq): Promise<AiResult> {
  const fail = (code: string, status: number, message: string): AiResult =>
    ({ provider: 'gemini', code, status, message, billed: false, units: 0 });
  try {
    const resp = await fetch(GEMINI_URL + encodeURIComponent(GEMINI_MODEL) + ':generateContent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: q.system }] },
        contents: _toGemini(q.messages),
        // Room for the model's own reasoning on top of the answer.
        generationConfig: { maxOutputTokens: Math.min(16384, Math.max(2048, q.max_tokens * 2)) },
      }),
    });

    if (!resp.ok) {
      const e = await resp.json().catch(() => ({})) as { error?: { message?: string; status?: string } };
      const msg = e?.error?.message ?? '';
      console.error('[extract-tasks] Gemini', resp.status, e?.error?.status ?? '', msg);
      if (resp.status === 401 || resp.status === 403 || /api key not valid|API_KEY_INVALID|permission/i.test(msg)) {
        return fail('key_invalid', 502, 'The Gemini key on the server was refused. The UniOrg admin needs to check it.');
      }
      if (resp.status === 429) return fail('busy', 429, 'The free AI service is busy or has reached its limit for now. Please try again in a few minutes.');
      if (resp.status === 413 || (resp.status === 400 && /too (large|long)|exceeds|token count/i.test(msg))) {
        return fail('too_large', 413, 'This document is too large to read in one go. Try splitting it into smaller files.');
      }
      if (resp.status === 404) return fail('unreachable', 502, 'The Gemini model set on the server was not found. The UniOrg admin needs to check it.');
      return fail('unreachable', 502, 'The AI service had a problem (' + resp.status + '). Please try again.');
    }

    const data = await resp.json() as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> }; finishReason?: string }>;
      promptFeedback?: { blockReason?: string };
    };
    const cand = data.candidates?.[0];
    const text = (cand?.content?.parts ?? []).filter((p) => !p.thought && typeof p.text === 'string').map((p) => p.text).join('');
    if (!text && (data.promptFeedback?.blockReason || /SAFETY|BLOCK|PROHIBITED|RECITATION/i.test(cand?.finishReason ?? ''))) {
      return { provider: 'gemini', code: 'refused', status: 422, message: 'The AI declined this request. Try rewording it.', billed: true, units: 0 };
    }
    return { provider: 'gemini', text, billed: true, units: 0 };
  } catch (e) {
    console.error('[extract-tasks] Gemini call error:', e);
    return fail('unreachable', 503, 'Could not reach the AI service. Check your connection and try again.');
  }
}

/** Ask for a plain answer with no reasoning step: cheaper and faster. */
function _thinkingOff(model: string): Record<string, unknown> {
  if (model.startsWith('claude-haiku-5-5'))  return { thinking: { type: 'disabled' } };
  if (model.startsWith('claude-sonnet-5-5')) return { thinking: { type: 'between_tools' } };
  return {};
}

/** Cost of one call in units of $0.50 per million tokens. */
function _costUnits(inTok: number, outTok: number): number {
  const long = inTok > 100_000;                // Haiku 5.5 long-prompt pricing
  const inRate  = long ? 0.50 : 0.10;          // $ per million
  const outRate = long ? 2.50 : 0.50;
  return Math.ceil((inTok * inRate + outTok * outRate) / 0.50);
}

/** 'cap' when the month's spend is used up, 'daily' when this person hit today's call limit. */
async function _checkLimits(
  supabase: ReturnType<typeof getAdminClient>, userId: string
): Promise<'ok' | 'cap' | 'daily'> {
  const today = new Date().toISOString().slice(0, 10);
  const monthStart = today.slice(0, 8) + '01';

  const { data, error } = await supabase
    .from('api_usage_log')
    .select('user_id, call_date, call_count, tokens_used')
    .gte('call_date', monthStart);
  if (error) throw error;

  let monthUnits = 0, todayCalls = 0;
  for (const r of (data ?? []) as Array<{ user_id: string; call_date: string; call_count?: number; tokens_used?: number }>) {
    monthUnits += r.tokens_used ?? 0;
    if (r.user_id === userId && String(r.call_date).slice(0, 10) === today) todayCalls += r.call_count ?? 0;
  }
  if (MONTHLY_CAP_USD > 0 && monthUnits >= MONTHLY_CAP_USD * UNITS_PER_USD) return 'cap';
  if (DAILY_CALLS_PER_USER > 0 && todayCalls >= DAILY_CALLS_PER_USER) return 'daily';
  return 'ok';
}

/** Older set-ups stored a person's own key (raw, or as a Vault secret id). */
async function _readKeyRef(supabase: ReturnType<typeof getAdminClient>, keyRef: string): Promise<string | null> {
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!UUID_RE.test(keyRef)) return keyRef.startsWith('sk-') ? keyRef : null;
  try {
    const { data } = await (supabase as any).schema('vault')
      .from('decrypted_secrets').select('decrypted_secret').eq('id', keyRef).maybeSingle();
    return data?.decrypted_secret ?? null;
  } catch { return null; }
}

function _num(v: string | undefined, dflt: number): number {
  const n = Number(v);
  return v !== undefined && v !== '' && Number.isFinite(n) ? n : dflt;
}

function _err(message: string, status: number, code: string): Response {
  return new Response(JSON.stringify({ error: message, code }), {
    status, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
  });
}
