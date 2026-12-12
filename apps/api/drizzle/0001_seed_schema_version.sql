-- Seed the schema version the bot shows on /start. Idempotent.
INSERT INTO "app_meta" ("key", "value") VALUES ('schema_version', '1')
ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value", "updated_at" = now();
