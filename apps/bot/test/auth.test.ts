import { Writable } from "node:stream";
import { createLogger } from "@paisa/shared";
import type { Bot } from "grammy";
import type { Update } from "grammy/types";
import { describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../src/api-client";
import { createBot } from "../src/bot";
import { START_REPLY_API_DOWN } from "../src/messages";

const OWNER = 111111111;
const STRANGER = 222222222;
const TOKEN = "123456789:AAFakeFakeFakeFakeFakeFakeFakeFake12";

const botInfo = {
  id: 999,
  is_bot: true,
  first_name: "Paisa Buddy",
  username: "paisa_test_bot",
  can_join_groups: false,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
  can_connect_to_business: false,
  has_main_web_app: false,
} as Bot["botInfo"];

function setup(api: ApiClient) {
  const logs: Record<string, unknown>[] = [];
  const logger = createLogger("test", {
    destination: new Writable({
      write(chunk, _e, cb) {
        for (const l of chunk.toString().split("\n").filter(Boolean)) logs.push(JSON.parse(l));
        cb();
      },
    }),
  });
  const bot = createBot({ token: TOKEN, ownerId: OWNER, api, logger, hashKey: "k".repeat(32) });
  bot.botInfo = botInfo;
  const sent: { method: string; payload: Record<string, unknown> }[] = [];
  // Intercept every outgoing Telegram API call: nothing reaches the network.
  bot.api.config.use(async (_prev, method, payload) => {
    sent.push({ method, payload: payload as Record<string, unknown> });
    return { ok: true, result: true } as never;
  });
  return { bot, sent, logs };
}

let nextId = 1;
function message(fromId: number | undefined, text: string, chatType = "private"): Update {
  const chatId = chatType === "private" ? (fromId ?? 1) : -100123;
  return {
    update_id: nextId++,
    message: {
      message_id: nextId,
      date: 1_765_000_000,
      chat:
        chatType === "private"
          ? { id: chatId, type: "private", first_name: "X" }
          : ({ id: chatId, type: chatType, title: "Group" } as never),
      ...(fromId === undefined
        ? {}
        : { from: { id: fromId, is_bot: false, first_name: "Someone" } }),
      text,
      ...(text.startsWith("/")
        ? {
            entities: [
              { type: "bot_command", offset: 0, length: (text.split(" ")[0] ?? text).length },
            ],
          }
        : {}),
    },
  } as Update;
}

const okApi: ApiClient = {
  getStatus: async () => ({
    status: "ok",
    db: "ok",
    schemaVersion: "1",
    dbTimeUtc: "2026-12-12T12:35:00.000Z",
  }),
};

describe("bot owner-only access", () => {
  it("owner's /start gets a reply with DB status in IST", async () => {
    const { bot, sent } = setup(okApi);
    await bot.handleUpdate(message(OWNER, "/start"));
    expect(sent).toHaveLength(1);
    expect(sent[0]?.method).toBe("sendMessage");
    expect(sent[0]?.payload.text).toBe(
      "Paisa Buddy is running ✅\nDB ok · schema v1 · 12 Dec 2026, 6:05 pm IST",
    );
  });

  it("a stranger gets NO reply, the API is never called, and only a hash is logged", async () => {
    const getStatus = vi.fn(okApi.getStatus);
    const { bot, sent, logs } = setup({ getStatus });
    await bot.handleUpdate(message(STRANGER, "/start"));
    await bot.handleUpdate(message(STRANGER, "hello"));

    expect(sent).toHaveLength(0);
    expect(getStatus).not.toHaveBeenCalled();
    const raw = JSON.stringify(logs);
    expect(raw).not.toContain(String(STRANGER));
    expect(raw).not.toContain("Someone");
    expect(logs[0]).toMatchObject({ event: "unauthorized_update", reason: "not_owner" });
    expect(String(logs[0]?.fromHash)).toMatch(/^[0-9a-f]{12}$/);
  });

  it("the owner writing in a group is ignored", async () => {
    const { bot, sent, logs } = setup(okApi);
    await bot.handleUpdate(message(OWNER, "/start", "supergroup"));
    expect(sent).toHaveLength(0);
    expect(logs[0]).toMatchObject({ reason: "not_private_chat" });
  });

  it("an update without a sender is ignored", async () => {
    const { bot, sent, logs } = setup(okApi);
    await bot.handleUpdate(message(undefined, "/start", "channel"));
    expect(sent).toHaveLength(0);
    expect(logs[0]).toMatchObject({ reason: "no_sender", fromHash: null });
  });

  it("owner's /start still answers when the API is down", async () => {
    const { bot, sent } = setup({
      getStatus: async () => {
        throw new Error("down");
      },
    });
    await bot.handleUpdate(message(OWNER, "/start"));
    expect(sent[0]?.payload.text).toBe(START_REPLY_API_DOWN);
  });
});
