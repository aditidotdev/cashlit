import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { AppConfig } from "./config";
import type { FieldCipher } from "./crypto";
import type { Db } from "./db/client";
import { notifications } from "./db/schema";
import { LedgerError } from "./ledger/repo";
import { coveredUpTo } from "./reconcile/coverage";
import { type Day, dayOf, daysBetween } from "./reconcile/days";
import { createStore } from "./reconcile/store";

/**
 * Messages the bot sends on its own. The bot asks every few minutes what is
 * due, sends it, then reports it as sent. A row per reminder with a unique
 * dedupe key is what makes each one go out once.
 */

/** The newest day any statement covers is too long ago. */
export interface StatementStale {
  kind: "statement_stale";
  coveredUpTo: Day;
  daysAgo: number;
}
export type Reminder = StatementStale;
export type DueNotification = Reminder & { id: number };

export interface Notifier {
  /** What to send now; empty during quiet hours. Only things that are still true. */
  due(now?: Date): Promise<DueNotification[]>;
  /** Safe to repeat. */
  markSent(id: number): Promise<void>;
}

/** `from` is inside the quiet time, `to` is not; it may run past midnight. */
export function isQuiet(
  now: Date,
  { from, to }: { from: string; to: string },
  timeZone: string,
): boolean {
  const time = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(now);
  return from <= to ? from <= time && time < to : time >= from || time < to;
}

export function staleStatement(
  covered: Day | null,
  today: Day,
  rule: { enabled: boolean; stale_after_days: number },
): StatementStale | null {
  if (!rule.enabled || rule.stale_after_days === 0 || covered === null) return null;
  const daysAgo = daysBetween(covered, today);
  return daysAgo >= rule.stale_after_days
    ? { kind: "statement_stale", coveredUpTo: covered, daysAgo }
    : null;
}

export function createNotifier(db: Db, cipher: FieldCipher, config: AppConfig): Notifier {
  const tz = config.ledger.display_timezone;
  const { sources, quiet_hours } = config.ingestion;

  return {
    async due(now = new Date()) {
      if (isQuiet(now, quiet_hours, tz)) return [];
      return db.transaction(async (tx) => {
        const store = createStore(tx, cipher, config, "system");
        const covered = coveredUpTo(await store.files(await store.accountId()));
        const stale = staleStatement(covered, dayOf(now, tz), sources.statement);
        if (!stale) return [];

        // One per covered day: a new statement moves that day, and the count starts again.
        const reminders = new Map<string, Reminder>([
          [`statement_stale:${stale.coveredUpTo}`, stale],
        ]);
        await tx
          .insert(notifications)
          .values(
            [...reminders].map(([dedupeKey, { kind, ...payload }]) => ({
              kind,
              dedupeKey,
              payload,
            })),
          )
          .onConflictDoNothing({ target: notifications.dedupeKey });
        const unsent = await tx
          .select({ id: notifications.id, dedupeKey: notifications.dedupeKey })
          .from(notifications)
          .where(
            and(
              inArray(notifications.dedupeKey, [...reminders.keys()]),
              isNull(notifications.sentAt),
            ),
          );
        return unsent.flatMap(({ id, dedupeKey }) => {
          const reminder = reminders.get(dedupeKey);
          return reminder ? [{ id, ...reminder }] : [];
        });
      });
    },

    async markSent(id) {
      const [row] = await db
        .update(notifications)
        .set({ sentAt: sql`coalesce(${notifications.sentAt}, now())` })
        .where(eq(notifications.id, id))
        .returning({ id: notifications.id });
      if (!row) throw new LedgerError("not_found");
    },
  };
}
