# ParikshaHub: decisions (draft v1)

This is the plan I wrote before building. What was actually built is in `solution.md`, and where the two differ, `solution.md` is right (section 10 there lists the differences). Section 8 below, "Where I used AI", is now in `operations.md`.

Written Sat 19 Dec 2026 for the Algohire take-home. Deadline is Sun 20 Dec, 5 pm IST. This is a draft. Anything I am unsure about is in section 3 and needs a yes or a change.

## Needs a yes before I build

1. Allocation is round based: all first preferences first, then second, then third (section 3, row 4).
2. For payments, the status query decides and the callback only triggers a check (row 3).
3. Unreadable sheets block normalisation and publication, not raw scoring (row 11).
4. Standard deviation is population, not sample (row 9).
5. SMS goes first for everyone and WhatsApp is the fallback, so the 30 minute target is missed on purpose (row 1).

## 0. What I am working with

- Dev machine has 6 GB RAM and Docker gets about 3 GB. Default scale is 50,000 applicants. Full scale (9 lakh) is a flag. Every number in the docs says which scale it came from.
- No deployment. Everything runs locally from one `docker compose up`.
- About 30 hours including sleep. I will not finish everything. Section 7 says what is planned and what is not.

## 1. Build order and why

1. Payments, gateway simulator, outbox, scenario runner skeleton (scenario 1). Money bugs are the worst kind, and this forces the event plumbing to exist early.
2. Allocation (2). Biggest invariant surface: seats, one seat each, same result on rerun.
3. Admit card worker (4, 6). Shows queues, killing a worker, and the status read model.
4. Scan upload (7). Idempotent ingestion by content.
5. Scoring, key revision, normalisation (10). Hardest logic. Invariants 4 and 5.
6. Results read model and clock-gated publication (12).
7. Objections and refunds (9), corrupt sheet (16).
8. Random-sequence tests for invariants 2 to 4, small load test.
9. If ahead: 5, then 3, then 11, then 13.

## 2. Requirements I derived

- R1. One exam fee per applicant. Waiver for eligible applicants. A refund happens at most once per upheld objection.
- R2. A slot is a centre plus a shift. Each slot has total seats, ground-floor seats and scribes. The seat limit is enforced by the database.
- R3. Every candidate gets one seat or an explicit UNALLOCATED flag. Never silently nothing.
- R4. Allocation is a function of its input plus the ordered list of earlier runs. Same input, same output.
- R5. Admit cards have versions. Only the latest is valid. A QR check shows valid or invalid and no personal details.
- R6. Hubs upload at least once, so ingestion has to be idempotent by content.
- R7. Marks are derived data. Every mark must point to a sheet image, a key version and a normalisation version.
- R8. Published results never change. A correction is a new numbered revision with a reason.
- R9. Time is injected. Publication is gated by the clock when a lookup happens.
- R10. Vendors get messages at least once. Our side dedupes by (candidate, kind, revision, channel).
- R11. Departments get signed, numbered notifications and can catch up after being down.
- R12. A candidate only ever sees their own data.

## 3. Conflicts and open questions

