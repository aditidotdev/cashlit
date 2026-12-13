import type { Logger } from "@cashlit/shared";
import type { ApiClient } from "./api-client";
import { reminderText } from "./messages";

const CHECK_EVERY_MS = 5 * 60 * 1000;

export interface NotifierDeps {
  api: Pick<ApiClient, "getDueNotifications" | "markNotificationSent">;
  /** Sends a message to the owner. */
  send: (text: string) => Promise<unknown>;
  logger: Logger;
}

/**
 * Sends the reminders the API says are due. A reminder is reported as sent only
 * after Telegram accepted it, so a failure delays it instead of losing it. If
 * only the report fails, it is repeated without sending the message again.
 */
export function createNotificationCheck({ api, send, logger }: NotifierDeps): () => Promise<void> {
  const delivered = new Set<number>();
  let running = false;

  return async () => {
    if (running) return;
    running = true;
    try {
      for (const reminder of await api.getDueNotifications()) {
        if (!delivered.has(reminder.id)) {
          await send(reminderText(reminder));
          delivered.add(reminder.id);
          logger.info({ event: "reminder_sent", kind: reminder.kind }, "reminder sent");
        }
        await api.markNotificationSent(reminder.id);
      }
    } catch (err) {
      logger.warn({ event: "reminder_check_failed", err }, "will try again at the next check");
    } finally {
      running = false;
    }
  };
}

/** Checks now and then every few minutes. Returns a function that stops it. */
export function startNotifier(deps: NotifierDeps, everyMs = CHECK_EVERY_MS): () => void {
  const check = createNotificationCheck(deps);
  void check();
  const timer = setInterval(() => void check(), everyMs);
  return () => clearInterval(timer);
}
