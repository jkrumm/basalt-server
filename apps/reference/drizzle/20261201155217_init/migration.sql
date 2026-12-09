CREATE SCHEMA IF NOT EXISTS "reference";
--> statement-breakpoint
CREATE TABLE "reference"."notes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"body" text NOT NULL,
	"created_at" timestamp (3) with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX "notes_created_at_idx" ON "reference"."notes" USING btree ("created_at");