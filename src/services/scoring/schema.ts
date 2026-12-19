import { sql } from 'drizzle-orm';
import {
  bigserial,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

export const candidates = pgTable('candidates', {
  rollNo: text('roll_no').primaryKey(),
  applicantId: uuid('applicant_id').notNull(),
  shift: integer('shift').notNull(),
  cardVersion: integer('card_version').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const attendance = pgTable(
  'attendance',
  {
    rollNo: text('roll_no').primaryKey(),
    status: text('status').notNull(),
    source: text('source').notNull().default('ATTENDANCE'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check('attendance_status', sql`${t.status} in ('PRESENT', 'ABSENT')`)],
);

export const scanBatches = pgTable(
  'scan_batches',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    hubId: text('hub_id').notNull(),
    batchRef: text('batch_ref').notNull(),
    expectedSheets: integer('expected_sheets'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique('scan_batches_hub_ref').on(t.hubId, t.batchRef)],
);

export const sheets = pgTable(
  'sheets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    batchId: uuid('batch_id')
      .notNull()
      .references(() => scanBatches.id),
    sheetNo: integer('sheet_no').notNull(),
    contentHash: text('content_hash').notNull(),
    objectKey: text('object_key').notNull(),
    byteSize: integer('byte_size').notNull(),
    status: text('status').notNull().default('RECEIVED'),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    rollNo: text('roll_no'),
    shift: integer('shift'),
    answers: jsonb('answers'),
    source: text('source'),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
    readAt: timestamp('read_at', { withTimezone: true }),
  },
  (t) => [
    unique('sheets_batch_sheet_no').on(t.batchId, t.sheetNo),
    unique('sheets_content_hash').on(t.contentHash),
    uniqueIndex('sheets_one_read_per_roll').on(t.rollNo).where(sql`${t.status} = 'READ'`),
    index('sheets_received_idx').on(t.receivedAt).where(sql`${t.status} = 'RECEIVED'`),
    check('sheets_status', sql`${t.status} in ('RECEIVED', 'READ', 'REVIEW', 'QUARANTINED', 'REJECTED')`),
    check('sheets_sheet_no', sql`${t.sheetNo} >= 1`),
  ],
);

export const sheetDuplicates = pgTable('sheet_duplicates', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  batchId: uuid('batch_id').notNull(),
  sheetNo: integer('sheet_no').notNull(),
  contentHash: text('content_hash').notNull(),
  firstSheetId: uuid('first_sheet_id').notNull(),
  seenAt: timestamp('seen_at', { withTimezone: true }).notNull().defaultNow(),
});

export const reviewItems = pgTable(
  'review_items',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    sheetId: uuid('sheet_id')
      .notNull()
      .references(() => sheets.id),
    reason: text('reason').notNull(),
    detail: text('detail'),
    relatedSheetId: uuid('related_sheet_id'),
    status: text('status').notNull().default('OPEN'),
    resolvedBy: text('resolved_by'),
    resolution: text('resolution'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
  },
  (t) => [
    unique('review_items_sheet').on(t.sheetId),
    index('review_items_open_idx').on(t.id).where(sql`${t.status} = 'OPEN'`),
    check('review_items_status', sql`${t.status} in ('OPEN', 'RESOLVED', 'REJECTED')`),
    check(
      'review_items_reason',
      sql`${t.reason} in ('ROLL_UNREADABLE', 'UNKNOWN_ROLL', 'SMUDGED_MARKS', 'CONFLICT', 'ABSENT_CANDIDATE')`,
    ),
  ],
);

export const keyVersions = pgTable(
  'key_versions',
  {
    version: integer('version').primaryKey(),
    kind: text('kind').notNull(),
    reason: text('reason').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check('key_versions_kind', sql`${t.kind} in ('INITIAL', 'REVISION')`)],
);

export const keyShifts = pgTable(
  'key_shifts',
  {
    version: integer('version')
      .notNull()
      .references(() => keyVersions.version),
    shift: integer('shift').notNull(),
    questionCount: integer('question_count').notNull(),
  },
  (t) => [primaryKey({ columns: [t.version, t.shift] })],
);

export const answerKeys = pgTable(
  'answer_keys',
  {
    version: integer('version').notNull(),
    shift: integer('shift').notNull(),
    questionNo: integer('question_no').notNull(),
    answer: text('answer'),
    dropped: boolean('dropped').notNull().default(false),
  },
  (t) => [
    primaryKey({ columns: [t.version, t.shift, t.questionNo] }),
    foreignKey({ columns: [t.version, t.shift], foreignColumns: [keyShifts.version, keyShifts.shift] }),
    check('answer_keys_answer', sql`(${t.dropped} and ${t.answer} is null) or (not ${t.dropped} and ${t.answer} in ('A', 'B', 'C', 'D'))`),
    check('answer_keys_question', sql`${t.questionNo} >= 1`),
  ],
);

export const scores = pgTable(
  'scores',
  {
    sheetId: uuid('sheet_id')
      .notNull()
      .references(() => sheets.id),
    keyVersion: integer('key_version').notNull(),
    shift: integer('shift').notNull(),
    quarters: integer('quarters').notNull(),
    correct: integer('correct').notNull(),
    wrong: integer('wrong').notNull(),
    blank: integer('blank').notNull(),
    dropped: integer('dropped').notNull(),
    awards: jsonb('awards').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.sheetId, t.keyVersion] }),
    foreignKey({ columns: [t.keyVersion, t.shift], foreignColumns: [keyShifts.version, keyShifts.shift] }),
    check('scores_quarters', sql`${t.quarters} = 4 * ${t.correct} - ${t.wrong} + 4 * ${t.dropped}`),
    check('scores_counts', sql`${t.correct} >= 0 and ${t.wrong} >= 0 and ${t.blank} >= 0 and ${t.dropped} >= 0`),
  ],
);

