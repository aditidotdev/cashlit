-- Same guard as 0003 for the statement tables (DECISIONS.md D-018, D-030):
-- what the bank said, and how each question was answered, is never deleted.
CREATE TRIGGER statement_imports_no_delete BEFORE DELETE ON "statement_imports"
  FOR EACH ROW EXECUTE FUNCTION cashlit_forbid_row_change();
--> statement-breakpoint
CREATE TRIGGER statement_lines_no_delete BEFORE DELETE ON "statement_lines"
  FOR EACH ROW EXECUTE FUNCTION cashlit_forbid_row_change();
--> statement-breakpoint
CREATE TRIGGER review_items_no_delete BEFORE DELETE ON "review_items"
  FOR EACH ROW EXECUTE FUNCTION cashlit_forbid_row_change();
--> statement-breakpoint
INSERT INTO "app_meta" ("key", "value") VALUES ('schema_version', '3')
ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value", "updated_at" = now();
