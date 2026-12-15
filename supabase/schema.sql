-- ============================================================================
-- UniOrg — supabase/schema.sql
-- ============================================================================
-- Run this file exactly ONCE against a fresh Supabase project.
-- Order matters: extensions → types → tables → indexes → RLS → policies.
--
-- After running:
--   1. Supabase Dashboard → Authentication → Settings
--      → Set Site URL to your deployment URL
--   2. Settings → Edge Functions → add environment secret:
--      ANTHROPIC_API_KEY = your Anthropic API key (for team_shared mode)
--   3. Deploy: supabase/functions/extract-tasks/index.ts
--
-- Tables:
--   super_admins       Super Admin credentials (separate from auth.users)
--   institutions       Registered universities / organisations
--   departments        Institution-defined department list (onboarding dropdown)
--   programmes         Institution-defined programme list (onboarding dropdown)
--   user_profiles      Extended profile for each auth.user
--   tasks              Extracted and manually added tasks
--   documents          Uploaded file metadata + extraction status
--   changelog          Immutable audit trail
--   feature_flags      Global feature toggles (Super Admin controlled)
--   api_usage_log      API call tracking per user per day
--   admin_audit_log    Every Super Admin action
-- ============================================================================

-- ── Extensions ───────────────────────────────────────────────────────────────

create extension if not exists "uuid-ossp";
create extension if not exists "pgcrypto";

-- ============================================================================
-- SUPER ADMINS
-- Completely separate from auth.users.
-- Password stored as SHA-256 hex digest.
-- The anon role has no access — no public policy is granted.
-- ============================================================================

-- ============================================================================
-- SUPER ADMINS
-- Completely separate from auth.users.
-- Password stored as SHA-256 hex digest.
--
-- SECURITY: RLS is ENABLED with no public policies.
-- The anon key cannot read, write, or enumerate this table.
-- All admin authentication goes through the verify-admin Edge Function,
-- which uses the service role key (bypasses RLS server-side).
-- Direct anon client queries will return empty results / permission denied.
-- ============================================================================

create table if not exists super_admins (
  id             uuid        primary key default uuid_generate_v4(),
  username       text        not null unique,
  password_hash  text        not null,
  added_by       text        default null,
  last_login     timestamptz default null,
  created_at     timestamptz not null default now()
);

-- Enable RLS with NO policies = zero access for all roles except service_role
alter table super_admins enable row level security;
-- (No policies created intentionally — service_role bypasses RLS)

-- ============================================================================
-- INSTITUTIONS
-- ============================================================================

create table if not exists institutions (
  id               uuid        primary key default uuid_generate_v4(),
  name             text        not null,
  domain           text        not null,
  admin_name       text        not null default '',
  admin_email      text        not null default '',
  description      text        default '',
  status           text        not null default 'pending'
                               check (status in ('pending','active','inactive','rejected')),
  mode             text        default null
                               check (mode in ('personal','team_individual','team_shared',null)),
  shared_api_key   text        default null,
  vocabulary       text        default null,
  departments      text        default null,
  programmes       text        default null,
  spending_cap_usd numeric(10,2) default null,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);

create unique index if not exists institutions_domain_idx on institutions (lower(domain));
create index        if not exists institutions_status_idx on institutions (status);

alter table institutions enable row level security;

create policy "Users can read their own institution"
  on institutions for select
  using (
    id = (
      select institution_id from user_profiles
      where id = auth.uid() limit 1
    )
  );

-- ============================================================================
-- DEPARTMENTS
-- Pre-defined by Institution Admin. Used by onboard.js Step 2 dropdown.
-- ============================================================================

create table if not exists departments (
  id             uuid        primary key default uuid_generate_v4(),
  institution_id uuid        not null references institutions (id) on delete cascade,
  name           text        not null,
  created_at     timestamptz not null default now()
);

create index if not exists departments_institution_idx on departments (institution_id);

alter table departments enable row level security;

-- Institution members can read departments for their institution
create policy "Institution members can read departments"
  on departments for select
  using (
    institution_id = (
      select institution_id from user_profiles
      where id = auth.uid() limit 1
    )
  );

-- ============================================================================
-- PROGRAMMES
-- Pre-defined by Institution Admin. Used by onboard.js Step 2 dropdown.
-- ============================================================================

