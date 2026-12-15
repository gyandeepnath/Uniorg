# UniOrg — Setup Guide

AI-powered university document intelligence platform.
Extract every task, duty, and deadline from circulars, timetables, and exam sheets.

---

## Prerequisites

- A modern browser (Chrome, Edge, Firefox, Safari)
- A [Supabase](https://supabase.com) account (free tier is sufficient)
- An [Anthropic](https://console.anthropic.com) API key (for Personal or Team Individual mode)

---

## 1. Supabase Setup

### 1a. Create a project

1. Log in to [supabase.com](https://supabase.com) and create a new project.
2. Note down your **Project URL** and **anon (public) key** from  
   Dashboard → Settings → API.

### 1b. Run the schema

1. Open the Supabase SQL editor (Dashboard → SQL Editor).
2. Paste the full contents of `supabase/schema.sql`.
3. Click **Run**. This creates all tables, indexes, RLS policies, and seeds the initial data.

### 1c. Configure authentication

1. Dashboard → Authentication → Settings.
2. Set **Site URL** to your deployment URL (e.g. `https://yourdomain.com`).
3. Under **Email**, ensure "Confirm email" is set to your preference.

---

## 2. Configure the App

Open `js/config.js` — this is the **only file you ever need to edit**.

```js
const UNIORG_CONFIG = {
  supabaseUrl: 'https://YOUR-PROJECT-ID.supabase.co',
  supabaseKey: 'YOUR-ANON-KEY',
  // ... rest unchanged
};
```

Replace the two values above with your own. Everything else can stay as-is.

---

## 3. Deploy the Edge Function

The Edge Function is required for Team mode (Individual Keys or Shared Key).  
Personal mode users can skip this step.

### Install the Supabase CLI

```bash
npm install -g supabase
supabase login
supabase link --project-ref YOUR-PROJECT-ID
```

### Add your Anthropic API key as a secret

```bash
supabase secrets set ANTHROPIC_API_KEY=sk-ant-your-key-here
```

This key is used for **Team Shared** mode only (the institution pays centrally).

### Deploy

```bash
supabase functions deploy extract-tasks --no-verify-jwt
```

---

## 4. Change the Super Admin Password

The initial Super Admin seed uses a placeholder password hash.  
**Change it before deploying to production.**

1. Generate a SHA-256 hash of your chosen password:  
   https://emn178.github.io/online-tools/sha256.html

2. In the Supabase SQL editor, run:

```sql
update super_admins
set password_hash = 'YOUR-NEW-SHA256-HASH-HERE'
where username = 'gyandeep';
```

The Super Admin login is at `your-domain/admin/index.html`.

---

## 5. Run the App

UniOrg is a zero-build static web app. No Node, no bundler, no build step.

### Local development

```bash
# Any static file server works. Examples:

# Python
python -m http.server 8080

# Node
npx serve .

# VS Code Live Server extension — just right-click index.html → Open with Live Server
```

Then open `http://localhost:8080` in your browser.

### Production deployment

Upload the entire `uniorg/` folder to any static host:

- **Netlify**: drag-drop the folder at app.netlify.com
- **Vercel**: `vercel --prod`
- **GitHub Pages**: push to a `gh-pages` branch
- **Cloudflare Pages**: connect your repo and deploy

No server-side rendering. No Node process. Just static files.

---

## 6. First Login

1. Open `index.html`.
2. Click **Create one free** and sign up with your university email.
3. If your email domain matches an institution (e.g. `@adtu.in`), you are placed automatically.
4. Complete the 5-step onboarding:
   - Step 1: Identity — your name, title, aliases
   - Step 2: Department and courses
   - Step 3: Responsibilities (21 checkboxes)
   - Step 4: Preferences
   - Step 5: Intelligence — weekly rhythm, collaborators
5. Choose your operating mode (Personal / Team Individual / Team Shared).
6. Set your Anthropic API key (if Personal or Team Individual mode).
7. Upload a document and watch UniOrg extract your tasks.

---

## 7. File Architecture

```
uniorg/
├── index.html                 App shell, PWA meta, keyboard shortcuts
├── manifest.json              PWA manifest
├── README.md                  This file
│
├── styles/
│   ├── base.css               Design tokens — retheme from here
│   ├── auth.css
│   ├── onboard.css
│   ├── dashboard.css
│   ├── api-setup.css
│   └── manual-entry.css
│
├── pages/
│   ├── auth.html
│   ├── onboard.html
│   ├── dashboard.html
│   ├── api-setup.html
│   └── manual-entry.html
│
├── js/
│   ├── config.js              ← ONLY file you edit (Supabase credentials)
│   ├── profile.js             Namespace, schema, event bus
│   ├── sync.js                Offline queue + Supabase sync engine
│   ├── api.js                 Storage layer (localStorage + Supabase)
│   ├── extractor.js           Document pipeline (PDF, vision, Excel)
│   ├── auth.js                Login/signup via Supabase Auth
│   ├── onboard.js             5-step profile builder
│   ├── api-setup.js           Anthropic API key configuration
│   ├── excel.js               SheetJS spreadsheet parser
│   ├── changelog.js           Change log + audit trail
│   ├── manual-entry.js        Manual task creation + AI loop
│   ├── me-ui.js               Quick-add bar + slide-over panel
│   ├── dashboard.js           7 views + task engine
│   └── router.js              Navigation + app boot
│
├── admin/
│   ├── index.html             Super Admin login
│   ├── dashboard.html         Super Admin panel
│   ├── styles.css             Admin panel styles
│   └── admin.js               Admin logic
│
└── supabase/
    ├── schema.sql             Run once — creates all tables
    └── functions/
        └── extract-tasks/
            └── index.ts       Edge Function (Claude API proxy)
```

---

## 8. Operating Modes

| Mode | Who | API key location | Pays |
|---|---|---|---|
| Personal | Solo user on personal device | Browser localStorage | You only |
| Team — Individual Keys | Multiple users, each with their own key | Supabase (encrypted per user) | Each person pays for themselves |
| Team — Shared Key | Institution paying centrally | Supabase institution record | Institution pays for all |

---

## 9. Keyboard Shortcuts

| Key | Action |
|---|---|
| `N` | Add task (quick-add bar) |
| `U` | Upload document |
| `D` | Go to dashboard |
| `L` | Go to changelog |
| `/` | Focus search |
| `?` | Show shortcuts overlay |
| `Esc` | Close modal / overlay |

---

## 10. Supported Document Types

| Type | Method |
|---|---|
| PDF (text-based) | PDF.js text extraction — up to 12 pages |
| PDF (scanned) | Auto-switch to Claude vision if text < 20 chars |
| JPG / PNG | Direct base64 → Claude vision |
| Excel / CSV | SheetJS → ASCII table → Claude |
| Word (.docx) | Basic XML text extraction |

---

## 11. Super Admin

The Super Admin panel is at `/admin/index.html`.  
It is completely separate from the main app.

Default credentials (change immediately after setup):
- Username: `gyandeep`
- Password: `UniOrg@Admin2025`

From the admin panel you can:
- Approve or reject institution registrations
- Suspend or activate institutions
- View all users across all institutions
- Reset user profiles
- Monitor API usage
- Manage feature flags (maintenance mode, realtime sync, AI loop, etc.)
- Add or remove Super Admins
- Export audit trail

---

## 12. Offline Support

UniOrg is offline-first. Every write hits localStorage immediately (zero latency).
Supabase sync happens when online. If offline, changes are queued and pushed
automatically when the connection returns.

The sync queue is visible in the top-right sync indicator.
A toast notification confirms when queued operations are synced.

---

## 13. Support

For questions or issues, contact Gyandeep Nath.  
For Supabase issues, see [supabase.com/docs](https://supabase.com/docs).  
For Anthropic API issues, see [docs.anthropic.com](https://docs.anthropic.com).
