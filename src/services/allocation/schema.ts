import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  boolean,
  check,
  index,
  integer,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';

export const applicants = pgTable('applicants', {
  id: uuid('id').primaryKey(),
  fullName: text('full_name').notNull(),
  dateOfBirth: text('date_of_birth').notNull(),
  pref1: text('pref_1').notNull(),
  pref2: text('pref_2').notNull(),
  pref3: text('pref_3').notNull(),
  needsGroundFloor: boolean('needs_ground_floor').notNull().default(false),
  needsScribe: boolean('needs_scribe').notNull().default(false),
  appliedAt: timestamp('applied_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const centres = pgTable('centres', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  district: text('district').notNull(),
  status: text('status').notNull().default('ACTIVE'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const slots = pgTable(
  'slots',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    centreId: text('centre_id')
      .notNull()
      .references(() => centres.id),
    shift: integer('shift').notNull(),
    seats: integer('seats').notNull(),
    groundFloorSeats: integer('ground_floor_seats').notNull().default(0),
    scribeSeats: integer('scribe_seats').notNull().default(0),
    allocated: integer('allocated').notNull().default(0),
    allocatedGroundFloor: integer('allocated_ground_floor').notNull().default(0),
    allocatedScribe: integer('allocated_scribe').notNull().default(0),
  },
  (t) => [
    unique('slots_centre_shift').on(t.centreId, t.shift),
    check('slots_allocated_within_seats', sql`${t.allocated} >= 0 and ${t.allocated} <= ${t.seats}`),
    check(
      'slots_ground_floor_within_limit',
      sql`${t.allocatedGroundFloor} >= 0 and ${t.allocatedGroundFloor} <= ${t.groundFloorSeats}`,
    ),
    check(
      'slots_scribe_within_limit',
      sql`${t.allocatedScribe} >= 0 and ${t.allocatedScribe} <= ${t.scribeSeats}`,
    ),
    check(
      'slots_special_seats_are_part_of_seats',
      sql`${t.groundFloorSeats} <= ${t.seats} and ${t.scribeSeats} <= ${t.seats}`,
    ),
  ],
);

export const allocationRuns = pgTable('allocation_runs', {
  id: uuid('id').primaryKey(),
  seq: bigserial('seq', { mode: 'number' }).notNull().unique(),
  kind: text('kind').notNull(),
  centreId: text('centre_id'),
  status: text('status').notNull(),
  inputHash: text('input_hash'),
  scope: integer('scope').notNull().default(0),
  assigned: integer('assigned').notNull().default(0),
  unallocated: integer('unallocated').notNull().default(0),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
});

export const seatAssignments = pgTable(
  'seat_assignments',
  {
    applicantId: uuid('applicant_id')
      .primaryKey()
      .references(() => applicants.id),
    slotId: integer('slot_id')
      .notNull()
      .references(() => slots.id),
    runId: uuid('run_id')
      .notNull()
      .references(() => allocationRuns.id),
    prefRank: smallint('pref_rank').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('seat_assignments_slot_idx').on(t.slotId),
    check('seat_assignments_rank', sql`${t.prefRank} between 1 and 4`),
  ],
);

export const unallocated = pgTable('unallocated', {
  applicantId: uuid('applicant_id')
    .primaryKey()
    .references(() => applicants.id),
  runId: uuid('run_id')
    .notNull()
    .references(() => allocationRuns.id),
  reason: text('reason').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const attendanceRecords = pgTable(
  'attendance_records',
  {
    recordId: text('record_id').primaryKey(),
    hubId: text('hub_id').notNull(),
    batchId: text('batch_id').notNull(),
    rollNo: text('roll_no').notNull(),
    applicantId: uuid('applicant_id'),
    centreId: text('centre_id').notNull(),
    seatCentreId: text('seat_centre_id'),
    shift: integer('shift'),
    scannedAt: timestamp('scanned_at', { withTimezone: true }).notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
    late: boolean('late').notNull(),
    flag: text('flag'),
    status: text('status').notNull().default('PRESENT'),
  },
  (t) => [
    index('attendance_roll_idx').on(t.rollNo, t.scannedAt),
    index('attendance_applicant_idx').on(t.applicantId),
    index('attendance_centre_idx').on(t.centreId),
    check('attendance_flag', sql`${t.flag} is null or ${t.flag} in ('UNKNOWN_ROLL', 'NO_SEAT', 'WRONG_CENTRE')`),
    check('attendance_status', sql`${t.status} in ('PRESENT', 'ABSENT')`),
  ],
);

export const rollNumbers = pgTable('roll_numbers', {
  applicantId: uuid('applicant_id')
    .primaryKey()
    .references(() => applicants.id),
  rollNo: bigint('roll_no', { mode: 'number' }).notNull().unique().generatedAlwaysAsIdentity(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const admitCards = pgTable(
  'admit_cards',
  {
    applicantId: uuid('applicant_id')
      .notNull()
      .references(() => applicants.id),
    version: integer('version').notNull(),
    centreId: text('centre_id')
      .notNull()
      .references(() => centres.id),
    shift: integer('shift').notNull(),
    status: text('status').notNull(),
    reason: text('reason').notNull(),
    batchId: text('batch_id'),
    chunkNo: integer('chunk_no'),
    objectKey: text('object_key'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    readyAt: timestamp('ready_at', { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.applicantId, t.version] }),
    check('admit_cards_status', sql`${t.status} in ('PENDING', 'READY', 'SUPERSEDED')`),
    check('admit_cards_version', sql`${t.version} >= 1`),
    index('admit_cards_chunk_pending_idx')
      .on(t.batchId, t.chunkNo)
      .where(sql`${t.status} = 'PENDING'`),
    index('admit_cards_pending_age_idx')
      .on(t.createdAt)
      .where(sql`${t.status} = 'PENDING'`),
  ],
);
