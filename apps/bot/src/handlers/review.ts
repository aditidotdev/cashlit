import type { Context } from "grammy";
import { ApiError, isGuess, type NextReview, needsCategory } from "../api-client";
import type { ReviewAction } from "../callback-data";
import {
  categoryKeyboard,
  childCategoryKeyboard,
  mainKeyboard,
  reviewKeyboard,
} from "../keyboards";
import {
  answeredText,
  invalidInputReply,
  REVIEW_ANSWER_TOAST,
  REVIEW_API_DOWN,
  REVIEW_NEXT_FAILED,
  reviewDoneText,
  reviewText,
  SCREENSHOT_DISMISSED,
  TOAST,
} from "../messages";
import { editInPlace, type HandlerDeps, showTransaction } from "./shared";

/**
 * /review: one card at a time. An answered card turns into the entry itself,
 * with its Undo/Edit buttons, so a wrong tap can be fixed; the next card comes
 * as a new message. Skip replaces the card in place.
 */

async function render(next: NextReview, deps: HandlerDeps) {
  const { card } = next;
  if (!card) return null;
  const categories =
    card.type === "needs_category" ? await deps.api.listCategories(card.transaction.direction) : [];
  return {
    text: reviewText(next.remaining, card, deps.now()),
    keyboard: reviewKeyboard(card, categories),
  };
}

/** Sends the next card, or says there is none. `after` is the category card just dealt with. */
async function sendNext(ctx: Context, deps: HandlerDeps, after?: string): Promise<void> {
  const card = await render(await deps.api.nextReview(after), deps);
  if (card) await ctx.reply(card.text, { reply_markup: card.keyboard });
  else await ctx.reply(reviewDoneText(after !== undefined));
}

export async function handleReviewCommand(ctx: Context, deps: HandlerDeps): Promise<void> {
  try {
    await sendNext(ctx, deps);
    deps.logger.info({ event: "review_shown" }, "/review answered");
  } catch (err) {
    deps.logger.error({ event: "review_api_error", err }, "/review failed");
    await ctx.reply(REVIEW_API_DOWN);
  }
}

/** The answer is saved by now, so a failure here must not look like the answer failed. */
async function moveOn(ctx: Context, deps: HandlerDeps, after?: string): Promise<void> {
  try {
    await sendNext(ctx, deps, after);
  } catch (err) {
    deps.logger.error({ event: "review_api_error", err }, "next review card failed");
    await ctx.reply(REVIEW_NEXT_FAILED);
  }
}

/** Runs one review button; returns the toast to show, if any. */
export async function handleReviewAction(
  ctx: Context,
  action: ReviewAction,
  deps: HandlerDeps,
): Promise<string | undefined> {
  const { api } = deps;
  deps.logger.info({ event: "callback", action: action.type }, "button pressed");
  try {
    switch (action.type) {
      case "reviewStart":
        await sendNext(ctx, deps);
        return undefined;

      case "reviewAnswer": {
        const { changed, transaction } = await api.resolveReview(action.reviewId, action.answer);
        // A second tap, or an edit settled it: say so, and don't send another card.
        if (!changed) {
          await showTransaction(ctx, transaction, deps);
          return TOAST.alreadyAnswered;
        }
        await editInPlace(
          ctx,
          answeredText(action.answer, transaction, deps.now()),
          mainKeyboard(transaction),
        );
        await moveOn(ctx, deps);
        return REVIEW_ANSWER_TOAST[action.answer];
      }

      case "reviewCategory": {
        const t = await api.getTransaction(action.txId);
        if (t.deleted || !(needsCategory(t) || isGuess(t))) {
          await showTransaction(ctx, t, deps);
          return t.deleted ? TOAST.undoneFirst : TOAST.alreadyAnswered;
        }
        const result = await api.updateTransaction(t.id, { categoryId: action.categoryId });
        if (result.kind === "invalid") return invalidInputReply(result.field);
        if (result.kind !== "updated") return TOAST.expired;
        await showTransaction(ctx, result.transaction, deps);
        await moveOn(ctx, deps, t.id);
        return TOAST.updated;
      }

      // Moving between category levels changes only the buttons.
      case "reviewParent":
      case "reviewBack": {
        const { direction } = await api.getTransaction(action.txId);
        const categories = await api.listCategories(direction);
        if (action.type === "reviewBack") {
          await ctx.editMessageReplyMarkup({
            reply_markup: categoryKeyboard(action.txId, categories, "review"),
          });
          return undefined;
        }
        const parent = categories.find((c) => c.id === action.parentId && c.parentId === null);
        if (!parent) return TOAST.expired;
        await ctx.editMessageReplyMarkup({
          reply_markup: childCategoryKeyboard(action.txId, parent, categories, "review"),
        });
        return undefined;
      }

      case "reviewDismiss": {
        const { changed } = await api.dismissIssue(action.issueId);
        await editInPlace(ctx, SCREENSHOT_DISMISSED);
        if (!changed) return TOAST.alreadyAnswered;
        await moveOn(ctx, deps);
        return undefined;
      }

      case "reviewSkip": {
        const card = await render(await api.nextReview(action.txId), deps);
        if (card) await editInPlace(ctx, card.text, card.keyboard);
        else await editInPlace(ctx, reviewDoneText(true));
        return undefined;
      }
    }
  } catch (err) {
    if (err instanceof ApiError && err.code === "not_found") return TOAST.gone;
    if (err instanceof ApiError && err.code === "deleted") return TOAST.undoneFirst;
    if (err instanceof ApiError && err.code === "split") return TOAST.split;
    throw err;
  }
}
