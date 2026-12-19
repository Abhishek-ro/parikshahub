CREATE TABLE "admit_cards" (
	"applicant_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"centre_id" text NOT NULL,
	"shift" integer NOT NULL,
	"status" text NOT NULL,
	"reason" text NOT NULL,
	"batch_id" text,
	"chunk_no" integer,
	"object_key" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ready_at" timestamp with time zone,
	CONSTRAINT "admit_cards_applicant_id_version_pk" PRIMARY KEY("applicant_id","version"),
	CONSTRAINT "admit_cards_status" CHECK ("admit_cards"."status" in ('PENDING', 'READY', 'SUPERSEDED')),
	CONSTRAINT "admit_cards_version" CHECK ("admit_cards"."version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "roll_numbers" (
	"applicant_id" uuid PRIMARY KEY NOT NULL,
	"roll_no" bigint GENERATED ALWAYS AS IDENTITY (sequence name "roll_numbers_roll_no_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "roll_numbers_roll_no_unique" UNIQUE("roll_no")
);
--> statement-breakpoint
ALTER TABLE "admit_cards" ADD CONSTRAINT "admit_cards_applicant_id_applicants_id_fk" FOREIGN KEY ("applicant_id") REFERENCES "public"."applicants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "admit_cards" ADD CONSTRAINT "admit_cards_centre_id_centres_id_fk" FOREIGN KEY ("centre_id") REFERENCES "public"."centres"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "roll_numbers" ADD CONSTRAINT "roll_numbers_applicant_id_applicants_id_fk" FOREIGN KEY ("applicant_id") REFERENCES "public"."applicants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "admit_cards_chunk_pending_idx" ON "admit_cards" USING btree ("batch_id","chunk_no") WHERE "admit_cards"."status" = 'PENDING';--> statement-breakpoint
CREATE INDEX "admit_cards_pending_age_idx" ON "admit_cards" USING btree ("created_at") WHERE "admit_cards"."status" = 'PENDING';