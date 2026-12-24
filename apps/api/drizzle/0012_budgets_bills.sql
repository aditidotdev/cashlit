CREATE TABLE "bills" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name_enc" text NOT NULL,
	"day" smallint NOT NULL,
	"notice_days" smallint NOT NULL,
	"amount_paise" bigint,
	"months" smallint[],
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "bills_day_range" CHECK ("bills"."day" between 1 and 31),
	CONSTRAINT "bills_notice_range" CHECK ("bills"."notice_days" between 0 and 20),
	CONSTRAINT "bills_amount_positive" CHECK ("bills"."amount_paise" is null or "bills"."amount_paise" > 0),
	CONSTRAINT "bills_months_range" CHECK ("bills"."months" is null or (cardinality("bills"."months") > 0 and 1 <= all("bills"."months") and 12 >= all("bills"."months")))
);
--> statement-breakpoint
CREATE TABLE "budgets" (
	"category_id" smallint PRIMARY KEY NOT NULL,
	"amount_paise" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "budgets_amount_positive" CHECK ("budgets"."amount_paise" > 0)
);
--> statement-breakpoint
ALTER TABLE "budgets" ADD CONSTRAINT "budgets_category_id_categories_id_fk" FOREIGN KEY ("category_id") REFERENCES "public"."categories"("id") ON DELETE no action ON UPDATE no action;