| # | Conflict or gap | What I decided |
|---|---|---|
| 1 | SMS vendor takes 100 per second, but 9 lakh messages are wanted in 30 minutes. 100 x 1800 s is 180,000, and 2% drop. SMS can cover 20% at best. | SMS goes first for everyone. If an SMS fails or gets no receipt in time, that candidate gets a WhatsApp. At 100 a second, 9 lakh SMS takes about 2.5 hours, so the 30 minute target is missed on purpose. Meeting it would need about 7 lakh WhatsApp messages, the costly channel with slow receipts. The result lookup page does not depend on the send. IT cell should be told the numbers do not fit. |
| 2 | Chairman wants results never wrong, but corrections will happen. | Published rows are never edited. A correction is a new revision with a required reason. Wrong results are reduced by checking invariant 6 before staging, not by promising there will be no correction. |
| 3 | Gateway callback and status query can disagree. | The query decides. A callback only triggers a query. SUCCESS is recorded only when the query says SUCCESS. Callback says success and query says failed: payment goes to DISPUTED, no money state changes, finance resolves it. |
| 4 | "By district preference, then application time" can be read two ways. | Round based. Round 1 is everyone's first preference in application time order, then round 2, then round 3. It gives the most people their first choice. The other reading (serial by time) is simpler but favours early applicants over preference. Needs confirmation. |
| 5 | Accessibility seats are scarce, normal fairness order could use them up. | Accessibility candidates are allocated first in their own pass, then everyone else, same rounds. |
| 6 | A candidate's 3 districts may all be full. | Round 4: any district with free seats, lowest district id first, flagged outside_preference. If still nothing, UNALLOCATED and shown to admins. |
| 7 | "Rerun gives the same result" versus "a centre cancels and only its people move". | A cancellation is a new incremental run that only touches that centre's candidates, using the same rules on remaining free seats. "Same data" means same inputs plus the same ordered runs. |
| 8 | Shift choice is not specified, and normalisation assumes shifts are comparable. | Candidates do not pick. Shift comes from a hash of the applicant id, so each shift is a comparable pool. If that slot is full, the next shift. |
| 9 | Sample or population standard deviation. | Population (divide by N). We have every candidate, not a sample. Stored in normalisation version v1. |
| 10 | Full ties after wrong answers and date of birth. | Same rank. Order inside the tie is by applicant id. The board should confirm. |
| 11 | When must scoring wait for unreadable sheets. | Raw scoring of readable sheets never waits. Normalisation and publication wait, because shift mean and SD need every sheet in that shift. |
| 12 | Same candidate, two different images. | First one wins. The second goes to the review queue as a conflict. Never overwritten. |
| 13 | Dropped question details. | Everyone in that shift gets +1 mark (4 quarters), including blank and wrong. It is not counted as a wrong answer for tie-breaks. |
| 14 | Selection rules (posts, vacancies, reservation) are not given. | Out of scope for now. Departments get merit rank and revisions only. |
| 15 | Fee waiver: who decides eligibility. | Assume eligibility is verified outside and arrives as a flag on the application. |

## 4. Services and workers

Every service has an api process and a worker process, from one shared image with different start commands. That way I can stop or scale one without the other.

| Service | Owns | Worker does |
|---|---|---|
| registration | applicants, applications, fee payments, objection payments, refunds | outbox relay, gateway status sweeper, refund sender |
| allocation | centres, slots, runs, seats, admit cards, QR verify read model | allocation runs, bulk card generation, urgent card queue |
| scoring | sheet batches and images, review queue, keys, scores, normalisation, objections, revision runs | ingest, score, rescore, normalise |
| results | result revisions, merit list, publish schedule, lookup read model, department feed state | staging, publishing |
| notifications | vendor sends, dedupe rows, department deliveries | sms, whatsapp, department queues |
| simulators | gateway, SMS, WhatsApp, scanning hub, department endpoint | n/a, one container with route groups and fault switches |

Services talk only through events. Allocation keeps its own copy of applicant data built from registration events. Nobody reads another service's database.

## 5. Decision records

**D1. Events go through a transactional outbox into Redis Streams.**
State change and event row are written in one database transaction. A relay (uses `FOR UPDATE SKIP LOCKED`, so two copies are safe) copies rows to a stream per service and marks them sent. A crash between copy and mark sends a duplicate, so every consumer dedupes by event id in an inbox table, in the same transaction as its own effect. Redis runs with AOF on, but Redis is not the record. Outbox rows are never deleted, so streams and read models can be rebuilt. Cost: more tables and inbox code in every consumer.

**D2. Jobs in BullMQ, events in Streams.**
Events need many readers and replay, which consumer groups give. Jobs need retries with back-off, rate limits, delays and separate queues, which BullMQ gives. Two systems on one Redis, but they do different jobs. A job that fails past its attempts goes to a named dead-letter queue and raises an alert event.

**D3. One Postgres container, one database and one login per service.**
A login cannot connect to another service's database. So "no service reads another's database" is a permission, not a promise. Migrations are Drizzle, one folder per service.

**D4. Unique constraints are the real guard.**
One non-failed fee payment per applicant. One refund per objection. One seat per applicant. One score per (sheet, key version). One card per (applicant, version). One notification per (candidate, kind, revision, channel). Code checks first to give nice errors, but the constraint decides any race.

**D5. Payments.**
The create call carries an idempotency key. A callback is checked by signature, deduped by gateway event id, and only triggers a status query. State only moves forward, with `UPDATE ... WHERE status = 'PENDING'`. A payment that is stuck pending stops the applicant starting a second attempt until the sweeper resolves it. That makes some people wait, and it prevents double charges. A refund row is created with a unique objection id, and the refund id is the gateway idempotency key.

