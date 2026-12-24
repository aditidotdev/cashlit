import { createLogger } from "@cashlit/shared";
import { buildApp } from "./app";
import { loadAppConfig } from "./config";
import { createCipher } from "./crypto";
import { createDb } from "./db/client";
import { loadApiEnv } from "./env";
import { oneAtATime, runScreenshotParser } from "./ingest/parser";
import { createScreenshotIngest } from "./ingest/screenshot";
import { createQuickLogParser } from "./ledger/quicklog";
import { createLedgerRepo } from "./ledger/repo";
import { syncReferenceData } from "./ledger/sync";
import { createGmailMailer } from "./mailer";
import { createNotifier } from "./notifications";
import { createPlansRepo } from "./plans";
import { createReconciler } from "./reconcile";
import { createReconcileQueries } from "./reconcile/queries";
import { createSettingsRepo } from "./settings";
import { createStatusRepo } from "./status";
import { asUser, createUsersRepo, requestUser } from "./users";

const env = loadApiEnv();
const logger = createLogger("api", { level: env.LOG_LEVEL });
// A bad config file stops the API here, with a message naming the file and field.
const config = loadAppConfig();
const { db, close } = createDb(env.DATABASE_URL);

try {
  const synced = await syncReferenceData(db, config);
  logger.info({ event: "reference_data_synced", ...synced }, "categories and accounts synced");
} catch (err) {
  logger.error({ event: "reference_sync_failed", err }, "could not sync categories/accounts");
  await close();
  process.exit(1);
}

const cipher = createCipher({ dataKey: env.DATA_ENCRYPTION_KEY, indexKey: env.BLIND_INDEX_KEY });
const users = createUsersRepo(db);
try {
  // budgets.yaml and bills.yaml are the owner's: they seed the owner's empty tables
  // once; after that the chat changes them. Other users start with none.
  const owner = await users.first();
  if (!owner) {
    logger.warn({ event: "no_users" }, "no users yet: add one with `npm run users -- add`");
  } else {
    const imported = await createPlansRepo(db, cipher, config, asUser(owner.id)).importFromFiles();
    if (imported.budgets + imported.bills > 0)
      logger.info({ event: "plans_imported", ...imported }, "budgets and bills copied from config");
  }
  const unclaimed = (await users.list()).filter((u) => u.telegramId === null);
  if (unclaimed.length > 0)
    logger.warn(
      { event: "user_unclaimed" },
      "existing data has no Telegram ID yet: run `npm run users -- claim`",
    );
} catch (err) {
  logger.error({ event: "plans_import_failed", err }, "could not import budgets.yaml/bills.yaml");
  await close();
  process.exit(1);
}
const mailer = createGmailMailer(env.SMTP_USER, env.SMTP_APP_PASSWORD);
if (!mailer)
  logger.warn({ event: "smtp_not_configured" }, "/export is off until SMTP is set in .env");

const screenshotsOn = config.ingestion.sources.screenshot.enabled;
if (!screenshotsOn) logger.warn({ event: "screenshots_off" }, "screenshots are off in config");

const app = buildApp({
  logger,
  internalToken: env.API_INTERNAL_TOKEN,
  statusRepo: createStatusRepo(db),
  users,
  ledger: {
    repo: createLedgerRepo(db, cipher, config, requestUser),
    config,
    parseQuickLog: createQuickLogParser(config),
  },
  // requestUser: each of these works for the user the request is for, and throws without one.
  exports: { settings: createSettingsRepo(db, cipher, requestUser), mailer },
  reconcile: {
    reconciler: createReconciler(db, cipher, config, requestUser),
    queries: createReconcileQueries(db, cipher, config, requestUser),
  },
  notifications: { notifier: createNotifier(db, cipher, config, requestUser) },
  plans: { plans: createPlansRepo(db, cipher, config, requestUser) },
  ingest: {
    enabled: screenshotsOn,
    screenshots: createScreenshotIngest(
      db,
      cipher,
      config,
      oneAtATime((image) => runScreenshotParser(image)),
      requestUser,
    ),
  },
});

async function shutdown(signal: string) {
  logger.info({ event: "shutdown", signal }, "shutting down");
  await app.close();
  await close();
  process.exit(0);
}
process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));

try {
  await app.listen({ host: env.API_HOST, port: env.API_PORT });
} catch (err) {
  logger.error({ event: "listen_failed", err }, "API failed to start");
  await close();
  process.exit(1);
}
