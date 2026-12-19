CREATE TABLE "answer_keys" (
	"version" integer NOT NULL,
	"shift" integer NOT NULL,
	"question_no" integer NOT NULL,
	"answer" text,
	"dropped" boolean DEFAULT false NOT NULL,
	CONSTRAINT "answer_keys_version_shift_question_no_pk" PRIMARY KEY("version","shift","question_no"),
	CONSTRAINT "answer_keys_answer" CHECK (("answer_keys"."dropped" and "answer_keys"."answer" is null) or (not "answer_keys"."dropped" and "answer_keys"."answer" in ('A', 'B', 'C', 'D'))),
	CONSTRAINT "answer_keys_question" CHECK ("answer_keys"."question_no" >= 1)
);
--> statement-breakpoint
CREATE TABLE "key_shifts" (
	"version" integer NOT NULL,
	"shift" integer NOT NULL,
	"question_count" integer NOT NULL,
	CONSTRAINT "key_shifts_version_shift_pk" PRIMARY KEY("version","shift")
);
--> statement-breakpoint
CREATE TABLE "key_versions" (
	"version" integer PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"reason" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "key_versions_kind" CHECK ("key_versions"."kind" in ('INITIAL', 'REVISION'))
);
--> statement-breakpoint
CREATE TABLE "normalisation_versions" (
	"version" integer PRIMARY KEY NOT NULL,
	"formula" text NOT NULL,
	"inputs_hash" text NOT NULL,
	"key_versions" jsonb NOT NULL,
	"candidates" integer NOT NULL,
	"overall_mean" numeric NOT NULL,
	"overall_sd" numeric NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "normalised_scores" (
	"norm_version" integer NOT NULL,
	"sheet_id" uuid NOT NULL,
	"roll_no" text NOT NULL,
	"shift" integer NOT NULL,
	"key_version" integer NOT NULL,
	"raw_quarters" integer NOT NULL,
	"normalised" numeric(12, 2) NOT NULL,
	CONSTRAINT "normalised_scores_norm_version_sheet_id_pk" PRIMARY KEY("norm_version","sheet_id")
);
--> statement-breakpoint
CREATE TABLE "revision_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"key_version" integer NOT NULL,
	"shifts" jsonb NOT NULL,
	"status" text DEFAULT 'RESCORING' NOT NULL,
	"detail" text,
	"normalisation_version" integer,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "revision_runs_kind" CHECK ("revision_runs"."kind" in ('KEY_REVISION', 'REFRESH')),
	CONSTRAINT "revision_runs_status" CHECK ("revision_runs"."status" in ('RESCORING', 'WAITING_FOR_SHEETS', 'DONE', 'FAILED'))
);
--> statement-breakpoint
CREATE TABLE "score_changes" (
	"sheet_id" uuid NOT NULL,
	"to_version" integer NOT NULL,
	"question_no" integer NOT NULL,
	"from_version" integer NOT NULL,
	"before_quarters" integer NOT NULL,
	"after_quarters" integer NOT NULL,
	CONSTRAINT "score_changes_sheet_id_to_version_question_no_pk" PRIMARY KEY("sheet_id","to_version","question_no")
);
--> statement-breakpoint
CREATE TABLE "score_failures" (
	"sheet_id" uuid NOT NULL,
	"key_version" integer NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "score_failures_sheet_id_key_version_pk" PRIMARY KEY("sheet_id","key_version")
);
--> statement-breakpoint
CREATE TABLE "scores" (
	"sheet_id" uuid NOT NULL,
	"key_version" integer NOT NULL,
	"shift" integer NOT NULL,
	"quarters" integer NOT NULL,
	"correct" integer NOT NULL,
	"wrong" integer NOT NULL,
	"blank" integer NOT NULL,
	"dropped" integer NOT NULL,
	"awards" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "scores_sheet_id_key_version_pk" PRIMARY KEY("sheet_id","key_version"),
	CONSTRAINT "scores_quarters" CHECK ("scores"."quarters" = 4 * "scores"."correct" - "scores"."wrong" + 4 * "scores"."dropped"),
	CONSTRAINT "scores_counts" CHECK ("scores"."correct" >= 0 and "scores"."wrong" >= 0 and "scores"."blank" >= 0 and "scores"."dropped" >= 0)
);
--> statement-breakpoint
CREATE TABLE "shift_stats" (
	"norm_version" integer NOT NULL,
	"shift" integer NOT NULL,
	"candidates" integer NOT NULL,
	"mean" numeric NOT NULL,
	"sd" numeric NOT NULL,
	CONSTRAINT "shift_stats_norm_version_shift_pk" PRIMARY KEY("norm_version","shift")
);
--> statement-breakpoint
ALTER TABLE "answer_keys" ADD CONSTRAINT "answer_keys_version_shift_key_shifts_version_shift_fk" FOREIGN KEY ("version","shift") REFERENCES "public"."key_shifts"("version","shift") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "key_shifts" ADD CONSTRAINT "key_shifts_version_key_versions_version_fk" FOREIGN KEY ("version") REFERENCES "public"."key_versions"("version") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "normalised_scores" ADD CONSTRAINT "normalised_scores_norm_version_normalisation_versions_version_fk" FOREIGN KEY ("norm_version") REFERENCES "public"."normalisation_versions"("version") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "normalised_scores" ADD CONSTRAINT "normalised_scores_sheet_id_key_version_scores_sheet_id_key_version_fk" FOREIGN KEY ("sheet_id","key_version") REFERENCES "public"."scores"("sheet_id","key_version") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "score_changes" ADD CONSTRAINT "score_changes_sheet_id_to_version_scores_sheet_id_key_version_fk" FOREIGN KEY ("sheet_id","to_version") REFERENCES "public"."scores"("sheet_id","key_version") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "score_failures" ADD CONSTRAINT "score_failures_sheet_id_sheets_id_fk" FOREIGN KEY ("sheet_id") REFERENCES "public"."sheets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scores" ADD CONSTRAINT "scores_sheet_id_sheets_id_fk" FOREIGN KEY ("sheet_id") REFERENCES "public"."sheets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scores" ADD CONSTRAINT "scores_key_version_shift_key_shifts_version_shift_fk" FOREIGN KEY ("key_version","shift") REFERENCES "public"."key_shifts"("version","shift") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shift_stats" ADD CONSTRAINT "shift_stats_norm_version_normalisation_versions_version_fk" FOREIGN KEY ("norm_version") REFERENCES "public"."normalisation_versions"("version") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "normalised_scores_roll_idx" ON "normalised_scores" USING btree ("roll_no");--> statement-breakpoint
CREATE UNIQUE INDEX "revision_runs_one_per_key" ON "revision_runs" USING btree ("key_version") WHERE "revision_runs"."kind" = 'KEY_REVISION';--> statement-breakpoint
CREATE INDEX "revision_runs_open_idx" ON "revision_runs" USING btree ("created_at") WHERE "revision_runs"."status" <> 'DONE';