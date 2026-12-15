-- UniOrg — email inbox (15 Dec 2026)
-- Each person gets a private UniOrg email address. Mail sent or forwarded to it
-- is received by the inbound-email edge function and kept here until the app
-- reads it like an upload. Nothing here touches existing tables.

-- ── Private addresses ────────────────────────────────────────────────────────
create table if not exists public.inbox_addresses (
  user_id    uuid primary key references auth.users(id) on delete cascade,
  token      text not null unique check (token ~ '^[a-z0-9]{16,40}$'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.inbox_addresses enable row level security;

drop policy if exists "Owners read their inbox address" on public.inbox_addresses;
create policy "Owners read their inbox address"
  on public.inbox_addresses for select
  using (auth.uid() = user_id);
-- No insert/update/delete policies: addresses are made only by the function below.

-- Returns the caller's address token, making one on first use.
-- p_reset = true replaces it, so mail to the old address is no longer accepted.
create or replace function public.inbox_address_token(p_reset boolean default false)
returns text
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_uid   uuid := auth.uid();
  v_token text;
begin
  if v_uid is null then
    raise exception 'Not signed in';
  end if;

  if not p_reset then
    select token into v_token from public.inbox_addresses where user_id = v_uid;
    if v_token is not null then
      return v_token;
    end if;
  end if;

  v_token := 'u' || encode(extensions.gen_random_bytes(10), 'hex');   -- 81 random bits

  insert into public.inbox_addresses (user_id, token)
  values (v_uid, v_token)
  on conflict (user_id) do update set token = excluded.token, updated_at = now();

  return v_token;
end;
$$;

revoke all on function public.inbox_address_token(boolean) from public, anon;
grant execute on function public.inbox_address_token(boolean) to authenticated;

-- ── Received mail ─────────────────────────────────────────────────────────────
create table if not exists public.inbox_items (
  id                uuid primary key default gen_random_uuid(),
  user_id           uuid not null references auth.users(id) on delete cascade,
  provider          text not null default 'resend',
  provider_email_id text not null,
  kind              text not null default 'mail' check (kind in ('mail', 'gmail_confirm')),
  from_address      text,
  from_name         text,
  subject           text,
  body_text         text,
  attachments       jsonb not null default '[]'::jsonb,   -- [{ path, filename, content_type, size }]
  skipped_files     jsonb not null default '[]'::jsonb,   -- [{ filename, reason }]
  status            text not null default 'new'
                      check (status in ('new', 'processing', 'done', 'skipped', 'failed')),
  error             text,
  document_ids      uuid[] not null default '{}',
  received_at       timestamptz not null default now(),
  processed_at      timestamptz,
  created_at        timestamptz not null default now(),
  unique (user_id, provider_email_id)
);
create index if not exists inbox_items_user_status_idx
  on public.inbox_items (user_id, status, received_at desc);

alter table public.inbox_items enable row level security;

drop policy if exists "Owners read their mail"   on public.inbox_items;
drop policy if exists "Owners update their mail" on public.inbox_items;
drop policy if exists "Owners delete their mail" on public.inbox_items;
create policy "Owners read their mail"   on public.inbox_items for select using (auth.uid() = user_id);
create policy "Owners update their mail" on public.inbox_items for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "Owners delete their mail" on public.inbox_items for delete using (auth.uid() = user_id);
-- Inserts come only from the inbound-email function (service role).

-- The app may change only the processing fields.
create or replace function public.inbox_items_guard()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if auth.role() = 'service_role' then
    return new;
  end if;
  if new.user_id <> old.user_id
     or new.provider_email_id <> old.provider_email_id
     or new.kind <> old.kind
     or new.from_address is distinct from old.from_address
     or new.subject is distinct from old.subject
     or new.body_text is distinct from old.body_text
     or new.attachments <> old.attachments then
    raise exception 'Only the status of a received mail can be changed';
  end if;
  return new;
end;
$$;

drop trigger if exists inbox_items_guard on public.inbox_items;
create trigger inbox_items_guard before update on public.inbox_items
  for each row execute function public.inbox_items_guard();

-- ── Attachment storage ────────────────────────────────────────────────────────
insert into storage.buckets (id, name, public, file_size_limit)
values ('inbox', 'inbox', false, 15728640)   -- 15 MB, the app's own upload limit
on conflict (id) do nothing;

drop policy if exists "Owners read their inbox files"   on storage.objects;
drop policy if exists "Owners delete their inbox files" on storage.objects;
create policy "Owners read their inbox files" on storage.objects for select
  using (bucket_id = 'inbox' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "Owners delete their inbox files" on storage.objects for delete
  using (bucket_id = 'inbox' and (storage.foldername(name))[1] = auth.uid()::text);
