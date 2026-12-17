-- ============================================================================
-- Only verified accounts on an institution's email domain can belong to it.
--
-- Before: the "Users can update own profile" rule let any signed-in account
-- set any institution_id on its own user_profiles row. A gmail.com account
-- could pick ADTU and then read ADTU's shared tasks, documents, departments
-- and programmes, and spend ADTU's AI allowance.
--
-- After:
--   1. A trigger on user_profiles refuses an institution link from the app
--      (roles anon / authenticated) unless the account's sign-in email is
--      confirmed, its domain is exactly the institution's domain, and the
--      institution is active. Server-side code (service role, admin
--      functions) is not limited by this trigger.
--   2. The two helper functions every sharing rule uses now return the
--      institution only while that same test holds. So a link made before
--      this fix, or an account whose sign-in email later moves off the
--      domain, gets no shared view.
-- ============================================================================

-- 1. The test ------------------------------------------------------------------
create or replace function public.uniorg_domain_allows(p_user uuid, p_inst uuid)
returns boolean
language sql stable security definer
set search_path = public, auth
as $$
  select exists (
    select 1
      from auth.users u
      join public.institutions i on i.id = p_inst
     where u.id = p_user
       and u.email_confirmed_at is not null
       and i.status = 'active'
       and coalesce(i.domain, '') <> ''
       and lower(split_part(u.email, '@', 2)) = lower(trim(i.domain))
  )
$$;

revoke all on function public.uniorg_domain_allows(uuid, uuid) from public, anon, authenticated;

-- The same test for the signed-in account only, so the app-side trigger can
-- ask it without being able to ask about anyone else.
create or replace function public.uniorg_i_can_join(p_inst uuid)
returns boolean
language sql stable security definer
set search_path = public
as $$
  select auth.uid() is not null and public.uniorg_domain_allows(auth.uid(), p_inst)
$$;

revoke all on function public.uniorg_i_can_join(uuid) from public, anon;
grant execute on function public.uniorg_i_can_join(uuid) to authenticated;

-- 2. Refuse a link that fails the test -------------------------------------------
-- Runs as the caller (not security definer) so current_user tells us whether
-- the write came from the app or from server-side code.
create or replace function public.uniorg_guard_profile_institution()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if current_user not in ('anon', 'authenticated') then
    return new;
  end if;
  if new.institution_id is null then
    return new;
  end if;
  if tg_op = 'UPDATE' and new.institution_id is not distinct from old.institution_id then
    return new;
  end if;
  if new.id is distinct from auth.uid() or not public.uniorg_i_can_join(new.institution_id) then
    raise exception 'This account can only join an institution that matches its verified email address.'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

revoke all on function public.uniorg_guard_profile_institution() from public, anon, authenticated;

drop trigger if exists user_profiles_guard_institution on public.user_profiles;
create trigger user_profiles_guard_institution
  before insert or update of institution_id on public.user_profiles
  for each row execute function public.uniorg_guard_profile_institution();

-- 3. Sharing rules only count links that pass the test ---------------------------
create or replace function public.uniorg_my_institution()
returns uuid
language sql stable security definer
set search_path = public
as $$
  select p.institution_id
    from public.user_profiles p
   where p.id = auth.uid()
     and p.institution_id is not null
     and public.uniorg_domain_allows(p.id, p.institution_id)
$$;

create or replace function public.uniorg_profile_institution(p_user uuid)
returns uuid
language sql stable security definer
set search_path = public
as $$
  select p.institution_id
    from public.user_profiles p
   where p.id = p_user
     and p.institution_id is not null
     and public.uniorg_domain_allows(p.id, p.institution_id)
$$;

revoke all on function public.uniorg_my_institution()         from public, anon;
revoke all on function public.uniorg_profile_institution(uuid) from public, anon;
grant execute on function public.uniorg_my_institution()         to authenticated;
grant execute on function public.uniorg_profile_institution(uuid) to authenticated;
