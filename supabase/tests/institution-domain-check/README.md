Tests for `supabase/migrations/20261217_institution_domain_check.sql`.

Needs a local Postgres 16+ listening on socket /tmp, port 55432, user postgres (trust auth).
`base.sql` builds a small copy of UniOrg's sharing rules as they were on 17 Dec 2026.

    ./run.sh none                                     # before the fix: 13 of 24 fail (the leak)
    ./run.sh ../../migrations/20261217_institution_domain_check.sql   # after: 24 of 24 pass
