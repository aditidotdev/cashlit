-- Database-level guards for "never hard-delete financial records" (DECISIONS.md D-018).
-- The application soft-deletes (deleted_at) and archives (archived_at); these
-- triggers make a stray DELETE fail loudly instead of silently losing history.
-- TRUNCATE is deliberately still allowed: it is used only by the laptop-only
-- purge script and by tests on the *_test database.

CREATE FUNCTION cashlit_forbid_row_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'cashlit: % on % is not allowed (use soft delete / archive)', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'restrict_violation';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER transactions_no_delete BEFORE DELETE ON "transactions"
  FOR EACH ROW EXECUTE FUNCTION cashlit_forbid_row_change();
--> statement-breakpoint
CREATE TRIGGER payees_no_delete BEFORE DELETE ON "payees"
  FOR EACH ROW EXECUTE FUNCTION cashlit_forbid_row_change();
--> statement-breakpoint
CREATE TRIGGER categories_no_delete BEFORE DELETE ON "categories"
  FOR EACH ROW EXECUTE FUNCTION cashlit_forbid_row_change();
--> statement-breakpoint
CREATE TRIGGER accounts_no_delete BEFORE DELETE ON "accounts"
  FOR EACH ROW EXECUTE FUNCTION cashlit_forbid_row_change();
--> statement-breakpoint
-- The audit log is append-only: no edits, no deletes.
CREATE TRIGGER audit_log_append_only BEFORE UPDATE OR DELETE ON "audit_log"
  FOR EACH ROW EXECUTE FUNCTION cashlit_forbid_row_change();
--> statement-breakpoint
INSERT INTO "app_meta" ("key", "value") VALUES ('schema_version', '2')
ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value", "updated_at" = now();
