ALTER TYPE "public"."txn_source" ADD VALUE 'screenshot';--> statement-breakpoint
CREATE TABLE "ingestion_issues" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"source" "txn_source" NOT NULL,
	"reason" text NOT NULL,
	"content_key" text NOT NULL,
	"fields_enc" text NOT NULL,
	"resolution" text,
	"resolved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ingestion_issues_resolution_check" CHECK ("ingestion_issues"."resolution" is null or "ingestion_issues"."resolution" in ('dismissed', 'retried')),
	CONSTRAINT "ingestion_issues_resolved_together" CHECK (("ingestion_issues"."resolution" is null) = ("ingestion_issues"."resolved_at" is null))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "ingestion_issues_open_content_idx" ON "ingestion_issues" USING btree ("content_key") WHERE "ingestion_issues"."resolved_at" is null;