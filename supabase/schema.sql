-- ============================================================================
-- UniOrg — supabase/schema.sql
-- ============================================================================
-- v9: safe to run on a fresh project AND to run again on an existing one.
-- It never deletes your data. Re-running it adds anything missing and
-- replaces the sharing rules and admin functions with the fixed versions.
-- Run the whole file in Supabase → SQL Editor.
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

drop policy if exists "Users can read own profile" on user_profiles;
create policy "Users can read own profile"
  on user_profiles for select
  using (id = auth.uid());

drop policy if exists "Users can insert own profile" on user_profiles;
create policy "Users can insert own profile"
  on user_profiles for insert
  with check (id = auth.uid());

drop policy if exists "Users can update own profile" on user_profiles;
create policy "Users can update own profile"
  on user_profiles for update
  using (id = auth.uid());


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

drop policy if exists "Task owners have full access" on tasks;
create policy "Task owners have full access"
  on tasks for all
  using  (user_id = auth.uid())
  with check (user_id = auth.uid());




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

drop policy if exists "Document owners have full access" on documents;
create policy "Document owners have full access"
  on documents for all
  using  (user_id = auth.uid())
  with check (user_id = auth.uid());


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

drop policy if exists "Users can read own changelog" on changelog;
create policy "Users can read own changelog"
  on changelog for select
  using (user_id = auth.uid());

drop policy if exists "Users can insert own changelog" on changelog;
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

drop policy if exists "Authenticated users can read feature flags" on feature_flags;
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

drop policy if exists "Users can read own API usage" on api_usage_log;
create policy "Users can read own API usage"
  on api_usage_log for select
  using (user_id = auth.uid());

drop policy if exists "Users can insert own API usage" on api_usage_log;
create policy "Users can insert own API usage"
  on api_usage_log for insert
  with check (user_id = auth.uid());

drop policy if exists "Users can update own API usage" on api_usage_log;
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

drop trigger if exists institutions_updated_at on institutions;
create trigger institutions_updated_at
  before update on institutions
  for each row execute function update_updated_at_column();

drop trigger if exists user_profiles_updated_at on user_profiles;
create trigger user_profiles_updated_at
  before update on user_profiles
  for each row execute function update_updated_at_column();

drop trigger if exists tasks_updated_at on tasks;
create trigger tasks_updated_at
  before update on tasks
  for each row execute function update_updated_at_column();

drop trigger if exists documents_updated_at on documents;
create trigger documents_updated_at
  before update on documents
  for each row execute function update_updated_at_column();

drop trigger if exists api_usage_log_updated_at on api_usage_log;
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
  and not exists (select 1 from departments x
                   where x.institution_id = i.id and lower(x.name) = lower(d.name));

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
  and not exists (select 1 from programmes x
                   where x.institution_id = i.id and lower(x.name) = lower(p.name));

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
drop policy if exists "Users manage own annotations" on task_annotations;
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
drop policy if exists "Users manage own task dependencies" on task_dependencies;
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
drop policy if exists "Users manage own briefings" on daily_briefings;
create policy "Users manage own briefings"
  on daily_briefings for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

-- ============================================================================
-- BRING OLDER TABLES UP TO DATE (adds missing columns, keeps all data)
-- ============================================================================

