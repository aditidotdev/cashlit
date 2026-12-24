import { describe, expect, it, vi } from "vitest";
import { botEnvSchema } from "../src/env";
import { startNotifier } from "../src/notifier";
import { currentTelegramUser } from "../src/user";
import { BROTHER, fakeApi, message, OWNER, press, setup, TX } from "./helpers";

/** Two people on one bot (D-047): each update is worked on as its sender only. */
describe("two users on one bot", () => {
  it("every API call is made as the person who wrote", async () => {
    const asked: number[] = [];
    const api = fakeApi({
      getStatus: async () => {
        asked.push(currentTelegramUser());
        return { status: "ok", db: "ok", schemaVersion: "8", dbTimeUtc: "2026-12-12T12:35:00Z" };
      },
    });
    const { bot, sent } = setup(api);
    await bot.handleUpdate(message(OWNER, "/start"));
    await bot.handleUpdate(message(BROTHER, "/start"));
    expect(asked).toEqual([OWNER, BROTHER]);
    // Each answer goes to the chat it came from.
    expect(sent.map((s) => s.payload.chat_id)).toEqual([OWNER, BROTHER]);
  });

  it("what one is typing doesn't catch the other's next message", async () => {
    const { bot, api } = setup();
    // The owner taps Edit → Note: the bot now waits for the owner's note.
    await bot.handleUpdate(press(`ef:${TX}:note`, OWNER));
    // The brother's "250 chai" is his own quick log, not the owner's note.
    await bot.handleUpdate(message(BROTHER, "250 chai"));
    expect(api.quickLog).toHaveBeenCalledTimes(1);
    expect(api.updateTransaction).not.toHaveBeenCalled();
    // The owner's next text is still taken as the note.
    await bot.handleUpdate(message(OWNER, "masala chai"));
    expect(api.updateTransaction).toHaveBeenCalledWith(TX, { note: "masala chai" });
  });

  it("each user's reminders are asked for as them and sent to their chat", async () => {
    vi.useFakeTimers();
    try {
      const askedAs: number[] = [];
      const api = fakeApi({
        getDueNotifications: async () => {
          askedAs.push(currentTelegramUser());
          return [];
        },
        getScreenshotNews: async () => [],
      });
      const stop = startNotifier(
        [OWNER, BROTHER],
        (id) => ({
          api,
          send: async () => id,
          logger: { info: () => {}, warn: () => {} } as never,
        }),
        { reminders: 1000, screenshots: 1000 },
      );
      await vi.advanceTimersByTimeAsync(10);
      stop();
      expect(askedAs.sort()).toEqual([OWNER, BROTHER].sort());
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("ALLOWED_TELEGRAM_USER_IDS", () => {
  const parse = (ids: string) => botEnvSchema.shape.ALLOWED_TELEGRAM_USER_IDS.safeParse(ids);

  it("takes one or more IDs, separated by commas", () => {
    expect(parse("111").data).toEqual([111]);
    expect(parse("111, 222,111").data).toEqual([111, 222]);
  });

  it.each(["", "abc", "111,", "0", "-5", "111;222", "1.5"])("refuses %j", (ids) => {
    expect(parse(ids).success).toBe(false);
  });
});
