# ParikshaHub

Backend for a big entrance exam: 9 lakh applicants, 450 centres, 3 shifts. It takes the application and the fee, seats every candidate, makes admit cards, reads scanned answer sheets, scores and normalises the marks, handles objections and refunds, and publishes results at an exact minute.

This is a take-home for Algohire. I built it as five small services that talk through events, not one big app. Everything runs locally in Docker.

- Live URL: none. The organisers said a live link is not needed.
- Video: https://www.loom.com/share/bd5cdf5bab144f9595ad3504b97ba8ff

Start with `docs/solution.md`. It says what is built, what is not, and what I measured.

## What you need

- Docker Desktop (give it at least 3 GB of memory)
- Node 22 and npm

## Run it

```
git clone <this repo>
cd parikshahub
npm install
npm run stack:up
npm run scenarios
```

`stack:up` builds one image and starts Postgres, Redis, an S3 store, the simulators, the five services and eight workers, each in its own container. The first build takes a few minutes. It waits until the APIs are healthy.

`npm run scenarios` then plays a whole exam through the real APIs: 240 applicants, payments with faults, allocation, a centre cancelled, admit cards, scanned sheets (some corrupt), answer keys and a key revision, normalisation, results at a set minute, objections and refunds. It prints a line per check and ends with how many passed. It takes a few minutes on my laptop with the default 240 applicants (283 s on my last run, which includes the container kills). It needs a clean stack, so run `npm run stack:reset` and `npm run stack:up` again before a second run.

Options: `npm run scenarios -- --seed 2 --applicants 100`. The runner also kills real containers during the run (the admit card worker in the middle of the bulk run, the score worker in the middle of a rescore, and all scoring services while results are being looked up). It does that with `docker compose` from the folder you start it in, and it prints SKIPPED for those steps if the docker CLI or the running stack is not reachable (for example inside the runner container). Pass `--no-chaos` to turn them off. The runner registers the department webhooks at `http://sims:4002`, which is how the containers see the simulator. If you run the services outside Docker, set `DEPARTMENT_WEBHOOK_BASE=http://localhost:4002` first.

There is also a `scenarios:docker` script that runs the same thing inside a container. I have not run that one on a fresh machine, the host version is the one I tested.

Stop it with `npm run stack:down`. `npm run stack:reset` also deletes the data.

| Port | Service |
|---|---|
| 3001 | registration (applicants, fees, refunds) |
| 3002 | allocation (centres, seats, admit cards) |
| 3003 | scoring (sheets, keys, marks, objections) |
| 3004 | results (lookup, merit list, publishing) |
| 3005 | notifications (sms, whatsapp, pushes to departments) |
| 4001 | payment gateway simulator |
| 4002 | messaging vendor and department simulator |

## Scaling or killing one worker

Every worker runs in its own container from the same image (`registration-worker`, `allocation-worker`, `allocation-cards`, `scoring-worker`, `scoring-scan`, `scoring-score`, `results-worker`, `notifications-worker`). The five APIs are separate containers too. Workers have no ports, so you can run more copies:

```
docker compose up -d --scale scoring-score=3
docker compose ps
```

Each copy joins the same Redis consumer group or the same queue, so they share the work. Each one gets its own consumer name (host name and process id), so Redis does not mix them up. Go back with `--scale scoring-score=1`.

To see that nothing is lost when one dies:

```
docker compose kill scoring-score
docker compose start scoring-score
```

What a stopped worker leaves behind is taken back by the sweepers and by Redis reclaiming idle messages, see `docs/operations.md` ("When something breaks"). Two copies of `registration-worker` both run the payment sweeper, so the gateway can be asked about the same payment twice. The answer is applied once, it is only a wasted call. The APIs have ports, so scale them behind a proxy, not with `--scale` as is.

This split layout is what `npm run stack:up` starts, and the full runner passed against it in Docker Desktop on Windows (139 of 139 checks).

## Web pages

```
npm run web
```

Then open http://localhost:5173 with the stack running. There is one plain page per role: candidate (register, pay, seat, admit card, objection, refund), hub (open a batch, upload scanned sheets), reviewer (review queue, rulings), admin (centres, allocation, cards, keys, normalisation, results, audits) and results (public lookup, merit list). Every box sends one request to a real API and shows the raw answer, so nothing on the pages has logic of its own.

There is no login. Each page has a token bar at the top. The candidate page makes its own token when you register. For the other pages run `npm run token -- <role>` and paste the result. The first page has the list.

