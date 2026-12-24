import type { Logger } from "@cashlit/shared";
import type { InlineKeyboard } from "grammy";
import type { ApiClient } from "./api-client";
import { mainKeyboard, reportKeyboard } from "./keyboards";
import { reminderText, screenshotText } from "./messages";
import { runAsTelegramUser } from "./user";

const REMINDERS_EVERY_MS = 5 * 60 * 1000;
/** The owner is waiting for this one. It is a small query on the same machine. */
const SCREENSHOTS_EVERY_MS = 3 * 1000;

export interface NotifierDeps {
  api: Pick<ApiClient, "getDueNotifications" | "getScreenshotNews" | "markNotificationSent">;
  /** Sends a message to the owner. */
  send: (text: string, keyboard?: InlineKeyboard) => Promise<unknown>;
  logger: Logger;
  now?: () => Date;
}

interface Outgoing {
  id: number;
  kind: string;
  text: string;
  keyboard?: InlineKeyboard;
}

/**
 * Sends what the API says is due. A message is reported as sent only after
 * Telegram accepted it, so a failure delays it instead of losing it. If only the
 * report fails, it is repeated without sending the message again.
 */
function createCheck(
  load: () => Promise<Outgoing[]>,
  { api, send, logger }: NotifierDeps,
): () => Promise<void> {
  const delivered = new Set<number>();
  let running = false;
  let failing = false;

  return async () => {
    if (running) return;
    running = true;
    try {
      for (const { id, kind, text, keyboard } of await load()) {
        if (!delivered.has(id)) {
          await send(text, keyboard);
          delivered.add(id);
          logger.info({ event: "notification_sent", kind }, "message sent");
        }
        await api.markNotificationSent(id);
        delivered.delete(id);
      }
      failing = false;
    } catch (err) {
      // Once per outage: this runs every few seconds.
      if (!failing) logger.warn({ event: "notification_check_failed", err }, "will try again");
      failing = true;
    } finally {
      running = false;
    }
  };
}

export const createReminderCheck = (deps: NotifierDeps) =>
  createCheck(
    async () =>
      (await deps.api.getDueNotifications()).map((r) => ({
        id: r.id,
        kind: r.kind,
        text: reminderText(r),
        keyboard: "toReview" in r ? reportKeyboard(r.toReview) : undefined,
      })),
    deps,
  );

export const createScreenshotCheck = (deps: NotifierDeps) =>
  createCheck(
    async () =>
      (await deps.api.getScreenshotNews()).map((n) => ({
        id: n.id,
        kind: n.kind,
        text: screenshotText(n, deps.now?.()),
        keyboard: n.kind === "screenshot_unread" ? undefined : mainKeyboard(n.transaction),
      })),
    deps,
  );

/**
 * Checks now and then regularly, for each user on their own (D-047): each one's
 * checks ask the API as that user, and send to that user's chat only.
 * Returns a function that stops it.
 */
export function startNotifier(
  telegramIds: readonly number[],
  depsFor: (telegramId: number) => NotifierDeps,
  every = { reminders: REMINDERS_EVERY_MS, screenshots: SCREENSHOTS_EVERY_MS },
): () => void {
  const timers = telegramIds.flatMap((telegramId) => {
    const deps = depsFor(telegramId);
    return (
      [
        [createReminderCheck(deps), every.reminders],
        [createScreenshotCheck(deps), every.screenshots],
      ] as const
    ).map(([check, ms]) => {
      const run = () => void runAsTelegramUser(telegramId, check);
      run();
      return setInterval(run, ms);
    });
  });
  return () => timers.forEach(clearInterval);
}
