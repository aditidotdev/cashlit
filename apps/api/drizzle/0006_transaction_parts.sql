CREATE TABLE "transaction_parts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"transaction_id" uuid NOT NULL,
	"position" smallint NOT NULL,
	"amount_paise" bigint NOT NULL,
	"category_id" smallint,
	"note_enc" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "transaction_parts_amount_positive" CHECK ("transaction_parts"."amount_paise" > 0),
	CONSTRAINT "transaction_parts_position_positive" CHECK ("transaction_parts"."position" > 0)
);
--> statement-breakpoint
ALTER TABLE "transaction_parts" ADD CONSTRAINT "transaction_parts_transaction_id_transactions_id_fk" FOREIGN KEY ("transaction_id") REFERENCES "public"."transactions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transaction_parts" ADD CONSTRAINT "transaction_parts_category_id_categories_id_fk" FOREIGN KEY ("category_id") REFERENCES "public"."categories"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "transaction_parts_active_position_idx" ON "transaction_parts" USING btree ("transaction_id","position") WHERE "transaction_parts"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "transaction_parts_category_idx" ON "transaction_parts" USING btree ("category_id");