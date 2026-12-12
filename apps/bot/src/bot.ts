import { hashForLog, type Logger } from "@cashlit/shared";
import { Bot } from "grammy";
import type { ApiClient } from "./api-client";
import { ownerOnly } from "./auth";
import { FALLBACK_REPLY, START_REPLY_API_DOWN, startReply } from "./messages";

export interface BotDeps {
  token: string;
  ownerId: number;
  api: ApiClient;
  logger: Logger;
  hashKey: string;
}

export function createBot(deps: BotDeps): Bot {
  const bot = new Bot(deps.token);
  const log = deps.logger;

  // Must stay the FIRST middleware.
  bot.use(
    ownerOnly(deps.ownerId, ({ reason, fromId, updateType }) => {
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

  bot.command("start", async (ctx) => {
    try {
      const status = await deps.api.getStatus();
      await ctx.reply(startReply(status));
      log.info({ event: "start_ok" }, "/start answered");
    } catch (err) {
      log.error({ event: "start_api_error", err }, "/start could not reach the API");
      await ctx.reply(START_REPLY_API_DOWN);
    }
  });

  bot.on("message", async (ctx) => {
    await ctx.reply(FALLBACK_REPLY);
  });

  bot.catch((err) => {
    log.error({ event: "bot_error", err: err.error }, "unhandled bot error");
  });

  return bot;
}
