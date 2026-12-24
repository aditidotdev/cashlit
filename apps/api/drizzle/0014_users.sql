-- More than one person (DECISIONS.md D-047). Every financial row gets a user_id.
-- Data that is already here belongs to the owner: a user row with a fixed id is
-- made for it, without a Telegram ID until `npm run users -- claim` gives one.
-- Composite foreign keys make sure a row can only point at rows of the same user.
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"telegram_id" bigint,
	"label" text NOT NULL,
	"ingest_token_hash" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"disabled_at" timestamp with time zone,
	CONSTRAINT "users_telegram_id_unique" UNIQUE("telegram_id"),
	CONSTRAINT "users_label_unique" UNIQUE("label"),
	CONSTRAINT "users_ingest_token_hash_unique" UNIQUE("ingest_token_hash"),
	CONSTRAINT "users_label_format" CHECK ("users"."label" ~ '^[a-z][a-z0-9_-]{0,19}$'),
	CONSTRAINT "users_telegram_id_positive" CHECK ("users"."telegram_id" is null or "users"."telegram_id" > 0)
);
--> statement-breakpoint
CREATE TRIGGER users_no_delete BEFORE DELETE ON "users"
  FOR EACH ROW EXECUTE FUNCTION cashlit_forbid_row_change();
--> statement-breakpoint
INSERT INTO "users" ("id", "label")
SELECT '00000000-0000-4000-8000-000000000001', 'owner'
WHERE EXISTS (SELECT 1 FROM "transactions") OR EXISTS (SELECT 1 FROM "payees")
   OR EXISTS (SELECT 1 FROM "audit_log") OR EXISTS (SELECT 1 FROM "statement_imports")
   OR EXISTS (SELECT 1 FROM "ingestion_issues") OR EXISTS (SELECT 1 FROM "notifications")
   OR EXISTS (SELECT 1 FROM "budgets") OR EXISTS (SELECT 1 FROM "bills")
   OR EXISTS (SELECT 1 FROM "user_settings");
