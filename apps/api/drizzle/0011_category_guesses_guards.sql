-- What the code guessed and how the owner answered (DECISIONS.md D-044). Never hard-deleted, as in 0003.
CREATE TRIGGER category_guesses_no_delete BEFORE DELETE ON "category_guesses"
  FOR EACH ROW EXECUTE FUNCTION cashlit_forbid_row_change();
--> statement-breakpoint
INSERT INTO "app_meta" ("key", "value") VALUES ('schema_version', '6')
ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value", "updated_at" = now();
