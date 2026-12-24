import { Writable } from "node:stream";
import { createLogger } from "@cashlit/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, type DueNotification } from "../src/api-client";
import { createReminderCheck, startNotifier } from "../src/notifier";
import { fakeApi } from "./helpers";

const reminder: DueNotification = {
  id: 7,
  kind: "statement_stale",
  coveredUpTo: "2026-11-29",
  daysAgo: 15,
};
const logger = createLogger("test", {
  level: "silent",
  destination: new Writable({ write: (_c, _e, cb) => cb() }),
});

function setup(api = fakeApi({ getDueNotifications: async () => [reminder] })) {
  const send = vi.fn(async (_text: string): Promise<unknown> => undefined);
  return { api, send, check: createReminderCheck({ api, send, logger }) };
}

describe("reminders", () => {
  it("sends what is due, then reports it as sent", async () => {
    const { api, send, check } = setup();
    await check();
    expect(send.mock.calls).toEqual([
      [
        [
          "⏰ Your bank statements only reach 29 Nov, 15 days ago.",
          "Download one from SBI that starts on 29 Nov or earlier, and import it on the laptop:",
          "npm run statement:import -- data/inbox/FILE.xlsx",
        ].join("\n"),
        undefined,
      ],
    ]);
    expect(api.markNotificationSent).toHaveBeenCalledWith(7);
  });

  it("doesn't report it when Telegram refuses, and tries again later", async () => {
    const { api, send, check } = setup();
    send.mockRejectedValueOnce(new Error("network"));
    await check();
    expect(api.markNotificationSent).not.toHaveBeenCalled();
    await check();
    expect(send).toHaveBeenCalledTimes(2);
    expect(api.markNotificationSent).toHaveBeenCalledTimes(1);
  });

  it("never sends twice when only the report fails", async () => {
    const { api, send, check } = setup();
    api.markNotificationSent.mockRejectedValueOnce(new ApiError("API returned 500", 500));
    await check();
    await check();
    expect(send).toHaveBeenCalledTimes(1);
    expect(api.markNotificationSent).toHaveBeenCalledTimes(2);
  });

  it("two checks at once send one message", async () => {
    const { send, check } = setup();
    await Promise.all([check(), check()]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("survives the API being down", async () => {
    const { send, check } = setup(
      fakeApi({
        getDueNotifications: async () => {
          throw new ApiError("API unreachable: TypeError");
        },
      }),
    );
    await expect(check()).resolves.toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  });
});

describe("the timer", () => {
  afterEach(() => vi.useRealTimers());

  it("checks at the start, then regularly, until stopped", async () => {
    vi.useFakeTimers();
    const { api, send } = setup(fakeApi());
    const stop = startNotifier([1], () => ({ api, send, logger }), {
      reminders: 1000,
      screenshots: 100,
    });
    await vi.advanceTimersByTimeAsync(2500);
    expect(api.getDueNotifications).toHaveBeenCalledTimes(3);
    expect(api.getScreenshotNews).toHaveBeenCalledTimes(26);
    stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(api.getDueNotifications).toHaveBeenCalledTimes(3);
  });
});