alter table super_admins add column if not exists username    text     unique;
alter table super_admins add column if not exists password_hash text    ;
alter table super_admins add column if not exists added_by       text        default null;
alter table super_admins add column if not exists last_login     timestamptz default null;
alter table super_admins add column if not exists created_at     timestamptz not null default now();
alter table institutions add column if not exists name       text    ;
alter table institutions add column if not exists domain      text    ;
alter table institutions add column if not exists admin_name       text        not null default '';
alter table institutions add column if not exists admin_email      text        not null default '';
alter table institutions add column if not exists description      text        default '';
alter table institutions add column if not exists status           text        not null default 'pending' check (status in ('pending','active','inactive','rejected'));
alter table institutions add column if not exists mode             text        default null check (mode in ('personal','team_individual','team_shared',null));
alter table institutions add column if not exists shared_api_key   text        default null;
alter table institutions add column if not exists vocabulary       text        default null;
alter table institutions add column if not exists departments      text        default null;
alter table institutions add column if not exists programmes       text        default null;
alter table institutions add column if not exists spending_cap_usd numeric(10,2) default null;
alter table institutions add column if not exists created_at       timestamptz not null default now();
alter table institutions add column if not exists updated_at       timestamptz not null default now();
alter table departments add column if not exists institution_id uuid     references institutions (id) on delete cascade;
alter table departments add column if not exists name      text    ;
alter table departments add column if not exists created_at     timestamptz not null default now();
alter table programmes add column if not exists institution_id uuid     references institutions (id) on delete cascade;
alter table programmes add column if not exists name      text    ;
alter table programmes add column if not exists created_at     timestamptz not null default now();
alter table user_profiles add column if not exists email               text        not null default '';
alter table user_profiles add column if not exists full_name           text        not null default '';
alter table user_profiles add column if not exists title               text        default '';
alter table user_profiles add column if not exists employee_id         text        default '';
alter table user_profiles add column if not exists phone               text        default '';
alter table user_profiles add column if not exists aliases             text        default '[]';
alter table user_profiles add column if not exists institution_id      uuid        references institutions (id) on delete set null;
alter table user_profiles add column if not exists department          text        default '';
alter table user_profiles add column if not exists department_id       uuid        default null;
alter table user_profiles add column if not exists programme           text        default '';
alter table user_profiles add column if not exists programme_id        uuid        default null;
alter table user_profiles add column if not exists role                text        not null default 'user';
alter table user_profiles add column if not exists onboarding_complete boolean     not null default false;
alter table user_profiles add column if not exists onboarding_step     integer     not null default 1;
alter table user_profiles add column if not exists mode                text        default null check (mode in ('personal','team_individual','team_shared',null));
alter table user_profiles add column if not exists subjects            text        default '[]';
alter table user_profiles add column if not exists course_codes        text        default '[]';
alter table user_profiles add column if not exists semesters_taught    text        default '[]';
alter table user_profiles add column if not exists responsibilities    text        default '{}';
alter table user_profiles add column if not exists preferences         text        default '{}';
alter table user_profiles add column if not exists intelligence        text        default '{}';
alter table user_profiles add column if not exists api_key_ref         text        default null;
alter table user_profiles add column if not exists created_at          timestamptz not null default now();
alter table user_profiles add column if not exists updated_at          timestamptz not null default now();
alter table tasks add column if not exists user_id     uuid     references auth.users (id) on delete cascade;
alter table tasks add column if not exists institution_id   uuid        references institutions (id) on delete set null;
alter table tasks add column if not exists title      text    ;
alter table tasks add column if not exists description      text        not null default '';
alter table tasks add column if not exists type             text        not null default 'other' check (type in ('exam','admin','teaching','coordination', 'invigilation','class','assignment','other'));
alter table tasks add column if not exists priority         text        not null default 'medium' check (priority in ('high','medium','low'));
alter table tasks add column if not exists status           text        not null default 'pending' check (status in ('pending','in_progress','done','cancelled'));
alter table tasks add column if not exists deadline         date        default null;
alter table tasks add column if not exists deadline_time    time        default null;
alter table tasks add column if not exists subject          text        not null default '';
alter table tasks add column if not exists course_code      text        not null default '';
alter table tasks add column if not exists semester         text        not null default '';
alter table tasks add column if not exists venue            text        not null default '';
alter table tasks add column if not exists notes            text        not null default '';
alter table tasks add column if not exists tags             text        not null default '[]';
alter table tasks add column if not exists source           text        not null default 'manual' check (source in ('manual','extracted','ai_loop'));
alter table tasks add column if not exists document_id      uuid        default null;
alter table tasks add column if not exists confidence       numeric(4,3) default null;
alter table tasks add column if not exists ai_raw           text        default null;
alter table tasks add column if not exists involvement      text        default null check (involvement in ('directly_conducts','coordinates','invigilates','awareness',null));
alter table tasks add column if not exists visibility       text        not null default 'private' check (visibility in ('private','department','programme','institution'));
alter table tasks add column if not exists reminded         boolean     not null default false;
alter table tasks add column if not exists archived         boolean     not null default false;
alter table tasks add column if not exists created_at       timestamptz not null default now();
alter table tasks add column if not exists updated_at       timestamptz not null default now();
alter table documents add column if not exists user_id     uuid     references auth.users (id) on delete cascade;
alter table documents add column if not exists institution_id   uuid        references institutions (id) on delete set null;
alter table documents add column if not exists filename     text    ;
alter table documents add column if not exists file_type        text        not null default 'other' check (file_type in ('pdf','image','excel','word','other'));
alter table documents add column if not exists file_size        bigint      not null default 0;
alter table documents add column if not exists file_hash        text        default null;
alter table documents add column if not exists status           text        not null default 'pending' check (status in ('pending','extracting','done','failed'));
alter table documents add column if not exists page_count       integer     default null;
alter table documents add column if not exists task_count       integer     not null default 0;
alter table documents add column if not exists extraction_mode  text        default null check (extraction_mode in ('text','vision','excel','word',null));
alter table documents add column if not exists error            text        default null;
alter table documents add column if not exists supabase_path    text        default null;
alter table documents add column if not exists visibility       text        not null default 'private' check (visibility in ('private','department','programme','institution'));
alter table documents add column if not exists created_at       timestamptz not null default now();
alter table documents add column if not exists updated_at       timestamptz not null default now();
alter table changelog add column if not exists user_id    uuid     references auth.users (id) on delete cascade;
alter table changelog add column if not exists task_id        uuid        references tasks (id) on delete set null;
alter table changelog add column if not exists trigger        text        not null default 'manual' check (trigger in ('manual','extraction','ai_loop','user_edit','system','delegation'));
alter table changelog add column if not exists action         text        not null default 'update';
alter table changelog add column if not exists entity_type    text        not null default 'task' check (entity_type in ('task','document','profile'));
alter table changelog add column if not exists entity_id      text        not null default '';
alter table changelog add column if not exists field_changed  text        default null;
alter table changelog add column if not exists old_value      text        default null;
alter table changelog add column if not exists new_value      text        default null;
alter table changelog add column if not exists summary        text        not null default '';
alter table changelog add column if not exists diff           text        default null;
alter table changelog add column if not exists batch_id       uuid        default null;
alter table changelog add column if not exists source         text        not null default 'user' check (source in ('user','ai','system'));
alter table changelog add column if not exists undoable       boolean     not null default false;
alter table changelog add column if not exists created_at     timestamptz not null default now();
alter table feature_flags add column if not exists value      boolean     not null default false;
alter table feature_flags add column if not exists updated_by text        default null;
alter table feature_flags add column if not exists updated_at timestamptz not null default now();
alter table api_usage_log add column if not exists user_id    uuid     references auth.users (id) on delete cascade;
alter table api_usage_log add column if not exists institution_id uuid        references institutions (id) on delete set null;
alter table api_usage_log add column if not exists call_date      date        not null default current_date;
alter table api_usage_log add column if not exists call_count     integer     not null default 0;
alter table api_usage_log add column if not exists tokens_used    integer     not null default 0;
alter table api_usage_log add column if not exists created_at     timestamptz not null default now();
alter table api_usage_log add column if not exists updated_at     timestamptz not null default now();
alter table admin_audit_log add column if not exists admin_id   text    ;
alter table admin_audit_log add column if not exists action    text    ;
alter table admin_audit_log add column if not exists target_type  text        default null;
alter table admin_audit_log add column if not exists target_id    text        default null;
alter table admin_audit_log add column if not exists detail       text        default null;
alter table admin_audit_log add column if not exists created_at   timestamptz not null default now();
alter table task_annotations add column if not exists task_id     uuid     references tasks(id) on delete cascade;
alter table task_annotations add column if not exists user_id     uuid     references auth.users(id) on delete cascade;
alter table task_annotations add column if not exists content         text        not null default '';
alter table task_annotations add column if not exists canvas_offset_x real        default 0;
alter table task_annotations add column if not exists canvas_offset_y real        default 0;
alter table task_annotations add column if not exists created_at      timestamptz not null default now();
alter table task_annotations add column if not exists updated_at      timestamptz not null default now();
alter table task_dependencies add column if not exists task_id       uuid     references tasks(id) on delete cascade;
alter table task_dependencies add column if not exists depends_on_task_id uuid     references tasks(id) on delete cascade;
alter table task_dependencies add column if not exists created_at          timestamptz not null default now();
alter table daily_briefings add column if not exists user_id      uuid     references auth.users(id) on delete cascade;
alter table daily_briefings add column if not exists date        date    ;
alter table daily_briefings add column if not exists top_task_id        uuid        references tasks(id) on delete set null;
alter table daily_briefings add column if not exists neglected_task_id  uuid        references tasks(id) on delete set null;
alter table daily_briefings add column if not exists ai_observation     text;
alter table daily_briefings add column if not exists dismissed_at       timestamptz;
alter table daily_briefings add column if not exists created_at         timestamptz not null default now();