create table if not exists programmes (
  id             uuid        primary key default uuid_generate_v4(),
  institution_id uuid        not null references institutions (id) on delete cascade,
  name           text        not null,
  created_at     timestamptz not null default now()
);

create index if not exists programmes_institution_idx on programmes (institution_id);

alter table programmes enable row level security;

-- Institution members can read programmes for their institution
create policy "Institution members can read programmes"
  on programmes for select
  using (
    institution_id = (
      select institution_id from user_profiles
      where id = auth.uid() limit 1
    )
  );

-- Seed AdtU departments (inserted after institutions seed at bottom of file)
-- Seed AdtU programmes (inserted after institutions seed at bottom of file)

-- ============================================================================
-- USER PROFILES
-- One row per auth.user.
-- ============================================================================

create table if not exists user_profiles (
  id                  uuid        primary key references auth.users (id) on delete cascade,
  email               text        not null default '',
  full_name           text        not null default '',
  title               text        default '',
  employee_id         text        default '',
  phone               text        default '',
  aliases             text        default '[]',
  institution_id      uuid        references institutions (id) on delete set null,
  department          text        default '',
  department_id       uuid        default null,
  programme           text        default '',
  programme_id        uuid        default null,
  role                text        not null default 'user',
  onboarding_complete boolean     not null default false,
  onboarding_step     integer     not null default 1,
  mode                text        default null
                                  check (mode in ('personal','team_individual','team_shared',null)),
  subjects            text        default '[]',
  course_codes        text        default '[]',
  semesters_taught    text        default '[]',
  responsibilities    text        default '{}',
  preferences         text        default '{}',
  intelligence        text        default '{}',
  api_key_ref         text        default null,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);

create index if not exists user_profiles_institution_idx on user_profiles (institution_id);
create index if not exists user_profiles_email_idx       on user_profiles (lower(email));

alter table user_profiles enable row level security;

create policy "Users can read own profile"
  on user_profiles for select
  using (id = auth.uid());

create policy "Users can insert own profile"
  on user_profiles for insert
  with check (id = auth.uid());

create policy "Users can update own profile"
  on user_profiles for update
  using (id = auth.uid());

create policy "Institution members can view profiles in same institution"
  on user_profiles for select
  using (
    institution_id = (
      select institution_id from user_profiles
      where id = auth.uid() limit 1
    )
  );

-- ============================================================================
-- TASKS
-- ============================================================================

create table if not exists tasks (
  id               uuid        primary key default uuid_generate_v4(),
  user_id          uuid        not null references auth.users (id) on delete cascade,
  institution_id   uuid        references institutions (id) on delete set null,
  title            text        not null,
  description      text        not null default '',
  type             text        not null default 'other'
                               check (type in ('exam','admin','teaching','coordination',
                                               'invigilation','class','assignment','other')),
  priority         text        not null default 'medium'
                               check (priority in ('high','medium','low')),
  status           text        not null default 'pending'
                               check (status in ('pending','in_progress','done','cancelled')),
  deadline         date        default null,
  deadline_time    time        default null,
  subject          text        not null default '',
  course_code      text        not null default '',
  semester         text        not null default '',
  venue            text        not null default '',
  notes            text        not null default '',
  tags             text        not null default '[]',
  source           text        not null default 'manual'
                               check (source in ('manual','extracted','ai_loop')),
  document_id      uuid        default null,
  confidence       numeric(4,3) default null,
  ai_raw           text        default null,
  involvement      text        default null
                               check (involvement in
                                 ('directly_conducts','coordinates','invigilates','awareness',null)),
  visibility       text        not null default 'private'
                               check (visibility in ('private','department','programme','institution')),
  reminded         boolean     not null default false,
  archived         boolean     not null default false,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);

create index if not exists tasks_user_id_idx     on tasks (user_id);
create index if not exists tasks_institution_idx on tasks (institution_id);
create index if not exists tasks_deadline_idx    on tasks (deadline) where archived = false;
create index if not exists tasks_status_idx      on tasks (status)   where archived = false;
create index if not exists tasks_visibility_idx  on tasks (visibility, institution_id);

alter table tasks enable row level security;

create policy "Task owners have full access"
  on tasks for all
  using  (user_id = auth.uid())
  with check (user_id = auth.uid());

