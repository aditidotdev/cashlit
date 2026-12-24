import type { Bot, Context } from "grammy";
import { ApiError, type Transaction, type TransactionPatch } from "../api-client";
import { decode, isBulk, isPlan, isReview, type TxAction } from "../callback-data";
import {
  categoryKeyboard,
  childCategoryKeyboard,
  editKeyboard,
  methodKeyboard,
  partCategoryKeyboard,
  partsKeyboard,
} from "../keyboards";
import {
  editPrompt,
  invalidInputReply,
  partText,
  TOAST,
  transactionText,
  unparseableReply,
} from "../messages";
import { handleBulkAction } from "./export";
import { handlePlanAction } from "./plans";
import { handleReviewAction } from "./review";
import { editInPlace, type HandlerDeps, showTransaction } from "./shared";

/**
 * Inline-button presses. Every press is answered exactly once (a short toast or
 * nothing), and the message the button sits on is edited in place.
 */
export function registerCallbacks(bot: Bot, deps: HandlerDeps): void {
  bot.on("callback_query:data", async (ctx) => {
    const action = decode(ctx.callbackQuery.data);
    if (!action) {
      await ctx.answerCallbackQuery({ text: TOAST.expired });
      return;
    }
    let toast: string | undefined;
    try {
      if (isPlan(action)) toast = await handlePlanAction(ctx, action, deps);
      else if (isBulk(action)) toast = await handleBulkAction(ctx, action, deps);
      else if (isReview(action)) toast = await handleReviewAction(ctx, action, deps);
      else toast = await handle(ctx, action, deps);
    } catch (err) {
      if (isPlan(action) || isBulk(action) || isReview(action)) {
        deps.logger.error({ event: "callback_error", action: action.type, err }, "button failed");
        toast = TOAST.apiDown;
      } else {
        toast = await toastForError(ctx, err, action, deps);
      }
    }
    await ctx.answerCallbackQuery(toast ? { text: toast } : undefined);
  });
}

async function toastForError(
  ctx: Context,
  err: unknown,
  action: TxAction,
  deps: HandlerDeps,
): Promise<string> {
  if (err instanceof ApiError && err.code === "not_found") return TOAST.gone;
  if (err instanceof ApiError && err.code === "reconciled") return TOAST.reconciled;
  if (err instanceof ApiError && err.code === "split") return TOAST.split;
  if (err instanceof ApiError && err.code === "deleted") {
    // Show the entry as undone so its [Restore] button is right there.
    try {
      await showTransaction(ctx, await deps.api.getTransaction(action.txId), deps);
    } catch {
      // the toast still explains it
    }
    return TOAST.undoneFirst;
  }
  deps.logger.error({ event: "callback_error", action: action.type, err }, "button failed");
  return TOAST.apiDown;
}

/** Runs one action; returns the toast to show, if any. */
async function handle(
  ctx: Context,
  action: TxAction,
  deps: HandlerDeps,
): Promise<string | undefined> {
  const { api } = deps;
  deps.logger.info({ event: "callback", action: action.type }, "button pressed");

  /** Loads the entry; if it's undone, shows it as undone and returns null. */
  const loadActive = async (): Promise<Transaction | null> => {
    const t = await api.getTransaction(action.txId);
    if (!t.deleted) return t;
    await showTransaction(ctx, t, deps);
    return null;
  };

  /** Saves a change from a button; shows the result or why it was refused. */
  const save = async (patch: TransactionPatch): Promise<string> => {
    const result = await api.updateTransaction(action.txId, patch);
    if (result.kind === "invalid") return invalidInputReply(result.field);
    if (result.kind === "unparseable") return unparseableReply(result);
    await showTransaction(ctx, result.transaction, deps);
    return TOAST.updated;
  };

  switch (action.type) {
    case "undo": {
      const r = await api.deleteTransaction(action.txId);
      await showTransaction(ctx, r.transaction, deps);
      return r.changed ? TOAST.undone : TOAST.alreadyUndone;
    }

    case "restore": {
      const r = await api.restoreTransaction(action.txId);
      await showTransaction(ctx, r.transaction, deps);
      return r.changed ? TOAST.restored : TOAST.alreadyRestored;
    }

    case "edit": {
      const t = await loadActive();
      if (!t) return TOAST.undoneFirst;
      await editInPlace(ctx, transactionText(t, deps.now()), editKeyboard(t));
      return undefined;
    }

    case "done": {
      await showTransaction(ctx, await api.getTransaction(action.txId), deps);
      return undefined;
    }

    case "pickCategory": {
      const t = await loadActive();
      if (!t) return TOAST.undoneFirst;
      if (t.parts.length > 0) {
        await editInPlace(
          ctx,
          `${transactionText(t, deps.now())}\n\nWhich part?`,
          partsKeyboard(t),
        );
        return undefined;
      }
      const categories = await api.listCategories(t.direction);
      await editInPlace(
        ctx,
        `${transactionText(t, deps.now())}\n\nPick a category:`,
        categoryKeyboard(t.id, categories),
      );
      return undefined;
    }

    case "pickChild": {
      const t = await loadActive();
      if (!t) return TOAST.undoneFirst;
      const categories = await api.listCategories(t.direction);
      const parent = categories.find((c) => c.id === action.parentId && c.parentId === null);
      if (!parent) return TOAST.expired;
      await editInPlace(
        ctx,
        `${transactionText(t, deps.now())}\n\nPick a category:`,
        childCategoryKeyboard(t.id, parent, categories),
      );
      return undefined;
    }

    case "pickPart":
    case "pickPartChild": {
      const t = await loadActive();
      if (!t) return TOAST.undoneFirst;
      const part = t.parts.find((p) => p.position === action.position);
      if (!part) return TOAST.expired; // the split was changed or removed
      const categories = await api.listCategories(t.direction);
      const parent =
        action.type === "pickPartChild"
          ? categories.find((c) => c.id === action.parentId && c.parentId === null)
          : undefined;
      if (action.type === "pickPartChild" && !parent) return TOAST.expired;
      await editInPlace(
        ctx,
        `${transactionText(t, deps.now())}\n\nPick a category for ${partText(part)}`,
        partCategoryKeyboard(t.id, part.position, categories, parent),
      );
      return undefined;
    }

    case "setPartCategory":
      return save({
        partCategory: { position: action.position, categoryId: action.categoryId },
      });

    case "setCategory":
      return save({ categoryId: action.categoryId });

    case "setMethod":
      return save({ paymentMethod: action.method });

    case "editField": {
      const t = await loadActive();
      if (!t) return TOAST.undoneFirst;
      switch (action.field) {
        case "dir":
          return save({ direction: t.direction === "debit" ? "credit" : "debit" });
        case "method":
          await editInPlace(
            ctx,
            transactionText(t, deps.now()),
            methodKeyboard(t.id, t.paymentMethod),
          );
          return undefined;
        default: {
          const message = ctx.callbackQuery?.message;
          if (!message) return TOAST.expired;
          deps.pending.set({
            kind: action.field,
            txId: t.id,
            chatId: message.chat.id,
            messageId: message.message_id,
          });
          await ctx.reply(editPrompt(action.field, t));
          return undefined;
        }
      }
    }
  }
}
