import { z } from "zod";
import type { Notifier } from "../notifications";
import { type App, parse } from "./http";

export interface NotificationRouteDeps {
  notifier: Notifier;
}

const idParam = z.strictObject({
  id: z
    .string()
    .regex(/^[1-9][0-9]{0,14}$/)
    .transform(Number),
});

/** Reminders for the bot to send: dates and counts only. */
export function registerNotificationRoutes(
  app: App,
  { notifier, now }: NotificationRouteDeps & { now?: () => Date },
): void {
  app.get("/v1/notifications/due", async () => ({ notifications: await notifier.due(now?.()) }));

  app.post("/v1/notifications/:id/sent", async (req) => {
    const { id } = parse(idParam, req.params, "id");
    await notifier.markSent(id);
    return { ok: true };
  });
}
