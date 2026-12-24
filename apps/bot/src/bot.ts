import { hashForLog, type Logger } from "@cashlit/shared";
import { Bot, type BotConfig, type Context } from "grammy";
import type { ApiClient } from "./api-client";
import { allowedUsersOnly } from "./auth";
import { registerCallbacks } from "./handlers/callbacks";
import { registerCommands } from "./handlers/commands";
import { registerExportCommands } from "./handlers/export";
import { registerMessageHandlers } from "./handlers/messages";
import { registerPlanCommands } from "./handlers/plans";
import type { HandlerDeps } from "./handlers/shared";
import { PendingInput } from "./pending";

export interface BotDeps {
  token: string;
  /** Telegram IDs that may use the bot (ALLOWED_TELEGRAM_USER_IDS). */
  allowedIds: readonly number[];
  api: ApiClient;
  logger: Logger;
  hashKey: string;
  /** Tests only: skip the getMe call and use fixed bot info. */
  botInfo?: BotConfig<Context>["botInfo"];
  /** Tests only: fixed clock. */
  now?: () => Date;
}

export function createBot(deps: BotDeps): Bot {
  const bot = new Bot(deps.token, deps.botInfo ? { botInfo: deps.botInfo } : undefined);
  const log = deps.logger;

  // Must stay the FIRST middleware.
  bot.use(
    allowedUsersOnly(new Set(deps.allowedIds), ({ reason, fromId, updateType }) => {
      log.warn(
        {
          event: "unauthorized_update",
          reason,
          updateType,
          fromHash: fromId === undefined ? null : hashForLog(fromId, deps.hashKey),
        },
        "dropped update",
      );
    }),
  );

  const handlerDeps: HandlerDeps = {
    api: deps.api,
    logger: log,
    pending: new PendingInput(deps.now ? () => (deps.now as () => Date)().getTime() : Date.now),
    now: deps.now ?? (() => new Date()),
  };

  // Order matters: commands, then buttons, then plain text (pending edit or quick log).
  registerCommands(bot, handlerDeps);
  registerExportCommands(bot, handlerDeps);
  registerPlanCommands(bot, handlerDeps);
  registerCallbacks(bot, handlerDeps);
  registerMessageHandlers(bot, handlerDeps);

  bot.catch((err) => {
    log.error({ event: "bot_error", err: err.error }, "unhandled bot error");
  });

  return bot;
}