**D6. Allocation.**
In memory, deterministic, written in batches. Candidates who need a ground floor seat or a scribe go first, then everyone else. For each group the rounds are by preference rank (first, second, third), and inside a round by application time, then applicant id. Round 4 (any district with free seats, lowest district name first) runs last, after round 3 of both groups, so an outside-preference seat can never take a seat someone else wanted in their first three choices. Ground floor and scribe seats are part of a slot's total seats, and ordinary candidates are counted as using the other seats first. Each slot has CHECK constraints on total, ground floor and scribe seats. One run at a time through an advisory lock. Each run stores a hash of its input (candidates plus free seats, not database ids). A run only looks at applicants without a seat, so a later run never moves someone who already has one, and admit cards stay valid. A cancellation removes that centre's seats and runs the same rules for only those candidates on the remaining free seats. Measured on a small VM, algorithm only: 50,000 applicants in 0.5 s, 200,000 in 2.7 s. The 9 lakh case is not measured and needs more memory than that VM had.

**D7. Admit cards (as built).**
One PDF per (applicant, version) at the fixed key `admit-cards/<applicantId>/v<version>.pdf`, so a retry overwrites the same object. The database is the truth and the queue is derived from it. A bulk request inserts one PENDING row per candidate with a batch id and a chunk number (500 rows per chunk) and adds one BullMQ job per chunk to the `admit-bulk` queue. A chunk job takes the PENDING rows that are left and, for each one, renders the PDF, puts it in the store, and then in one transaction flips the row to READY and writes the `AdmitCardIssued` event. The flip is `UPDATE ... WHERE status = 'PENDING'`, so a card is counted once however many times a job runs. When a worker is killed (kill -9), BullMQ reclaims the stalled job after the lock runs out and another worker finishes the remaining rows. A sweeper also re-adds jobs for PENDING rows older than a minute, so even lost Redis data cannot lose cards. Urgent reissues (photo update, correction, a seat moved by a centre cancellation) use the separate `admit-urgent` queue and workers, one job per card, so a bulk backlog never delays them. Only one new version can be pending per candidate; a second request while one is pending returns the same pending version. A superseded pending card is marked SUPERSEDED. Roll numbers come from an identity column, written once per candidate. Download and status calls never generate anything. They answer 202 GENERATING, 409 for no seat, or 200 with the PDF. The QR holds `v1.<applicantId>.<version>.<HMAC>`. The public verify page returns valid or invalid plus centre name, district and shift and nothing personal. Only the latest version of a card that matches the current seat is valid, so a moved candidate's old QR stops working at once. Known limitation: the PDF is simple (text, photo box placeholder and a vector QR) because the brief is about the pipeline.

**D8. Scan ingestion (as built).**
A hub opens a batch with its own batch id and the number of sheets it expects. That call can be repeated safely. The batch view lists which sheet numbers the server already holds and which are missing, so a hub that lost its connection asks and sends only the missing ones. Each sheet goes up as raw bytes with its SHA-256 in a header. The server hashes the bytes itself, and a mismatch is a 422 and nothing is stored, so the hub sends it again. Sheets are stored in the object store under their hash, so storing twice is harmless. In the database, a sheet has unique (batch, sheet number) and unique content hash. The same sheet number with the same bytes is a resend and answers 200. The same bytes under another batch id or sheet number is answered as a duplicate and logged in `sheet_duplicates`, and no second row is made. The same sheet number with different bytes is a 409 and the first is kept. The constraints decide races, not code: 20 parallel uploads of one sheet make one row. A new sheet row and its `SheetReceived` event are written in one transaction, then a BullMQ job (id = sheet id) is added. If adding the job fails or the queue is wiped, a sweeper re-adds jobs for sheets still in RECEIVED, because the database is the truth. Reading a sheet is one job per sheet, so one bad sheet never blocks another. A read has three outcomes. Readable and the roll number has an admit card: the sheet becomes READ with the candidate's shift. Decodable but not trustworthy (roll number missing, smudged marks, roll number with no admit card): the sheet goes to REVIEW with an open review item, and a reviewer either enters the reading by hand or rejects it. Not decodable at all (truncated or damaged file): the job fails and is retried with exponential back-off, counted in the database, and after 4 failed reads the sheet is QUARANTINED and a `SheetQuarantined` event is raised as the alert. Only corrupt reads count towards that limit, so a store outage cannot quarantine good sheets. Two different images for one roll number: the first READ wins through a partial unique index on roll number where status is READ. The second goes to review as a CONFLICT and is never overwritten, and a reviewer cannot read it for the same roll number. Admit card events build a local `candidates` table in the scoring database (roll number, shift, newest card version). The image decoder is simulated: the sheet file is a small text format with a checksummed trailer, standing in for OMR, which the brief does not ask for. A real reader would replace `decodeSheet`.

