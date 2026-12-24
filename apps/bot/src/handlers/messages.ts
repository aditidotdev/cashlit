import type { Bot, Context } from "grammy";
import { ApiError, type TransactionPatch } from "../api-client";
import { mainKeyboard } from "../keyboards";
import {
  API_DOWN_REPLY,
  invalidInputReply,
  NON_TEXT_REPLY,
  TOAST,
  transactionText,
  UNKNOWN_COMMAND_REPLY,
  unparseableReply,
} from "../messages";
import type { Pending } from "../pending";
import { handleEmailInput } from "./export";
import { handlePlanInput } from "./plans";
import { type HandlerDeps, isNotModified } from "./shared";

/**
 * Plain messages: a typed value for a pending edit, or else a quick log.
 * Registered after commands, so known commands never reach here.
 * The text is never logged.
 */
export function registerMessageHandlers(bot: Bot, deps: HandlerDeps): void {
  bot.on("message:text", async (ctx) => {
    const text = ctx.msg.text;
    if (text.startsWith("/")) {
      await ctx.reply(UNKNOWN_COMMAND_REPLY);
      return;
    }
    const pending = deps.pending.peek();
    if (pending?.kind === "email") {
      await handleEmailInput(ctx, text, deps);
      return;
    }
    if (pending?.kind === "budget" || pending?.kind === "bill") {
      await handlePlanInput(ctx, text, pending, deps);
      return;
    }
    if (pending) {
      await handlePendingInput(ctx, text, pending, deps);
      return;
    }
    await handleQuickLog(ctx, text, deps);
  });

  bot.on("message", async (ctx) => {
    await ctx.reply(NON_TEXT_REPLY);
  });
}

async function handleQuickLog(ctx: Context, text: string, deps: HandlerDeps): Promise<void> {
  const log = deps.logger;
  // Same Telegram message → same clientRef → the API never saves it twice.
  const clientRef = `tg:${ctx.chat?.id}:${ctx.msg?.message_id}`;
  let result: Awaited<ReturnType<HandlerDeps["api"]["quickLog"]>>;
  try {
    result = await deps.api.quickLog(text, clientRef);
  } catch (err) {
    log.error({ event: "quicklog_api_error", err }, "quick log failed");
    await ctx.reply(API_DOWN_REPLY);
    return;
  }
  if (result.kind === "unparseable") {
    log.info({ event: "quicklog_unparseable", reason: result.reason }, "quick log not understood");
    await ctx.reply(unparseableReply(result));
    return;
  }
  log.info(
    { event: "quicklog_saved", created: result.created, needsCategory: result.needsCategory },
    "quick log saved",
  );
  await ctx.reply(transactionText(result.transaction, deps.now()), {
    reply_markup: mainKeyboard(result.transaction),
  });
}

async function handlePendingInput(
  ctx: Context,
  text: string,
  pending: Extract<Pending, { txId: string }>,
  deps: HandlerDeps,
): Promise<void> {
  const value = text.trim();
  const patch: TransactionPatch =
    pending.kind === "amount"
      ? { amountText: value }
      : pending.kind === "date"
        ? { dateText: value }
        : pending.kind === "split"
          ? { splitText: value === "-" ? null : value }
          : { note: value === "-" ? null : value };

  let result: Awaited<ReturnType<HandlerDeps["api"]["updateTransaction"]>>;
  try {
    result = await deps.api.updateTransaction(pending.txId, patch);
  } catch (err) {
    if (err instanceof ApiError && (err.code === "reconciled" || err.code === "split")) {
      deps.pending.clear();
      await ctx.reply(TOAST[err.code]);
      return;
    }
    if (err instanceof ApiError && (err.code === "not_found" || err.code === "deleted")) {
      deps.pending.clear();
      await ctx.reply(err.code === "deleted" ? TOAST.undoneFirst : TOAST.gone);
      return;
    }
    deps.logger.error({ event: "edit_api_error", field: pending.kind, err }, "edit failed");
    await ctx.reply("I couldn't save that change ⚠️ Send it again, or /cancel.");
    return;
  }

  if (result.kind !== "updated") {
    // Keep waiting: the user can try again or /cancel.
    const why =
      result.kind === "unparseable" ? unparseableReply(result) : invalidInputReply(result.field);
    await ctx.reply(`${why}\n/cancel to stop.`);
    return;
  }

  deps.pending.clear();
  deps.logger.info({ event: "edit_saved", field: pending.kind }, "edit saved");
  const t = result.transaction;
  // Refresh the original confirmation, then confirm here (it may be far up the chat).
  try {
    await ctx.api.editMessageText(
      pending.chatId,
      pending.messageId,
      transactionText(t, deps.now()),
      {
        reply_markup: mainKeyboard(t),
      },
    );
  } catch (err) {
    if (!isNotModified(err)) {
      deps.logger.warn({ event: "edit_refresh_failed" }, "could not refresh the original message");
    }
  }
  await ctx.reply(`✏️ Updated\n${transactionText(t, deps.now())}`, {
    reply_markup: mainKeyboard(t),
  });
}
