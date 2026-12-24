import { z } from "zod";
import { formatPaise } from "../ledger/money";
import type {
  BudgetStatus,
  DueNotification,
  InstantNotification,
  Notifier,
} from "../notifications";
import { type App, parse } from "./http";
import { summaryDto, transactionDto } from "./ledger";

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

/** Formatted amounts; `over` is what was spent past the budget, null until it is crossed. */
export const budgetDto = <T extends BudgetStatus>(b: T) => ({
  ...b,
  spent: formatPaise(b.spentPaise),
  budget: formatPaise(b.budgetPaise),
  over: b.spentPaise > b.budgetPaise ? formatPaise(b.spentPaise - b.budgetPaise) : null,
});

/** Categories, totals, dates and the owner's own bill names: Telegram stores what the bot sends. */
function dueDto(n: DueNotification) {
  switch (n.kind) {
    case "statement_stale":
      return n;
    case "bill_due":
      return { ...n, amount: n.amountPaise === null ? null : formatPaise(n.amountPaise) };
    case "budget_alert":
      return budgetDto(n);
    default: {
      const { summary, previousSpentPaise, budgets, ...rest } = n;
      const change =
        previousSpentPaise === null ? null : summary.debit.totalPaise - previousSpentPaise;
      return {
        ...rest,
        summary: summaryDto(summary),
        /** Against the period before; null when there is nothing to compare with. */
        change: change === null ? null : { paise: change, amount: formatPaise(Math.abs(change)) },
        budgets: budgets.map(budgetDto),
      };
    }
  }
}

/** Messages for the bot to send: reminders, or answers to a screenshot just shared. */
export function registerNotificationRoutes(
  app: App,
  { notifier, now }: NotificationRouteDeps & { now?: () => Date },
): void {
  app.get("/v1/notifications/due", async (req) => {
    const { scope } = parse(dueQuery, req.query, "scope");
    return {
      notifications:
        scope === "instant"
          ? (await notifier.instant()).map(newsDto)
          : (await notifier.due(now?.())).map(dueDto),
    };
  });

  app.post("/v1/notifications/:id/sent", async (req) => {
    const { id } = parse(idParam, req.params, "id");
    await notifier.markSent(id);
    return { ok: true };
  });
}
