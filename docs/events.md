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

`occurredAt` comes from the injected clock. `traceId` is the trace of the request or job that caused it, so one trace can be followed through logs across services. All events are version 1 today.

## Streams and consumers

| Stream | Producer | Consumer groups |
|---|---|---|
| `ev.registration` | registration | allocation, scoring, results |
| `ev.allocation` | allocation | scoring |
| `ev.scoring` | scoring | registration, results |
| `ev.results` | results | nobody yet (for departments) |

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
| `ApplicationCompleted` | applicantId | applicantId, fullName, dateOfBirth, districtPreferences[3], needsGroundFloor, needsScribe, appliedAt, feeStatus (PAID or WAIVED) | allocation builds its own copy of the applicant. results keeps only the date of birth. |
| `ObjectionFeePaid` | objectionId | applicantId, objectionId, paymentId, amountPaise | scoring moves the objection to PAID |
| `RefundIssued` | objectionId | refundId, objectionId, applicantId, paymentId, amountPaise | None |
| `RefundFailed` | objectionId | same as RefundIssued | None. This is the alert for a person. |

### allocation

| Event | aggregateId | Payload | Used by |
|---|---|---|---|
| `SeatAllocated` | applicantId | applicantId, runId, slotId, centreId, district, shift, prefRank (1 to 4), outsidePreference, replacesCentreId | None (read through the seat API) |
| `ApplicantUnallocated` | applicantId | applicantId, runId, reason (NO_SEAT_AVAILABLE), replacesCentreId | None |
| `AllocationRunCompleted` | runId | runId, seq, kind (FULL or CANCELLATION), centreId, scope, assigned, unallocated, inputHash | None |
| `CentreCancelled` | centreId | centreId, affectedApplicants | None |
| `AdmitCardIssued` | applicantId | applicantId, version, rollNo, centreId, centreName, district, shift, reason | scoring keeps (roll number, shift, newest card version) so it knows who a sheet belongs to |

### scoring

| Event | aggregateId | Payload | Used by |
|---|---|---|---|
| `SheetReceived` | sheetId | sheetId, hubId, batchId, sheetNo, contentHash | None |
| `SheetRead` | sheetId | sheetId, rollNo, shift, questions, source | None |
| `SheetSentToReview` | sheetId | sheetId, reason, detail | None |
| `SheetQuarantined` | sheetId | sheetId, attempts, reason | None. This is the alert for a corrupt file. |
| `SheetRejected` | sheetId | sheetId, reason, and rejectedBy (admin reject) or reviewedBy (review reject) | None |
| `SheetScoringFailed` | sheetId | sheetId, keyVersion, reason | None. Blocks normalisation until rejected. |
| `KeyVersionPublished` | key version | version, kind (INITIAL or REVISION), reason, shifts, runId | results tracks open key runs |
| `NormalisationCompleted` | version | version, formula, candidates, overallMean, overallSd, keyVersions per shift | results needs it to know how many scores to expect |
| `CandidateScored` | rollNo | rollNo, applicantId, shift, sheetId, keyVersion, normalisationVersion, rawMarks, rawQuarters, wrongAnswers, normalisedMarks | results stores one staged score per (normalisation version, roll number) |
| `KeyRevisionApplied` | key version | runId, kind, keyVersion, normalisationVersion | results marks the run as done |
| `RevisionRunFailed` | runId | runId, keyVersion | results refuses to stage until it is dealt with |
| `ObjectionRaised` | objectionId | objectionId, applicantId, rollNo, shift, questionNo | registration keeps a small copy so it only takes a fee for a real objection |
| `ObjectionUpheld` | objectionId | objectionId, applicantId, rollNo, shift, questionNo, paymentId, amountPaise, keyVersion | registration creates the refund row |
| `ObjectionRejected` | objectionId | same as ObjectionUpheld | registration marks its copy. No refund. |

### results

| Event | aggregateId | Payload | Used by |
|---|---|---|---|
| `ResultsStaged` | revision | revision, normalisationVersion, candidates, publishAt, reason | None |
| `ResultsPublished` | revision | revision, normalisationVersion, candidates, publishAt | None. Written once, by whichever announcer loop updates `announced_at` first. |

## What can go wrong and what happens

| Situation | Result |
|---|---|
| Relay crashes after writing to Redis, before marking | Event is sent twice. Inbox skips the second. |
| Redis loses the stream | Outbox rows are still there. Nothing replays them automatically today, I did not build a replay command. |
| A consumer is down for an hour | Events wait in the stream. It catches up. Nothing is lost while the stream is not trimmed. |
| A handler keeps failing | Stays pending, retried, then goes to `dlq.<group>` after 5 deliveries. |
| Event arrives before the thing it refers to | Handler throws, retry later succeeds. |
| An event with a new shape | Not handled. The `version` field is there, but there are no upcasters and no parking of unknown versions. A payload that does not match the consumer's schema is retried, then dead lettered. |
