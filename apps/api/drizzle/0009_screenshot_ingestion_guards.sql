-- Screenshots that couldn't be read (DECISIONS.md D-041). Never hard-deleted, as in 0003.
CREATE TRIGGER ingestion_issues_no_delete BEFORE DELETE ON "ingestion_issues"
  FOR EACH ROW EXECUTE FUNCTION cashlit_forbid_row_change();
--> statement-breakpoint
INSERT INTO "app_meta" ("key", "value") VALUES ('schema_version', '5')
ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value", "updated_at" = now();
