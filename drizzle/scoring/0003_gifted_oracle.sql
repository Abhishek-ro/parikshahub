CREATE TABLE "objections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"applicant_id" uuid NOT NULL,
	"roll_no" text NOT NULL,
	"shift" integer NOT NULL,
	"question_no" integer NOT NULL,
	"claimed_answer" text,
	"reason" text NOT NULL,
	"status" text DEFAULT 'AWAITING_FEE' NOT NULL,
	"fee_payment_id" uuid,
	"fee_paise" integer,
	"key_version" integer,
	"raised_at" timestamp with time zone DEFAULT now() NOT NULL,
	"paid_at" timestamp with time zone,
	"ruled_at" timestamp with time zone,
	"ruled_by" text,
	"ruling_note" text,
	CONSTRAINT "objections_one_per_question" UNIQUE("roll_no","question_no"),
	CONSTRAINT "objections_status" CHECK ("objections"."status" in ('AWAITING_FEE', 'PAID', 'UPHELD', 'REJECTED')),
	CONSTRAINT "objections_fee_recorded" CHECK ("objections"."status" = 'AWAITING_FEE' or "objections"."fee_payment_id" is not null),
	CONSTRAINT "objections_ruling_recorded" CHECK ("objections"."status" not in ('UPHELD', 'REJECTED') or ("objections"."ruled_at" is not null and "objections"."ruled_by" is not null)),
	CONSTRAINT "objections_key_only_when_upheld" CHECK ("objections"."key_version" is null or "objections"."status" = 'UPHELD'),
	CONSTRAINT "objections_answer" CHECK ("objections"."claimed_answer" is null or "objections"."claimed_answer" in ('A', 'B', 'C', 'D'))
);
--> statement-breakpoint
ALTER TABLE "objections" ADD CONSTRAINT "objections_key_version_key_versions_version_fk" FOREIGN KEY ("key_version") REFERENCES "public"."key_versions"("version") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "objections_applicant_idx" ON "objections" USING btree ("applicant_id");--> statement-breakpoint
CREATE INDEX "objections_status_idx" ON "objections" USING btree ("status","raised_at");