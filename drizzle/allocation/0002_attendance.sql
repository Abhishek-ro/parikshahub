CREATE TABLE "attendance_records" (
	"record_id" text PRIMARY KEY NOT NULL,
	"hub_id" text NOT NULL,
	"batch_id" text NOT NULL,
	"roll_no" text NOT NULL,
	"applicant_id" uuid,
	"centre_id" text NOT NULL,
	"seat_centre_id" text,
	"shift" integer,
	"scanned_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	"late" boolean NOT NULL,
	"flag" text,
	CONSTRAINT "attendance_flag" CHECK ("attendance_records"."flag" is null or "attendance_records"."flag" in ('UNKNOWN_ROLL', 'NO_SEAT', 'WRONG_CENTRE'))
);
--> statement-breakpoint
CREATE INDEX "attendance_roll_idx" ON "attendance_records" USING btree ("roll_no","scanned_at");--> statement-breakpoint
CREATE INDEX "attendance_applicant_idx" ON "attendance_records" USING btree ("applicant_id");--> statement-breakpoint
CREATE INDEX "attendance_centre_idx" ON "attendance_records" USING btree ("centre_id");