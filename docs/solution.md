# ParikshaHub: solution

This is what I built, what I did not build, and why. The long planning notes and every decision record are in [decisions.md](decisions.md). When the two disagree, this file is the truth about what runs. The list of differences is at the bottom.

Everything here runs on one laptop with `docker compose`. Nothing is deployed. Numbers say which machine and which scale they came from.

## 1. What is built

Five services, two simulators, one scenario runner.

| Piece | What it does |
|---|---|
| registration | applicants, exam fee payments, waivers, objection fee payments, refunds, payment gateway callbacks |
| allocation | centres and slots, seat allocation runs, centre cancellation, admit cards (PDF + QR), QR verify |
| scoring | scan batches from hubs, sheet reading, review queue, answer keys and revisions, scoring, normalisation, objections and rulings |
| results | staged result revisions, merit list, clock gated public lookup |
| notifications | sms then whatsapp with receipts, rate limits and retries, push of each published revision to registered departments |
| simulators | payment gateway with fault switches, messaging vendor and department receiver with fault switches, scanning hub client with upload faults |
| scripts/scenarios.ts | drives the running system over HTTP, injects faults, checks every audit |
| web | plain pages, one per role (candidate, hub, reviewer, admin, results), started with `npm run web`. Each box sends one request to a real API and shows the raw answer. No login, you paste a token. |

Late offline attendance lives in the allocation service (it knows the seats). Sections 5, 6 and 9 say how scenarios 13, 14 and 15 were read and what is missing.

## 2. How it fits together

```
 candidate / admin / hub / department
            |  HTTP (signed tokens, roles)
            v
 +--------------+   +--------------+   +--------------+   +--------------+
 | registration |   | allocation   |   | scoring      |   | results      |
 | api + worker |   | api + worker |   | api + worker |   | api + worker |
 |              |   | + card worker|   | + scan worker|   |              |
 |              |   |              |   | + score worker|  |              |
 +------+-------+   +------+-------+   +------+-------+   +------+-------+
        |                  |                  |                  |
   own database       own database       own database       own database
        |                  |                  |                  |
        +---- outbox ------+---- outbox ------+---- outbox ------+
                           |
                  Redis Streams (ev.<service>)
            every consumer keeps an inbox table and
            skips an event it already applied
                           |
          BullMQ jobs (admit cards, sheet reads) on the same Redis
          S3 store (SeaweedFS) for PDFs and sheet files
```

- A fifth service, notifications, is not drawn. It only listens to the registration, allocation and results streams, keeps its own copy of name, phone and roll number, and talks to the messaging vendor and to department webhooks. Attendance is in the allocation box because the seats are there.
- Each API and each worker kind is its own container from one image (13 app containers). Workers have no ports and can be scaled or killed alone, see the README. The boxes above are logical, not containers.
- One Postgres container, but one database and one login per service. A service cannot read another service's data, even by mistake.
- State change and event are written in one database transaction (outbox). A relay copies rows to a Redis stream. A consumer applies an event and writes its inbox row in one transaction, so a repeated event does nothing.
- Jobs (card chunks, sheet reads) are BullMQ jobs, but the database row is the truth and a sweeper re-adds a job if Redis lost it.
- Time comes from one injected clock. The publish minute and the result gate use it. The runner moves it forward instead of waiting.

## 3. One candidate's path

1. Registers (`POST /applicants`). Gets a token. Fee waiver comes as a flag on the application.
2. Pays the fee. The gateway callback only triggers a status query. The query decides. Applicant becomes COMPLETE.
3. Allocation hears `ApplicationCompleted`, and an admin starts a run. The candidate gets a seat or an explicit UNALLOCATED flag.
4. Admit cards are made in bulk by chunk jobs. A photo update or correction goes through a separate urgent queue.
5. The hub scans the sheets and uploads them. Scoring reads them, sends doubtful ones to review, scores the rest against the answer key.
6. A key revision rescores only the sheets whose result changes, then normalises again.
7. An admin stages a result revision with a publish time. At that time the public lookup (roll number + date of birth) starts answering. Before it, every lookup is a plain 404. Once live, the answer also tells the candidate why the marks are what they are: the reason for the revision, the marks and rank of the revision before it, and the questions whose marks moved because of an answer key revision. The scoring service puts those question changes on each `CandidateScored` event, and the results service keeps them next to the staged score, so the lookup never needs to reach into the scoring database.
8. The candidate can object to a question (fee, ruling, refund once if upheld).

