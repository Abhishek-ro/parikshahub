# Operations

How to run it, watch it, and fix it when it breaks. Everything here is local. There is no deployment.

## Run it

You need Docker Desktop. Node 22 is only needed to run the scenario runner, the tests or the load test from your own shell.

```
npm install
npm run stack:up          # builds the image, starts everything, waits until healthy
npm run scenarios         # runs the scenario runner against it (a few minutes)
npm run stack:down        # stop, keep the data
npm run stack:reset       # stop and wipe all volumes
```

The runner refuses to start on a system that already has allocation runs or answer keys. Run `npm run stack:reset` and then `npm run stack:up` before a second run.

Do not run the stack and `npm test` together. They share the same Postgres and Redis. Stop the stack first.

| Port | What |
|---|---|
| 3001 | registration API |
| 3002 | allocation API |
| 3003 | scoring API |
| 3004 | results API |
| 3005 | notifications API (receipts, departments, audit) |
| 4001 | simulators (payment gateway with control endpoints) |
| 4002 | simulators (messaging vendor and department receiver with control endpoints) |
| 5173 | role pages (`npm run web`, runs on the host, not in Docker) |
| 5432 | Postgres |
| 6379 | Redis |
| 8333 | S3 store (SeaweedFS) |

If a port is taken (for example a `npm run dev:*` server left running), `docker compose up` fails for that service. Stop the other process first.

### Containers

Every API and every worker kind is its own container, all from one image (`parikshahub-app`). The command decides what runs: `node dist/src/launch.js services/<service>/<entrypoint>`.

| Container | Runs | Port | Memory limit |
|---|---|---|---|
| postgres | one database and one login per service | 5432 | 384 MB |
| redis | streams and queues, AOF every second, 192 MB max, no eviction | 6379 | 256 MB |
| s3 | SeaweedFS | 8333 | 384 MB |
| migrate | one shot, runs all migrations, exits | | 192 MB |
| sims | payment gateway, messaging vendor and department simulators | 4001, 4002 | 160 MB |
| registration | API | 3001 | 160 MB |
| registration-worker | outbox relay, payment sweeper, refund sender, event consumers | | 160 MB |
| allocation | API | 3002 | 320 MB |
| allocation-worker | outbox relay, event consumers | | 192 MB |
| allocation-cards | admit card worker (BullMQ) and its requeue sweeper | | 256 MB |
| scoring | API | 3003 | 192 MB |
| scoring-worker | outbox relay, event consumers (cards, attendance) | | 192 MB |
| scoring-scan | sheet reading worker (BullMQ) and its requeue sweeper | | 192 MB |
| scoring-score | scoring, normalisation and key revision loop | | 256 MB |
| results | API | 3004 | 192 MB |
| results-worker | outbox relay, consumers, announcer | | 192 MB |
| notifications | API (receipts, departments, audit) | 3005 | 160 MB |
| notifications-worker | outbox relay, consumers, sender, department pusher | | 192 MB |

The limits are caps, not reservations. They add up to about 3.8 GB, which is more than my Docker Desktop budget of about 3 GB, so I set Node's heap lower than each cap and counted on the real use being much less. On a Linux VM each idle Node process used about 75 MB, so the whole stack idle should be around 1.5 GB (postgres 275, s3 150, the Node processes about 1 GB). That is an estimate from the VM, I have not measured the split stack in Docker Desktop. If the laptop struggles, `docker compose stop` the workers you do not need for the scenario you are looking at.

To run more copies of a worker or kill one, see "Scaling or killing one worker" in the README. Workers have no health check, so `stack:up` does not wait for them. `docker compose ps` shows whether they run.

### Auth

Tokens are signed with `JWT_SECRET` (fake dev value in `.env.example`, the repo is public). To get a token for a role:

```
npm run token -- admin
npm run token -- reviewer
npm run token -- department
npm run token -- hub hub-1
```

A candidate token comes back from `POST /applicants`. Send it as `Authorization: Bearer <token>`.

## Settings that matter

