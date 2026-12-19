CREATE TABLE "inbox" (
	"consumer" text NOT NULL,
	"event_id" uuid NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inbox_consumer_event_id_pk" PRIMARY KEY("consumer","event_id")
);
--> statement-breakpoint
CREATE TABLE "outbox" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"event_id" uuid NOT NULL,
	"type" text NOT NULL,
	"version" integer NOT NULL,
	"aggregate_id" text NOT NULL,
	"trace_id" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"payload" jsonb NOT NULL,
	"published_at" timestamp with time zone,
	CONSTRAINT "outbox_event_id_unique" UNIQUE("event_id")
);
--> statement-breakpoint
CREATE TABLE "applicants" (
	"applicant_id" uuid PRIMARY KEY NOT NULL,
	"date_of_birth" date NOT NULL
);
--> statement-breakpoint
CREATE TABLE "norm_versions" (
	"version" integer PRIMARY KEY NOT NULL,
	"candidates" integer NOT NULL,
	"formula" text NOT NULL,
	"key_versions" jsonb NOT NULL,
	"completed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "result_revisions" (
	"revision" integer PRIMARY KEY NOT NULL,
	"norm_version" integer NOT NULL,
	"publish_at" timestamp with time zone NOT NULL,
	"reason" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"candidates" integer NOT NULL,
	"announced_at" timestamp with time zone,
	CONSTRAINT "result_revisions_positive" CHECK ("result_revisions"."revision" >= 1)
);
--> statement-breakpoint
CREATE TABLE "results" (
	"revision" integer NOT NULL,
	"roll_no" text NOT NULL,
	"applicant_id" uuid NOT NULL,
	"shift" integer NOT NULL,
	"raw_quarters" integer NOT NULL,
	"wrong" integer NOT NULL,
	"normalised" numeric(12, 2) NOT NULL,
	"merit_rank" integer NOT NULL,
	CONSTRAINT "results_revision_roll_no_pk" PRIMARY KEY("revision","roll_no"),
	CONSTRAINT "results_rank_positive" CHECK ("results"."merit_rank" >= 1)
);
--> statement-breakpoint
CREATE TABLE "revision_runs" (
	"run_id" uuid PRIMARY KEY NOT NULL,
	"key_version" integer NOT NULL,
	"kind" text NOT NULL,
	"opened_at" timestamp with time zone DEFAULT now() NOT NULL,
	"applied_at" timestamp with time zone,
	"norm_version" integer,
	"failed" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "staged_scores" (
	"norm_version" integer NOT NULL,
	"roll_no" text NOT NULL,
	"applicant_id" uuid NOT NULL,
	"shift" integer NOT NULL,
	"key_version" integer NOT NULL,
	"raw_quarters" integer NOT NULL,
	"wrong" integer NOT NULL,
	"normalised" numeric(12, 2) NOT NULL,
	CONSTRAINT "staged_scores_norm_version_roll_no_pk" PRIMARY KEY("norm_version","roll_no")
);
--> statement-breakpoint
ALTER TABLE "results" ADD CONSTRAINT "results_revision_result_revisions_revision_fk" FOREIGN KEY ("revision") REFERENCES "public"."result_revisions"("revision") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "outbox" USING btree ("id") WHERE "outbox"."published_at" is null;--> statement-breakpoint
CREATE INDEX "results_merit_idx" ON "results" USING btree ("revision","merit_rank","roll_no");