## 4. Invariants, where they are enforced, and what shows it

"Enforced" means what stops it even when the code above it is wrong.

| Rule | Enforced by | Shown by |
|---|---|---|
| One exam fee charge per applicant. Waived applicants pay nothing. | Partial unique index `one_live_exam_fee_per_applicant`. Idempotency key on the gateway create call. State only moves with `UPDATE ... WHERE status = <expected>`. | tests/registration/payments.test.ts. Runner scenario 1 compares against the gateway's own ledger. Random test. |
| A callback cannot be forged or applied twice. | Signature check on the raw body. Callback is only a hint to query. Event id dedupe. | payments.test.ts (access control and callback authenticity). |
| No centre shift is ever over its seat limit. One seat per applicant. | CHECK constraints on `slots` (allocated within seats, ground floor and scribe within their limits). One seat row per applicant. | tests/allocation, runner audit, random test. |
| Same input and same ordered runs give the same allocation. | Deterministic algorithm. Each run stores a hash of its input. A later run only touches applicants without a seat. | tests/allocation/algorithm.test.ts (random inputs), allocation test for reruns. |
| A card is made once per (applicant, version). Only the newest valid card verifies. | Unique (applicant, version). Fixed object key, so a retry overwrites. `WHERE status = 'PENDING'` flips. | admitcards.test.ts (including a worker that dies), runner admit card audit. |
| The same scan is stored once, whatever the hub does. | Unique (batch, sheet number) and unique content hash. Hash is computed by the server. | scan.test.ts, runner (resume, repeat, copy under a new batch id). |
| Every mark can be traced to a sheet, a key version and a normalisation version. No sheet is scored against an older key than the newest. | One score row per (sheet, key version). Append-only tables (triggers refuse UPDATE and DELETE). | scoring tests, scoring audit endpoint, runner recomputes every mark and rank by itself. |
| Results are not published unless every sheet is scored against the final key and the normalisation is current. | Staging checks it. Publishing is a clock check, not a job. | results.test.ts, random test, runner. |
| A published result never changes. A correction is a new numbered revision with a reason. | Triggers refuse changes to `results`, `staged_scores`, `norm_versions`. | results.test.ts. |
| Nothing is visible before the publish minute, and everything is visible at it. | Lookup asks the clock. No cache, no job. | results tests, runner (two seconds before and one second after), random test. |
| One refund per upheld objection, for the exact fee, never for a rejected one. | Unique objection id and unique payment id on `refunds`. Refund id is the gateway idempotency key. | refunds.test.ts, runner checks the gateway ledger, random test. |
| A candidate only sees their own data. A wrong date of birth or unknown roll number leaks nothing. | Role checks on every route. A wrong date and an unknown roll number give the identical 404. Ten wrong tries lock that roll number for 15 minutes. | access control tests in allocation and registration, tests/results/ratelimit.test.ts. |

## 5. Scenarios

"Runner" means the scenario runner against the real Docker stack. "Test" means an automated test with its own harness.

