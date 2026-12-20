# Events

How services tell each other things, what every event looks like, and who listens.

## How delivery works

1. A service changes its state and writes an `outbox` row in the same database transaction. Either both happen or neither.
2. A relay in that service's worker reads unsent outbox rows in id order (100 at a time, `FOR UPDATE SKIP LOCKED`, so two relays can run side by side), writes them to the Redis stream `ev.<service>`, then marks them `published_at`. If it crashes between the write and the mark, the event goes out twice.
3. Each consumer group reads the stream. A consumer applies the event and inserts `(consumer, event_id)` into its own `inbox` table in the same transaction (`processOnce`). If the row already exists, the event is skipped. So delivery is at least once and the effect happens once.
4. A message that fails stays pending and is picked up again after 30 s. After 5 deliveries it goes to the stream `dlq.<group>` and an error is logged. A message that is not a valid envelope goes to the dead letter stream straight away.
5. Outbox rows are never deleted. The Redis stream is trimmed to about the last 200,000 entries, so the outbox is the record and Redis is only the pipe.

Handlers are also idempotent on their own (state guards like `WHERE status = 'PENDING'`, unique rows), so the inbox is a second layer, not the only one.

Order: events from one producer are relayed in outbox order. There is no ordering promise across producers, and a consumer can see a child event before the parent from another service. For example registration could get a ruling for an objection it has not seen yet. Where that matters the handler throws, the message stays pending, and it works on the retry (registration does this for objection events it has not seen yet).

## Envelope

Every event, every service:

```json
{
  "eventId": "uuid",
  "type": "SeatAllocated",
  "version": 1,
  "occurredAt": "2026-12-19T10:00:00.000Z",
  "traceId": "uuid",
  "producer": "allocation",
  "aggregateId": "applicant id, run id, roll number ...",
  "payload": { }
}
```

`occurredAt` comes from the injected clock. `traceId` is the trace of the request or job that caused it, so one trace can be followed through logs across services. All events are version 1 today. Each consumer knows which version of each type it understands, see the versions section below.

## Streams and consumers

| Stream | Producer | Consumer groups |
|---|---|---|
| `ev.registration` | registration | allocation, scoring, results, notifications |
| `ev.allocation` | allocation | scoring, notifications |
| `ev.scoring` | scoring | registration, results |
| `ev.results` | results | notifications |
| `ev.notifications` | notifications | nobody yet (alerts) |

## Catalogue

Payload shows the fields that matter. "Used by" is what a consumer does with it. "None" means the event is published for later use and nothing reads it today.

### registration

| Event | aggregateId | Payload | Used by |
|---|---|---|---|
| `ApplicantRegistered` | applicantId | applicantId | None |
| `FeeWaived` | applicantId | applicantId | None |
| `FeePaid` | applicantId | applicantId, paymentId, amountPaise | None |
| `PaymentFailed` | applicantId | applicantId, paymentId, purpose | None |
| `PaymentDisputed` | applicantId | applicantId, paymentId, purpose | None. Needs a person (admin resolves it). |
| `ApplicationCompleted` | applicantId | applicantId, fullName, dateOfBirth, districtPreferences[3], needsGroundFloor, needsScribe, appliedAt, feeStatus (PAID or WAIVED), phone (or null) | allocation builds its own copy of the applicant. results keeps only the date of birth. notifications keeps name and phone. |
| `ObjectionFeePaid` | objectionId | applicantId, objectionId, paymentId, amountPaise | scoring moves the objection to PAID |
| `RefundIssued` | objectionId | refundId, objectionId, applicantId, paymentId, amountPaise | notifications sends a refund notice |
| `RefundFailed` | objectionId | same as RefundIssued | None. This is the alert for a person. |

### allocation