--> statement-breakpoint
-- Keys and links that were global, and become per user below.
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_dedupe_key_unique";--> statement-breakpoint
ALTER TABLE "payees" DROP CONSTRAINT "payees_name_hash_unique";--> statement-breakpoint
ALTER TABLE "statement_lines" DROP CONSTRAINT "statement_lines_line_key_unique";--> statement-breakpoint
ALTER TABLE "transactions" DROP CONSTRAINT "transactions_client_ref_unique";--> statement-breakpoint
ALTER TABLE "category_guesses" DROP CONSTRAINT "category_guesses_transaction_id_transactions_id_fk";--> statement-breakpoint
ALTER TABLE "payees" DROP CONSTRAINT "payees_same_as_id_payees_id_fk";--> statement-breakpoint
ALTER TABLE "review_items" DROP CONSTRAINT "review_items_transaction_id_transactions_id_fk";--> statement-breakpoint
ALTER TABLE "review_items" DROP CONSTRAINT "review_items_line_id_statement_lines_id_fk";--> statement-breakpoint
ALTER TABLE "statement_lines" DROP CONSTRAINT "statement_lines_import_id_statement_imports_id_fk";--> statement-breakpoint
ALTER TABLE "statement_lines" DROP CONSTRAINT "statement_lines_transaction_id_transactions_id_fk";--> statement-breakpoint
ALTER TABLE "transaction_parts" DROP CONSTRAINT "transaction_parts_transaction_id_transactions_id_fk";--> statement-breakpoint
ALTER TABLE "transactions" DROP CONSTRAINT "transactions_payee_id_payees_id_fk";--> statement-breakpoint
ALTER TABLE "budgets" DROP CONSTRAINT "budgets_pkey";--> statement-breakpoint
ALTER TABLE "user_settings" DROP CONSTRAINT "user_settings_pkey";--> statement-breakpoint
DROP INDEX "audit_log_entity_idx";--> statement-breakpoint
DROP INDEX "ingestion_issues_open_content_idx";--> statement-breakpoint
DROP INDEX "statement_imports_account_period_idx";--> statement-breakpoint
DROP INDEX "statement_lines_account_date_idx";--> statement-breakpoint
DROP INDEX "transactions_occurred_at_active_idx";--> statement-breakpoint
DROP INDEX "transactions_ref_no_idx";--> statement-breakpoint
-- A constant default fills existing rows without rewriting them or firing the
-- no-update triggers (audit_log). It is dropped at once: new rows must name their user.
ALTER TABLE "audit_log" ADD COLUMN "user_id" uuid NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001';--> statement-breakpoint
ALTER TABLE "bills" ADD COLUMN "user_id" uuid NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001';--> statement-breakpoint
ALTER TABLE "budgets" ADD COLUMN "user_id" uuid NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001';--> statement-breakpoint
ALTER TABLE "category_guesses" ADD COLUMN "user_id" uuid NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001';--> statement-breakpoint
ALTER TABLE "ingestion_issues" ADD COLUMN "user_id" uuid NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001';--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "user_id" uuid NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001';--> statement-breakpoint
ALTER TABLE "payees" ADD COLUMN "user_id" uuid NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001';--> statement-breakpoint
ALTER TABLE "review_items" ADD COLUMN "user_id" uuid NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001';--> statement-breakpoint
ALTER TABLE "statement_imports" ADD COLUMN "user_id" uuid NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001';--> statement-breakpoint
ALTER TABLE "statement_lines" ADD COLUMN "user_id" uuid NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001';--> statement-breakpoint
ALTER TABLE "transaction_parts" ADD COLUMN "user_id" uuid NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001';--> statement-breakpoint
ALTER TABLE "transactions" ADD COLUMN "user_id" uuid NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001';--> statement-breakpoint
ALTER TABLE "user_settings" ADD COLUMN "user_id" uuid NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001';--> statement-breakpoint
ALTER TABLE "audit_log" ALTER COLUMN "user_id" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "bills" ALTER COLUMN "user_id" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "budgets" ALTER COLUMN "user_id" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "category_guesses" ALTER COLUMN "user_id" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "ingestion_issues" ALTER COLUMN "user_id" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "notifications" ALTER COLUMN "user_id" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "payees" ALTER COLUMN "user_id" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "review_items" ALTER COLUMN "user_id" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "statement_imports" ALTER COLUMN "user_id" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "statement_lines" ALTER COLUMN "user_id" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "transaction_parts" ALTER COLUMN "user_id" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "transactions" ALTER COLUMN "user_id" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "user_settings" ALTER COLUMN "user_id" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "audit_log" ADD CONSTRAINT "audit_log_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bills" ADD CONSTRAINT "bills_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "budgets" ADD CONSTRAINT "budgets_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "category_guesses" ADD CONSTRAINT "category_guesses_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ingestion_issues" ADD CONSTRAINT "ingestion_issues_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payees" ADD CONSTRAINT "payees_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_items" ADD CONSTRAINT "review_items_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "statement_imports" ADD CONSTRAINT "statement_imports_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "statement_lines" ADD CONSTRAINT "statement_lines_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transaction_parts" ADD CONSTRAINT "transaction_parts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transactions" ADD CONSTRAINT "transactions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_settings" ADD CONSTRAINT "user_settings_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "budgets" ADD CONSTRAINT "budgets_pkey" PRIMARY KEY("user_id","category_id");--> statement-breakpoint
ALTER TABLE "user_settings" ADD CONSTRAINT "user_settings_pkey" PRIMARY KEY("user_id","key");--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_user_dedupe_key_key" UNIQUE("user_id","dedupe_key");--> statement-breakpoint
ALTER TABLE "payees" ADD CONSTRAINT "payees_user_name_hash_key" UNIQUE("user_id","name_hash");--> statement-breakpoint
ALTER TABLE "payees" ADD CONSTRAINT "payees_id_user_key" UNIQUE("id","user_id");--> statement-breakpoint
ALTER TABLE "statement_imports" ADD CONSTRAINT "statement_imports_id_user_key" UNIQUE("id","user_id");--> statement-breakpoint
ALTER TABLE "statement_lines" ADD CONSTRAINT "statement_lines_user_line_key_key" UNIQUE("user_id","line_key");--> statement-breakpoint
ALTER TABLE "statement_lines" ADD CONSTRAINT "statement_lines_id_user_key" UNIQUE("id","user_id");--> statement-breakpoint
ALTER TABLE "transactions" ADD CONSTRAINT "transactions_user_client_ref_key" UNIQUE("user_id","client_ref");--> statement-breakpoint
ALTER TABLE "transactions" ADD CONSTRAINT "transactions_id_user_key" UNIQUE("id","user_id");--> statement-breakpoint
ALTER TABLE "category_guesses" ADD CONSTRAINT "category_guesses_transaction_same_user_fk" FOREIGN KEY ("transaction_id","user_id") REFERENCES "public"."transactions"("id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payees" ADD CONSTRAINT "payees_same_as_same_user_fk" FOREIGN KEY ("same_as_id","user_id") REFERENCES "public"."payees"("id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_items" ADD CONSTRAINT "review_items_transaction_same_user_fk" FOREIGN KEY ("transaction_id","user_id") REFERENCES "public"."transactions"("id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_items" ADD CONSTRAINT "review_items_line_same_user_fk" FOREIGN KEY ("line_id","user_id") REFERENCES "public"."statement_lines"("id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "statement_lines" ADD CONSTRAINT "statement_lines_import_same_user_fk" FOREIGN KEY ("import_id","user_id") REFERENCES "public"."statement_imports"("id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "statement_lines" ADD CONSTRAINT "statement_lines_transaction_same_user_fk" FOREIGN KEY ("transaction_id","user_id") REFERENCES "public"."transactions"("id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transaction_parts" ADD CONSTRAINT "transaction_parts_transaction_same_user_fk" FOREIGN KEY ("transaction_id","user_id") REFERENCES "public"."transactions"("id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transactions" ADD CONSTRAINT "transactions_payee_same_user_fk" FOREIGN KEY ("payee_id","user_id") REFERENCES "public"."payees"("id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "audit_log_entity_idx" ON "audit_log" USING btree ("user_id","entity_type","entity_id");--> statement-breakpoint
CREATE UNIQUE INDEX "ingestion_issues_open_content_idx" ON "ingestion_issues" USING btree ("user_id","content_key") WHERE "ingestion_issues"."resolved_at" is null;--> statement-breakpoint
CREATE INDEX "statement_imports_account_period_idx" ON "statement_imports" USING btree ("user_id","account_id","period_end");--> statement-breakpoint
CREATE INDEX "statement_lines_account_date_idx" ON "statement_lines" USING btree ("user_id","account_id","txn_date");--> statement-breakpoint
CREATE INDEX "transactions_occurred_at_active_idx" ON "transactions" USING btree ("user_id","occurred_at") WHERE "transactions"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "transactions_ref_no_idx" ON "transactions" USING btree ("user_id","ref_no") WHERE "transactions"."ref_no" is not null;--> statement-breakpoint
INSERT INTO "app_meta" ("key", "value") VALUES ('schema_version', '8')
ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value", "updated_at" = now();
