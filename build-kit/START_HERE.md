# TableOS — build package for a fresh Claude session

Give this whole folder to Claude (best: **Claude Code**, in a terminal on a machine with Node 22+ and PostgreSQL 15, or Claude Code on the web pointed at the GitHub repo). Then paste the prompt at the bottom.

## What is in this package

| Path | What it is |
|---|---|
| `tableos-brief.md` | The owner's product brief: scope, users, exact texts, quality bar, go-live rules. **Source of truth for scope.** |
| `plan/dag.json` | The 14-task plan with acceptance criteria and dependencies (task 1, skeleton, is already done in `repo/`). |
| `plan/spec.md`, `plan/architecture.md` | The planner's detailed spec (35 KB) and architecture (14 KB). Read both before coding. |
| `plan/evaluation.json`, `plan/goldfish.json` | How the app is evaluated; the reviewer's critiques of the plan. |
| `acceptance/` | The locked Playwright acceptance tests (32 files + fixtures) for those 14 tasks. **Binding API/UI contract**: exact texts, status values, endpoints. |
| `repo/` | The current code on the `dev` branch of github.com/AdityaEvilIncorporated/tableos: the finished skeleton (server, SPA shell, migrations, test harness, go-live CLI stub), `docs/RUNTIME.md` and `docs/design/`. Start from this. |
| `repo/docs/RUNTIME.md` | How the app must run: env vars, database roles, seed contract, serving rules, test commands. |
| `repo/docs/design/` | The owner's UI design: `DESIGN.md`, `design-tokens.css`, 16 HTML mockups. Screens must match these. |

## Known pitfalls (learned the hard way)

1. Acceptance tests and fixtures must resolve repo paths from **the file's own folder** (`path.resolve(__dirname, '..', '..', ...)`) or `process.env.BS_REPO_ROOT`, never from `process.cwd()`. Several locked files got this wrong; if a test cannot pass for that reason, fix **only the path line**, never an assertion, and note it in the commit.
2. Pin `@playwright/test` to the browsers you have installed (`npx playwright install chromium` matching the pinned version).
3. Do not set `NO_COLOR` when running tests (Playwright sets `FORCE_COLOR` and Node then prints a warning that breaks CLI output tests).
4. PostgreSQL: the app serves requests as role `tableos_app` (NOSUPERUSER, NOBYPASSRLS); migrations run as the owner and must `GRANT` explicitly and enable + force RLS on every table with `restaurant_id`.
5. Bind the server on both `localhost` and `127.0.0.1`; Better Auth `trustedOrigins` must include both; no Secure cookies over http.
6. Rate limits by normalized email / terminal id, never by IP (all tests come from 127.0.0.1).
7. Serve `/favicon.ico`.
8. Windows hub tasks (Electron + SQLite) are built and tested on GitHub Actions `windows-latest`; commit `package-lock.json` (the workflow uses `npm ci`).

---

## Prompt to paste

```
You are the sole engineer building TableOS, a restaurant POS for India, to a production-ready first release. Work autonomously until it is complete; do not ask me questions unless something is truly ambiguous in the brief.

Inputs (in this folder):
- tableos-brief.md — scope and exact texts (source of truth).
- plan/ — the 14-task plan (dag.json with acceptance criteria and dependencies), spec.md and architecture.md.
- acceptance/ — locked Playwright acceptance tests for those tasks: the binding API/UI contract. Do not weaken or delete any assertion. If a test is impossible only because of a file-path bug (resolving from process.cwd()), fix only that path line and say so in the commit.
- repo/ — current code (dev branch of github.com/AdityaEvilIncorporated/tableos) with the finished skeleton, docs/RUNTIME.md (how the app runs, env vars, DB roles, seed contract) and docs/design/ (UI design: DESIGN.md, design-tokens.css, 16 HTML mockups).
- START_HERE.md — known pitfalls; read them.

How to work:
1. Set up: copy acceptance/tests/acceptance/* into repo/tests/acceptance/ (the repo already has the skeleton test and fixtures; keep the newer copy of a file if they differ, preferring the one that resolves paths with __dirname), install deps, run PostgreSQL 15 locally, create the DB roles exactly as docs/RUNTIME.md says, and make the skeleton's unit tests and skeleton acceptance tests pass first.
2. Follow plan/dag.json in dependency order. Run independent tasks in parallel (use sub-agents if you have them), each on its own git branch, merging into dev only when its unit tests AND its acceptance tests AND all earlier tasks' acceptance tests pass. Commit small, with clear messages, as a human developer would (no AI mentions in commits or files).
3. UI: build every screen to match docs/design (tokens as CSS variables, bundle the Public Sans font locally via @fontsource, keyboard shortcuts from DESIGN.md, 360 px mobile without sideways scroll, WCAG AA). The brief's exact texts and the acceptance tests win if a mockup differs.
4. The 14 tasks already cover the full brief: skeleton (done), schema-seed, escpos, go-live, auth-roles, menu-tables, control-center, orders-kot, qr-ordering, billing-payments, print-jobs, shifts-reports, hub (Electron Windows app with offline SQLite, waiter phones on local Wi-Fi, network printing) and hub-sync (idempotent sync, suspension relay, backups/restore, replacement PC, installer). Parallel groups once their dependencies are merged: {schema-seed, escpos, go-live}, then {control-center, orders-kot}, then {billing-payments, qr-ordering}, then {print-jobs, shifts-reports}. Build the Windows installer on GitHub Actions windows-latest (commit package-lock.json). go-live must never deploy anything without an explicit billing account and project. After all 14: harden (accessibility, 360 px, error texts, offline cases) and check every item of the brief is covered.
5. Keep a PROGRESS.md at the repo root: what is done, test status, what is next, open questions. Update it after every task.
6. At the end: all unit + acceptance tests green, README with setup/run/test/release instructions, the owner hardware test checklist and release checklist from the brief, and a short summary of anything not finished.

Never put secrets or real customer data in the repo. Money is integer paise. GST: CGST + SGST shown separately; invoice numbers consecutive per outlet and financial year.
```

---

## If you use Claude Code cloud sessions (claude.ai/code, phone, Desktop app)

- The VM is Ubuntu 24.04 with Node 22, PostgreSQL 16 (pre-installed, not running: `service postgresql start`) and Chrome at `$CHROME_PATH`. PostgreSQL 16 is fine for this project.
- Playwright: if browser downloads are blocked, run tests with the system Chrome (`use: { channel: 'chrome' }` or `launchOptions.executablePath: process.env.CHROME_PATH`) — only in a local override config, never by editing locked tests — or allow the Playwright CDN in the environment's network settings.
- Put this package in the repo on branch `claude-build` (folder `build-kit/`), work on branches off `claude-build`, and merge into `claude-build`; the owner merges to `dev`/`main` later.
- Parallel work: one cloud session per parallel group (see step 4 of the prompt), each told which tasks it owns and which branch to use.

## Test helper fix (already applied in this package)
`tests/acceptance/fixtures/api.ts` → `loadApp()` now resolves candidates from the `tests/acceptance` folder (`path.resolve(__dirname, '..', c)`), so `../../src/...` lands in the repo's `src/`. Use this version of the helper. If the tests run as ES modules and `__dirname` is undefined, replace it with `path.dirname(fileURLToPath(import.meta.url))` — that is the only change allowed; never touch assertions.
