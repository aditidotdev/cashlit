import type { Context, MiddlewareFn } from "grammy";

export type RejectReason = "not_owner" | "no_sender" | "not_private_chat";

/**
 * First middleware in the chain: only the owner, in a private chat, gets through.
 * Everyone else is dropped silently. Replying would confirm the bot exists.
 */
export function ownerOnly(
  ownerId: number,
  onReject: (info: { reason: RejectReason; fromId?: number; updateType: string }) => void,
): MiddlewareFn<Context> {
  return async (ctx, next) => {
    const updateType = Object.keys(ctx.update).find((k) => k !== "update_id") ?? "unknown";
    const fromId = ctx.from?.id;
    let reason: RejectReason | undefined;
    if (fromId === undefined) reason = "no_sender";
    else if (fromId !== ownerId) reason = "not_owner";
    else if (ctx.chat && ctx.chat.type !== "private") reason = "not_private_chat";

    if (reason) {
      onReject({ reason, fromId, updateType });
      return;
    }
    await next();
  };
}