| # | Scenario | Status |
|---|---|---|
| 1 | Payment timeout and duplicate callbacks | Built. Test and runner (3 copies, late copies, dropped callbacks, slow gateway, failed first try). |
| 2 | Allocation for the whole applicant set | Built. Test and runner. 240 applicants in the runner, not 9 lakh. |
| 3 | Centre cancels | Built. Test and runner. Only that centre's candidates move. |
| 4 | Admit cards, worker killed halfway | Built. Test kills the worker. The runner also kills the real card worker container with SIGKILL while the bulk batch is half done, starts it again, and then checks that every seated candidate holds one READY card and the admit card audit is clean. It needs `docker compose` to be reachable from where the runner starts, otherwise it prints SKIPPED. |
| 5 | Photo update jumps the queue | Built. Test and runner. |
| 6 | Many downloads while generating | Built. Test and runner. |
| 7 | Hub upload resume and repeated batch | Built. Test and runner (connection drop, flipped bit, same batch twice, same sheets under a new batch). |
| 8 | Review queue for unreadable sheets | Built. Test and runner. |
| 9 | Objection and refund once | Built. Test and runner (double rulings, opposite ruling, slow refund answer). |
| 10 | Revised key and rescoring | Built. Test and runner. |
| 11 | Scoring worker dies during rescoring | Built in tests (a crash switch in the worker, killed part way, every sheet scored once). The runner kills the real score worker container just before the revised key arrives, holds it down for a few seconds while the revision is accepted, starts it again, and checks that the rescore finishes with no sheet on an older key and a clean scoring audit. The runner does not hit it in the middle of a batch, because the rescore of 240 sheets finishes in under a second. That case is only in the test. |
| 12 | Results at the minute, scoring stopped | Built. Test and runner. The runner stops all four scoring services, looks up 40 results while they are down (same answers as before), and starts them again. The candidate also sees why the marks are what they are: the reason, the earlier marks and rank, and the questions that moved. |
| 13 | SMS vendor limits and drops | Built on my reading of the title, see section 6. The notifications service writes one row per (candidate, notice, channel) before it sends, uses the row id as the vendor's client reference, and backs off on 429 without counting it as a failed try. A try that timed out is checked at the vendor before it is sent again. No receipt in time or a failed receipt moves the candidate from SMS to WhatsApp. Test (28 tests, fake vendor) and runner (real vendor simulator that limits, drops, fails and loses answers). |
| 14 | Corrected revision to departments | Built on my reading of the title. Departments register a webhook. Every published revision is pushed with an idempotency key and a signature, one at a time per department, and an older revision is never sent after a newer one exists (it is marked SUPERSEDED). A department that was down gets only the newest. Only a notice goes out (revision, reason, what it replaces, where the merit list is), not the list. Every registered department gets every revision. The brief has no model for posts or selection, so I did not build routing per post. Test and runner (one department flaky, one down through the correction). |
| 15 | Late offline attendance, and a sheet for a candidate marked absent | Built. A hub uploads batches of scans taken offline. Each record keeps its scan time and a status (PRESENT, or ABSENT for the absent sheet). The same record or batch twice changes nothing, a record id reused for another roll or another status is reported, and a record for the wrong centre or a roll without a seat is stored and flagged, never rejected. Attendance never changes a seat. A summary gives present and absent per centre and shift. Scoring reads the attendance events. A scanned answer sheet for a roll marked absent is not read as normal: it goes to the review queue with reason `ABSENT_CANDIDATE` and the answers are kept on the sheet. A sheet that was already read is pulled back into review if the absent mark arrives later. Present always wins over absent, whichever arrives first. A reviewer can release the sheet (it is read and scored, and the roll becomes present), enter it by hand, or reject it. A held sheet blocks normalisation and publication like any other unread sheet. The two paths take a lock per roll number so a sheet read and an absent mark at the same moment cannot both win. Test (13 tests, including 40 rolls racing) and runner. Limit: if a result for that roll is already published when the absent mark arrives, the sheet is held, but the published revision is not changed. A corrected revision is a manual step. |
| 16 | Corrupt sheet in the queue | Built. Test and runner. |
| 17 | Event changes shape | Built. A consumer parks events newer than it knows (`parked.<group>`), upgrades older ones with upcasters, and sends the ones it cannot upgrade to the dead letter stream. `npm run parked` lists and replays. Test with a made up v2, and the runner injects a v2 into the live stream. No real upcaster exists because every event is still v1. Parked events come back after the ones that arrived meanwhile, so order is not kept. |
| 18 | Rebuild the merit list | Built. `GET /admin/results/revisions/<n>/rebuild` recomputes the ranks from the staged scores and compares every row. `rebuildOf` on staging makes a new revision from the same scores when something differs. Test corrupts rows behind the service on purpose. The runner checks a real published list. Rank only. I did not build a rebuild of the staged scores themselves from the events. |

## 6. Assumptions I made