| Event | aggregateId | Payload | Used by |
|---|---|---|---|
| `SeatAllocated` | applicantId | applicantId, runId, slotId, centreId, district, shift, prefRank (1 to 4), outsidePreference, replacesCentreId | None (read through the seat API) |
| `ApplicantUnallocated` | applicantId | applicantId, runId, reason (NO_SEAT_AVAILABLE), replacesCentreId | None |
| `AllocationRunCompleted` | runId | runId, seq, kind (FULL or CANCELLATION), centreId, scope, assigned, unallocated, inputHash | None |
| `CentreCancelled` | centreId | centreId, affectedApplicants | None |
| `AdmitCardIssued` | applicantId | applicantId, version, rollNo, centreId, centreName, district, shift, reason | scoring keeps (roll number, shift, newest card version) so it knows who a sheet belongs to. notifications keeps the roll number and sends an admit card notice. |
| `AttendanceRecorded` | recordId | recordId, rollNo, applicantId, centreId (claimed), seatCentreId, shift, scannedAt, receivedAt, late, flag (UNKNOWN_ROLL, NO_SEAT, WRONG_CENTRE or null), hubId, status (PRESENT or ABSENT, added after the first version, still v1 because it only adds a field, older events without it count as PRESENT) | scoring keeps the status per roll number. PRESENT always wins over ABSENT, in either order. An ABSENT roll makes a scanned sheet go to review instead of being read. |

### scoring

| Event | aggregateId | Payload | Used by |
|---|---|---|---|
| `SheetReceived` | sheetId | sheetId, hubId, batchId, sheetNo, contentHash | None |
| `SheetRead` | sheetId | sheetId, rollNo, shift, questions, source | None |
| `SheetSentToReview` | sheetId | sheetId, reason, detail. Reason `ABSENT_CANDIDATE` means the roll number is marked absent. | None |
| `SheetQuarantined` | sheetId | sheetId, attempts, reason | None. This is the alert for a corrupt file. |
| `SheetRejected` | sheetId | sheetId, reason, and rejectedBy (admin reject) or reviewedBy (review reject) | None |
| `SheetScoringFailed` | sheetId | sheetId, keyVersion, reason | None. Blocks normalisation until rejected. |
| `KeyVersionPublished` | key version | version, kind (INITIAL or REVISION), reason, shifts, runId | results tracks open key runs |
| `NormalisationCompleted` | version | version, formula, candidates, overallMean, overallSd, keyVersions per shift | results needs it to know how many scores to expect |
| `CandidateScored` | rollNo | rollNo, applicantId, shift, sheetId, keyVersion, normalisationVersion, rawMarks, rawQuarters, wrongAnswers, normalisedMarks, changes (the questions whose marks moved since the first key: questionNo, fromVersion, toVersion, beforeQuarters, afterQuarters) | results stores one staged score per (normalisation version, roll number), with the changes, so the candidate can see why their marks moved. `changes` was added later and is optional for readers, so the event is still version 1. |
| `KeyRevisionApplied` | key version | runId, kind, keyVersion, normalisationVersion | results marks the run as done |
| `RevisionRunFailed` | runId | runId, keyVersion | results refuses to stage until it is dealt with |
| `ObjectionRaised` | objectionId | objectionId, applicantId, rollNo, shift, questionNo | registration keeps a small copy so it only takes a fee for a real objection |
| `ObjectionUpheld` | objectionId | objectionId, applicantId, rollNo, shift, questionNo, paymentId, amountPaise, keyVersion | registration creates the refund row |
| `ObjectionRejected` | objectionId | same as ObjectionUpheld | registration marks its copy. No refund. |

### results

| Event | aggregateId | Payload | Used by |
|---|---|---|---|
| `ResultsStaged` | revision | revision, normalisationVersion, candidates, publishAt, reason | None |
| `ResultsPublished` | revision | revision, normalisationVersion, candidates, publishAt, reason, supersedes (the previous revision or null) | notifications sends a result notice to every candidate with a roll number and queues the push to every department. Written once, by whichever announcer loop updates `announced_at` first. |

