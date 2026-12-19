CREATE TABLE "attendance" (
	"roll_no" text PRIMARY KEY NOT NULL,
	"status" text NOT NULL,
	"source" text DEFAULT 'ATTENDANCE' NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "attendance_status" CHECK ("attendance"."status" in ('PRESENT', 'ABSENT'))
);
--> statement-breakpoint
ALTER TABLE "review_items" DROP CONSTRAINT "review_items_reason";--> statement-breakpoint
ALTER TABLE "review_items" ADD CONSTRAINT "review_items_reason" CHECK ("review_items"."reason" in ('ROLL_UNREADABLE', 'UNKNOWN_ROLL', 'SMUDGED_MARKS', 'CONFLICT', 'ABSENT_CANDIDATE'));