Where the brief was open I picked something and wrote down why. The full table is in decisions.md section 3. The ones that matter most:

- Allocation is round based: everyone's first preference first, then second, then third, then any district with room. The other reading (strictly by time) favours early applicants over preference.
- Payments: the gateway status query decides. A callback that disagrees with the query puts the payment in DISPUTED for a person to resolve.
- Unreadable sheets block normalisation and publication, not raw scoring. A shift's mean and SD need every sheet in it.
- Standard deviation is the population one. We have every candidate.
- Ties after wrong answers and date of birth share a rank. The tie-break order (normalised marks, fewer wrong answers, older date of birth) is my assumption.
- A dropped question gives +1 mark to everyone in that shift, blank or wrong, and does not count as a wrong answer.
- Candidates do not pick a shift. It comes from a hash of the applicant id.
- Scenarios 13, 14 and 15: I first built these from their titles. Later I checked them against the full brief text and fixed what was missing (the absent sheet part of 15). 13 is a notification service that sends SMS first and WhatsApp when SMS fails or gets no receipt, against a vendor with a rate limit, no idempotency key, dropped messages and lost answers. 14 is pushing every published revision to registered departments, and only the newest one if a department missed several. The brief does not say what a post or a selection is, so every department gets every revision, as a notice. 15 is attendance records scanned offline that reach us hours later and more than once, plus the sheet of a candidate marked absent.
- Nobody confirmed any of these. It is a take-home, so I decided and moved on.

## 7. Numbers

All on my own laptop (Windows, 6 GB RAM, Docker limited to about 3 GB). Small scale, on purpose.

| What | Result |
|---|---|
| Scenario runner, Docker stack, 240 applicants, seed 1 | 139 of 139 checks passed in 283 s, on clean volumes, with every service and every worker in its own container (17 containers, all healthy). This run includes the live container kills (admit card worker mid-bulk, score worker held down as the revised key arrives, all four scoring services stopped while results are looked up), the candidate to candidate access checks, the old QR check after a reissue, and the check that a candidate sees why their marks changed. The runner before these additions had 115 checks and took 135 s. One earlier run of the same code stopped at its first request with ECONNRESET, which Docker Desktop on Windows can do. The runner does not repeat the registration call because that could register someone twice. The two runs after it passed. |
| Automated tests | 219 tests in 21 files passed in one full run on the laptop, 205 s. The 11 tests in the two new random files (allocation and uploads) passed in a separate run. |
| Scenario runner, scratch stack on a Linux VM, 60 applicants, seeds 2 and 3 | 115 of 115 checks passed in 76 s. This includes the version 2 event, the rebuild check, the lookup lock, late attendance, the absent sheet, the department push and the notification run. That run had each service and its workers in one process. I also ran the split layout (every worker its own process) on the same VM, but that box is too slow with 14 processes to finish the whole runner in my 3 minute limit, so only scenarios 1 to 4 were checked that way (25 checks, no failure). |
| Random sequence test | 8 seeds of 150 random steps each, about 75 s. Checks every invariant at the end of each run. |
| Random allocation test (invariants 2 and 3) | 6 seeds of 41 random steps through the real allocation service: applicants added, full runs, parallel runs, reruns, centre cancellations. 29 to 64 applicants and 14 to 31 seated per seed. After every step: no centre and shift over its seats, nobody with two seats, every accessibility need met, nobody without a special need left unseated while a seat is free. A rerun changes nothing, a cancellation moves only that centre's candidates, and replaying the same steps on a clean database gives an identical allocation. About 33 s. |
| Random upload test (invariant 4) | 5 seeds of 25 random steps, 30 sheets each: dropped connections, resumes, flipped bits, the same batch twice at the same moment, the same sheets under new batch ids. Every sheet is stored once with its image intact, read once, and scored once even with three scorers at the same time. About 8 s. |
| Result lookup load test, 9 lakh results in the database, one Node process on the host | 35,884 requests, average 326 per second, peak planned 300 then a spike to 600. Valid lookups: median 19 ms, p95 142 ms, p99 206 ms, max 718 ms. No unexpected failures and no wrong answers (every answer was checked for the exact rank and roll number). k6 did not send 215 of the planned requests (0.6%) during the spike, so I do not claim a full 600 per second. k6 and the database ran on the same laptop. |
| Seeding 9 lakh result rows | 64 s, 223 MB. |
| Allocation algorithm alone (memory only, no database) | 50,000 applicants in 0.5 s and 200,000 in 2.7 s on a small VM. 9 lakh not measured. |
| Memory of the whole stack, idle | about 640 MB: postgres 275, s3 142 to 155, scoring 51, allocation 56, registration 40, results 35, sims 30, redis 11. Not measured while the runner was working. |