| Variable | Default | What it does |
|---|---|---|
| `EXAM_FEE_PAISE` | 50000 | exam fee |
| `OBJECTION_FEE_PAISE` | 10000 | objection fee, and the refund amount |
| `GATEWAY_TIMEOUT_MS` | 3000 | how long we wait for the gateway before treating a call as unknown |
| `SWEEP_EVERY_MS` / `SWEEP_MIN_AGE_MS` | 5000 / 10000 | how often the payment sweeper runs and how old a pending payment must be |
| `NOT_FOUND_GRACE_MS` | 600000 | how long a payment the gateway has never heard of stays pending before it is failed |
| `ADMIT_CHUNK_SIZE` | 500 | cards per bulk job |
| `ADMIT_BULK_CONCURRENCY` / `ADMIT_URGENT_CONCURRENCY` | 2 / 2 | parallel jobs per lane |
| `ADMIT_PARALLEL` | 8 | cards rendered in parallel inside a job |
| `ADMIT_STALL_MS` / `ADMIT_REQUEUE_AFTER_MS` | 30000 / 60000 | when a stuck job is reclaimed, and when the sweeper re-adds jobs for cards that are still pending |
| `SCAN_CONCURRENCY` | 4 | parallel sheet reads |
| `SCAN_STALL_MS` | 30000 | when a stuck sheet read is reclaimed |
| `SCAN_MAX_ATTEMPTS` / `SCAN_BACKOFF_MS` | 4 / 1000 | corrupt read retries before quarantine |
| `SCAN_MAX_SHEET_BYTES` | 8 MB | upload size limit |
| `SCORE_BATCH_SIZE` / `SCORE_LANES` | 500 / 2 | scoring batch and parallel loops |
| `SCORE_RUN_ATTEMPTS` | 5 | tries before a revision run is marked FAILED |
| `RESULTS_ANNOUNCE_POLL_MS` | 500 | how often the announcer looks for a revision whose time has come |
| `LOOKUP_MAX_MISSES` / `LOOKUP_MISS_WINDOW_SECONDS` | 10 / 900 | wrong tries allowed per roll number on the public lookup, and how long they are remembered |
| `ATTENDANCE_LATE_AFTER_MS` | 3600000 | how old a scan must be, when it arrives, to be marked late |
| `NOTIFY_SMS_PER_SECOND` / `NOTIFY_WHATSAPP_PER_SECOND` | 50 / 50 (60 in Docker) | our own send rate per channel, per process. 0 means no limit. |
| `NOTIFY_MAX_ATTEMPTS` | 6 | tries on one channel before moving to the next. A vendor 429 does not count. |
| `NOTIFY_BACKOFF_BASE_MS` / `NOTIFY_SEND_TIMEOUT_MS` | 500 / 3000 | first retry delay (doubles up to 30 s) and how long to wait for the vendor |
| `NOTIFY_RECEIPT_TIMEOUT_MS` | 60000 (8000 in Docker) | no delivery receipt by then moves the candidate to WhatsApp |
| `NOTIFY_CLAIM_TIMEOUT_MS` | 30000 | a message claimed by a worker that died is taken back after this |
| `DEPT_MAX_ATTEMPTS` / `DEPT_BACKOFF_BASE_MS` / `DEPT_TIMEOUT_MS` | 8 / 500 / 3000 | department push retries |
| `VENDOR_URL`, `VENDOR_SECRET`, `DEPARTMENT_SECRET` | sims:4002, dev secrets | where the vendor is and the secrets for receipts and department signatures |
| `ADMIT_CRASH_AFTER`, `SCAN_CRASH_AFTER`, `SCORE_CRASH_AFTER` | 0 (off) | kill the worker after this many items. Only for crash tests. |

## Watching it

- **Health:** `GET /health` on every service. Docker uses it. `docker compose ps` shows it.
- **Logs:** `docker compose logs <service>`. JSON lines (pino) with a `traceId`. The same trace id is on the request, the jobs and the events it caused, so `docker compose logs | findstr <traceId>` follows one thing across services.
- **Audits:** each service has one or more audit endpoints that check its own invariants against its own database and return `ok` plus lists of offending ids. Use an admin or ops token.

| Endpoint | Checks |
|---|---|
| `GET :3001/admin/audit/fees` | one charge per applicant, status agrees with the payments |
| `GET :3001/admin/audit/refunds` | refund without an upheld objection, upheld with no refund, wrong amount, duplicate refund events |
| `GET :3002/admin/audit/allocation` | seat limits, one seat each, special seats |
| `GET :3002/admin/audit/admit-cards` | one ready card per version, cards match seats |
| `GET :3003/admin/audit/scans` | duplicate sheets, review items on the wrong sheet, unknown roll numbers, stuck RECEIVED sheets, sheets read for a roll that is marked absent |
| `GET :3003/admin/audit/scoring` | mark arithmetic, no sheet on an old key, normalisation current, open and failed runs |
| `GET :3003/admin/audit/objections` | rulings without a fee, two ruling events |
| `GET :3004/admin/audit/results` | published rows agree with the staged scores and ranks |
| `GET :3002/admin/audit/attendance` | records with the wrong applicant, clean records that are not at the candidate's seat |
| `GET :3005/admin/audit/notifications` | messages stuck sending, sent without a vendor reference, failed SMS with no WhatsApp row, a department missing the latest revision, a department that got revisions out of order |

