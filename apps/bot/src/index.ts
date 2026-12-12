import { configureOutboundNetwork, createLogger } from "@paisa/shared";
import { createApiClient } from "./api-client";
import { createBot } from "./bot";
import { loadBotEnv } from "./env";

configureOutboundNetwork();
const env = loadBotEnv();
const logger = createLogger("bot", { level: env.LOG_LEVEL });

const bot = createBot({
  token: env.TELEGRAM_BOT_TOKEN,
  ownerId: env.ALLOWED_TELEGRAM_USER_ID,
  api: createApiClient({ baseUrl: env.API_BASE_URL, token: env.API_INTERNAL_TOKEN }),
  logger,
  hashKey: env.LOG_HASH_KEY,
});

const stop = (signal: string) => {
  logger.info({ event: "shutdown", signal }, "shutting down");
  void bot.stop();
};
process.once("SIGINT", () => stop("SIGINT"));
process.once("SIGTERM", () => stop("SIGTERM"));

// Uncaught errors are printed raw by Node, and grammY errors contain the bot
// token in request URLs. Route them through the redacting logger instead.
const fatal = (event: string) => (err: unknown) => {
  logger.fatal({ event, err }, "fatal error");
  process.exit(1);
};
process.on("uncaughtException", fatal("uncaught_exception"));
process.on("unhandledRejection", fatal("unhandled_rejection"));

try {
  // Long polling only (DECISIONS.md D-001): make sure no webhook is registered.
  await bot.api.deleteWebhook();
  await bot.api.setMyCommands([
    { command: "start", description: "Check that Paisa Buddy is running" },
  ]);
  await bot.start({
    allowed_updates: ["message", "callback_query"],
    onStart: (info) =>
      logger.info({ event: "bot_started", mode: "long_polling" }, `@${info.username} started`),
  });
} catch (err) {
  fatal("telegram_error")(err);
}