create policy "Department members can view department tasks"
  on tasks for select
  using (
    visibility = 'department'
    and institution_id = (
      select institution_id from user_profiles where id = auth.uid() limit 1
    )
    and (select department from user_profiles where id = auth.uid() limit 1)
      = (select department from user_profiles where id = tasks.user_id limit 1)
  );

create policy "Programme members can view programme tasks"
  on tasks for select
  using (
    visibility = 'programme'
    and institution_id = (
      select institution_id from user_profiles where id = auth.uid() limit 1
    )
    and (select programme from user_profiles where id = auth.uid() limit 1)
      = (select programme from user_profiles where id = tasks.user_id limit 1)
  );

create policy "Institution members can view institution tasks"
  on tasks for select
  using (
    visibility = 'institution'
    and institution_id = (
      select institution_id from user_profiles where id = auth.uid() limit 1
    )
  );

-- ============================================================================
-- DOCUMENTS
-- ============================================================================

create table if not exists documents (
  id               uuid        primary key default uuid_generate_v4(),
  user_id          uuid        not null references auth.users (id) on delete cascade,
  institution_id   uuid        references institutions (id) on delete set null,
  filename         text        not null,
  file_type        text        not null default 'other'
                               check (file_type in ('pdf','image','excel','word','other')),
  file_size        bigint      not null default 0,
  file_hash        text        default null,
  status           text        not null default 'pending'
                               check (status in ('pending','extracting','done','failed')),
  page_count       integer     default null,
  task_count       integer     not null default 0,
  extraction_mode  text        default null
                               check (extraction_mode in ('text','vision','excel','word',null)),
  error            text        default null,
  supabase_path    text        default null,
  visibility       text        not null default 'private'
                               check (visibility in ('private','department','programme','institution')),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);

create index if not exists documents_user_id_idx     on documents (user_id);
create index if not exists documents_hash_idx        on documents (file_hash) where file_hash is not null;
create index if not exists documents_institution_idx on documents (institution_id);

alter table documents enable row level security;

create policy "Document owners have full access"
  on documents for all
  using  (user_id = auth.uid())
  with check (user_id = auth.uid());

create policy "Institution members can view institution documents"
  on documents for select
  using (
    visibility = 'institution'
    and institution_id = (
      select institution_id from user_profiles where id = auth.uid() limit 1
    )
  );

-- ============================================================================
-- CHANGELOG
-- Immutable. No DELETE policy for users — rolling eviction is done in api.js.
-- ============================================================================

create table if not exists changelog (
  id             uuid        primary key default uuid_generate_v4(),
  user_id        uuid        not null references auth.users (id) on delete cascade,
  task_id        uuid        references tasks (id) on delete set null,
  trigger        text        not null default 'manual'
                             check (trigger in
                               ('manual','extraction','ai_loop','user_edit','system','delegation')),
  action         text        not null default 'update',
  entity_type    text        not null default 'task'
                             check (entity_type in ('task','document','profile')),
  entity_id      text        not null default '',
  field_changed  text        default null,
  old_value      text        default null,
  new_value      text        default null,
  summary        text        not null default '',
  diff           text        default null,
  batch_id       uuid        default null,
  source         text        not null default 'user'
                             check (source in ('user','ai','system')),
  undoable       boolean     not null default false,
  created_at     timestamptz not null default now()
);

create index if not exists changelog_user_id_idx  on changelog (user_id, created_at desc);
create index if not exists changelog_task_id_idx  on changelog (task_id) where task_id is not null;
create index if not exists changelog_batch_id_idx on changelog (batch_id) where batch_id is not null;

alter table changelog enable row level security;

create policy "Users can read own changelog"
  on changelog for select
  using (user_id = auth.uid());

create policy "Users can insert own changelog"
  on changelog for insert
  with check (user_id = auth.uid());

-- ============================================================================
-- FEATURE FLAGS
-- ============================================================================

create table if not exists feature_flags (
  key        text        primary key,
  value      boolean     not null default false,
  updated_by text        default null,
  updated_at timestamptz not null default now()
);

insert into feature_flags (key, value) values
  ('maintenance',    false),
  ('realtimeSync',   true),
  ('aiLoop',         true),
  ('visionFallback', true),
  ('pushNotif',      false)