export const scoreChanges = pgTable(
  'score_changes',
  {
    sheetId: uuid('sheet_id').notNull(),
    toVersion: integer('to_version').notNull(),
    questionNo: integer('question_no').notNull(),
    fromVersion: integer('from_version').notNull(),
    beforeQuarters: integer('before_quarters').notNull(),
    afterQuarters: integer('after_quarters').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.sheetId, t.toVersion, t.questionNo] }),
    foreignKey({ columns: [t.sheetId, t.toVersion], foreignColumns: [scores.sheetId, scores.keyVersion] }),
  ],
);

export const scoreFailures = pgTable(
  'score_failures',
  {
    sheetId: uuid('sheet_id')
      .notNull()
      .references(() => sheets.id),
    keyVersion: integer('key_version').notNull(),
    reason: text('reason').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.sheetId, t.keyVersion] })],
);

export const revisionRuns = pgTable(
  'revision_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    kind: text('kind').notNull(),
    keyVersion: integer('key_version').notNull(),
    shifts: jsonb('shifts').notNull(),
    status: text('status').notNull().default('RESCORING'),
    detail: text('detail'),
    normalisationVersion: integer('normalisation_version'),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('revision_runs_one_per_key').on(t.keyVersion).where(sql`${t.kind} = 'KEY_REVISION'`),
    index('revision_runs_open_idx').on(t.createdAt).where(sql`${t.status} <> 'DONE'`),
    check('revision_runs_kind', sql`${t.kind} in ('KEY_REVISION', 'REFRESH')`),
    check(
      'revision_runs_status',
      sql`${t.status} in ('RESCORING', 'WAITING_FOR_SHEETS', 'DONE', 'FAILED')`,
    ),
  ],
);

export const normalisationVersions = pgTable('normalisation_versions', {
  version: integer('version').primaryKey(),
  formula: text('formula').notNull(),
  inputsHash: text('inputs_hash').notNull(),
  keyVersions: jsonb('key_versions').notNull(),
  candidates: integer('candidates').notNull(),
  overallMean: numeric('overall_mean').notNull(),
  overallSd: numeric('overall_sd').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const shiftStats = pgTable(
  'shift_stats',
  {
    normVersion: integer('norm_version')
      .notNull()
      .references(() => normalisationVersions.version),
    shift: integer('shift').notNull(),
    candidates: integer('candidates').notNull(),
    mean: numeric('mean').notNull(),
    sd: numeric('sd').notNull(),
  },
  (t) => [primaryKey({ columns: [t.normVersion, t.shift] })],
);

export const normalisedScores = pgTable(
  'normalised_scores',
  {
    normVersion: integer('norm_version')
      .notNull()
      .references(() => normalisationVersions.version),
    sheetId: uuid('sheet_id').notNull(),
    rollNo: text('roll_no').notNull(),
    shift: integer('shift').notNull(),
    keyVersion: integer('key_version').notNull(),
    rawQuarters: integer('raw_quarters').notNull(),
    normalised: numeric('normalised', { precision: 12, scale: 2 }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.normVersion, t.sheetId] }),
    foreignKey({ columns: [t.sheetId, t.keyVersion], foreignColumns: [scores.sheetId, scores.keyVersion] }),
    index('normalised_scores_roll_idx').on(t.rollNo),
  ],
);

export const objections = pgTable(
  'objections',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    applicantId: uuid('applicant_id').notNull(),
    rollNo: text('roll_no').notNull(),
    shift: integer('shift').notNull(),
    questionNo: integer('question_no').notNull(),
    claimedAnswer: text('claimed_answer'),
    reason: text('reason').notNull(),
    status: text('status').notNull().default('AWAITING_FEE'),
    feePaymentId: uuid('fee_payment_id'),
    feePaise: integer('fee_paise'),
    keyVersion: integer('key_version').references(() => keyVersions.version),
    raisedAt: timestamp('raised_at', { withTimezone: true }).notNull().defaultNow(),
    paidAt: timestamp('paid_at', { withTimezone: true }),
    ruledAt: timestamp('ruled_at', { withTimezone: true }),
    ruledBy: text('ruled_by'),
    rulingNote: text('ruling_note'),
  },
  (t) => [
    unique('objections_one_per_question').on(t.rollNo, t.questionNo),
    index('objections_applicant_idx').on(t.applicantId),
    index('objections_status_idx').on(t.status, t.raisedAt),
    check('objections_status', sql`${t.status} in ('AWAITING_FEE', 'PAID', 'UPHELD', 'REJECTED')`),
    check('objections_fee_recorded', sql`${t.status} = 'AWAITING_FEE' or ${t.feePaymentId} is not null`),
    check(
      'objections_ruling_recorded',
      sql`${t.status} not in ('UPHELD', 'REJECTED') or (${t.ruledAt} is not null and ${t.ruledBy} is not null)`,
    ),
    check('objections_key_only_when_upheld', sql`${t.keyVersion} is null or ${t.status} = 'UPHELD'`),
    check('objections_answer', sql`${t.claimedAnswer} is null or ${t.claimedAnswer} in ('A', 'B', 'C', 'D')`),
  ],
);
