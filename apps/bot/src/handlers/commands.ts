import type { Bot } from "grammy";
import type { SummaryPeriod } from "../api-client";
import {
  HELP_REPLY,
  START_REPLY_API_DOWN,
  SUMMARY_API_DOWN,
  startReply,
  statusText,
  summaryText,
} from "../messages";
import { handleReviewCommand } from "./review";
import type { HandlerDeps } from "./shared";

/** Every command (also registered with setMyCommands). */
export const COMMANDS = [
  { command: "start", description: "Check that Cashlit is running" },
  { command: "today", description: "Today's totals by category" },
  { command: "week", description: "This week's totals (Mon–Sun)" },
  { command: "month", description: "This month's totals" },
  { command: "review", description: "Answer open questions, one at a time" },
  { command: "status", description: "Statement coverage and open questions" },
  { command: "budgets", description: "Monthly budgets per category" },
  { command: "bills", description: "Bills to be reminded of" },
  { command: "export", description: "Email yourself a CSV of everything" },
  { command: "delete_all", description: "Delete every entry (with undo)" },
  { command: "help", description: "How to log expenses" },
  { command: "cancel", description: "Stop an edit or a step in progress" },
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

  for (const period of ["today", "week", "month"] as const satisfies readonly SummaryPeriod[]) {
    bot.command(period, async (ctx) => {
      try {
        const summary = await deps.api.getSummary(period);
        await ctx.reply(summaryText(summary));
        log.info({ event: "summary_sent", period, count: summary.count }, "summary sent");
      } catch (err) {
        log.error({ event: "summary_api_error", period, err }, "summary failed");
        await ctx.reply(SUMMARY_API_DOWN);
      }
    });
  }

  bot.command("review", (ctx) => handleReviewCommand(ctx, deps));

  bot.command("status", async (ctx) => {
    try {
      // One after the other: looking for open questions can settle some of them.
      const { remaining } = await deps.api.nextReview();
      const reconciliation = await deps.api.getReconciliation();
      const sources = await deps.api.getSources();
      const filing = await deps.api.getFiling();
      await ctx.reply(statusText(reconciliation, remaining, sources, filing, deps.now()));
      log.info({ event: "status_sent", remaining }, "status sent");
    } catch (err) {
      log.error({ event: "status_api_error", err }, "status failed");
      await ctx.reply(SUMMARY_API_DOWN);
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
