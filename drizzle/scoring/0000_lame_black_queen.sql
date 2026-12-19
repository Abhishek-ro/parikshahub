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
CREATE TABLE "candidates" (
	"roll_no" text PRIMARY KEY NOT NULL,
	"applicant_id" uuid NOT NULL,
	"shift" integer NOT NULL,
	"card_version" integer NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "review_items" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"sheet_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"detail" text,
	"related_sheet_id" uuid,
	"status" text DEFAULT 'OPEN' NOT NULL,
	"resolved_by" text,
	"resolution" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	CONSTRAINT "review_items_sheet" UNIQUE("sheet_id"),
	CONSTRAINT "review_items_status" CHECK ("review_items"."status" in ('OPEN', 'RESOLVED', 'REJECTED')),
	CONSTRAINT "review_items_reason" CHECK ("review_items"."reason" in ('ROLL_UNREADABLE', 'UNKNOWN_ROLL', 'SMUDGED_MARKS', 'CONFLICT'))
);
--> statement-breakpoint
CREATE TABLE "scan_batches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"hub_id" text NOT NULL,
	"batch_ref" text NOT NULL,
	"expected_sheets" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "scan_batches_hub_ref" UNIQUE("hub_id","batch_ref")
);
--> statement-breakpoint
CREATE TABLE "sheet_duplicates" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"batch_id" uuid NOT NULL,
	"sheet_no" integer NOT NULL,
	"content_hash" text NOT NULL,
	"first_sheet_id" uuid NOT NULL,
	"seen_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sheets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"batch_id" uuid NOT NULL,
	"sheet_no" integer NOT NULL,
	"content_hash" text NOT NULL,
	"object_key" text NOT NULL,
	"byte_size" integer NOT NULL,
	"status" text DEFAULT 'RECEIVED' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"roll_no" text,
	"shift" integer,
	"answers" jsonb,
	"source" text,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"read_at" timestamp with time zone,
	CONSTRAINT "sheets_batch_sheet_no" UNIQUE("batch_id","sheet_no"),
	CONSTRAINT "sheets_content_hash" UNIQUE("content_hash"),
	CONSTRAINT "sheets_status" CHECK ("sheets"."status" in ('RECEIVED', 'READ', 'REVIEW', 'QUARANTINED', 'REJECTED')),
	CONSTRAINT "sheets_sheet_no" CHECK ("sheets"."sheet_no" >= 1)
);
--> statement-breakpoint
ALTER TABLE "review_items" ADD CONSTRAINT "review_items_sheet_id_sheets_id_fk" FOREIGN KEY ("sheet_id") REFERENCES "public"."sheets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sheets" ADD CONSTRAINT "sheets_batch_id_scan_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."scan_batches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "outbox" USING btree ("id") WHERE "outbox"."published_at" is null;--> statement-breakpoint
CREATE INDEX "review_items_open_idx" ON "review_items" USING btree ("id") WHERE "review_items"."status" = 'OPEN';--> statement-breakpoint
CREATE UNIQUE INDEX "sheets_one_read_per_roll" ON "sheets" USING btree ("roll_no") WHERE "sheets"."status" = 'READ';--> statement-breakpoint
CREATE INDEX "sheets_received_idx" ON "sheets" USING btree ("received_at") WHERE "sheets"."status" = 'RECEIVED';