**D9. Answer keys and scoring (as built).**
Marks are integers in quarter points: correct +4, wrong -1, blank 0, and a dropped question +4 for everyone in that shift (it is not counted as wrong). Divide by 4 only for display and inside normalisation. Keys are per shift and append-only. Version 1 is the initial key (rows for every shift). A revision writes full rows only for the shifts whose answers actually changed, and the effective key for a shift is the highest version that has rows for it. A revision that changes nothing is refused. A sheet gets one score row per (sheet, key version), the primary key, with the counts and the per-question awards. When a sheet is rescored, the questions whose award moved are written to `score_changes` (from version, to version, before, after), and the old score row stays. If two revisions land before scoring runs, a sheet goes straight from its old version to the newest and no row is made for the skipped one. Key, score, change and normalisation tables are protected by triggers that refuse UPDATE and DELETE. This guards against bugs in the services. It is not protection against a database owner, and TRUNCATE is not blocked. Scoring itself is a pull loop in the database: a batch takes READ sheets that have no score at their shift's effective key with `FOR UPDATE SKIP LOCKED`, scores them in memory against a cached key (a key version never changes, so the cache is safe), and bulk inserts. There is no queue to lose. A worker killed with kill -9 loses at most its open transaction, and any other worker picks the sheets up. A sheet whose number of answers differs from the key is recorded in `score_failures`, raises `SheetScoringFailed`, and blocks normalisation until an admin rejects it.

**D10. Normalisation (as built).**
Formula `zscore-population-v1`: normalised = overall mean + overall SD x (raw - shift mean) / shift SD, using the population SD, rounded half up to 2 places once at the end. If a shift's SD or the overall SD is 0 the candidate gets the overall mean. Decimal arithmetic (decimal.js, 50 digits). The statistics come from exact integer sums in SQL (count, sum of quarters, sum of squares), so there is no floating point in the means or SDs. Each distinct (shift, quarters) pair is converted once and applied to all sheets with one set-based insert. A normalisation version stores the formula id, the key version used per shift, the overall figures, per shift figures and one row per candidate, and it is never edited. Running again on the same inputs reuses the existing version (inputs hash), so repeating it is safe. Concurrent runs queue on an advisory lock and run in a REPEATABLE READ transaction. Normalisation is refused, with the reason shown on the run, while any sheet is RECEIVED, in REVIEW or QUARANTINED, while any READ sheet is unscored or could not be scored, or while a shift with read sheets has no key. Raw scoring never waits. Not measured at 9 lakh sheets: the whole recompute is one transaction, so at that size it should be chunked or run per shift, and I have not done that.

**D11. Key revision runs (as built).**
Every key version creates a row in `revision_runs` in the same transaction as the key. A driver loop moves it from RESCORING (changed shifts still have unscored sheets) to WAITING_FOR_SHEETS (a blocker from D10, with the reason in `detail`) to DONE (normalisation version recorded, `KeyRevisionApplied` event). It retries a failing step and marks the run FAILED after 5 attempts with a `RevisionRunFailed` event. A manual refresh (`POST /admin/normalisations`) is the same run with kind REFRESH. Every step is safe to repeat. The audit endpoint checks that normalised marks match their scores, that the score arithmetic holds, that no candidate got two `CandidateScored` events for one normalisation version, that no sheet is scored only against a key older than the newest one for its shift, and whether the latest normalisation still covers every READ sheet. Publishing results (D12) is separate and is not done by this run.

