import { sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

export const contacts = pgTable('contacts', {
  applicantId: uuid('applicant_id').primaryKey(),
  fullName: text('full_name').notNull(),
  phone: text('phone'),
  rollNo: text('roll_no'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const notifications = pgTable(
  'notifications',
  {
    id: uuid('id').primaryKey(),
    applicantId: uuid('applicant_id').notNull(),
    kind: text('kind').notNull(),
    ref: text('ref').notNull(),
    channel: text('channel').notNull(),
    status: text('status').notNull().default('PENDING'),
    attempts: integer('attempts').notNull().default(0),
    body: text('body').notNull(),
    vendorRef: text('vendor_ref'),
    lastError: text('last_error'),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    claimedAt: timestamp('claimed_at', { withTimezone: true }),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('notifications_once_idx').on(t.applicantId, t.kind, t.ref, t.channel),
    index('notifications_due_idx').on(t.nextAttemptAt).where(sql`${t.status} = 'PENDING'`),
    index('notifications_status_idx').on(t.status),
    check('notifications_kind_chk', sql`${t.kind} in ('ADMIT_CARD', 'RESULT', 'REFUND')`),
    check('notifications_channel_chk', sql`${t.channel} in ('SMS', 'WHATSAPP')`),
    check(
      'notifications_status_chk',
      sql`${t.status} in ('PENDING', 'SENDING', 'SENT', 'DELIVERED', 'FAILED', 'NO_RECEIPT', 'SKIPPED')`,
    ),
  ],
);

export const departments = pgTable('departments', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  webhookUrl: text('webhook_url').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const publishedRevisions = pgTable('published_revisions', {
  revision: integer('revision').primaryKey(),
  notice: jsonb('notice').notNull(),
  publishedAt: timestamp('published_at', { withTimezone: true }).notNull().defaultNow(),
});

export const departmentDeliveries = pgTable(
  'department_deliveries',
  {
    departmentId: text('department_id').notNull(),
    revision: integer('revision').notNull(),
    status: text('status').notNull().default('PENDING'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    claimedAt: timestamp('claimed_at', { withTimezone: true }),
    lastError: text('last_error'),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.departmentId, t.revision] }),
    index('department_deliveries_open_idx')
      .on(t.departmentId, t.revision)
      .where(sql`${t.status} in ('PENDING', 'SENDING')`),
    check(
      'department_deliveries_status_chk',
      sql`${t.status} in ('PENDING', 'SENDING', 'DELIVERED', 'SUPERSEDED', 'FAILED')`,
    ),
  ],
);