Things I did not measure: allocation at 9 lakh, admit cards for 9 lakh (only one worker at 240 cards, about 5 cards a second, see operations.md), scan ingestion rate, normalisation over 9 lakh sheets.

## 8. How it would grow to 9 lakh

- Result lookup is one primary key read with no cache. More API replicas behind a balancer is the first step, then a read replica. A cache or CDN helps but only if the clock gate stays correct. The wrong-guess limit adds one Redis read per lookup and one more on a wrong date. The load test above ran before it was added, and before the lookup got the extra reason, previous marks and question changes (two more joins on the same roll number, still index reads), so those numbers do not include either.
- Registration and allocation APIs are stateless, so they scale out. Writes go to one Postgres. At 9 lakh the payment gateway is the limit, not us.
- Allocation: the algorithm is in memory. 9 lakh needs more memory than my VM had. The first change would be to run districts separately inside each round.
- Admit cards: work is already chunks of 500 on a queue. More bulk workers and a bigger object store. The urgent queue stays separate.
- Scan ingestion and scoring: sheet reads are one job each, scoring is a set based loop that any number of workers can share (`FOR UPDATE SKIP LOCKED`). Normalisation is one transaction today. At 9 lakh it should run per shift in chunks. I did not do that.
- Redis is one instance with AOF every second. It is a single point of failure. The outbox rows are never deleted, so streams can be rebuilt, but I did not test a rebuild.

## 9. Known limitations and bugs I know about

- A message can still go out twice across channels: if the SMS was delivered but its receipt never came, the candidate gets a WhatsApp too after the receipt timeout. On one channel a message is never sent twice, that is what the vendor lookup before a retry is for. If the vendor lookup itself is down the retry waits instead of sending.
- The send rate limit is a token bucket inside one notifications process. With two replicas each has its own bucket, the vendor's 429 is what keeps them honest.
- A corrected revision sends a result SMS to everyone with a roll number, not only to people whose result changed. The event does not say who changed.
- Department delivery sends a notice, not the merit list. A department that wants the list reads `/merit` with its own token.
- A department notice the department refuses (4xx other than 408 and 429) is FAILED at once and raises `DepartmentNoticeFailed`. An admin retries it with `POST /admin/departments/<id>/deliveries/<revision>/retry`.
- Attendance flags are fixed at the time a batch arrives. If a seat moves later, old flags are not recomputed.
- An absent mark that arrives after the result for that roll is published holds the sheet and opens a review item, but does not unpublish or change the revision. Someone has to stage a corrected revision.
- A candidate marked absent by mistake and released by a reviewer is read again, but the reviewer's note is the only record of why. There is no second person check.
- Contacts (name, phone) are copied into the notifications database from `ApplicationCompleted`. The phone number is new in that event, still version 1 because it only adds a field. A candidate who registered before that change has no phone and is skipped.
- A payment I marked FAILED because the gateway never answered within 10 minutes, but which the gateway later created and charged, is only noticed if a callback arrives. The sweeper only re-queries PENDING payments. I have not checked whether the fees audit would show it.
- The lookup limit is per roll number only. Anyone who knows a roll number can lock that candidate out for 15 minutes by guessing wrong ten times. There is no per IP limit. That needs a proxy in front, which there is not. If Redis is down the limit is skipped on purpose.
- Parked events are not replayed in their original order.
- Rebuild checks the ranks against the staged scores. It does not check the staged scores against the sheets.
- Auth is signed tokens with one shared dev secret. There is no login service. `npm run token` prints a token for a role. Hub routes need role `hub` and a token whose subject is the hub id.
- The clock offset is set by writing a Redis key (`clock:offset_ms`), as the runner does. There is no HTTP endpoint for it. BullMQ delays and TTLs use real time.
- Event versions: every event has a version, but consumers do not upcast. A message that does not match the schema is retried and then goes to `dlq.<group>` after 5 deliveries.
- Tracing: a trace id travels with requests, events and logs. There is no script that prints one trace across containers.
- Every worker runs as its own container and can be scaled alone, and the full runner passed against that layout in Docker Desktop. The extra Node processes cost memory on a small laptop, about 75 MB each idle on my VM.
- The sheet decoder is simulated (a small text format with a checksum), standing in for OMR. The admit card PDF is plain.
- A refund the gateway refuses (4xx) is marked FAILED and raises `RefundFailed`, but nothing retries it. It needs a person and a new key.
- Objection gaps: no deadline, no withdrawing, no second reviewer, no message to the candidate.
- One Postgres, one Redis, one S3 store. No high availability.
- The stack and the automated tests use the same Redis and Postgres. Do not run both at the same time. Stop the stack first (`npm run stack:down`).
- Docker Desktop on Windows has dropped connections during runner passes. The runner repeats a request in that case and says how many it repeated, except when registering a new applicant, so one run stopped at its first request. Run it again if that happens.
- The 30 minute target for 9 lakh notifications is missed on purpose. The SMS vendor takes 100 a second, so all SMS takes about 2.5 hours. Sending the rest by WhatsApp from the start would meet it but costs more, and WhatsApp receipts come late. The result lookup page does not wait for the send.

