import { describe, expect, it } from "vitest";
import { ApiError } from "../src/api-client";
import { COMMANDS } from "../src/handlers/commands";
import {
  ASK_EMAIL,
  DELETE_ALL_EXPIRED,
  EXPORT_FAILED,
  EXPORT_NOT_CONFIGURED,
  HELP_REPLY,
  INVALID_EMAIL,
} from "../src/messages";
import { BATCH, buttonData, buttons, fakeApi, message, NOW, OWNER, press, setup } from "./helpers";

const NOW_S = Math.floor(NOW.getTime() / 1000);
const fresh = (data: string) => press(data, OWNER, 500, NOW_S - 60);
const texts = (sent: { method: string; payload: Record<string, unknown> }[]) =>
  sent.map((s) => String(s.payload.text ?? ""));
const answer = (sent: { method: string; payload: Record<string, unknown> }[]) =>
  sent.find((s) => s.method === "answerCallbackQuery")?.payload.text;

describe("/export", () => {
  it("with a saved address: shows the count, masked address and three buttons", async () => {
    const { bot, sent, api } = setup();
    await bot.handleUpdate(message(OWNER, "/export"));
    expect(api.sendExport).not.toHaveBeenCalled();
    const reply = sent[0]?.payload ?? {};
    expect(String(reply.text)).toContain("Email 3 entries as a CSV file to r***@gmail.com?");
    expect(buttons(reply)).toEqual([["📤 Send", "✉️ Change email"], ["Cancel"]]);
    expect(buttonData(reply)).toEqual(["ex:send", "ex:change", "ex:cancel"]);
  });

  it("without one: asks, re-asks on a bad address, saves a good one and deletes it from the chat", async () => {
    const { bot, sent, api } = setup(
      fakeApi({
        getExportEmail: async () => null,
        setExportEmail: async (e) =>
          e.includes("@") ? { kind: "saved", masked: "p***@example.com" } : { kind: "invalid" },
      }),
    );
    await bot.handleUpdate(message(OWNER, "/export"));
    expect(sent[0]?.payload.text).toBe(ASK_EMAIL);

    await bot.handleUpdate(message(OWNER, "papa at example"));
    expect(sent.at(-1)?.payload.text).toBe(INVALID_EMAIL);
    expect(api.quickLog).not.toHaveBeenCalled();

    sent.length = 0;
    await bot.handleUpdate(message(OWNER, "  papa@example.com "));
    expect(api.setExportEmail).toHaveBeenLastCalledWith("papa@example.com");
    expect(sent.map((s) => s.method)).toContain("deleteMessage");
    expect(texts(sent).join("\n")).toContain("Saved p***@example.com");
    expect(texts(sent).join("\n")).not.toContain("papa@example.com");
    expect(buttonData(sent.at(-1)?.payload ?? {})).toEqual(["ex:send", "ex:change", "ex:cancel"]);

    // The slot is cleared: the next text is a normal quick log.
    await bot.handleUpdate(message(OWNER, "250 chai"));
    expect(api.quickLog).toHaveBeenCalledOnce();
  });

  it("/cancel stops waiting for the address", async () => {
    const { bot, api } = setup(fakeApi({ getExportEmail: async () => null }));
    await bot.handleUpdate(message(OWNER, "/export"));
    await bot.handleUpdate(message(OWNER, "/cancel"));
    await bot.handleUpdate(message(OWNER, "250 chai"));
    expect(api.setExportEmail).not.toHaveBeenCalled();
    expect(api.quickLog).toHaveBeenCalledOnce();
  });

  it("[Send] emails it and reports rows and the masked address", async () => {
    const { bot, sent, api } = setup();
    await bot.handleUpdate(press("ex:send"));
    expect(api.sendExport).toHaveBeenCalledOnce();
    const edit = sent.find((s) => s.method === "editMessageText");
    expect(edit?.payload.text).toBe(
      "📤 Sent 3 entries to r***@gmail.com. Check your inbox (and spam).",
    );
    expect(answer(sent)).toBe("Sent 📤");
  });

  it.each([
    ["email_not_configured", EXPORT_NOT_CONFIGURED],
    ["email_failed", EXPORT_FAILED],
    ["no_export_email", ASK_EMAIL],
  ])("[Send] with %s explains what to do", async (code, text) => {
    const { bot, sent } = setup(
      fakeApi({
        sendExport: async () => {
          throw new ApiError("x", 503, code);
        },
      }),
    );
    await bot.handleUpdate(press("ex:send"));
    expect(sent.find((s) => s.method === "editMessageText")?.payload.text).toBe(text);
  });

  it("[Send] with the API down: toast, no crash", async () => {
    const { bot, sent } = setup(
      fakeApi({
        sendExport: async () => {
          throw new ApiError("API unreachable: TypeError");
        },
      }),
    );
    await bot.handleUpdate(press("ex:send"));
    expect(answer(sent)).toBe("Can't reach Cashlit right now ⚠️");
  });

  it("[Change email] waits for a new address; [Cancel] sends nothing", async () => {
    const { bot, sent, api } = setup();
    await bot.handleUpdate(press("ex:change"));
    expect(sent.find((s) => s.method === "editMessageText")?.payload.text).toBe(ASK_EMAIL);
    await bot.handleUpdate(message(OWNER, "new@example.com"));
    expect(api.setExportEmail).toHaveBeenCalledWith("new@example.com");

    sent.length = 0;
    await bot.handleUpdate(press("ex:cancel"));
    expect(sent.find((s) => s.method === "editMessageText")?.payload.text).toBe(
      "Export cancelled. Nothing was sent.",
    );
    expect(api.sendExport).not.toHaveBeenCalled();
  });

  it("never logs the address", async () => {
    const { bot, logs } = setup(fakeApi({ getExportEmail: async () => null }));
    await bot.handleUpdate(message(OWNER, "/export"));
    await bot.handleUpdate(message(OWNER, "rohit.k@gmail.com"));
    expect(JSON.stringify(logs)).not.toContain("rohit");
  });
});

