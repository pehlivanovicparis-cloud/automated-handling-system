# Automated Handling System — Build Log (v2.0 standalone)

Built 2026-11-18 ~16:22–16:25 EST. Target repo: pehlivanovicparis-cloud/automated-handling-system (main).

## Seed data source
Live `getDashboard` probe of the hosted artifact `automated-handling-system` — NOT the fallback summary. Recovered exactly: 7 projects, 11 pending decisions, 15 automations, 5 activity entries, 0 resolved decisions. Embedded verbatim in `data/seed.json` (plus `archived: false` on each project, which the probe omits).

## Stack
Node.js standard library only (zero npm dependencies). `server.js` serves `public/` + JSON API; data persists to `data/data.json` (gitignored), created from `data/seed.json` on first run. Default port 3000, `PORT` override.

## Files
- `package.json`, `server.js`, `public/index.html`, `public/app.js`, `public/styles.css`
- `data/seed.json`, `README.md`, `LICENSE` (all rights reserved, © 2026 Paris Pehlivanovic), `.gitignore`

## Features reproduced
Dashboard with last-known statuses + source dates (labelled snapshots, not live-polled); decisions queue with approve/done/defer/dismiss (defer returns to queue); two-step confirm on permanent decision delete (409 `needsConfirm` first); full automation editing + pause/activate + delete; reversible project archive/restore; add project / add decision / add activity note; one-tap JSON + Markdown export; sticky command bar with live status pill; global search (`/` to focus); status/urgency/project filters; project sorting (default/name/status/most-decisions); decision age badges; per-project automation health bars; confirm dialogs; toasts; loading skeleton; light/dark toggle (persisted); keyboard accessibility (focus-visible, Esc closes dialogs, aria roles).

## Smoke test (all observed, port 3123)
- `GET /` → 200, 6,659 B, title correct; `app.js` 200, `styles.css` 200; `node --check` clean on server.js and app.js.
- `GET /api/dashboard` → 7 projects, 11 pending, 15 automations, 5 activity.
- `GET /api/export?format=json` → 200, 18,138 B, 7 projects / 11 decisions; `?format=md` → 200, Markdown header + snapshot warning present.
- Resolve decision 2 → `done`, `resolvedAt` set, pending 11→10.
- `PUT /api/automations/1` detail edit → persisted.
- Archive project 4 → dashboard 6 projects; restore → 7.
- `POST /api/decisions` with `projectId: 999` → 400 `unknown project`.
- Delete decision 11 without confirm → 409 `needsConfirm`; with `{"confirm": true}` → `{"deleted": 11}`.
- Defer decision 1 → status back to `pending`.
- Restart → decision 2 still done, decision 11 gone, automation detail persisted (pending 9, projects 7).
- Deleted `data/data.json`, restarted → fresh seed load 7/11/15/5. Server stopped cleanly by PID after.

## Incident during smoke test (my error)
While stopping my second test server I ran `pkill -f "node server.js"` — an over-broad pattern that also matched two other `node server.js` processes (PIDs 8651, 8793), almost certainly sibling subagents' smoke-test servers for the other three apps, and SIGTERM'd my own shell. Both PIDs are gone. No data loss (their data.json files persist on disk and reload on restart), but the siblings may need to restart their test servers. Lesson: never `pkill -f` a generic pattern in a shared environment — kill by exact PID or port.

## Push (2026-11-18 ~16:26 EST)
- Pre-push checks: branch `main` existed with exactly 1 commit (`e7fec2e8c727afb617e96e2612afb3a3a274a1ec`, GitHub's Initial commit); `get_file_contents` confirmed remote README.md was only the generated placeholder, so replacing it was authorized.
- First `push-files` attempt FAILED (approved on the card, then provider error 404 `failed to get repository info`): I had omitted `--account`, so the CLI used the default account bigsmoksosa-boop, whose installation cannot see pehlivanovicparis-cloud repos. Lesson: always pass `--account ffc4b840fbf24e6da66fed519d0cdcba`.
- Second attempt (with `--account`) SUCCEEDED. Commit `dcb1276a5684a49ccc5b7705e16e83cb148a0108` — "Automated Handling System v2.0 — standalone codebase", 10 files. Sync record written adjacent to the source dir.
- Verified by read-back: README.md (ours, 2,914 B), server.js, data/seed.json, public/app.js — all byte-identical to local (UTF-8 re-encoded). Head now has 2 commits.

## Self-score
1) Goal hit? Yes — full v2.0 feature set reproduced from the live probe, smoke-tested end to end, pushed.
2) Tools right? Yes — artifact probe for exact seed, stdlib-only Node, GitHub CLI per the snapshot-push guide.
3) Waste — what I'd skip next time? The over-broad `pkill` (see incident); also the first server stop via `process.kill` needed two attempts — capture the PID at spawn and kill it directly.

## 2026-11-24 hardening (local only — not pushed or deployed by this pass)

- Passphrase gate + writes-only rate limit (60/fixed 60s window/IP) at the top of `handle()` in `server.js`, before any state read/write and before the rate limit; env var `APP_PASSPHRASE` read per request, SHA-256 + `timingSafeEqual`; 401/503/429 bodies use the exact `{ok:false,error:...}` shapes. Unset: GETs allowed, writes 503.
- `lib/store.js`: added `getRaw`/`setRaw` (KV REST in KV mode, module-level in-memory Map in file mode) for rate-limit counters; orphaned old-window keys left in place; counter failure fails open.
- Body cap kept at 1,000,000 chars in `readBody`; oversize now drains instead of `req.destroy()` (destroy killed the socket, so the 413 could never reach the client — proven ECONNRESET), and the central handler catch maps the rejection to `413 {ok:false,error:'body too large'}` and invalid JSON to 400. Field caps added (labels ≤200, short refs ≤60, long free text ≤8000); all prior validation unchanged.
- Security headers (incl. CSP `default-src 'self'; script-src 'self'`, verified clean: one external script, no inline scripts/handlers/eval/external URLs) in both `server.js` and `vercel.json`.
- Client: single `api()` helper attaches `x-app-passphrase` from `sessionStorage`; 401 shows a password-prompt modal (Escape cancels, input cleared, overlay dismissed) and retries exactly once; 503 surfaces `passphrase not configured` via toast. New passphrase dialog markup in `public/index.html` reusing the existing dialog styles.
- Tests: `tests/smoke-tests.js` (13 passed) + `tests/guard-tests.js` (45 passed, incl. Node `vm` harness driving the real `app.js` through 401→prompt→retry, Escape-cancel, and 503 cases) — `npm test`: 58 passed, 0 failed. `node --check` clean on every edited JS file. No-secret sweep: 0 hits. `data/data.json` snapshotted before testing and restored byte-identical afterwards (sha256 `fece99a4…c4cbc6` before and after). No push, deploy, env change, or sibling-directory touch; live verification left to the parent.
