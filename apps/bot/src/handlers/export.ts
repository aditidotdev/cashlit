import { type Bot, type Context, InlineKeyboard } from "grammy";
import { ApiError } from "../api-client";
import { type BulkAction, encode } from "../callback-data";
import {
  API_DOWN_REPLY,
  ASK_EMAIL,
  DELETE_ALL_CANCELLED,
  DELETE_ALL_EXPIRED,
  deleteAllConfirmText,
  deletedAllText,
  EXPORT_CANCELLED,
  EXPORT_FAILED,
  EXPORT_NOT_CONFIGURED,
  emailSavedText,
  exportConfirmText,
  exportSentText,
  INVALID_EMAIL,
  NOTHING_TO_DELETE,
  restoredAllText,
  TOAST,
} from "../messages";
import { editInPlace, type HandlerDeps } from "./shared";

/** A /delete_all confirmation only works for this long after it was shown. */
export const DELETE_CONFIRM_TTL_MS = 5 * 60 * 1000;

const NO_BUTTONS = new InlineKeyboard();

const exportKeyboard = () =>
  new InlineKeyboard()
    .text("📤 Send", encode({ type: "exportSend" }))
    .text("✉️ Change email", encode({ type: "exportChange" }))
    .row()
    .text("Cancel", encode({ type: "exportCancel" }));

const deleteKeyboard = (count: number) =>
  new InlineKeyboard()
    .text(`🗑️ Yes, delete all ${count}`, encode({ type: "deleteAllYes" }))
    .row()
    .text("Cancel", encode({ type: "deleteAllNo" }));

/** Shows "Email N entries to r***@…?" with Send / Change / Cancel. */
async function replyExportConfirm(ctx: Context, deps: HandlerDeps, masked: string): Promise<void> {
  const count = await deps.api.countTransactions();
  await ctx.reply(exportConfirmText(count, masked), { reply_markup: exportKeyboard() });
}

export function registerExportCommands(bot: Bot, deps: HandlerDeps): void {
  const log = deps.logger;

  bot.command("export", async (ctx) => {
    try {
      const masked = await deps.api.getExportEmail();
      if (!masked) {
        deps.pending.set({ kind: "email" });
        await ctx.reply(ASK_EMAIL);
        return;
      }
      await replyExportConfirm(ctx, deps, masked);
    } catch (err) {
      log.error({ event: "export_api_error", err }, "/export failed");
      await ctx.reply(API_DOWN_REPLY);
    }
  });

  bot.command("delete_all", async (ctx) => {
    try {
      const count = await deps.api.countTransactions();
      if (count === 0) {
        await ctx.reply(NOTHING_TO_DELETE);
        return;
      }
      await ctx.reply(deleteAllConfirmText(count), { reply_markup: deleteKeyboard(count) });
    } catch (err) {
      log.error({ event: "delete_all_api_error", err }, "/delete_all failed");
      await ctx.reply(API_DOWN_REPLY);
    }
  });
}

/**
 * The typed export address. The API validates it; the user's message is then
 * deleted so the address doesn't sit in the chat (Telegram keeps history).
 */
export async function handleEmailInput(
  ctx: Context,
  text: string,
  deps: HandlerDeps,
): Promise<void> {
  let result: Awaited<ReturnType<HandlerDeps["api"]["setExportEmail"]>>;
  try {
    result = await deps.api.setExportEmail(text.trim());
  } catch (err) {
    deps.logger.error({ event: "export_email_api_error", err }, "saving the export email failed");
    await ctx.reply("I couldn't save that ⚠️ Send it again, or /cancel.");
    return;
  }
  if (result.kind === "invalid") {
    await ctx.reply(INVALID_EMAIL);
    return;
  }
  deps.pending.clear();
  deps.logger.info({ event: "export_email_saved" }, "export email saved");
  try {
    await ctx.deleteMessage();
  } catch {
    deps.logger.warn({ event: "email_message_not_deleted" }, "could not delete the email message");
  }
  await ctx.reply(emailSavedText(result.masked));
  try {
    await replyExportConfirm(ctx, deps, result.masked);
  } catch (err) {
    deps.logger.error({ event: "export_api_error", err }, "export confirmation failed");
    await ctx.reply(API_DOWN_REPLY);
  }
}

/** Buttons of /export and /delete_all; returns the toast to show, if any. */
export async function handleBulkAction(
  ctx: Context,
  action: BulkAction,
  deps: HandlerDeps,
): Promise<string | undefined> {
  const { api } = deps;
  deps.logger.info({ event: "callback", action: action.type }, "button pressed");

  switch (action.type) {
    case "exportSend": {
      try {
        const r = await api.sendExport();
        deps.logger.info({ event: "export_sent", rows: r.rows }, "export sent");
        await editInPlace(ctx, exportSentText(r.rows, r.to), NO_BUTTONS);
        return "Sent 📤";
      } catch (err) {
        if (!(err instanceof ApiError)) throw err;
        if (err.code === "no_export_email") {
          deps.pending.set({ kind: "email" });
          await editInPlace(ctx, ASK_EMAIL, NO_BUTTONS);
          return undefined;
        }
        if (err.code === "email_not_configured") {
          await editInPlace(ctx, EXPORT_NOT_CONFIGURED, NO_BUTTONS);
          return undefined;
        }
        if (err.code === "email_failed") {
          await editInPlace(ctx, EXPORT_FAILED, NO_BUTTONS);
          return undefined;
        }
        throw err;
      }
    }

    case "exportChange":
      deps.pending.set({ kind: "email" });
      await editInPlace(ctx, ASK_EMAIL, NO_BUTTONS);
      return undefined;

    case "exportCancel":
      await editInPlace(ctx, EXPORT_CANCELLED, NO_BUTTONS);
      return undefined;

    case "deleteAllYes": {
      // An old confirmation scrolled up in the chat must not wipe newer entries.
      const shownAt = (ctx.callbackQuery?.message?.date ?? 0) * 1000;
      if (deps.now().getTime() - shownAt > DELETE_CONFIRM_TTL_MS) {
        await editInPlace(ctx, DELETE_ALL_EXPIRED, NO_BUTTONS);
        return TOAST.expired;
      }
      const r = await api.deleteAll();
      deps.logger.info({ event: "delete_all", count: r.count }, "all entries deleted");
      if (r.count === 0) {
        await editInPlace(ctx, NOTHING_TO_DELETE, NO_BUTTONS);
        return undefined;
      }
      await editInPlace(
        ctx,
        deletedAllText(r.count),
        new InlineKeyboard().text("↩️ Undo", encode({ type: "deleteAllUndo", batchId: r.batchId })),
      );
      return "Deleted 🗑️";
    }

    case "deleteAllNo":
      await editInPlace(ctx, DELETE_ALL_CANCELLED, NO_BUTTONS);
      return undefined;

    case "deleteAllUndo": {
      const r = await api.restoreAll(action.batchId);
      deps.logger.info({ event: "restore_all", count: r.count }, "delete-all undone");
      await editInPlace(ctx, restoredAllText(r.count), NO_BUTTONS);
      return r.count === 0 ? undefined : TOAST.restored;
    }
  }
}