describe("/delete_all", () => {
  it("shows the count with [Yes] and [Cancel]", async () => {
    const { bot, sent, api } = setup();
    await bot.handleUpdate(message(OWNER, "/delete_all"));
    expect(String(sent[0]?.payload.text)).toContain("Delete all 3 entries?");
    expect(buttons(sent[0]?.payload ?? {})).toEqual([["🗑️ Yes, delete all 3"], ["Cancel"]]);
    expect(api.deleteAll).not.toHaveBeenCalled();
  });

  it("with nothing logged, says so and shows no buttons", async () => {
    const { bot, sent } = setup(fakeApi({ countTransactions: async () => 0 }));
    await bot.handleUpdate(message(OWNER, "/delete_all"));
    expect(sent[0]?.payload.text).toBe("There's nothing to delete.");
    expect(buttons(sent[0]?.payload ?? {})).toEqual([]);
  });

  it("[Yes] deletes and offers Undo for that batch; [Undo] restores it", async () => {
    const { bot, sent, api } = setup();
    await bot.handleUpdate(fresh("da:yes"));
    expect(api.deleteAll).toHaveBeenCalledOnce();
    const edit = sent.find((s) => s.method === "editMessageText")?.payload ?? {};
    expect(edit.text).toBe("🗑️ Deleted 3 entries. Tap Undo to bring them back.");
    expect(buttonData(edit)).toEqual([`da:undo:${BATCH}`]);

    sent.length = 0;
    await bot.handleUpdate(press(`da:undo:${BATCH}`));
    expect(api.restoreAll).toHaveBeenCalledWith(BATCH);
    expect(sent.find((s) => s.method === "editMessageText")?.payload.text).toBe(
      "↩️ Restored 3 entries.",
    );
  });

  it("an old confirmation (over 5 minutes) deletes nothing", async () => {
    const { bot, sent, api } = setup();
    await bot.handleUpdate(press("da:yes", OWNER, 500, NOW_S - 6 * 60));
    expect(api.deleteAll).not.toHaveBeenCalled();
    expect(sent.find((s) => s.method === "editMessageText")?.payload.text).toBe(DELETE_ALL_EXPIRED);
  });

  it("[Cancel] changes nothing; a second Undo says already restored", async () => {
    const { bot, sent, api } = setup(fakeApi({ restoreAll: async () => ({ count: 0 }) }));
    await bot.handleUpdate(press("da:no"));
    expect(api.deleteAll).not.toHaveBeenCalled();
    expect(sent.find((s) => s.method === "editMessageText")?.payload.text).toBe(
      "Cancelled. Nothing was deleted.",
    );
    sent.length = 0;
    await bot.handleUpdate(press(`da:undo:${BATCH}`));
    expect(sent.find((s) => s.method === "editMessageText")?.payload.text).toBe(
      "Nothing to restore: already restored.",
    );
  });
});

describe("menu and help", () => {
  it("lists /export and /delete_all", () => {
    expect(COMMANDS.map((c) => c.command)).toEqual(
      expect.arrayContaining(["export", "delete_all"]),
    );
    expect(HELP_REPLY).toContain("/export");
    expect(HELP_REPLY).toContain("/delete_all");
  });
});