### What the tests did not catch

I broke the code on purpose to see if the tests notice.

- Result lookup ignoring the clock: caught by the random test on all 8 seeds, and by the runner.
- Rank ignoring the date of birth tie-break: caught on 2 of 6 seeds, so the random test is weak here. A deterministic test covers it.
- Refund key made random: caught on 1 of 8 seeds. The deterministic refund test catches it every time.
- Removing the inbox dedupe: not caught by the random test, because the state guards (`WHERE status = ...`, unique rows) also stop the double apply. The inbox is a second layer.
- Removing the 10 minute grace for unknown payments: not caught. It does not break an invariant by design, the late success lands in DISPUTED.
- Changing how a dropped question is marked: the scoring service refuses to finish, so the runner stops on a timeout instead of a clean FAIL line.

## 10. Where the plan and the build differ

decisions.md was written first. These parts of it did not happen or went another way:

- D13 says the clock offset is set through an admin endpoint. It is a Redis key.
- D12 says a lookup rate limit is not built, and that a wrong date and a roll number that does not exist share fixed 404s "before the minute" too. Now there is a per roll number limit, and before the minute the 404 has its own code (`not_published`) that says nothing about the candidate.
- D14 notifications: built, but not as written. There is a rate limit on our side (default 50 a second per channel, a bucket in the process) and the vendor's 429 is the real limit. No receipt moves the candidate to WhatsApp after a timeout (default 60 s, 8 s in Docker so the runner is quick).
- D15 says a message with a newer version is parked. It is now (scenario 17), but there is no upcaster yet because no event has changed shape.
- D16 says there is a script that prints one trace. There is not.
- D17 says demo logins are seeded. They are not. Tokens come from `npm run token`.
- The scenario plan table in decisions.md section 7 is the old plan. Section 5 above is the real status.

## 11. How I used AI

The full version is in [operations.md](operations.md) under "Using AI". Short form: I used Claude (Anthropic) for almost all of the code, tests, runner, Docker setup and docs. I ran every command on my own machine and pasted the results back. I made the scope calls and the decisions in `decisions.md`. I checked the work with tests that I ran after every slice, a random test with duplicated and reordered events, deliberate bugs to see if the tests notice (section 9), a runner against the real stack and a load test. Things I could not check myself are listed in sections 7 and 9. When the AI said something was done and it was not, I found out by reading the brief again, and that is how the absent sheet part of scenario 15 and the one container per worker requirement got added late.
