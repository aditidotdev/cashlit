-- Budgets and bills set in the chat (DECISIONS.md D-046). Never hard-deleted, as in 0003.
CREATE TRIGGER budgets_no_delete BEFORE DELETE ON "budgets"
  FOR EACH ROW EXECUTE FUNCTION cashlit_forbid_row_change();
--> statement-breakpoint
CREATE TRIGGER bills_no_delete BEFORE DELETE ON "bills"
  FOR EACH ROW EXECUTE FUNCTION cashlit_forbid_row_change();
--> statement-breakpoint
INSERT INTO "app_meta" ("key", "value") VALUES ('schema_version', '7')
ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value", "updated_at" = now();
