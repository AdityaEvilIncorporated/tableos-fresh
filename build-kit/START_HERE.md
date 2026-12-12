# TableOS: fresh build kit

TableOS is a restaurant POS for India. It covers QR ordering, kitchen tickets (KOT), GST bills, payments, printing, shifts and reports, a control center, and an offline Windows outlet hub.

This kit is built from scratch in a new repository. No earlier code is used.

## What's in this folder

| Path | What it is |
|---|---|
| `tableos-brief.md` | The product brief: what to build and for whom. This is the source of truth. |
| `plan/spec.md` | The detailed functional spec. |
| `plan/architecture.md` | The suggested architecture (stack, data model, hub/cloud split). |
| `plan/tasks.md` | The 14 build tasks in dependency order. |
| `design/` | The visual design: `DESIGN.md`, design tokens, base CSS and HTML mockups of every main screen. The UI must match these. |
| `reference/acceptance-tests/` | Example end-to-end tests from an earlier plan. Use them as a **checklist of behaviour**, not as locked files: rewrite them to fit your own code layout. Ignore anything about `BS_REPO_ROOT`. |

## Rules

- Work on feature branches named `feat/<task>`. Merge into `main` only when the task's tests and all earlier tests pass.
- Write unit tests and Playwright end-to-end tests for every task.
- Keep `PROGRESS.md` at the repository root. It has a table with these columns: task, branch, status, tests, and notes/blockers.
- Write commits the way a human developer would. Don't mention AI anywhere in commits or files.
- Secrets never go in the repo. Use `.env.example` with placeholder values.
- The go-live/deploy tooling must never deploy without an explicit billing account and project.
- In cloud sessions, PostgreSQL 16 is already installed; start it with `service postgresql start`. Chrome is at `$CHROME_PATH`, so Playwright can use it if browser downloads are blocked.
- Build the Windows hub installer on GitHub Actions `windows-latest`, and commit the lockfile.

## Build order

Tasks in the same wave can run at the same time.

1. skeleton (repo, server, SPA shell, migrations, test harness, CI)
2. schema-seed | escpos | go-live
3. auth-roles, then menu-tables
4. control-center | orders-kot
5. billing-payments | qr-ordering
6. print-jobs | shifts-reports
7. hub, then hub-sync
8. Hardening: accessibility, 360 px screens, clear error texts, offline cases. Then check every item in the brief is covered.
