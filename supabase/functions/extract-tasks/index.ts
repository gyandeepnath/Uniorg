/**
 * UniOrg — supabase/functions/extract-tasks/index.ts
 * =====================================================
 * Supabase Edge Function. Deno runtime.
 *
 * Two modes:
 *   mode = 'extract'  Full document extraction pipeline.
 *   mode = 'parse'    Lightweight task parsing (manual-entry / me-ui).
 *
 * Request body (JSON):
 * {
 *   mode?:           'extract' | 'parse'   default 'extract'
 *   (who is calling comes from the Authorization: Bearer <session token>
 *    header, never from the body; user_id / userId in the body are ignored)
 *   max_tokens?:     number
 *   system:          string                system prompt
 *   messages:        { role, content }[]   Claude messages array
 * }
 *
 * The model is fixed on the server (ANTHROPIC_MODEL secret, else the default
 * below) so nobody can spend an institution's key on a pricier model.
 *
 * Response:
 *   { text: string }   — Claude raw response
 *   { error: string }  — on failure
 *
 * Environment secrets (Supabase Dashboard → Settings → Edge Functions):
 *   ANTHROPIC_API_KEY          for team_shared mode
 *   SUPABASE_URL               auto-injected
 *   SUPABASE_SERVICE_ROLE_KEY  auto-injected
 *
 * Deploy:
 *   supabase functions deploy extract-tasks --no-verify-jwt
 *   (safe: the function checks the caller's session token itself)
 */

import { serve }        from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const ANTHROPIC_URL      = 'https://api.anthropic.com/v1/messages';
const ANTHROPIC_VER      = '2023-06-01';
// claude-sonnet-4-20250514 was retired on 15 Jun 2026.
const DEFAULT_MODEL      = Deno.env.get('ANTHROPIC_MODEL') || 'claude-sonnet-5-5';
const MAX_TOKENS_EXTRACT = 3000;
const MAX_TOKENS_PARSE   = 600;

// Spending cap: how many tokens equal one USD (kept from the live version).
// claude-sonnet-5-5 costs about $3.60 per 1M tokens at an 80/20 input/output
// split (~277,000 tokens per USD), so 150,000 stays on the safe side.
const TOKENS_PER_USD = 150_000;

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin':  '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-anthropic-key',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function getAdminClient() {
  return createClient(
    Deno.env.get('SUPABASE_URL')               ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')  ?? '',
    { auth: { persistSession: false } }
  );
}

serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: CORS_HEADERS });
  }
  if (req.method !== 'POST') {
    return _err('Method not allowed', 405);
  }

  // ── Parse body ────────────────────────────────────────────────────────────
  let body: {
    mode?:           string;
    max_tokens?:     number;
    system:          string;
    messages:        Array<{ role: string; content: unknown }>;
    userMessage?:    string;
    systemPrompt?:   string;
  };

  try { body = await req.json(); }
  catch { return _err('Invalid JSON in request body', 400); }

  const mode           = body.mode ?? 'extract';
  const model          = DEFAULT_MODEL;

  // Support both field naming conventions (extractor.js vs manual-entry.js)
  const system   = body.system         ?? body.systemPrompt ?? '';
  const messages = body.messages       ?? (body.userMessage
    ? [{ role: 'user', content: body.userMessage }]
    : []);
  const max_tokens = body.max_tokens
    ?? (mode === 'parse' ? MAX_TOKENS_PARSE : MAX_TOKENS_EXTRACT);

  if (!system)                               return _err('system prompt is required', 400);
  if (!Array.isArray(messages) || !messages.length) return _err('messages array is required', 400);

  // ── Who is calling: the signed-in user's session token ───────────────────
  const supabase = getAdminClient();
  const authHeader = req.headers.get('Authorization') ?? '';
  const jwt = authHeader.replace(/^Bearer\s+/i, '').trim();
  if (!jwt) return _err('Please sign in again.', 401);
  const { data: authData, error: authErr } = await supabase.auth.getUser(jwt);
  const user_id = authData?.user?.id;
  if (authErr || !user_id) return _err('Your session has ended. Please sign in again.', 401);

  // ── Resolve API key ───────────────────────────────────────────────────────
  let apiKey: string | null = null;
  let resolvedInstId: string | null = null;

  try {
    const { data: profile, error: profErr } = await supabase
      .from('user_profiles')
      .select('mode, institution_id, api_key_ref')
      .eq('id', user_id)
      .single();

    if (profErr || !profile) {
      return _err('User profile not found. Please complete onboarding.', 403);
    }

    const userMode = profile.mode ?? 'personal';
    resolvedInstId = profile.institution_id ?? null;

    if (userMode === 'team_shared') {
      if (!resolvedInstId) return _err('Institution not found for shared key mode.', 400);

      const { data: inst, error: instErr } = await supabase
        .from('institutions')
        .select('shared_api_key, spending_cap_usd, status')
        .eq('id', resolvedInstId)
        .single();

      if (instErr || !inst) return _err('Institution not found.', 404);
      if (inst.status !== 'active') return _err('Institution account is not active. Contact your administrator.', 403);
      if (!inst.shared_api_key) return _err('Shared API key not configured. Contact your institution administrator.', 503);

      if (inst.spending_cap_usd) {
        const cap = await _checkCap(supabase, user_id, resolvedInstId!, inst.spending_cap_usd);
        if (cap.blocked) return _err('Monthly API limit reached. Contact your institution administrator.', 429);
      }

      apiKey = inst.shared_api_key;

    } else if (userMode === 'team_individual') {
      const keyRef = profile.api_key_ref;
      if (!keyRef) return _err('No API key found. Go to Settings → API Setup to configure your key.', 400);

      // Try to read from Supabase Vault (if keyRef looks like a UUID secret ID).
      // Falls back to treating keyRef as the raw key value (current behaviour
      // until Vault is configured — api-setup.js stores the raw key for now).
      const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      if (UUID_RE.test(keyRef)) {
        try {
          // Read from Supabase Vault using schema-qualified client (service role)
          const { data: vaultRow, error: vaultErr } = await (supabase as any)
            .schema('vault')
            .from('decrypted_secrets')
            .select('decrypted_secret')
            .eq('id', keyRef)
            .single();
          if (!vaultErr && vaultRow?.decrypted_secret) {
            apiKey = vaultRow.decrypted_secret;
          } else {
            // Vault row not found — fall back to raw key
            apiKey = keyRef;
          }
        } catch {
          // Vault not configured — treat keyRef as the raw key
          apiKey = keyRef;
        }
      } else {
        // keyRef is the raw key directly (current api-setup.js behaviour)
        apiKey = keyRef;
      }

    } else {
      // personal mode — key passed in header by extractor.js
      const headerKey = req.headers.get('x-anthropic-key');
      if (headerKey) {
        apiKey = headerKey;
      } else {
        return _err('No API key for personal mode. Include x-anthropic-key header.', 400);
      }
    }

  } catch (e) {
    console.error('[extract-tasks] Key resolution error:', e);
    return _err('Server error while resolving API key. Please try again.', 500);
  }

  // ── Call Anthropic ────────────────────────────────────────────────────────
  let claudeText: string;

  try {
    const resp = await fetch(ANTHROPIC_URL, {
      method: 'POST',
      headers: {
        'Content-Type':      'application/json',
        'x-api-key':         apiKey!,
        'anthropic-version': ANTHROPIC_VER,
      },
      body: JSON.stringify({
        model, max_tokens, system, messages,
        // plain answer, no reasoning blocks (supported on claude-sonnet-5-5)
        ...(model.startsWith('claude-sonnet-5-5') ? { thinking: { type: 'between_tools' } } : {}),
      }),
    });

    if (!resp.ok) {
      const e = await resp.json().catch(() => ({})) as { error?: { message?: string } };
      const msg = e?.error?.message ?? '';

      if (resp.status === 401) return _err('API key is invalid or revoked. Update it in Settings → API Setup.', 401);
      if (resp.status === 429) return _err('API rate limit reached. Wait a few minutes and try again.', 429);
      if (resp.status === 400 && msg.includes('too large')) return _err('Document is too large. Try splitting into smaller files.', 400);
      return _err(`Anthropic API error (${resp.status}). ${msg || 'Please try again.'}`, resp.status);
    }

    const data = await resp.json() as {
      content?: Array<{ type: string; text?: string }>;
      stop_reason?: string;
      usage?:   { input_tokens?: number; output_tokens?: number };
    };

    claudeText = (data.content ?? []).filter((b) => b.type === 'text').map((b) => b.text ?? '').join('');
    if (!claudeText && data.stop_reason === 'refusal') {
      return _err('The AI declined this request. Try rewording it.', 422);
    }

    // Record usage (fire-and-forget)
    const tokens = (data.usage?.input_tokens ?? 0) + (data.usage?.output_tokens ?? 0);
    // The query builder has no .catch(); calling it threw and turned every
    // successful answer into a 503. then(ok, fail) is supported.
    supabase.rpc('increment_api_usage', {
      p_user_id:        user_id,
      p_institution_id: resolvedInstId,
      p_tokens:         tokens,
    }).then(() => {}, () => {/* non-fatal */});

  } catch (e) {
    console.error('[extract-tasks] Anthropic call error:', e);
    return _err('Could not reach the AI service. Check your connection and try again.', 503);
  }

  return new Response(
    JSON.stringify({ text: claudeText }),
    { status: 200, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } }
  );
});

// ── Helpers ───────────────────────────────────────────────────────────────────

async function _checkCap(
  supabase: ReturnType<typeof getAdminClient>,
  userId: string,
  instId: string,
  capUsd: number
): Promise<{ blocked: boolean }> {
  // Cap is institution-wide — sum tokens across ALL users in the institution this month
  const capTokens      = capUsd * TOKENS_PER_USD;
  const monthStart     = new Date();
  monthStart.setDate(1);
  monthStart.setHours(0, 0, 0, 0);

  const { data } = await supabase
    .from('api_usage_log')
    .select('tokens_used')
    .eq('institution_id', instId)
    .gte('call_date', monthStart.toISOString().slice(0, 10));

  const total = (data ?? []).reduce((s: number, r: { tokens_used?: number }) => s + (r.tokens_used ?? 0), 0);
  return { blocked: capTokens > 0 && total >= capTokens };
}

function _err(message: string, status: number): Response {
  return new Response(
    JSON.stringify({ error: message }),
    { status, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } }
  );
}