- **Alerts** (there is no pager, these are events and rows to look at): `SheetQuarantined`, `SheetScoringFailed`, `RevisionRunFailed`, `RefundFailed`, `PaymentDisputed`, `NotificationGaveUp`, `DepartmentNoticeFailed`, and any message in a `dlq.<group>` or `parked.<group>` stream.
- **Dead letters:** `docker compose exec redis redis-cli XRANGE dlq.allocation - +` (same for the other groups).

## When something breaks

| What happened | What to do |
|---|---|
| A worker container died | `docker compose start <worker>` (or `restart`). Messages the dead consumer had read but not finished are taken over by a consumer in the same group after 30 seconds idle, and go to `dlq.<group>` only after 5 tries. Stuck card jobs are reclaimed after `ADMIT_STALL_MS`. The scoring loop just continues because the database holds the work. Nothing is lost. |
| A sheet is in the review queue with reason `ABSENT_CANDIDATE` | The roll number was marked absent by an attendance batch, so the sheet is not read as a normal one. `GET :3003/admin/review` shows it. If the candidate really sat the exam: `POST :3003/admin/review/<id>/release` (optional `{"note":"..."}`). That reads the sheet, scores it and marks the roll present. If the sheet is not theirs: `POST :3003/admin/review/<id>/reject`. To enter it by hand: `/resolve`. Normalisation and publication wait until it is dealt with. |
| Redis was wiped or restarted without its data | Queues are rebuilt by sweepers: pending cards after `ADMIT_REQUEUE_AFTER_MS`, `RECEIVED` sheets the same way. Streams are empty, so events that were not consumed yet are not delivered. The outbox still has them. To send them again: `UPDATE outbox SET published_at = NULL WHERE id > <last good id>` in that service's database. Consumers skip what they already applied. I have not tried this on a real incident. |
| Payment gateway is down | Payments stay PENDING. The sweeper keeps asking. Nobody can start a second attempt while one is pending, on purpose. |
| A payment is DISPUTED (callback and query disagree, or a late success on a failed payment) | An admin looks at the gateway and calls `POST :3001/admin/payments/<id>/resolve-dispute` with `{"outcome":"SUCCEEDED"}` or `FAILED`. |
| A refund is FAILED | The gateway refused it. Nothing retries it. Needs a person. |
| A sheet is QUARANTINED | The file cannot be read. Reject it with `POST :3003/admin/sheets/<id>/reject`, or have the hub upload a good copy. Normalisation waits until it is gone. |
| Scoring shows `WAITING_FOR_SHEETS` | `GET :3003/admin/revisions` has the reason in `detail`. Usually a sheet in review, quarantine, or one that could not be scored. |
| Results staging is refused | The error says which rule: a key run still open, normalisation not current, scores still arriving, publish time in the past. |
| A published result was wrong | Never edit it. Stage a new revision with a later publish time and a reason. Old revisions stay. |
| A `parked.<group>` stream has messages | A consumer met an event version newer than it understands. Nothing is lost. Deploy the consumer that knows the new version, then `npm run parked -- list` and `npm run parked -- replay <group>`. Replayed events arrive after the ones that came in meanwhile. |
| A merit list looks wrong | `GET :3004/admin/results/revisions/<n>/rebuild` (admin or ops) recomputes ranks from the staged scores and lists up to 20 rows that differ from what is stored. If something differs, stage a new revision from the same scores with `rebuildOf: <n>` in the body, a reason and a later publish time. The old revision stays. |
| A candidate is locked out of the lookup | They got 10 wrong tries. It clears by itself after 15 minutes. To clear it now: `docker compose exec redis redis-cli DEL lookup-miss:<rollNo>`. |
| Candidates say they got no message | `GET :3005/admin/notifications/applicants/<applicantId>` lists every message for that person with its status and the vendor reference. `SKIPPED` means no phone number on file. `FAILED` on both channels also raises `NotificationGaveUp`. |
| The vendor is down or limiting | Nothing to do. Rows stay PENDING and are retried with a growing delay. 429 does not use up tries. `GET :3005/admin/notifications/summary` shows the counts. |
| A department did not get a revision | `GET :3005/admin/departments/deliveries?revision=<n>`. A FAILED row is retried with `POST :3005/admin/departments/<id>/deliveries/<n>/retry`. A department that was down for several revisions only gets the newest one, on purpose. |
| Attendance looks wrong | `GET :3002/admin/attendance/conflicts` lists records flagged for the wrong centre, an unknown roll or no seat, and rolls scanned at more than one centre. |
| Dead letter stream has messages | Read them, fix the cause, then re-add the message to the source stream by hand. There is no tool for this. |
| Tests or runner fail because of leftover data | `npm run stack:reset`. |