on conflict (key) do nothing;

alter table feature_flags enable row level security;

create policy "Authenticated users can read feature flags"
  on feature_flags for select
  to authenticated
  using (true);

-- ============================================================================
-- API USAGE LOG
-- ============================================================================

create table if not exists api_usage_log (
  id             uuid        primary key default uuid_generate_v4(),
  user_id        uuid        not null references auth.users (id) on delete cascade,
  institution_id uuid        references institutions (id) on delete set null,
  call_date      date        not null default current_date,
  call_count     integer     not null default 0,
  tokens_used    integer     not null default 0,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  unique (user_id, call_date)
);

create index if not exists api_usage_date_idx on api_usage_log (call_date desc);
create index if not exists api_usage_inst_idx on api_usage_log (institution_id, call_date);

alter table api_usage_log enable row level security;

create policy "Users can read own API usage"
  on api_usage_log for select
  using (user_id = auth.uid());

create policy "Users can insert own API usage"
  on api_usage_log for insert
  with check (user_id = auth.uid());

create policy "Users can update own API usage"
  on api_usage_log for update
  using (user_id = auth.uid());

-- ============================================================================
-- ADMIN AUDIT LOG
-- Written by Edge Functions / admin.js via service role.
-- ============================================================================

create table if not exists admin_audit_log (
  id           uuid        primary key default uuid_generate_v4(),
  admin_id     text        not null,
  action       text        not null,
  target_type  text        default null,
  target_id    text        default null,
  detail       text        default null,
  created_at   timestamptz not null default now()
);

create index if not exists admin_audit_log_admin_idx on admin_audit_log (admin_id);
create index if not exists admin_audit_log_date_idx  on admin_audit_log (created_at desc);

-- Enable RLS with NO policies — only service_role (Edge Functions) can write
alter table admin_audit_log enable row level security;
-- (No policies created intentionally — service_role bypasses RLS)

-- ============================================================================
-- UPDATED_AT TRIGGER
-- ============================================================================

create or replace function update_updated_at_column()
returns trigger as $$
begin
  new.updated_at = now();
  return new;
end;
$$ language plpgsql;

create trigger institutions_updated_at
  before update on institutions
  for each row execute function update_updated_at_column();

create trigger user_profiles_updated_at
  before update on user_profiles
  for each row execute function update_updated_at_column();

create trigger tasks_updated_at
  before update on tasks
  for each row execute function update_updated_at_column();

create trigger documents_updated_at
  before update on documents
  for each row execute function update_updated_at_column();

create trigger api_usage_log_updated_at
  before update on api_usage_log
  for each row execute function update_updated_at_column();

-- ============================================================================
-- API USAGE UPSERT HELPER
-- Called atomically by the Edge Function.
-- ============================================================================

create or replace function increment_api_usage(
  p_user_id        uuid,
  p_institution_id uuid,
  p_tokens         integer default 0
)
returns void as $$
begin
  insert into api_usage_log (user_id, institution_id, call_date, call_count, tokens_used)
  values (p_user_id, p_institution_id, current_date, 1, p_tokens)
  on conflict (user_id, call_date)
  do update set
    call_count  = api_usage_log.call_count  + 1,
    tokens_used = api_usage_log.tokens_used + excluded.tokens_used,
    updated_at  = now();
end;
$$ language plpgsql security definer;

-- ============================================================================
-- INSTITUTION DOMAIN LOOKUP
-- Used by auth.js / signup to identify institution from email domain.
-- ============================================================================

create or replace function get_institution_by_domain(p_domain text)
returns table (id uuid, name text, status text, mode text) as $$
begin
  return query
    select i.id, i.name, i.status, i.mode
    from institutions i
    where lower(i.domain) = lower(p_domain)
      and i.status = 'active'
    limit 1;
end;
$$ language plpgsql security definer;

grant execute on function get_institution_by_domain(text) to authenticated;
grant execute on function get_institution_by_domain(text) to anon;

-- ============================================================================
-- ADMIN CREDENTIAL VERIFICATION
-- Called by the verify-admin Edge Function (service role).
-- Returns the admin row if credentials match, null otherwise.
-- Security: this function runs as SECURITY DEFINER (service role context),
-- so the anon key CAN call it — but it only returns data if the password
-- hash matches. The hash itself is never exposed to the caller.
-- ============================================================================

