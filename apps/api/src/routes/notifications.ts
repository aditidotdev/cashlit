import { z } from "zod";
import { formatPaise } from "../ledger/money";
import type { InstantNotification, Notifier } from "../notifications";
import { type App, parse } from "./http";
import { transactionDto } from "./ledger";

export interface NotificationRouteDeps {
  notifier: Notifier;
}

const idParam = z.strictObject({
  id: z
    .string()
    .regex(/^[1-9][0-9]{0,14}$/)
    .transform(Number),
});

const dueQuery = z.strictObject({ scope: z.enum(["instant", "reminders"]).default("reminders") });

const newsDto = (n: InstantNotification) =>
  n.kind === "screenshot_unread"
    ? {
        id: n.id,
        kind: n.kind,
        reason: n.reason,
        amount: n.amountPaise === null ? null : formatPaise(n.amountPaise),
        occurredAt: n.occurredAt?.toISOString() ?? null,
      }
    : { ...n, transaction: transactionDto(n.transaction) };

/** Messages for the bot to send: reminders, or answers to a screenshot just shared. */
export function registerNotificationRoutes(
  app: App,
  { notifier, now }: NotificationRouteDeps & { now?: () => Date },
): void {
  app.get("/v1/notifications/due", async (req) => {
    const { scope } = parse(dueQuery, req.query, "scope");
    return {
      notifications:
        scope === "instant" ? (await notifier.instant()).map(newsDto) : await notifier.due(now?.()),
    };
  });

  app.post("/v1/notifications/:id/sent", async (req) => {
    const { id } = parse(idParam, req.params, "id");
    await notifier.markSent(id);
    return { ok: true };
  });
}