-- ============================================================================
-- v9 FIXES
-- What it fixes
--   1. Sharing rules that loop on themselves.
--      The "same institution" rule on user_profiles looked up user_profiles
--      inside its own check. Postgres stops that with error 42P17 ("infinite
--      recursion"), and because every select on user_profiles runs all of its
--      rules, even reading your OWN profile failed. The department,
--      programme and institution rules on tasks, documents, institutions,
--      departments and programmes went through the same lookup.
--      They now use small helper functions that read the profile directly.
--      Colleagues also stop seeing each other's full profile, which held
--      each person's own API key (see section 2).
--   2. Shared tasks never reached colleagues.
--      The app never filled tasks.institution_id, and an empty department
--      matched every other empty department. A trigger now fills the
--      institution from the owner's profile, and empty departments or
--      programmes no longer match anyone.
--   3. The admin panel was open to anyone, and also did not work.
--      add_super_admin, remove_super_admin, list_super_admins,
--      read_admin_audit, write_admin_audit and update_admin_last_login could be
--      called by anyone holding the public key in the app, with no password.
--      Anyone could make themselves a super admin. At the same time the
--      panel's own reads and writes on institutions, users, usage and flags
--      were silently blocked by row security, so it showed nothing.
--      Admin sign-in now returns a session token that expires after 12 hours,
--      every admin function checks it, passwords are stored with bcrypt, and
--      10 wrong passwords in 15 minutes lock that username for 15 minutes.
--   4. increment_api_usage could be called by anyone to inflate any user's
--      usage. Only the edge function (service role) can call it now.
--   5. Explicit table grants. Newer Supabase projects no longer grant tables
--      to the app automatically, which shows up as error 42501.
--
-- After running this file
--   Set your super admin password (the seeded one was a placeholder that no
--   password matches). In the SQL Editor, run, with your own password:
--
--     select uniorg_set_admin_password('gyandeep', 'your-new-password');
--
--   Then sign in at /admin/ with that username and password.
--   Only the SQL Editor can run that function. The app cannot.
-- ============================================================================

create extension if not exists pgcrypto with schema extensions;

-- ============================================================================
-- 1. HELPERS FOR SHARING RULES
-- security definer: they read user_profiles without running its rules,
-- which is what breaks the loop. Each returns only one value.
-- ============================================================================

create or replace function public.uniorg_my_institution()
returns uuid
language sql stable security definer set search_path = public
as $$
  select institution_id from user_profiles where id = auth.uid()
$$;

create or replace function public.uniorg_profile_institution(p_user uuid)
returns uuid
language sql stable security definer set search_path = public
as $$
  select institution_id from user_profiles where id = p_user
$$;

-- Lower-cased, trimmed; NULL when empty, so an empty department matches nobody.
create or replace function public.uniorg_profile_department(p_user uuid)
returns text
language sql stable security definer set search_path = public
as $$
  select nullif(lower(trim(department)), '') from user_profiles where id = p_user
$$;

create or replace function public.uniorg_profile_programme(p_user uuid)
returns text
language sql stable security definer set search_path = public
as $$
  select nullif(lower(trim(programme)), '') from user_profiles where id = p_user
$$;

revoke all on function public.uniorg_my_institution()               from public, anon;
revoke all on function public.uniorg_profile_institution(uuid)       from public, anon;
revoke all on function public.uniorg_profile_department(uuid)        from public, anon;
revoke all on function public.uniorg_profile_programme(uuid)         from public, anon;
grant execute on function public.uniorg_my_institution()             to authenticated;
grant execute on function public.uniorg_profile_institution(uuid)    to authenticated;
grant execute on function public.uniorg_profile_department(uuid)     to authenticated;
grant execute on function public.uniorg_profile_programme(uuid)      to authenticated;

-- ============================================================================
-- 2. REPLACE THE LOOPING RULES
-- ============================================================================

-- institutions
drop policy if exists "Users can read their own institution" on institutions;
create policy "Users can read their own institution"
  on institutions for select to authenticated
  using (id = public.uniorg_my_institution());

-- departments
drop policy if exists "Institution members can read departments" on departments;
create policy "Institution members can read departments"
  on departments for select to authenticated
  using (institution_id = public.uniorg_my_institution());

-- programmes
drop policy if exists "Institution members can read programmes" on programmes;
create policy "Institution members can read programmes"
  on programmes for select to authenticated
  using (institution_id = public.uniorg_my_institution());

-- user_profiles: colleagues no longer read each other's whole profile row.
-- That row holds api_key_ref, which is the person's own Anthropic API key in
-- "team individual" mode, plus phone and other private fields. Nothing in
-- the app reads a colleague's profile; uniorg_colleagues() below returns only
-- names and departments for when it does.
drop policy if exists "Institution members can view profiles in same institution" on user_profiles;

create or replace function public.uniorg_colleagues()
returns table (id uuid, full_name text, title text, department text, programme text)
language sql stable security definer set search_path = public
as $$
  select p.id, p.full_name, p.title, p.department, p.programme
    from user_profiles p
   where p.institution_id is not null
     and p.institution_id = public.uniorg_my_institution()
$$;
revoke all on function public.uniorg_colleagues() from public, anon;
grant execute on function public.uniorg_colleagues() to authenticated;

-- tasks
drop policy if exists "Department members can view department tasks" on tasks;
create policy "Department members can view department tasks"
  on tasks for select to authenticated
  using (
    visibility = 'department'
    and public.uniorg_profile_institution(user_id) = public.uniorg_my_institution()
    and public.uniorg_profile_department(user_id)  = public.uniorg_profile_department(auth.uid())
  );

drop policy if exists "Programme members can view programme tasks" on tasks;
create policy "Programme members can view programme tasks"
  on tasks for select to authenticated
  using (
    visibility = 'programme'
    and public.uniorg_profile_institution(user_id) = public.uniorg_my_institution()
    and public.uniorg_profile_programme(user_id)   = public.uniorg_profile_programme(auth.uid())
  );

drop policy if exists "Institution members can view institution tasks" on tasks;
create policy "Institution members can view institution tasks"
  on tasks for select to authenticated
  using (
    visibility = 'institution'
    and public.uniorg_profile_institution(user_id) = public.uniorg_my_institution()
  );

-- documents
drop policy if exists "Institution members can view institution documents" on documents;
create policy "Institution members can view institution documents"
  on documents for select to authenticated
  using (
    visibility = 'institution'
    and public.uniorg_profile_institution(user_id) = public.uniorg_my_institution()
  );

-- ============================================================================
-- 3. FILL institution_id ON TASKS AND DOCUMENTS FROM THE OWNER'S PROFILE
-- (live updates in the app filter on this column)
-- ============================================================================

create or replace function public.uniorg_fill_institution()
returns trigger
language plpgsql security definer set search_path = public
as $$
begin
  if new.institution_id is null then
    new.institution_id := public.uniorg_profile_institution(new.user_id);
  end if;
  return new;
end;
$$;

revoke all on function public.uniorg_fill_institution() from public, anon, authenticated;

drop trigger if exists tasks_fill_institution on tasks;
create trigger tasks_fill_institution
  before insert or update on tasks
  for each row execute function public.uniorg_fill_institution();

drop trigger if exists documents_fill_institution on documents;
create trigger documents_fill_institution
  before insert or update on documents
  for each row execute function public.uniorg_fill_institution();

-- Backfill rows saved before this fix.
update tasks t set institution_id = p.institution_id
  from user_profiles p
 where t.user_id = p.id and t.institution_id is null and p.institution_id is not null;
update documents d set institution_id = p.institution_id
  from user_profiles p
 where d.user_id = p.id and d.institution_id is null and p.institution_id is not null;

-- ============================================================================
-- 4. TABLE GRANTS (row rules above still decide which rows)
-- ============================================================================

grant usage on schema public to anon, authenticated;

grant select, insert, update, delete on
  public.user_profiles, public.tasks, public.documents, public.changelog,
  public.api_usage_log, public.task_annotations, public.task_dependencies,
  public.daily_briefings
to authenticated;

grant select on public.departments, public.programmes, public.feature_flags
to authenticated;

-- institutions: the app reads only these columns. shared_api_key (the
-- institution's Anthropic key), admin contact and spending cap stay hidden;
-- the edge function and the admin functions read them server-side.
revoke select on public.institutions from anon, authenticated;
grant select (id, name, domain, description, status, mode, vocabulary,
              departments, programmes, created_at, updated_at)
  on public.institutions to anon, authenticated;

-- The admin tables are reached only through the admin functions below.
revoke all on public.super_admins, public.admin_audit_log from anon, authenticated;

-- ============================================================================
-- 5. USAGE COUNTER: edge function only
-- ============================================================================

revoke all on function public.increment_api_usage(uuid, uuid, integer) from public, anon, authenticated;
grant execute on function public.increment_api_usage(uuid, uuid, integer) to service_role;

-- get_institution_by_domain stays public (it returns name, status and mode only).
alter function public.get_institution_by_domain(text) set search_path = public;

-- ============================================================================
-- 6. ADMIN SESSIONS
-- ============================================================================

create table if not exists public.admin_sessions (
  token_hash  text        primary key,
  admin_id    uuid        not null references public.super_admins (id) on delete cascade,
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null
);
create index if not exists admin_sessions_admin_idx on public.admin_sessions (admin_id);
alter table public.admin_sessions enable row level security;   -- no rules: functions only

create table if not exists public.admin_login_failures (
  id         bigserial   primary key,
  username   text        not null,
  failed_at  timestamptz not null default now()
);
create index if not exists admin_login_failures_idx on public.admin_login_failures (lower(username), failed_at desc);
alter table public.admin_login_failures enable row level security;

revoke all on public.admin_sessions, public.admin_login_failures from anon, authenticated;

-- Old admin functions: removed (they had no password check).
drop function if exists public.verify_admin_credentials(text, text);
drop function if exists public.update_admin_last_login(uuid);
drop function if exists public.write_admin_audit(text, text, text, text, text);
drop function if exists public.add_super_admin(text, text, text);
drop function if exists public.list_super_admins();
drop function if exists public.remove_super_admin(uuid);
drop function if exists public.read_admin_audit(integer, integer);

-- Internal: token → admin id, or an error. Not callable from the app.
create or replace function public.uniorg_admin_from_token(p_token text)
returns uuid
language plpgsql stable security definer set search_path = public, extensions
as $$
declare
  v_id uuid;
begin
  if p_token is null or length(p_token) < 32 then
    raise exception 'Admin session expired. Please sign in again.' using errcode = '28000';
  end if;
  select s.admin_id into v_id
    from admin_sessions s
   where s.token_hash = encode(digest(p_token, 'sha256'), 'hex')
     and s.expires_at > now();
  if v_id is null then
    raise exception 'Admin session expired. Please sign in again.' using errcode = '28000';
  end if;
  return v_id;
end;
$$;

create or replace function public.uniorg_admin_log(
  p_admin uuid, p_action text, p_target_type text, p_target_id text, p_detail text)
returns void
language sql security definer set search_path = public
as $$
  insert into admin_audit_log (admin_id, action, target_type, target_id, detail)
  values (p_admin::text, p_action, p_target_type, p_target_id, p_detail)
$$;

-- Sign in. Takes the plain password over HTTPS and checks it here.
-- Accepts a bcrypt hash, or an old SHA-256 hex hash (upgraded to bcrypt on
-- the first good sign-in).
create or replace function public.admin_login(p_username text, p_password text)
returns jsonb
language plpgsql volatile security definer set search_path = public, extensions
as $$
declare
  v_user  text := lower(trim(coalesce(p_username, '')));
  v_admin super_admins%rowtype;
  v_ok    boolean := false;
  v_token text;
begin
  if v_user = '' or coalesce(p_password, '') = '' then
    return null;
  end if;

  if (select count(*) from admin_login_failures
       where lower(username) = v_user and failed_at > now() - interval '15 minutes') >= 10 then
    raise exception 'Too many attempts. Try again in 15 minutes.' using errcode = '28000';
  end if;

  select * into v_admin from super_admins where lower(username) = v_user;

  if found then
    if v_admin.password_hash like '$2%' then
      v_ok := v_admin.password_hash = crypt(p_password, v_admin.password_hash);
    else
      v_ok := lower(v_admin.password_hash) = encode(digest(p_password, 'sha256'), 'hex');
      if v_ok then
        update super_admins set password_hash = crypt(p_password, gen_salt('bf', 10))
         where id = v_admin.id;
      end if;
    end if;
  end if;

  if not v_ok then
    insert into admin_login_failures (username) values (v_user);
    return null;
  end if;

  delete from admin_login_failures where lower(username) = v_user;
  delete from admin_sessions where expires_at < now();

  v_token := encode(gen_random_bytes(32), 'hex');
  insert into admin_sessions (token_hash, admin_id, expires_at)
  values (encode(digest(v_token, 'sha256'), 'hex'), v_admin.id, now() + interval '12 hours');

  update super_admins set last_login = now() where id = v_admin.id;
  perform public.uniorg_admin_log(v_admin.id, 'login', 'session', v_admin.id::text, null);

  return jsonb_build_object(
    'token',    v_token,
    'id',       v_admin.id,
    'username', v_admin.username,
    'added_by', v_admin.added_by
  );
end;
$$;

create or replace function public.admin_logout(p_token text)
returns void
language plpgsql security definer set search_path = public, extensions
as $$
declare
  v_admin uuid;
begin
  begin
    v_admin := public.uniorg_admin_from_token(p_token);
  exception when others then
    return;
  end;
  perform public.uniorg_admin_log(v_admin, 'logout', 'session', v_admin::text, null);
  delete from admin_sessions where token_hash = encode(digest(p_token, 'sha256'), 'hex');
end;
$$;

create or replace function public.admin_overview(p_token text)
returns jsonb
language plpgsql stable security definer set search_path = public, extensions
as $$
begin
  perform public.uniorg_admin_from_token(p_token);
  return jsonb_build_object(
    'active_institutions', (select count(*) from institutions where status = 'active'),
    'users',               (select count(*) from user_profiles),
    'pending_count',       (select count(*) from institutions where status = 'pending'),
    'pending', coalesce((
      select jsonb_agg(x order by x.created_at desc) from (
        select id, name, admin_name, admin_email, domain, created_at
          from institutions where status = 'pending'
         order by created_at desc limit 10) x), '[]'::jsonb),
    'api_today', (select coalesce(sum(call_count), 0) from api_usage_log
                   where call_date = (now() at time zone 'utc')::date)
  );
end;
$$;

-- Everything except the shared API key.
create or replace function public.admin_institutions(p_token text)
returns jsonb
language plpgsql stable security definer set search_path = public, extensions
as $$
begin
  perform public.uniorg_admin_from_token(p_token);
  return coalesce((
    select jsonb_agg(x order by x.created_at desc) from (
      select id, name, domain, status, mode, admin_name, admin_email, description,
             spending_cap_usd, (shared_api_key is not null) as has_shared_key,
             created_at, updated_at
        from institutions) x), '[]'::jsonb);
end;
$$;

create or replace function public.admin_users(p_token text, p_limit integer default 500)
returns jsonb
language plpgsql stable security definer set search_path = public, extensions
as $$
begin
  perform public.uniorg_admin_from_token(p_token);
  return coalesce((
    select jsonb_agg(x order by x.created_at desc) from (
      select id, full_name, email, institution_id, department, programme, mode,
             onboarding_complete, created_at
        from user_profiles
       order by created_at desc
       limit greatest(1, least(coalesce(p_limit, 500), 5000))) x), '[]'::jsonb);
end;
$$;

create or replace function public.admin_api_usage(p_token text, p_since date default null)
returns jsonb
language plpgsql stable security definer set search_path = public, extensions
as $$
begin
  perform public.uniorg_admin_from_token(p_token);
  return coalesce((
    select jsonb_agg(x order by x.call_date desc) from (
      select institution_id, call_date, call_count
        from api_usage_log
       where p_since is null or call_date >= p_since) x), '[]'::jsonb);
end;
$$;

create or replace function public.admin_set_institution_status(
  p_token text, p_institution_id uuid, p_status text)
returns void
language plpgsql security definer set search_path = public, extensions
as $$
declare
  v_admin uuid := public.uniorg_admin_from_token(p_token);
  v_name  text;
begin
  if p_status not in ('pending', 'active', 'inactive', 'rejected') then
    raise exception 'Unknown status %', p_status;
  end if;
  update institutions set status = p_status where id = p_institution_id
  returning name into v_name;
  if v_name is null then
    raise exception 'Institution not found.';
  end if;
  perform public.uniorg_admin_log(v_admin, 'set_institution_status', 'institution',
                                  p_institution_id::text, v_name || ' → ' || p_status);
end;
$$;

create or replace function public.admin_reset_user(p_token text, p_user_id uuid)
returns void
language plpgsql security definer set search_path = public, extensions
as $$
declare
  v_admin uuid := public.uniorg_admin_from_token(p_token);
  v_email text;
begin
  update user_profiles set onboarding_complete = false, onboarding_step = 1
   where id = p_user_id
  returning email into v_email;
  if v_email is null then
    raise exception 'User not found.';
  end if;
  perform public.uniorg_admin_log(v_admin, 'reset_user_profile', 'user', p_user_id::text, v_email);
end;
$$;

create or replace function public.admin_flags(p_token text)
returns jsonb
language plpgsql stable security definer set search_path = public, extensions
as $$
begin
  perform public.uniorg_admin_from_token(p_token);
  return coalesce((select jsonb_object_agg(key, value) from feature_flags), '{}'::jsonb);
end;
$$;

-- p_flags: { "maintenance": false, "aiLoop": true, ... }
create or replace function public.admin_set_flags(p_token text, p_flags jsonb)
returns void
language plpgsql security definer set search_path = public, extensions
as $$
declare
  v_admin uuid := public.uniorg_admin_from_token(p_token);
  v_user  text;
  r       record;
begin
  select username into v_user from super_admins where id = v_admin;
  for r in select key, value from jsonb_each(coalesce(p_flags, '{}'::jsonb)) loop
    if jsonb_typeof(r.value) <> 'boolean' then
      continue;
    end if;
    insert into feature_flags (key, value, updated_by, updated_at)
    values (r.key, (r.value)::text::boolean, v_user, now())
    on conflict (key) do update
      set value = excluded.value, updated_by = excluded.updated_by, updated_at = now();
  end loop;
  perform public.uniorg_admin_log(v_admin, 'update_feature_flags', 'feature_flags', null, p_flags::text);
end;
$$;

create or replace function public.admin_list_admins(p_token text)
returns jsonb
language plpgsql stable security definer set search_path = public, extensions
as $$
begin
  perform public.uniorg_admin_from_token(p_token);
  return coalesce((
    select jsonb_agg(x order by x.created_at asc) from (
      select id, username, added_by, last_login, created_at from super_admins) x), '[]'::jsonb);
end;
$$;

create or replace function public.admin_add_admin(p_token text, p_username text, p_password text)
returns void
language plpgsql security definer set search_path = public, extensions
as $$
declare
  v_admin uuid := public.uniorg_admin_from_token(p_token);
  v_by    text;
  v_user  text := lower(trim(coalesce(p_username, '')));
begin
  if v_user !~ '^[a-z0-9._-]{3,40}$' then
    raise exception 'Usernames use 3 to 40 letters, numbers, dots, dashes or underscores.';
  end if;
  if length(coalesce(p_password, '')) < 12 then
    raise exception 'Password must be at least 12 characters.';
  end if;
  if exists (select 1 from super_admins where lower(username) = v_user) then
    raise exception 'That username is already taken.' using errcode = '23505';
  end if;
  select username into v_by from super_admins where id = v_admin;
  insert into super_admins (username, password_hash, added_by)
  values (v_user, crypt(p_password, gen_salt('bf', 10)), v_by);
  perform public.uniorg_admin_log(v_admin, 'add_admin', 'super_admin', v_user, 'Added by ' || v_by);
end;
$$;

create or replace function public.admin_remove_admin(p_token text, p_admin_id uuid)
returns void
language plpgsql security definer set search_path = public, extensions
as $$
declare
  v_admin uuid := public.uniorg_admin_from_token(p_token);
  v_name  text;
begin
  if p_admin_id = v_admin then
    raise exception 'You cannot remove your own admin account.';
  end if;
  if (select count(*) from super_admins) <= 1 then
    raise exception 'Cannot remove the last super admin.';
  end if;
  delete from super_admins where id = p_admin_id returning username into v_name;
  if v_name is null then
    raise exception 'Admin not found.';
  end if;
  perform public.uniorg_admin_log(v_admin, 'remove_admin', 'super_admin', p_admin_id::text, v_name);
end;
$$;

create or replace function public.admin_read_audit(
  p_token text, p_offset integer default 0, p_limit integer default 50)
returns jsonb
language plpgsql stable security definer set search_path = public, extensions
as $$
begin
  perform public.uniorg_admin_from_token(p_token);
  return coalesce((
    select jsonb_agg(x order by x.created_at desc) from (
      select a.id, a.admin_id, a.action, a.target_type, a.target_id, a.detail, a.created_at
        from admin_audit_log a
       order by a.created_at desc
      offset greatest(coalesce(p_offset, 0), 0)
       limit greatest(1, least(coalesce(p_limit, 50), 10000))) x), '[]'::jsonb);
end;
$$;

create or replace function public.admin_write_audit(
  p_token text, p_action text, p_target_type text, p_target_id text, p_detail text)
returns void
language plpgsql security definer set search_path = public, extensions
as $$
declare
  v_admin uuid := public.uniorg_admin_from_token(p_token);
begin
  perform public.uniorg_admin_log(v_admin, left(coalesce(p_action, ''), 80),
    left(p_target_type, 80), left(p_target_id, 200), left(p_detail, 2000));
end;
$$;

-- For the SQL Editor only: create an admin or set a new password.
create or replace function public.uniorg_set_admin_password(p_username text, p_password text)
returns text
language plpgsql security definer set search_path = public, extensions
as $$
declare
  v_user text := lower(trim(coalesce(p_username, '')));
begin
  if v_user = '' or length(coalesce(p_password, '')) < 12 then
    raise exception 'Give a username and a password of at least 12 characters.';
  end if;
  insert into super_admins (username, password_hash, added_by)
  values (v_user, crypt(p_password, gen_salt('bf', 10)), 'sql-editor')
  on conflict (username) do update set password_hash = excluded.password_hash;
  delete from admin_sessions s using super_admins a
   where s.admin_id = a.id and lower(a.username) = v_user;
  delete from admin_login_failures where lower(username) = v_user;
  return 'Password set for ' || v_user;
end;
$$;

-- Who may call what
revoke all on function public.uniorg_admin_from_token(text)                       from public, anon, authenticated;
revoke all on function public.uniorg_admin_log(uuid, text, text, text, text)      from public, anon, authenticated;
revoke all on function public.uniorg_set_admin_password(text, text)               from public, anon, authenticated;

do $$
declare
  f text;
begin
  foreach f in array array[
    'admin_login(text, text)',
    'admin_logout(text)',
    'admin_overview(text)',
    'admin_institutions(text)',
    'admin_users(text, integer)',
    'admin_api_usage(text, date)',
    'admin_set_institution_status(text, uuid, text)',
    'admin_reset_user(text, uuid)',
    'admin_flags(text)',
    'admin_set_flags(text, jsonb)',
    'admin_list_admins(text)',
    'admin_add_admin(text, text, text)',
    'admin_remove_admin(text, uuid)',
    'admin_read_audit(text, integer, integer)',
    'admin_write_audit(text, text, text, text, text)'
  ] loop
    execute format('revoke all on function public.%s from public', f);
    execute format('grant execute on function public.%s to anon, authenticated', f);
  end loop;
end
$$;

-- ============================================================================
-- 6b. FIRST-TIME ADMIN PASSWORD (from the admin page, no SQL needed)
-- Open only while no admin has a working password, and only to UniOrg
-- accounts listed in admin_setup_allow. Setting the password closes it.
-- To open it for your own account, run once in the SQL Editor:
--   insert into public.admin_setup_allow (user_id)
--   select id from auth.users where email = 'you@example.com';
-- ============================================================================

create table if not exists public.admin_setup_allow (
  user_id    uuid        primary key references auth.users (id) on delete cascade,
  created_at timestamptz not null default now()
);
alter table public.admin_setup_allow enable row level security;   -- no rules: functions only
revoke all on public.admin_setup_allow from anon, authenticated;

create or replace function public.admin_setup_status()
returns jsonb
language plpgsql stable security definer set search_path = public
as $$
declare
  v_open boolean;
begin
  v_open := auth.uid() is not null
        and exists (select 1 from admin_setup_allow where user_id = auth.uid())
        and not exists (select 1 from super_admins where password_hash like '$2%');
  return jsonb_build_object(
    'open', v_open,
    'username', case when v_open then
      (select username from super_admins order by created_at asc limit 1) end
  );
end;
$$;

create or replace function public.admin_setup_password(p_username text, p_password text)
returns jsonb
language plpgsql volatile security definer set search_path = public, extensions
as $$
declare
  v_user text := lower(trim(coalesce(p_username, '')));
  v_id   uuid;
begin
  if auth.uid() is null
     or not exists (select 1 from admin_setup_allow where user_id = auth.uid()) then
    raise exception 'First-time admin setup is not open for this account.' using errcode = '42501';
  end if;
  lock table super_admins in share row exclusive mode;
  if exists (select 1 from super_admins where password_hash like '$2%') then
    raise exception 'An admin password is already set. Sign in instead.' using errcode = '42501';
  end if;
  if v_user !~ '^[a-z0-9._-]{3,40}$' then
    raise exception 'Usernames use 3 to 40 letters, numbers, dots, dashes or underscores.';
  end if;
  if length(coalesce(p_password, '')) < 12 then
    raise exception 'Password must be at least 12 characters.';
  end if;
  insert into super_admins (username, password_hash, added_by)
  values (v_user, crypt(p_password, gen_salt('bf', 10)), 'first-setup')
  on conflict (username) do update set password_hash = excluded.password_hash
  returning id into v_id;
  delete from admin_setup_allow;
  delete from admin_login_failures where lower(username) = v_user;
  perform public.uniorg_admin_log(v_id, 'first_setup_password', 'super_admin', v_id::text, null);
  return jsonb_build_object('username', v_user);
end;
$$;

revoke all on function public.admin_setup_status()                  from public, anon;
revoke all on function public.admin_setup_password(text, text)      from public, anon;
grant execute on function public.admin_setup_status()               to authenticated;
grant execute on function public.admin_setup_password(text, text)   to authenticated;

-- ============================================================================
-- 7. LIVE UPDATES
-- The app listens for task changes. Supabase only sends changes for tables
-- in its realtime publication, and schema.sql never added any.
-- ============================================================================

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (select 1 from pg_publication_tables
                      where pubname = 'supabase_realtime' and schemaname = 'public'
                        and tablename = 'tasks') then
    execute 'alter publication supabase_realtime add table public.tasks';
  end if;
end
$$;

-- Ask the API to pick up the new functions straight away.
notify pgrst, 'reload schema';

-- ============================================================================
-- Done. Next: select uniorg_set_admin_password('gyandeep', '...');
-- ============================================================================