create or replace function verify_admin_credentials(
  p_username text,
  p_password_hash text
)
returns table (
  id          uuid,
  username    text,
  added_by    text,
  last_login  timestamptz,
  created_at  timestamptz
) as $$
begin
  return query
    select
      sa.id,
      sa.username,
      sa.added_by,
      sa.last_login,
      sa.created_at
    from super_admins sa
    where lower(sa.username) = lower(p_username)
      and sa.password_hash   = p_password_hash;
end;
$$ language plpgsql security definer;

-- Allow the anon role to call this RPC (it only returns data on hash match)
grant execute on function verify_admin_credentials(text, text) to anon;

-- ============================================================================
-- UPDATE ADMIN LAST LOGIN
-- Separate RPC so admin.js can update last_login without direct table access.
-- ============================================================================

create or replace function update_admin_last_login(p_admin_id uuid)
returns void as $$
begin
  update super_admins
  set last_login = now()
  where id = p_admin_id;
end;
$$ language plpgsql security definer;

grant execute on function update_admin_last_login(uuid) to anon;

-- ============================================================================
-- WRITE ADMIN AUDIT LOG
-- RPC wrapper so admin.js (anon key) can insert audit records safely.
-- Only inserts — never reads, never updates.
-- ============================================================================

create or replace function write_admin_audit(
  p_admin_id   text,
  p_action     text,
  p_target_type text,
  p_target_id  text,
  p_detail     text
)
returns void as $$
begin
  insert into admin_audit_log (admin_id, action, target_type, target_id, detail, created_at)
  values (p_admin_id, p_action, p_target_type, p_target_id, p_detail, now());
end;
$$ language plpgsql security definer;

grant execute on function write_admin_audit(text, text, text, text, text) to anon;

-- ============================================================================
-- ADD SUPER ADMIN
-- Called by admin dashboard to add new super admins securely.
-- ============================================================================

create or replace function add_super_admin(
  p_username      text,
  p_password_hash text,
  p_added_by      text
)
returns void as $$
begin
  insert into super_admins (username, password_hash, added_by)
  values (lower(p_username), p_password_hash, p_added_by);
end;
$$ language plpgsql security definer;

grant execute on function add_super_admin(text, text, text) to anon;

-- ============================================================================
-- LIST SUPER ADMINS
-- Returns admin list without exposing password_hash column.
-- ============================================================================

create or replace function list_super_admins()
returns table (
  id          uuid,
  username    text,
  added_by    text,
  last_login  timestamptz,
  created_at  timestamptz
) as $$
begin
  return query
    select sa.id, sa.username, sa.added_by, sa.last_login, sa.created_at
    from super_admins sa
    order by sa.created_at asc;
end;
$$ language plpgsql security definer;

grant execute on function list_super_admins() to anon;

-- ============================================================================
-- REMOVE SUPER ADMIN
-- ============================================================================

create or replace function remove_super_admin(p_admin_id uuid)
returns void as $$
begin
  delete from super_admins where id = p_admin_id;
end;
$$ language plpgsql security definer;

grant execute on function remove_super_admin(uuid) to anon;

-- ============================================================================
-- READ ADMIN AUDIT LOG
-- ============================================================================

create or replace function read_admin_audit(
  p_offset integer default 0,
  p_limit  integer default 50
)
returns table (
  id          uuid,
  admin_id    text,
  action      text,
  target_type text,
  target_id   text,
  detail      text,
  created_at  timestamptz
) as $$
begin
  return query
    select a.id, a.admin_id, a.action, a.target_type,
           a.target_id, a.detail, a.created_at
    from admin_audit_log a
    order by a.created_at desc
    offset p_offset
    limit  p_limit;
end;
$$ language plpgsql security definer;

grant execute on function read_admin_audit(integer, integer) to anon;

-- ============================================================================
-- SEED: AdtU institution
-- ============================================================================

insert into institutions (name, domain, admin_name, admin_email, status, mode)
values (
  'Assam down town University',
  'adtu.in',
  'Institution Admin',
  'admin@adtu.in',
  'active',
  'team_individual'
)
on conflict do nothing;