## Results day and admit card day

This is the plan I would follow. It is not tested at 9 lakh, only the pieces are (see solution.md sections 7 and 8).

**What the load looks like.** Admit card day is mostly writes and file generation: 9 lakh PDFs, then a burst of downloads. Results day is almost all reads on one route, the lookup, plus one bulk send to every candidate and every department at the publish minute.

**What scales and how.**
- The lookup is one primary key read behind a clock check. Run more `results` containers behind a load balancer, then a read replica. Nothing in it is per instance except the wrong guess counter, which lives in Redis.
- Admit cards: add `allocation-cards` containers. Work is chunks of 500 on a queue, an urgent re-issue has its own queue and is not stuck behind the bulk run.
  - Measured: in the scenario runner one card worker made 240 cards in about 46 to 49 s on two runs, so about 5 cards a second (4 to 5, because the runner only polls and kills that worker once during the batch, and the time it was down is taken off). That ran on a laptop with the whole stack, the runner and its downloads on the same machine.
  - This is the slowest part I measured. At that speed 9 lakh cards take about 50 to 60 hours on one worker. That figure is plain division, an estimate and not a test at 9 lakh.
  - To finish in about 6 hours you need roughly 8 to 10 workers if the speed adds up in a line. I did not measure more than one worker. Postgres or the object store may become the limit before that, so run a trial with a few thousand cards and several workers before admit card day.
- Sheet reading and scoring: add `scoring-scan` and `scoring-score` containers. They share work with `FOR UPDATE SKIP LOCKED` and the job rows in Postgres.
- Notifications: add `notifications-worker` containers. The vendor rate limit is the real ceiling, see below.

**What breaks first, in my order of worry.**
1. Postgres connections and CPU on the results database during the lookup spike. Put a pooler in front and a read replica for the lookup.
2. The messaging vendor. If it allows 60 messages a second, 9 lakh results messages take about 4 hours. The queue drains in order of age and a 429 does not use up tries. Candidates can see their result on the site long before the last SMS is out, that is the point of keeping the lookup separate from the send.
3. Redis. It is one instance. If it dies, nothing is lost (the outbox and the job rows are in Postgres) but streams stop until it is back.
4. Normalisation. It is one transaction over all sheets today. At 9 lakh it needs to run per shift in chunks, which I did not build. Do it well before result day, not on it.
5. The payment gateway on the fee days. That is outside our control.

**How queues drain.** An event is written with the change, copied to Redis by the relay, and applied by each consumer once. If a consumer is slow the stream just gets longer, nothing is dropped. Redis keeps pending messages per consumer, another consumer takes over idle ones, and after 5 failed tries a message goes to `dlq.<group>` and raises an alert. Admit card chunks and sheet reads are BullMQ jobs with a database row behind them, and a sweeper re-adds a job that Redis lost.

**How marks and money stay correct.** Keys, scores, normalisations and published results are append only and a database trigger refuses edits. A correction is a new revision, never an update. The publish minute is checked on every lookup against the injected clock, so a candidate cannot see a result early even if a cache or a replica is ahead. Every payment and refund has a fixed idempotency key, so a retry or a repeated event cannot charge or refund twice. The audits recompute these from the raw rows.

**What to watch, and when to act.** I did not build a metrics stack. Today the audits and events above are what exist. This is what I would alert on:

| Signal | Where it comes from | Act when |
|---|---|---|
| Lookup latency and 5xx | proxy or load balancer logs, not in this repo | p95 over 500 ms for 5 minutes, or any 5xx burst |
| Consumer lag | `XINFO GROUPS ev.<service>` (lag and pending) | lag growing for 5 minutes, or pending that does not fall |
| Dead letters and parked events | `XLEN dlq.<group>`, `XLEN parked.<group>` | any message |
| Result not announced | `GET :3004/admin/results/revisions`, look at `announcedAt` after the publish minute | `announcedAt` still null a minute after `publishAt` |
| Sheets stuck | `SheetQuarantined`, `SheetScoringFailed`, `WAITING_FOR_SHEETS` revision | any, before normalisation day |
| Money | `PaymentDisputed`, `RefundFailed`, fees and refunds audits | any |
| Messages | `NotificationGaveUp`, `DepartmentNoticeFailed`, notifications audit | gave up rate above 1%, or any department failure |
| Database | connections and CPU from the host | connections over 80% of the limit |
| Redis | memory against the 192 MB cap (`noeviction`) | over 70% |

