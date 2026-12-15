# UniOrg v9: what to do once

Nothing here changes your live project until you do it. Do the steps in order.

## 1. Update the database (Supabase dashboard)
1. Open your project, then **SQL Editor**, then **New query**.
2. Paste all of `supabase/schema.sql` and press **Run**.
   It is safe on a new or existing project, safe to run again, and never deletes data.
3. Set the admin panel password (12 characters or more) in a new query:
   ```sql
   select uniorg_set_admin_password('gyandeep', 'your-new-long-password');
   ```
   The old admin password never worked: the stored hash was not a real one.

## 2. Sign-in links (Supabase dashboard)
**Authentication → URL Configuration**
- **Site URL:** the address where you host UniOrg, for example `https://uniorg.example.edu`
- **Redirect URLs:** add that same address, plus `https://uniorg.example.edu/**`
Without this, confirmation and password-reset emails send people to the wrong page.

For Google and Microsoft sign-in, the callback address in Google Cloud and in the
Azure app registration must be:
`https://wwwmgttjnfweqfurwilv.supabase.co/auth/v1/callback`

## 3. Redeploy the AI function
Either with the Supabase CLI:
```
supabase functions deploy extract-tasks --no-verify-jwt
```
or in the dashboard: **Edge Functions → extract-tasks**, replace the code with
`supabase/functions/extract-tasks/index.ts`, then **Deploy**.
(Optional secret `ANTHROPIC_MODEL` overrides the model; the default is `claude-sonnet-5-5`.)

## 4. Upload the app
Upload this whole folder to your host (Netlify, GitHub Pages, cPanel, any static host).
No build step. Users get the new scripts automatically (version 6).
