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
import { createReconciler } from "./reconcile";
import { createReconcileQueries } from "./reconcile/queries";
import { createSettingsRepo } from "./settings";
import { createStatusRepo } from "./status";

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
const mailer = createGmailMailer(env.SMTP_USER, env.SMTP_APP_PASSWORD);
if (!mailer)
  logger.warn({ event: "smtp_not_configured" }, "/export is off until SMTP is set in .env");

const screenshotsOn = config.ingestion.sources.screenshot.enabled && env.INGEST_TOKEN !== undefined;
if (!screenshotsOn)
  logger.warn(
    { event: "screenshots_off" },
    "screenshots are off until INGEST_TOKEN is set in .env",
  );

const app = buildApp({
  logger,
  internalToken: env.API_INTERNAL_TOKEN,
  statusRepo: createStatusRepo(db),
  ledger: {
    repo: createLedgerRepo(db, cipher, config),
    config,
    parseQuickLog: createQuickLogParser(config),
  },
  exports: { settings: createSettingsRepo(db, cipher), mailer },
  reconcile: {
    reconciler: createReconciler(db, cipher, config),
    queries: createReconcileQueries(db, cipher, config),
  },
  notifications: { notifier: createNotifier(db, cipher, config) },
  ingest: {
    token: screenshotsOn ? env.INGEST_TOKEN : undefined,
    screenshots: createScreenshotIngest(
      db,
      cipher,
      config,
      oneAtATime((image) => runScreenshotParser(image)),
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
