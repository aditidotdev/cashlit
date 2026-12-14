-- Parts of a split payment (DECISIONS.md D-037). Never hard-deleted, as in 0003.
CREATE TRIGGER transaction_parts_no_delete BEFORE DELETE ON "transaction_parts"
  FOR EACH ROW EXECUTE FUNCTION cashlit_forbid_row_change();
--> statement-breakpoint
-- If an entry has parts: at least two, adding up to its amount, money out, and
-- no category on the entry itself. Checked at commit, so parts can be replaced.
CREATE FUNCTION cashlit_check_parts() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  entry_id uuid;
  parts bigint;
  total numeric;
BEGIN
  IF TG_TABLE_NAME = 'transactions' THEN
    entry_id := NEW.id;
  ELSE
    entry_id := NEW.transaction_id;
  END IF;
  SELECT count(*), sum(amount_paise) INTO parts, total
    FROM transaction_parts WHERE transaction_id = entry_id AND deleted_at IS NULL;
  IF parts > 0 AND NOT EXISTS (
    SELECT 1 FROM transactions t
    WHERE t.id = entry_id AND parts >= 2 AND t.amount_paise = total
      AND t.category_id IS NULL AND t.direction = 'debit'
  ) THEN
    RAISE EXCEPTION 'cashlit: the parts of an entry do not fit it'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'transaction_parts_fit_entry';
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER transaction_parts_fit_entry
  AFTER INSERT OR UPDATE ON "transaction_parts"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION cashlit_check_parts();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER transactions_fit_parts
  AFTER UPDATE OF amount_paise, category_id, direction ON "transactions"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION cashlit_check_parts();
--> statement-breakpoint
INSERT INTO "app_meta" ("key", "value") VALUES ('schema_version', '4')
ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value", "updated_at" = now();
