import { sql } from 'drizzle-orm';
import {
  bigserial,
  check,
  index,
  integer,
  jsonb,
  pgTable,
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
      sql`${t.reason} in ('ROLL_UNREADABLE', 'UNKNOWN_ROLL', 'SMUDGED_MARKS', 'CONFLICT')`,
    ),
  ],
);
