CREATE TABLE "reference"."outbox" (
	"id" uuid PRIMARY KEY NOT NULL,
	"path" text NOT NULL,
	"body" jsonb NOT NULL,
	"status" text NOT NULL,
	"attempts" integer NOT NULL,
	"next_attempt_at" timestamp (3) with time zone NOT NULL,
	"delivered_at" timestamp (3) with time zone
);