**Rough monthly cost.** These are my guesses from list prices as I remember them, not looked up and not quoted. For the month around results: managed Postgres with a read replica about Rs 40,000 to 60,000, managed Redis about Rs 8,000, six to ten small app instances about Rs 30,000 to 50,000, object storage for about 100 GB of cards and 300 GB of scans about Rs 3,000, a load balancer and logs about Rs 10,000. That is roughly Rs 1 to 1.3 lakh. The messages cost more than the servers: 9 lakh candidates and about three messages each (admit card, result, a retry or WhatsApp fallback) at Rs 0.15 to 0.25 per SMS is about Rs 4 to 7 lakh, and WhatsApp costs more per message. If the sums matter, ask the vendor for the real price first.

## Controlling time

The services read the clock offset from the Redis key `clock:offset_ms` about every 500 ms. To make the system think it is two minutes later:

```
docker compose exec redis redis-cli SET clock:offset_ms 120000
```

Set it back to 0 afterwards. The scenario runner does this itself and resets it when it finishes. Business time (the publish minute, application time, event timestamps) uses this clock. BullMQ delays and TTLs use real time.

## Recovery and what is the truth

- Postgres is the truth for each service. Redis is not.
- Outbox rows and the append-only tables (keys, scores, normalisations, results) are never deleted or edited. Triggers refuse it. That protects against bugs. It does not protect against someone with the database owner login.
- There are no backups configured. Volumes are `pgdata`, `redisdata`, `s3data`. For real use you would back up Postgres and the S3 bucket.

## Security notes

- All secrets in the repo are fake dev values.
- Gateway callbacks are checked by signature on the raw body.
- Every route checks a role. A candidate token only opens that candidate's own data.
- The public lookup gives the identical 404 (`not_found`) for a wrong date of birth and for a roll number that does not exist. Before anything is published it gives a different 404 (`not_published`) that says nothing about the candidate.
- Wrong tries on the lookup are counted per roll number in Redis (`lookup-miss:<rollNo>`). Only `not_found` answers count. At the limit the lookup answers 429 with `Retry-After`, even for the right date. If Redis does not answer, the lookup is let through and a warning is logged, because a Redis outage should not stop candidates seeing their result.
- The cost of that limit: anyone who knows a roll number can lock that candidate out for the window by guessing wrong. There is no limit per IP address. That belongs in the proxy or CDN in front, which this repo does not have.
- Not done: per IP limits, token expiry beyond 24 hours (7 days with `npm run token`), real login, TLS.

## Using AI

This section is about how I built this, because the brief asks for it.

**What I used it for.** I used Claude (Anthropic) for almost all of it: the plan and decision records, the code, the tests, the scenario runner, the Docker setup and these docs. Claude worked in my repository, and I ran the commands on my machine and pasted the results back. I did not write most of the code by hand.

**What I decided.** The scope (the minimum scenarios first, then the extras that were cheap), the order of work, and what to leave out. I also took the open questions in the brief and made the calls in `decisions.md`. Five of those decisions were never confirmed by anyone else, they are listed at the top of that file and in solution.md section 6.

**How I checked it.** I did not trust code just because it looked right.
- Every slice had tests that I ran and committed before the next one. 232 tests at the end (219 first, then 11 random sequence tests for allocation and uploads, then the tests for the reason a candidate sees when marks change).
- A random test runs hundreds of random operations with duplicated, late and reordered events, then checks every invariant by recomputing marks and ranks independently.
- I broke the code on purpose (clock gate, tie-break, refund key, inbox dedupe, grace period, dropped question marking) to see if the checks notice. The random test missed some of them completely and caught others on only a few seeds. The full list is in solution.md section 9.
- The scenario runner runs against the real Docker stack and checks the gateway's own ledger, not only our database.
- A load test on 9 lakh rows. It showed the lookup used two queries on the hot path, and it now uses one.

**What went wrong on the way.**
- The first version of the runner reissued an admit card before the first card existed. The service correctly ignored it. The runner was wrong, not the service.
- The first runner pass on my laptop died with a connection reset from Docker Desktop on Windows. The services were fine. The runner now repeats a request and reports how many it repeated.
- A leftover dev server on port 3004 stopped the results container from starting.
- On Windows a file rename in the local object store failed when another process had the file open. The store now retries the rename.

**Where I would not trust it yet.** Anything I list under "not measured" or "not built" in solution.md. Also the five assumptions above.
