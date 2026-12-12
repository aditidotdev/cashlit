import type { Bot } from "grammy";
import { HELP_REPLY, START_REPLY_API_DOWN, startReply } from "../messages";
import type { HandlerDeps } from "./shared";

/** Commands available in Stage 1 so far (also registered with setMyCommands). */
export const COMMANDS = [
  { command: "start", description: "Check that Cashlit is running" },
  { command: "help", description: "How to log expenses" },
  { command: "cancel", description: "Stop an edit in progress" },
] as const;

export function registerCommands(bot: Bot, deps: HandlerDeps): void {
  const log = deps.logger;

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

  bot.command("help", async (ctx) => {
    await ctx.reply(HELP_REPLY);
  });

  bot.command("cancel", async (ctx) => {
    const had = deps.pending.clear();
    await ctx.reply(had ? "Cancelled. Nothing was changed." : "Nothing to cancel.");
  });
}