I tested the pages by driving them in a simulated browser against the running stack, from registering and paying through to results and a refund. I have not tried them in a real browser, so the look of them is unchecked.

## Calling the APIs

Most routes need a token. A candidate token comes back from `POST /applicants`. For the other roles:

```
npm run token -- admin
npm run token -- reviewer
npm run token -- department
npm run token -- hub hub-1
```

Send it as `Authorization: Bearer <token>`. The full route list is in `docs/openapi.yaml`.

There is no login screen. These are the demo logins, one per role. Each prints a signed token that lasts 7 days.

| Role | Command | Can do |
|---|---|---|
| candidate | comes back from `POST /applicants` | own application, payment, seat, admit card, objection, refund |
| hub | `npm run token -- hub hub-1` | upload sheets and attendance for hub `hub-1` only |
| reviewer | `npm run token -- reviewer` | review queue, rulings on objections |
| admin | `npm run token -- admin` | centres, allocation, keys, normalisation, results, audits |
| department | `npm run token -- department` | read a merit list |
| ops | `npm run token -- ops` | read only audits and summaries |

If a service gets an event with a version newer than it understands, it parks it instead of failing. Look at them with `npm run parked -- list` and put them back with `npm run parked -- replay <group>` once the new code is running.

## Tests

The tests need Postgres and Redis on localhost and they share them with the stack, so stop the stack first.

```
npm run stack:down
npm run infra:up
npm test
```

232 tests in 23 files. Three random test files: one fires duplicated, late and reordered events at the system and checks every invariant after each run, one runs random allocation, rerun and centre cancellation sequences and checks seats after every step, and one runs random hub uploads (dropped connections, resumes, repeated and re-labelled batches) and checks every sheet is stored once and scored once. There are also tests that kill a worker halfway and check nothing is lost. `npm run typecheck` checks the types.

## Load test

The result lookup is the busy path on results day. The load test seeds 9 lakh results into a separate database and hits the lookup with k6.

```
npm run infra:up
npx tsx loadtest/seed.ts 900000
RESULTS_DB_URL=postgres://results:results@localhost:5432/results_load npm run dev:results
k6 run loadtest/lookup.k6.js
```

Run the last two in separate terminals. In PowerShell set the variable first: `$env:RESULTS_DB_URL='postgres://results:results@localhost:5432/results_load'` and then `npm run dev:results`. Numbers and what they do not prove are in `docs/solution.md` section 7.

## Where things are

| Path | What |
|---|---|
| `src/services/registration` | applicants, fee payments, refunds |
| `src/services/allocation` | centres, seat allocation, admit cards |
| `src/services/scoring` | scan ingestion, review queue, keys, marking, normalisation, objections |
| `src/services/results` | staged revisions, publish at a minute, lookup, merit list |
| `src/services/notifications` | sms then whatsapp, receipts, pushes of each published revision to departments |
| `src/simulators` | the payment gateway and the messaging vendor / department simulators, with fault switches |
| `src/common` | outbox, inbox, stream consumer, clock, auth, tracing |
| `drizzle/<service>` | SQL migrations, one set per service |
| `scripts/scenarios.ts` | the scenario runner |
| `scripts/token.ts` | makes a token for a role |
| `web` | the role pages and the small server behind `npm run web` |
| `tests` | unit, integration and random tests |
| `loadtest` | seed script and k6 script |
| `docs` | the documents below |

## Documents

- `docs/solution.md`: what is built, how it fits together, invariants and how each is enforced and tested, scenario status 1 to 18, assumptions, measured numbers, limits
- `docs/events.md`: how events are delivered, every event and who uses it
- `docs/openapi.yaml`: all routes
- `docs/operations.md`: running it, settings, audits, what to do when something breaks, how I used AI
- `docs/decisions.md`: the plan I wrote before building. `solution.md` is the truth where they differ

## What is not built

Written out in `docs/solution.md` (sections 5 and 9). The main ones: scenario 14 sends every registered department a notice only (the brief has no model for posts or selection, so there is no per post routing), a message can still go out on both sms and whatsapp, the lookup limit is per roll number only (no per IP limit), no real event upcaster exists yet, nothing is deployed, and allocation, admit cards and normalisation were not measured at 9 lakh.

## Assumptions I made without confirmation

Five open questions in `docs/decisions.md` had no answer from anyone, so I built on my own defaults: round based allocation, the payment status query decides, unreadable sheets block normalisation and publication, population standard deviation, SMS then WhatsApp. They are listed in `docs/solution.md` section 6 so they are easy to change.
