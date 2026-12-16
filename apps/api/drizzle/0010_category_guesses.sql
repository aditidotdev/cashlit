CREATE TABLE "category_guesses" (
	"transaction_id" uuid PRIMARY KEY NOT NULL,
	"method" text NOT NULL,
	"category_id" smallint NOT NULL,
	"outcome" text DEFAULT 'open' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "category_guesses_method_check" CHECK ("category_guesses"."method" in ('note', 'payee', 'merchant')),
	CONSTRAINT "category_guesses_outcome_check" CHECK ("category_guesses"."outcome" in ('open', 'confirmed', 'corrected'))
);
--> statement-breakpoint
ALTER TABLE "payees" ADD COLUMN "same_as_id" uuid;--> statement-breakpoint
ALTER TABLE "category_guesses" ADD CONSTRAINT "category_guesses_transaction_id_transactions_id_fk" FOREIGN KEY ("transaction_id") REFERENCES "public"."transactions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "category_guesses" ADD CONSTRAINT "category_guesses_category_id_categories_id_fk" FOREIGN KEY ("category_id") REFERENCES "public"."categories"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payees" ADD CONSTRAINT "payees_same_as_id_payees_id_fk" FOREIGN KEY ("same_as_id") REFERENCES "public"."payees"("id") ON DELETE no action ON UPDATE no action;