### notifications

| Event | aggregateId | Payload | Used by |
|---|---|---|---|
| `NotificationGaveUp` | applicantId | applicantId, kind, ref, reason | None. SMS and WhatsApp both failed. This is the alert for a person to call someone. |
| `DepartmentNoticeDelivered` | departmentId:revision | departmentId, revision, attempts, error (null) | None |
| `DepartmentNoticeFailed` | departmentId:revision | departmentId, revision, attempts, error | None. The alert for a department that refused a notice or stayed down. |

### How a department checks a notice

A department registers a webhook URL. For every published revision the notifications service sends one `POST` to it with a JSON body:

```
{ "revision": 3, "normalisationVersion": 2, "candidates": 240,
  "publishAt": "2026-...", "supersedes": 2, "reason": "key revision",
  "meritListPath": "/merit?revision=3" }
```

Two headers matter:

- `idempotency-key: <departmentId>:<revision>`. The same key is sent on every retry. A department that already handled this key answers 200 and does nothing again.
- `x-signature`: hex HMAC SHA-256 of the raw request body, keyed with the department secret (`DEPARTMENT_SECRET`, a fake dev value in `.env.example`). The department computes the same HMAC over the raw bytes it received, compares, and answers 401 on a mismatch. It must not re-serialise the JSON first, the bytes have to be the ones that arrived.

A 2xx marks the notice DELIVERED. A 5xx, 408, 429 or a timeout is retried with a growing delay. Any other 4xx marks it FAILED at once and raises `DepartmentNoticeFailed`. The notice carries no marks. To read the list, the department calls `GET /merit` on the results service with its own department token. If a newer revision is published while an older one is still waiting, the older one is marked SUPERSEDED and never sent after the newer.

## Versions

Every consumer lists the event types it reads and the version it understands (`currentVersions` in `src/common/versions.ts`). The check runs after the envelope is read and before the handler.

| Event is | What happens |
|---|---|
| The same version the consumer knows, or a type the consumer does not list | Goes to the handler as it is. |
| Newer than the consumer knows | Parked. The raw message is copied to `parked.<group>` and acknowledged in the source stream, in one transaction, so the stream keeps moving and nothing is lost. The handler never sees it. |
| Older than the consumer knows | Upgraded one step at a time by the upcasters registered for that type (v1 to v2, v2 to v3 ...). The handler gets the current version. If a step has no upcaster, or an upcaster throws, the message goes to `dlq.<group>` with the reason. |

Today every event is version 1 and no upcasters are registered, so in practice only the parking path can happen. The upcasting path is tested with a made up v1 to v2 change (`tests/common/versions.test.ts`), not with a real one.

After the new consumer is deployed, `npm run parked -- list [group]` shows what is parked and `npm run parked -- replay [group]` puts the messages back at the end of the source stream. The inbox makes a second delivery harmless, but replayed events arrive after everything that came in meanwhile, so the order is not kept. If the new consumer also cannot read them, they are parked again.

## What can go wrong and what happens

| Situation | Result |
|---|---|
| Relay crashes after writing to Redis, before marking | Event is sent twice. Inbox skips the second. |
| Redis loses the stream | Outbox rows are still there. Nothing replays them automatically today, I did not build a replay command. |
| A consumer is down for an hour | Events wait in the stream. It catches up. Nothing is lost while the stream is not trimmed. |
| A handler keeps failing | Stays pending, retried, then goes to `dlq.<group>` after 5 deliveries. |
| Event arrives before the thing it refers to | Handler throws, retry later succeeds. |
| An event with a newer version than a consumer knows | Parked in `parked.<group>` until the consumer is upgraded, then replayed. See versions above. |
| An older event with no upcaster | Dead lettered with the reason `no upcaster from version N of <type>`. |
| A payload that does not match the schema of its own version | Retried, then dead lettered. |
