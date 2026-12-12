import { createLogger } from "@cashlit/shared";
import { buildApp } from "./app";
import { createDb } from "./db/client";
import { loadApiEnv } from "./env";
import { createStatusRepo } from "./status";

const env = loadApiEnv();
const logger = createLogger("api", { level: env.LOG_LEVEL });
const { db, close } = createDb(env.DATABASE_URL);

const app = buildApp({
  logger,
  internalToken: env.API_INTERNAL_TOKEN,
  statusRepo: createStatusRepo(db),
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
