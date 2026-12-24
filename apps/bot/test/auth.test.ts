import { describe, expect, it } from "vitest";
import { START_REPLY_API_DOWN } from "../src/messages";
import { fakeApi, message, OWNER, press, STRANGER, setup, TX } from "./helpers";

describe("bot owner-only access", () => {
  it("owner's /start gets a reply with DB status in IST and how to log", async () => {
    const { bot, sent } = setup();
    await bot.handleUpdate(message(OWNER, "/start"));
    expect(sent).toHaveLength(1);
    expect(sent[0]?.method).toBe("sendMessage");
    const text = String(sent[0]?.payload.text);
    expect(text).toMatch(/^Cashlit is running ✅\nDB ok · schema v2 · 12 Dec 2026, 6:05 pm IST\n/);
    expect(text).toContain("250 chai");
  });

  it("a stranger gets NO reply, the API is never called, and only a hash is logged", async () => {
    const api = fakeApi();
    const { bot, sent, logs } = setup(api);
    await bot.handleUpdate(message(STRANGER, "/start"));
    await bot.handleUpdate(message(STRANGER, "250 chai"));
    await bot.handleUpdate(press(`u:${TX}`, STRANGER));

    expect(sent).toHaveLength(0);
    for (const fn of Object.values(api)) expect(fn).not.toHaveBeenCalled();
    const raw = JSON.stringify(logs);
    expect(raw).not.toContain(String(STRANGER));
    expect(raw).not.toContain("Someone");
    expect(raw).not.toContain("chai");
    expect(logs[0]).toMatchObject({ event: "unauthorized_update", reason: "not_allowed" });
    expect(String(logs[0]?.fromHash)).toMatch(/^[0-9a-f]{12}$/);
  });

  it("the owner writing in a group is ignored", async () => {
    const { bot, sent, logs } = setup();
    await bot.handleUpdate(message(OWNER, "/start", "supergroup"));
    await bot.handleUpdate(message(OWNER, "250 chai", "supergroup"));
    expect(sent).toHaveLength(0);
    expect(logs[0]).toMatchObject({ reason: "not_private_chat" });
  });

  it("an update without a sender is ignored", async () => {
    const { bot, sent, logs } = setup();
    await bot.handleUpdate(message(undefined, "/start", "channel"));
    expect(sent).toHaveLength(0);
    expect(logs[0]).toMatchObject({ reason: "no_sender", fromHash: null });
  });

  it("owner's /start still answers when the API is down", async () => {
    const { bot, sent } = setup(
      fakeApi({
        getStatus: async () => {
          throw new Error("down");
        },
      }),
    );
    await bot.handleUpdate(message(OWNER, "/start"));
    expect(sent[0]?.payload.text).toBe(START_REPLY_API_DOWN);
  });
});
