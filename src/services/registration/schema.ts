import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  date,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

export const applicants = pgTable('applicants', {
  id: uuid('id').primaryKey(),
  fullName: text('full_name').notNull(),
  dateOfBirth: date('date_of_birth').notNull(),
  email: text('email'),
  phone: text('phone'),
  districtPref1: text('district_pref_1').notNull(),
  districtPref2: text('district_pref_2').notNull(),
  districtPref3: text('district_pref_3').notNull(),
  needsGroundFloor: boolean('needs_ground_floor').notNull().default(false),
  needsScribe: boolean('needs_scribe').notNull().default(false),
  waiverEligible: boolean('waiver_eligible').notNull().default(false),
  status: text('status').notNull().default('REGISTERED'),
  appliedAt: timestamp('applied_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const payments = pgTable(
  'payments',
  {
    id: uuid('id').primaryKey(),
    applicantId: uuid('applicant_id')
      .notNull()
      .references(() => applicants.id),
    purpose: text('purpose').notNull(),
    objectionId: text('objection_id'),
    amountPaise: integer('amount_paise').notNull(),
    status: text('status').notNull(),
    idempotencyKey: text('idempotency_key').notNull().unique(),
    gatewayRef: text('gateway_ref'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('one_live_exam_fee_per_applicant')
      .on(t.applicantId)
      .where(sql`${t.purpose} = 'EXAM_FEE' and ${t.status} in ('PENDING', 'SUCCEEDED', 'DISPUTED')`),
    uniqueIndex('one_live_payment_per_objection')
      .on(t.objectionId)
      .where(
        sql`${t.purpose} = 'OBJECTION_FEE' and ${t.status} in ('PENDING', 'SUCCEEDED', 'DISPUTED')`,
      ),
  ],
);

export const gatewayEvents = pgTable('gateway_events', {
  gatewayEventId: text('gateway_event_id').primaryKey(),
  paymentId: uuid('payment_id').references(() => payments.id),
  payload: jsonb('payload').notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
});

export const objections = pgTable(
  'objections',
  {
    id: text('id').primaryKey(),
    applicantId: uuid('applicant_id').notNull(),
    status: text('status').notNull().default('RAISED'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check('objections_status', sql`${t.status} in ('RAISED', 'UPHELD', 'REJECTED')`)],
);

export const refunds = pgTable(
  'refunds',
  {
    id: uuid('id').primaryKey(),
    objectionId: text('objection_id').notNull().unique(),
    paymentId: uuid('payment_id')
      .notNull()
      .unique()
      .references(() => payments.id),
    applicantId: uuid('applicant_id').notNull(),
    amountPaise: integer('amount_paise').notNull(),
    status: text('status').notNull().default('PENDING'),
    gatewayRef: text('gateway_ref'),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
  },
  (t) => [
    check('refunds_status', sql`${t.status} in ('PENDING', 'SUCCEEDED', 'FAILED')`),
    check('refunds_amount', sql`${t.amountPaise} > 0`),
  ],
);
