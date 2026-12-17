-- Minimal Supabase-like setup mirroring the live UniOrg rules (17 Dec 2026)
do $$ begin if not exists (select 1 from pg_roles where rolname='anon') then create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls; end if; end $$;
create schema auth;
create table auth.users (id uuid primary key, email text, email_confirmed_at timestamptz);
create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true),'')::uuid $$;
grant usage on schema auth to anon, authenticated, service_role;
grant execute on function auth.uid() to anon, authenticated, service_role;
grant usage on schema public to anon, authenticated, service_role;

create table institutions (id uuid primary key, name text, domain text not null, status text not null default 'pending');
create table departments (id serial primary key, institution_id uuid references institutions(id), name text);
create table user_profiles (id uuid primary key references auth.users(id), email text not null default '', full_name text default '',
  institution_id uuid references institutions(id) on delete set null, department text default '', programme text default '', updated_at timestamptz default now());
create table tasks (id serial primary key, user_id uuid not null, institution_id uuid, title text, visibility text not null default 'private');

alter table institutions enable row level security; alter table departments enable row level security;
alter table user_profiles enable row level security; alter table tasks enable row level security;

create function public.uniorg_my_institution() returns uuid language sql stable security definer set search_path to 'public'
as $$ select institution_id from user_profiles where id = auth.uid() $$;
create function public.uniorg_profile_institution(p_user uuid) returns uuid language sql stable security definer set search_path to 'public'
as $$ select institution_id from user_profiles where id = p_user $$;
revoke all on function public.uniorg_my_institution() from public, anon;
revoke all on function public.uniorg_profile_institution(uuid) from public, anon;
grant execute on function public.uniorg_my_institution() to authenticated;
grant execute on function public.uniorg_profile_institution(uuid) to authenticated;

create policy "Users can read own profile" on user_profiles for select using (id = auth.uid());
create policy "Users can insert own profile" on user_profiles for insert with check (id = auth.uid());
create policy "Users can update own profile" on user_profiles for update using (id = auth.uid());
create policy "Public can read active institutions" on institutions for select using (status = 'active');
create policy "Institution members can read departments" on departments for select to authenticated using (institution_id = uniorg_my_institution());
create policy "Task owners have full access" on tasks for all using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "Institution members can view institution tasks" on tasks for select to authenticated
  using (visibility = 'institution' and uniorg_profile_institution(user_id) = uniorg_my_institution());

grant select, insert, update, delete on user_profiles, tasks to anon, authenticated;
grant select on departments, institutions to anon, authenticated;
grant all on all tables in schema public to service_role;
grant usage on all sequences in schema public to authenticated;

-- People: ADTU (active), a lookalike-domain institution, an inactive one
insert into institutions values
 ('11111111-0000-0000-0000-000000000001','ADTU','adtu.in','active'),
 ('11111111-0000-0000-0000-000000000002','Closed U','closed.edu','inactive');
insert into departments (institution_id, name) values ('11111111-0000-0000-0000-000000000001','Optometry');
insert into auth.users values
 ('aaaaaaaa-0000-0000-0000-000000000001','teacher1@adtu.in', now()),   -- colleague A (linked)
 ('aaaaaaaa-0000-0000-0000-000000000002','teacher2@ADTU.IN', now()),   -- colleague B (not yet linked)
 ('bbbbbbbb-0000-0000-0000-000000000001','outsider@gmail.com', now()), -- outsider
 ('bbbbbbbb-0000-0000-0000-000000000002','new@adtu.in', null),         -- unconfirmed adtu.in
 ('bbbbbbbb-0000-0000-0000-000000000003','x@adtu.in.evil.com', now()),
 ('bbbbbbbb-0000-0000-0000-000000000004','x@notadtu.in', now()),
 ('bbbbbbbb-0000-0000-0000-000000000005','prof@closed.edu', now()),
 ('bbbbbbbb-0000-0000-0000-000000000009','z@gmail.com', now());
insert into user_profiles (id, email, institution_id) values
 ('aaaaaaaa-0000-0000-0000-000000000001','teacher1@adtu.in','11111111-0000-0000-0000-000000000001'),
 ('aaaaaaaa-0000-0000-0000-000000000002','teacher2@adtu.in',null),
 ('bbbbbbbb-0000-0000-0000-000000000001','outsider@gmail.com',null),
 ('bbbbbbbb-0000-0000-0000-000000000002','new@adtu.in',null),
 ('bbbbbbbb-0000-0000-0000-000000000003','x@adtu.in.evil.com',null),
 ('bbbbbbbb-0000-0000-0000-000000000004','x@notadtu.in',null),
 ('bbbbbbbb-0000-0000-0000-000000000005','prof@closed.edu',null);
insert into tasks (user_id, institution_id, title, visibility) values
 ('aaaaaaaa-0000-0000-0000-000000000001','11111111-0000-0000-0000-000000000001','ADTU exam duty roster','institution'),
 ('aaaaaaaa-0000-0000-0000-000000000001','11111111-0000-0000-0000-000000000001','Private note','private');
