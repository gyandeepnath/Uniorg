/**
 * UniOrg — config.js
 * ==================
 * The ONLY file you need to manually edit.
 * Contains your Supabase project credentials and app settings.
 *
 * NEVER put your Anthropic API key here.
 * The Supabase anon key below is safe to expose in client code.
 * All secrets (API keys, admin passwords) live in Supabase secrets only.
 */

const UNIORG_CONFIG = {
  // ── Supabase ──────────────────────────────────────────────────────────────
  supabaseUrl:  'https://wwwmgttjnfweqfurwilv.supabase.co',
  supabaseKey:  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Ind3d21ndHRqbmZ3ZXFmdXJ3aWx2Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3Nzk4MDIzOTUsImV4cCI6MjA5NTM3ODM5NX0.v5iW-wyv4oHbX2gpsM_GmjhL8zOVRxb2nRGjDXhAWbY',

  // ── App metadata ──────────────────────────────────────────────────────────
  version:      '1.0.0',
  env:          'development',   // 'development' | 'production'
  appName:      'UniOrg',
  supportEmail: '',

  // ── Feature flags (controlled by Super Admin at runtime) ─────────────────
  features: {
    realtimeSync:   true,
    visionFallback: true,
    aiLoop:         true,
    pushNotif:      false,   // requires PWA install + VAPID setup
  },

  // ── Extraction settings ───────────────────────────────────────────────────
  extraction: {
    // claude-sonnet-4-20250514 was retired on 15 Jun 2026; every AI call failed.
    model:         'claude-sonnet-5-5',
    // Plain answers, no reasoning blocks: keeps replies inside max_tokens.
    thinking:      { type: 'between_tools' },
    maxTokens:     3000,
    maxPages:      12,
    minTextLength: 20,        // chars; below this → vision mode
    maxFileSizeMB: 50,
  },

  // ── Sync settings ─────────────────────────────────────────────────────────
  sync: {
    maxQueueSize:  500,       // max pending operations
    maxRetries:    3,
    retryDelayMs:  2000,
  },

  // ── Changelog settings ────────────────────────────────────────────────────
  changelog: {
    maxEntries: 2000,         // rolling eviction after this
  },

  // ── AI loop debounce ──────────────────────────────────────────────────────
  aiLoop: {
    debounceMs: 800,
  },

  // ── Email circulars (js/inbox.js, supabase/functions/inbound-email) ───────
  // The mail service's receiving domain, e.g. 'abc123.resend.app'. Not a
  // secret. Empty until the mail service is set up; Settings then says so.
  inbox: {
    domain: '',
  },
};

// Freeze so nothing accidentally mutates it at runtime
Object.freeze(UNIORG_CONFIG);
Object.freeze(UNIORG_CONFIG.features);
Object.freeze(UNIORG_CONFIG.extraction);
Object.freeze(UNIORG_CONFIG.sync);
Object.freeze(UNIORG_CONFIG.changelog);
Object.freeze(UNIORG_CONFIG.aiLoop);
Object.freeze(UNIORG_CONFIG.inbox);
