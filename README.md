# Automated Handling System

Command center for all of Paris Pehlivanovic's projects: a dashboard of last-known
project statuses, a decisions queue ("needs your word"), automations, and an
activity feed. Standalone rebuild (v2.0) of the hosted Automated Handling System.

## What it does

- **Projects** — each of the 7 projects with its last-known status, headline
  metric, and the date that status was last verified. Statuses here are
  **snapshots, not live data**: nothing in this app polls the underlying
  systems. Each card shows its source date.
- **Decisions** — the queue of items waiting on Paris's word. Each decision can
  be Approved, marked Done, Deferred (back in the queue), or Dismissed.
  Deleting a decision is permanent and needs a two-step confirmation.
- **Automations** — the 15 automations across the projects, with full editing
  (name, kind, schedule, detail, status) and per-project health bars.
- **Activity** — a running log; new notes can be added per project.
- **Archive / restore** — projects can be archived off the dashboard and
  restored reversibly.
- **Export** — one tap downloads the full state as JSON or as a Markdown report.
- **Search & filters** — global search (press `/` to focus), status and
  urgency filters, project sorting, decision age badges.
- **Extras** — sticky command bar with a live status pill, confirm dialogs,
  toast feedback, loading skeleton, light/dark mode, keyboard accessibility.

## Run it

Requires Node.js (no dependencies to install — standard library only).

```sh
node server.js
```

Then open http://localhost:3000. Override the port with `PORT`:

```sh
PORT=8080 node server.js
```

## Data

On first run the server copies `data/seed.json` to `data/data.json` and all
writes go to `data/data.json`. `data/data.json` is gitignored; `data/seed.json`
is the committed starting state (the 7 projects, 11 pending decisions,
15 automations, and 5 activity entries as of 2026-11-18). To reset to the
seed state, stop the server and delete `data/data.json`.

## API

- `GET /api/dashboard` — projects, pending + resolved decisions, automations, activity, counts
- `GET /api/archived` — archived projects
- `GET /api/export?format=json|md` — full export (JSON or Markdown)
- `POST /api/decisions` — add a decision (`title`, `context`, `urgency`, `projectId`)
- `POST /api/decisions/:id/resolve` — `{"status": "approved"|"done"|"deferred"|"dismissed"}`
- `POST /api/decisions/:id/delete` — needs `{"confirm": true}` (two-step)
- `POST /api/automations` / `PUT /api/automations/:id` / `POST /api/automations/:id/delete`
- `POST /api/projects` / `PUT /api/projects/:id`
- `POST /api/projects/:id/archive` / `POST /api/projects/:id/restore`
- `POST /api/activity` — add a note (`text`, optional `projectId`)

Every write that names a `projectId` is rejected with a 400 if the project
does not exist.

## Security (2026-11-24 hardening)

All `/api/*` traffic passes through one guard at the top of the request
handler in `server.js` (before any state is read or written). Static
assets are unaffected.

- **Passphrase gate** — environment variable `APP_PASSPHRASE`, read from
  `process.env` on every request (never cached, never a file, seed, or
  default value). When set, every `/api/*` request (GET, POST, PUT,
  DELETE) must carry header `x-app-passphrase` equal to the env value,
  compared with `crypto.timingSafeEqual` over SHA-256 hashes of both
  values. Missing or wrong → `401 {"ok":false,"error":"unauthorized"}`,
  with no state read or written. The header value is never logged.
- **Transitional behaviour when unset** — reads (GET) are allowed
  without a passphrase; all writes return
  `503 {"ok":false,"error":"passphrase not configured"}`. Set the
  variable before relying on the gate: until it is set, the API is
  readable by anyone who can reach it and no writes are accepted.
- **Rate limit** — writes only (POST/PUT/DELETE/PATCH to `/api/*`), 60
  writes per fixed 60-second window per client IP (window =
  `Math.floor(Date.now()/60000)`; IP = first entry of `x-forwarded-for`,
  else the socket address, sanitized and capped at 64 chars). Over the
  limit → `429 {"ok":false,"error":"rate limited"}`. The passphrase check
  runs first, so unauthenticated requests consume no budget. Reads are
  never rate-limited. Counters live in `lib/store.js` `getRaw`/`setRaw`
  (Vercel KV in KV mode, a module-level in-memory Map in file mode)
  under keys `rl:<window>:<ip>` holding JSON `{"count": ...}`; orphaned
  old-window keys are left in place and never cleaned up. If the
  counter store throws, the request is allowed (fail open).
- **Body cap** — request bodies over 1,000,000 characters are rejected
  with `413 {"ok":false,"error":"body too large"}`. String field caps
  (existing validation unchanged): labels/names/titles ≤ 200 chars,
  short ids/refs (`kind`, `schedule`, `slug`, `metricLabel`,
  `metricValue`, `sourceDate`) ≤ 60 chars, long free text (`context`,
  `summary`, `detail`, activity `text`) ≤ 8000 chars. Over-cap values
  get a 400.
- **Security headers** — identical values are sent by `server.js` on
  every response and declared in `vercel.json` for `/(.*)`:
  `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`,
  `Referrer-Policy: same-origin`,
  `Permissions-Policy: camera=(), microphone=(), geolocation=()`, plus
  the CSP below.
- **Content Security Policy** — `default-src 'self'; script-src 'self'`,
  in both `server.js` and `vercel.json`. Verified clean before adding
  it: the page loads exactly one external script (`app.js`), there are
  no inline `<script>` blocks, no inline event-handler attributes, no
  `eval`/`new Function`, no `javascript:` URLs, and no external URLs
  (no fonts, no CDN, no `url()` in CSS). State is rendered via
  `innerHTML` with escaped values only, and the only inline style is a
  numeric width percentage — neither needs script execution.
- **Client passphrase flow** — all `/api/*` traffic goes through the
  single `api()` helper in `public/app.js`, which attaches
  `x-app-passphrase` from `sessionStorage` key `appPassphrase` (never
  `localStorage`, never a URL, never logged). On a 401 it shows a
  password prompt (modal overlay, `<input type="password">`, Escape
  cancels, overlay dismissed and input cleared afterwards), stores the
  entry in `sessionStorage` only, and retries the failed call exactly
  once. A 503 `passphrase not configured` on a write surfaces that
  exact message through the existing toast mechanism.

### Setup (production)

1. In the Vercel dashboard, open this project → Settings → Environment
   Variables.
2. Add `APP_PASSPHRASE` with a strong passphrase (no value is recorded
   here or in this repo). Apply it to Production (and Preview if the
   preview deployments should be gated the same way).
3. Redeploy so the new variable reaches the serverless function.
4. Open the app, use any write action once, and enter the same
   passphrase at the prompt when asked; it is kept only for the browser
   tab session (`sessionStorage`). Reads need the passphrase too once
   it is set. If writes answer `passphrase not configured`, the
   variable has not reached the deployment yet — check the Vercel
   dashboard value and redeploy.

Local runs: `APP_PASSPHRASE=<your passphrase> node server.js` (or leave
it unset for the transitional read-only behaviour above). Never put a
real passphrase in the repo, in `data/`, or in chat.

## License

All rights reserved. See LICENSE.
