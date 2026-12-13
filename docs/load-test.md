# Load test

Can one TableOS server and database carry 50 restaurants with 20 tills each through a busy day? Run on 13 Dec 2026, on the
`feat/db-c5-health` branch.

## How to run it

```
npm run db:seed-load -- --restaurants 50 --tills 20 --orders-per-till 40   # load data + tmp/load-tills.json
npm run build && npm start                                                  # the server under test
npm run load:run -- --url http://127.0.0.1:3000 --rounds 4 --think-ms 20000 # realistic pace
npm run load:run -- --url http://127.0.0.1:3000 --rounds 3                  # burst: every till at once, no pause
```

On staging, point `DATABASE_URL` at the staging database for the seed and `--url` at the staging service. Never against production:
both scripts refuse to run with `NODE_ENV=production`.

- **Load data** (`tools/load/seed-load.ts`): 50 restaurants (`L001` to `L050`), each with one outlet, 20 tills, 40 tables,
  a 30-item menu, an owner and 4 cashiers, plus one past business day of 40 closed orders per till: **40,000 orders and bills,
  about 80,000 bill lines** with kitchen tickets, payments and gap-free invoice numbers. Took 26 s. The nightly data checks pass
  on it (`npm run db:backup -- integrity`: 53 restaurants, 0 problems, 8 s).
- **Each till** (`tools/load/run.ts`) signs in with a cashier PIN, then repeats: list tables, add an item to one of its two
  tables, issue the bill, take cash or UPI. Four requests per bill.

## Setup

Everything on one machine: 4 vCPU (Xeon 2.3 GHz), 15 GB RAM, PostgreSQL 16 with default settings, one Node 22 server process
(app pool 6 connections, owner pool 3), and the load generator. Production runs up to 4 Cloud Run instances on a separate Cloud
SQL instance, so these numbers are a floor, not a ceiling.

## Results

### Realistic pace: 1,000 tills, each bill 10 to 30 s apart, random start

4,000 bills in 133 s: **1,807 bills a minute, 0 errors.**

| Step | p50 | p95 | p99 | max |
|---|---|---|---|---|
| Sign in with PIN | 151 ms | 303 ms | 343 ms | 382 ms |
| List tables | 5 ms | 197 ms | 267 ms | 335 ms |
| Add item | 8 ms | 203 ms | 273 ms | 337 ms |
| Issue bill | 15 ms | 394 ms | 518 ms | 600 ms |
| Take payment | 9 ms | 372 ms | 500 ms | 570 ms |

### Burst: all 1,000 tills at once, no pause

3,000 bills in 37 s: **4,875 bills a minute, 0 errors**, but slow: p95 of 6.4 s to issue a bill and 8.3 s to list tables,
10 s to sign in. Requests queue for the 6 app connections, and the 20 tills of an outlet take turns on the outlet's invoice
counter (one row lock per bill, which is what keeps invoice numbers gap-free).

## What it means

- **A busy day is far below this.** 50 restaurants × 20 tills doing 400 bills each is 20,000 bills a day; if a quarter fall in the
  peak hour that is about 83 bills a minute. The realistic run carried 21 times that with every step under 0.6 s at p99.
- **No errors and no data problems** under either load: every bill paid, invoice numbers continuous (data checks pass after
  the runs), no statement timeouts (15 s) hit.
- **The database is not the limit at this size.** 53,000 bills and 93,000 bill lines take 170 MB. The day's history adds
  about 3 MB per restaurant.
- **Where it would break first:** many tills of one outlet billing in the same instant (the counter lock) and the per-instance
  connection pool. Cloud Run's 4 instances give 24 app connections against Cloud SQL's 50. Past that, add a pooler
  (database-plan.md section 10) before raising instances.
- **PIN sign-in is the most expensive request** (PIN hashing). It happens once per cashier change, not per bill.

## Next time

- Run the same scripts against staging (Cloud Run + Cloud SQL) before launch and add a row to the tables above.
- Add the QR ordering and Windows app sync paths to the runner when those outlets grow.

Raw results of the runs above: `tmp/load-result-1.json` (burst) and `tmp/load-result-3.json` (realistic) when run locally; the
directory is not committed.
