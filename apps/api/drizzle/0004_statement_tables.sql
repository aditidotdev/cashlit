CREATE TABLE "notifications" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "notifications_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"kind" text NOT NULL,
	"dedupe_key" text NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sent_at" timestamp with time zone,
	CONSTRAINT "notifications_dedupe_key_unique" UNIQUE("dedupe_key")
);
--> statement-breakpoint
CREATE TABLE "review_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"transaction_id" uuid NOT NULL,
	"line_id" uuid,
	"resolution" text,
	"resolved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "review_items_kind_check" CHECK ("review_items"."kind" in ('confirm_match', 'not_in_statement')),
	CONSTRAINT "review_items_line_check" CHECK (("review_items"."kind" = 'confirm_match') = ("review_items"."line_id" is not null)),
	CONSTRAINT "review_items_resolution_check" CHECK ("review_items"."resolution" is null
        or "review_items"."resolution" = 'obsolete'
        or ("review_items"."kind" = 'confirm_match' and "review_items"."resolution" in ('same', 'separate'))
        or ("review_items"."kind" = 'not_in_statement' and "review_items"."resolution" in ('cash', 'duplicate', 'keep'))),
	CONSTRAINT "review_items_resolved_together" CHECK (("review_items"."resolution" is null) = ("review_items"."resolved_at" is null))
);
--> statement-breakpoint
CREATE TABLE "statement_imports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" smallint NOT NULL,
	"account_last4_enc" text NOT NULL,
	"period_start" date NOT NULL,
	"period_end" date NOT NULL,
	"last_day_partial" boolean NOT NULL,
	"opening_paise_enc" text NOT NULL,
	"closing_paise_enc" text NOT NULL,
	"line_count" integer NOT NULL,
	"new_line_count" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "statement_imports_period_order" CHECK ("statement_imports"."period_start" <= "statement_imports"."period_end"),
	CONSTRAINT "statement_imports_counts" CHECK ("statement_imports"."new_line_count" >= 0 and "statement_imports"."new_line_count" <= "statement_imports"."line_count")
);
--> statement-breakpoint
CREATE TABLE "statement_lines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"import_id" uuid NOT NULL,
	"account_id" smallint NOT NULL,
	"line_key" text NOT NULL,
	"txn_date" date NOT NULL,
	"amount_paise" bigint NOT NULL,
	"direction" "txn_direction" NOT NULL,
	"ref_no" text,
	"is_history" boolean NOT NULL,
	"state" text NOT NULL,
	"transaction_id" uuid,
	"held_details_enc" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "statement_lines_line_key_unique" UNIQUE("line_key"),
	CONSTRAINT "statement_lines_transaction_id_unique" UNIQUE("transaction_id"),
	CONSTRAINT "statement_lines_state_check" CHECK ("statement_lines"."state" in ('matched', 'added', 'held')),
	CONSTRAINT "statement_lines_amount_positive" CHECK ("statement_lines"."amount_paise" > 0),
	CONSTRAINT "statement_lines_held_unlinked" CHECK (("statement_lines"."state" = 'held') = ("statement_lines"."transaction_id" is null)),
	CONSTRAINT "statement_lines_held_details" CHECK (("statement_lines"."state" = 'held') = ("statement_lines"."held_details_enc" is not null))
);
--> statement-breakpoint
ALTER TABLE "audit_log" DROP CONSTRAINT "audit_log_action_check";--> statement-breakpoint
ALTER TABLE "categories" DROP CONSTRAINT "categories_kind_check";--> statement-breakpoint
ALTER TABLE "review_items" ADD CONSTRAINT "review_items_transaction_id_transactions_id_fk" FOREIGN KEY ("transaction_id") REFERENCES "public"."transactions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_items" ADD CONSTRAINT "review_items_line_id_statement_lines_id_fk" FOREIGN KEY ("line_id") REFERENCES "public"."statement_lines"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "statement_imports" ADD CONSTRAINT "statement_imports_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "statement_lines" ADD CONSTRAINT "statement_lines_import_id_statement_imports_id_fk" FOREIGN KEY ("import_id") REFERENCES "public"."statement_imports"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "statement_lines" ADD CONSTRAINT "statement_lines_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "statement_lines" ADD CONSTRAINT "statement_lines_transaction_id_transactions_id_fk" FOREIGN KEY ("transaction_id") REFERENCES "public"."transactions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "review_items_open_transaction_idx" ON "review_items" USING btree ("transaction_id") WHERE "review_items"."resolved_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "review_items_open_line_idx" ON "review_items" USING btree ("line_id") WHERE "review_items"."resolved_at" is null and "review_items"."line_id" is not null;--> statement-breakpoint
CREATE INDEX "statement_imports_account_period_idx" ON "statement_imports" USING btree ("account_id","period_end");--> statement-breakpoint
CREATE INDEX "statement_lines_account_date_idx" ON "statement_lines" USING btree ("account_id","txn_date");--> statement-breakpoint
CREATE INDEX "statement_lines_import_idx" ON "statement_lines" USING btree ("import_id");--> statement-breakpoint
CREATE INDEX "transactions_ref_no_idx" ON "transactions" USING btree ("ref_no") WHERE "transactions"."ref_no" is not null;--> statement-breakpoint
ALTER TABLE "audit_log" ADD CONSTRAINT "audit_log_action_check" CHECK ("audit_log"."action" in ('create', 'update', 'delete', 'restore', 'delete_all', 'restore_all', 'import'));--> statement-breakpoint
ALTER TABLE "categories" ADD CONSTRAINT "categories_kind_check" CHECK ("categories"."kind" in ('expense', 'income', 'transfer'));