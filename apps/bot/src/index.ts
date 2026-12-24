import { configureOutboundNetwork, createLogger } from "@cashlit/shared";
import { createApiClient } from "./api-client";
import { createBot } from "./bot";
import { loadBotEnv } from "./env";
import { COMMANDS } from "./handlers/commands";
import { startNotifier } from "./notifier";

configureOutboundNetwork();
const env = loadBotEnv();
const logger = createLogger("bot", { level: env.LOG_LEVEL });

const api = createApiClient({ baseUrl: env.API_BASE_URL, token: env.API_INTERNAL_TOKEN });
const bot = createBot({
  token: env.TELEGRAM_BOT_TOKEN,
  allowedIds: env.ALLOWED_TELEGRAM_USER_IDS,
  api,
  logger,
  hashKey: env.LOG_HASH_KEY,
});

let stopNotifier = () => {};
const stop = (signal: string) => {
  logger.info({ event: "shutdown", signal }, "shutting down");
  stopNotifier();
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
  await bot.api.setMyCommands(COMMANDS);
  await bot.start({
    allowed_updates: ["message", "callback_query"],
    onStart: (info) => {
      logger.info({ event: "bot_started", mode: "long_polling" }, `@${info.username} started`);
      stopNotifier = startNotifier(env.ALLOWED_TELEGRAM_USER_IDS, (telegramId) => ({
        api,
        // In a private chat the chat ID is the user's ID.
        send: (text, keyboard) => bot.api.sendMessage(telegramId, text, { reply_markup: keyboard }),
        logger,
      }));
    },
  });
} catch (err) {
  fatal("telegram_error")(err);
}
