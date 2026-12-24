import type { Context, MiddlewareFn } from "grammy";
import { runAsTelegramUser } from "./user";

export type RejectReason = "not_allowed" | "no_sender" | "not_private_chat";

/**
 * First middleware in the chain: only allowed users, in a private chat, get through
 * (D-047). Everyone else is dropped silently. Replying would confirm the bot exists.
 * Each update then runs as its sender, so every API call is for them only.
 */
export function allowedUsersOnly(
  allowed: ReadonlySet<number>,
  onReject: (info: { reason: RejectReason; fromId?: number; updateType: string }) => void,
): MiddlewareFn<Context> {
  return async (ctx, next) => {
    const updateType = Object.keys(ctx.update).find((k) => k !== "update_id") ?? "unknown";
    const fromId = ctx.from?.id;
    let reason: RejectReason | undefined;
    if (fromId === undefined) reason = "no_sender";
    else if (!allowed.has(fromId)) reason = "not_allowed";
    else if (ctx.chat && ctx.chat.type !== "private") reason = "not_private_chat";

    if (reason || fromId === undefined) {
      onReject({ reason: reason ?? "no_sender", fromId, updateType });
      return;
    }
    await runAsTelegramUser(fromId, next);
  };
}
