import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

export const applicants = pgTable('applicants', {
  applicantId: uuid('applicant_id').primaryKey(),
  dateOfBirth: date('date_of_birth', { mode: 'string' }).notNull(),
});

export const revisionRuns = pgTable('revision_runs', {
  runId: uuid('run_id').primaryKey(),
  keyVersion: integer('key_version').notNull(),
  kind: text('kind').notNull(),
  openedAt: timestamp('opened_at', { withTimezone: true }).notNull().defaultNow(),
  appliedAt: timestamp('applied_at', { withTimezone: true }),
  normVersion: integer('norm_version'),
  failed: boolean('failed').notNull().default(false),
});

export const normVersions = pgTable('norm_versions', {
  version: integer('version').primaryKey(),
  candidates: integer('candidates').notNull(),
  formula: text('formula').notNull(),
  keyVersions: jsonb('key_versions').notNull(),
  completedAt: timestamp('completed_at', { withTimezone: true }).notNull().defaultNow(),
});

export const stagedScores = pgTable(
  'staged_scores',
  {
    normVersion: integer('norm_version').notNull(),
    rollNo: text('roll_no').notNull(),
    applicantId: uuid('applicant_id').notNull(),
    shift: integer('shift').notNull(),
    keyVersion: integer('key_version').notNull(),
    rawQuarters: integer('raw_quarters').notNull(),
    wrong: integer('wrong').notNull(),
    normalised: numeric('normalised', { precision: 12, scale: 2 }).notNull(),
    changes: jsonb('changes').notNull().default(sql`'[]'::jsonb`),
  },
  (t) => [primaryKey({ columns: [t.normVersion, t.rollNo] })],
);

export const resultRevisions = pgTable(
  'result_revisions',
  {
    revision: integer('revision').primaryKey(),
    normVersion: integer('norm_version').notNull(),
    publishAt: timestamp('publish_at', { withTimezone: true }).notNull(),
    reason: text('reason').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    candidates: integer('candidates').notNull(),
    announcedAt: timestamp('announced_at', { withTimezone: true }),
  },
  (t) => [check('result_revisions_positive', sql`${t.revision} >= 1`)],
);

export const results = pgTable(
  'results',
  {
    revision: integer('revision').notNull(),
    rollNo: text('roll_no').notNull(),
    applicantId: uuid('applicant_id').notNull(),
    shift: integer('shift').notNull(),
    rawQuarters: integer('raw_quarters').notNull(),
    wrong: integer('wrong').notNull(),
    normalised: numeric('normalised', { precision: 12, scale: 2 }).notNull(),
    meritRank: integer('merit_rank').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.revision, t.rollNo] }),
    foreignKey({ columns: [t.revision], foreignColumns: [resultRevisions.revision] }),
    index('results_merit_idx').on(t.revision, t.meritRank, t.rollNo),
    check('results_rank_positive', sql`${t.meritRank} >= 1`),
  ],
);
