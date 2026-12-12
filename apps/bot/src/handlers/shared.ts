import type { Logger } from "@cashlit/shared";
import { type Context, GrammyError, type InlineKeyboard } from "grammy";
import type { ApiClient, Transaction } from "../api-client";
import { mainKeyboard } from "../keyboards";
import { transactionText } from "../messages";
import type { PendingInput } from "../pending";

export interface HandlerDeps {
  api: ApiClient;
  logger: Logger;
  pending: PendingInput;
  /** Injectable clock (tests). */
  now: () => Date;
}

/** Telegram refuses an edit that changes nothing; that's not an error for us. */
export function isNotModified(err: unknown): boolean {
  return err instanceof GrammyError && err.description.includes("message is not modified");
}

/** Edits the message the button belongs to. */
export async function editInPlace(
  ctx: Context,
  text: string,
  keyboard: InlineKeyboard,
): Promise<void> {
  try {
    await ctx.editMessageText(text, { reply_markup: keyboard });
  } catch (err) {
    if (!isNotModified(err)) throw err;
  }
}

/** Shows an entry with its normal buttons ([Undo] [Edit] or [Restore]). */
export function showTransaction(ctx: Context, t: Transaction, deps: HandlerDeps): Promise<void> {
  return editInPlace(ctx, transactionText(t, deps.now()), mainKeyboard(t));
}

export const categoryKindFor = (t: Transaction): "expense" | "income" =>
  t.direction === "debit" ? "expense" : "income";