**D12. Publication (as built).**
The results service has its own database and never connects to scoring. It listens to scoring events (`CandidateScored`, `NormalisationCompleted`, `KeyVersionPublished`, `KeyRevisionApplied`, `RevisionRunFailed`) and registration events (`ApplicationCompleted`, only for the date of birth). Each event is deduped through the inbox and `CandidateScored` has a primary key on (normalisation version, roll number), so a repeat changes nothing. Staging (`POST /admin/results/revisions`, admin only, with a publish time and a reason) checks invariant 6 from those events: no key revision run is still open or failed, the normalisation being staged is the latest one, all of its candidate scores have arrived (count equals the count in `NormalisationCompleted`), every candidate has a date of birth, the publish time is in the future and later than the previous revision, and it is not the same normalisation as the previous revision. It then writes one `results` row per candidate with the merit rank, in a single insert. Rank is `rank()` over normalised marks (higher first), fewer wrong answers, then older date of birth. Candidates equal on all three share a rank and the next rank is skipped. The tie-break rule is my assumption and the board should confirm it. A revision is never edited: triggers refuse any change to `results`, `staged_scores` and `norm_versions`, and `result_revisions` only allows `announced_at` to be set once. A correction is a new revision with a later publish time and a required reason, and old rows stay. A lookup (`GET /results/lookup?rollNo=&dob=`, no login) asks the clock for now, picks the newest revision whose publish time has passed, and reads that revision's row for the roll number and date of birth. The clock is the only gate, so every instance flips at the same instant and nothing leaks early. Before the minute, and for a wrong date of birth or an unknown roll number, the answers are fixed 404 messages with no detail, so a lookup cannot be used to guess who exists. Publication does not need any worker: an announcer loop only sets `announced_at` and writes the `ResultsPublished` event once (the update is conditional, so racing announcers produce one event). The merit list (`GET /merit`, department and admin) is only served for revisions whose time has passed, in pages by rank. Date of birth is kept as a plain date in the results database because the check and the tie-break need it. It is never returned. Not built: a rate limit on lookups (someone could try dates of birth for a known roll number), withdrawing a staged revision before its time, and a Redis cache in front of the lookup (it is one primary key read, and the load test will say if that is enough). Events are applied one transaction each, which is fine for the demo size and slow for 9 lakh.

**D13. Time is injected.**
One clock library in every service. The offset lives in Redis and is set through an admin endpoint. Business deadlines and the publish minute use it. BullMQ delays and TTLs use real time. That is a known limitation.

**D14. Notifications.**
One row per (candidate, kind, revision, channel), written before sending. SMS is limited to 100 per second by a queue rate limit. Delivery receipts update the row. No receipt after a set time moves the candidate to the next channel. If a vendor has no idempotency key, a perfect no-duplicate guarantee is not possible. I write the attempt first, and on retry I check the vendor's message reference before sending again. The remaining risk is a crash between the send and the write. It goes in the known limitations.

**D15. Event versions.**
Every event has type and version from day one. Consumers keep upcasters from old shapes to the current one. A message with a newer version than the consumer knows is parked, not crashed on.

**D16. Tracing.**
A trace id goes on every request, job and event, and into structured logs. A small script prints one trace across containers. No tracing stack because of the RAM limit.

**D17. Auth.**
Signed tokens with roles: candidate, reviewer, admin, department, ops. A candidate only gets their own rows. Demo logins are seeded. Dev secrets are fake and live in `.env.example`.

**D18. Payments as built (slice 1).**
The gateway status query decides. A callback is only a hint to run the query, and its signature is checked on the raw body. SUCCEEDED is recorded only when the query says SUCCEEDED. A callback that says SUCCEEDED while the query says FAILED becomes DISPUTED and waits for an admin. A late success on a payment we already marked FAILED also becomes DISPUTED, so nobody is charged twice without a human looking. State only moves forward with `UPDATE ... WHERE status = <expected>`, so duplicate or concurrent callbacks cannot apply twice. A pending payment blocks a new attempt, and the gateway create call carries an idempotency key, so a client timeout followed by a retry reuses the same gateway payment. We never expire a pending payment on our own guess. A sweeper re-queries pending payments, and a payment the gateway has never heard of is failed only after a grace period. If the status query is down the payment just stays pending.

**D19. Application time.**
The time used to order allocation is when the candidate registered, or when a waived candidate completed. It is not the payment time.