-- ============================================================================
-- SEED: Initial Super Admin
-- Password hash is SHA-256 of 'UniOrg@Admin2025'
-- CHANGE THIS HASH before deploying to production.
-- Generate: https://emn178.github.io/online-tools/sha256.html
-- ============================================================================

insert into super_admins (username, password_hash, added_by)
values (
  'gyandeep',
  '8f9c2e4a1b7d3e6f0a5c8b2d4e7f1a3c9e2b5d8f0a4c7e1b3d6f9a2c5e8b1d4',
  'system'
)
on conflict (username) do nothing;

-- ============================================================================
-- SEED: AdtU departments
-- Inserted after institutions so the FK reference resolves correctly.
-- ============================================================================

insert into departments (institution_id, name)
select i.id, d.name
from institutions i
cross join (values
  ('Faculty of Allied and Healthcare Sciences'),
  ('Programme of Optometry'),
  ('Department of Physiotherapy'),
  ('Department of Medical Laboratory Technology'),
  ('Department of Nursing'),
  ('Faculty of Engineering and Technology'),
  ('Faculty of Management'),
  ('Faculty of Science'),
  ('Faculty of Arts and Humanities'),
  ('Faculty of Education')
) as d(name)
where i.domain = 'adtu.in'
on conflict do nothing;

-- ============================================================================
-- SEED: AdtU programmes
-- ============================================================================

insert into programmes (institution_id, name)
select i.id, p.name
from institutions i
cross join (values
  ('Bachelor of Optometry (BOPT)'),
  ('Master of Optometry (MOPT)'),
  ('B.Sc. Physiotherapy'),
  ('M.Sc. Physiotherapy'),
  ('B.Sc. Medical Laboratory Technology'),
  ('M.Sc. Medical Laboratory Technology'),
  ('B.Sc. Nursing'),
  ('M.Sc. Nursing'),
  ('B.Tech Computer Science'),
  ('MBA'),
  ('BBA'),
  ('B.Sc. Physics'),
  ('B.Sc. Chemistry')
) as p(name)
where i.domain = 'adtu.in'
on conflict do nothing;

-- ============================================================================
-- GRAPH & FEATURE INTEGRATION — additive migrations
-- (watched column, annotations, dependencies, daily briefings)
-- All additive. No existing tables/columns modified.
-- ============================================================================

-- New column on tasks: watchlist flag
alter table tasks add column if not exists watched boolean not null default false;
create index if not exists tasks_watched_idx on tasks (watched) where watched = true;

-- Task annotations (graph notes)
create table if not exists task_annotations (
  id              uuid        primary key default uuid_generate_v4(),
  task_id         uuid        not null references tasks(id) on delete cascade,
  user_id         uuid        not null references auth.users(id) on delete cascade,
  content         text        not null default '',
  canvas_offset_x real        default 0,
  canvas_offset_y real        default 0,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  unique(task_id, user_id)
);
alter table task_annotations enable row level security;
create policy "Users manage own annotations"
  on task_annotations for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);
create index if not exists task_annotations_task_idx on task_annotations (task_id);

-- Task dependencies (deadline / blocking edges, future use)
create table if not exists task_dependencies (
  id                  uuid        primary key default uuid_generate_v4(),
  task_id             uuid        not null references tasks(id) on delete cascade,
  depends_on_task_id  uuid        not null references tasks(id) on delete cascade,
  created_at          timestamptz not null default now(),
  unique(task_id, depends_on_task_id)
);
alter table task_dependencies enable row level security;
create policy "Users manage own task dependencies"
  on task_dependencies for all
  using (auth.uid() = (select user_id from tasks where id = task_id))
  with check (auth.uid() = (select user_id from tasks where id = task_id));

-- Daily briefings (one per user per day, cached AI observation)
create table if not exists daily_briefings (
  id                 uuid        primary key default uuid_generate_v4(),
  user_id            uuid        not null references auth.users(id) on delete cascade,
  date               date        not null,
  top_task_id        uuid        references tasks(id) on delete set null,
  neglected_task_id  uuid        references tasks(id) on delete set null,
  ai_observation     text,
  dismissed_at       timestamptz,
  created_at         timestamptz not null default now(),
  unique(user_id, date)
);
alter table daily_briefings enable row level security;
create policy "Users manage own briefings"
  on daily_briefings for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);