**D20. Objections and refunds (as built).**
Scoring owns the objection. A candidate with an admit card raises one (`POST /objections`) on a question of their own shift, after that shift has an answer key. There is one objection per (roll number, question), enforced by a unique constraint, so sending it again returns the same objection and writes no second event. The objection is created as AWAITING_FEE and the `ObjectionRaised` event tells registration about it. Registration keeps a small local copy (id, applicant, status) so it only takes a fee for an objection that exists and belongs to that applicant. The fee is an ordinary payment with purpose OBJECTION_FEE, so everything in D18 applies (gateway status query decides, one live payment per objection by a partial unique index, idempotency key per attempt). When the payment succeeds registration writes `ObjectionFeePaid`, and scoring moves the objection to PAID through its inbox. A reviewer or admin can only rule on a PAID objection. The ruling locks the row, then updates it with `WHERE status = 'PAID'` and writes `ObjectionUpheld` or `ObjectionRejected` in the same transaction, so there is exactly one ruling event. The same ruling sent again answers 200 with no new event, and the opposite ruling is a 409. An upheld ruling can name the key version that fixed the question. The key change itself is still a separate admin action (D9), this only links the two. Registration turns `ObjectionUpheld` into a refund row in the same transaction as its inbox row. The refund has a unique objection id and a unique payment id, and the insert is `ON CONFLICT DO NOTHING`, so no number of repeated or duplicated events can make a second refund. The amount is read from the paid fee, never from the event. The refund id is the idempotency key at the gateway (`refund:<id>`). A sender loop in the registration worker takes PENDING refunds and calls the gateway. If the gateway applies the refund and the answer is lost (timeout), the next try sends the same key and gets the same refund back. A refund the gateway keeps pending is checked by reference until it settles. SUCCEEDED and FAILED are only set with `WHERE status = 'PENDING'`, so several senders running at once write one `RefundIssued`. The gateway simulator also refuses to refund a payment twice, so the test can check the money side independently of our database. A 4xx from the gateway marks the refund FAILED and writes `RefundFailed` as the alert, while timeouts and 5xx retry for as long as it takes. A rejected objection gets no refund and the fee is kept. Two audits check this: registration (refund without an upheld objection, upheld objection with a paid fee and no refund, amount different from the fee, duplicate `RefundIssued`) and scoring (ruling without a fee, two ruling events, ruling with no matching event). Not built: a deadline for raising objections, withdrawing an objection, a retry for a FAILED refund (it needs a person and a new gateway key), two reviewers having to agree, telling the candidate by SMS (notifications are not built), and a refund of the fee when a key revision is applied without anyone ruling on the objection.

## 6. Dev setup on this machine

While building, Postgres, Redis and the S3 store run in Docker and the Node services run locally. The full compose stack runs for scenario runs. I check at the end of setup that the full stack fits in memory, and again after the admit card slice.

S3 store is SeaweedFS. MinIO stopped publishing its community Docker image in October 2025, so a fresh clone could not pull it. The storage code uses the plain S3 client with an endpoint setting, so swapping to another store is a config change.

## 7. Scenario plan

| # | Scenario | Plan |
|---|---|---|
| 1 | Payment timeout and duplicate callbacks | Build, slice 1 |
| 2 | Allocation for the full applicant set | Build, slice 2 (50k default, full as a flag) |
| 3 | Centre cancels three days before | If ahead |
| 4 | Admit cards, worker killed halfway | Build, slice 3 |
| 5 | Photo update jumps the queue | If ahead, cheap because the urgent queue exists |
| 6 | Many downloads while generating | Comes with slice 3 (status endpoint) |
| 7 | Hub upload resume and duplicate batch | Build, slice 4 |
| 8 | Review queue for unreadable sheets | Partly with slices 4 and 5 |
| 9 | Objections and refund once | Built, slice 7 |
| 10 | Revised key and rescoring | Built, slice 5 |
| 11 | Scoring worker crash during rescoring | Built with slice 5 (killed worker test) |
| 12 | Results live at the minute, scoring stopped | Built, slice 6 |
| 13 | SMS vendor limits and drops | If ahead |
| 14 | Corrected revision to departments | Revisions and merit list are built (slice 6), the push to departments is not |
| 15 | Late offline attendance | Not planned |
| 16 | Corrupt sheet in the queue | Build |
| 17 | Event changes shape | Versions are in the envelope, demo only if time |
| 18 | Rebuild the merit list | Design allows it (append-only revisions), not planned |

## 8. Where I used AI

Moved to the last section of `operations.md`, with what I checked and how.
