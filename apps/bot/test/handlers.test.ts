import { describe, expect, it } from "vitest";
import { ApiError } from "../src/api-client";
import { TOAST } from "../src/messages";
import { PENDING_TTL_MS } from "../src/pending";
import {
  buttonData,
  buttons,
  CATEGORIES,
  fakeApi,
  message,
  NOW,
  OWNER,
  press,
  setup,
  sticker,
  TX,
  tx,
} from "./helpers";

const text = (p: Record<string, unknown> | undefined) => String(p?.text ?? "");
const toastOf = (sent: { method: string; payload: Record<string, unknown> }[]) =>
  sent.find((s) => s.method === "answerCallbackQuery")?.payload.text;

describe("quick log (text messages)", () => {
  it("saves and replies with the entry and [Undo] [Edit]", async () => {
    const { bot, sent, api } = setup();
    const update = message(OWNER, "250 chai");
    await bot.handleUpdate(update);
    const msgId = (update.message as { message_id: number }).message_id;
    expect(api.quickLog).toHaveBeenCalledWith("250 chai", `tg:${OWNER}:${msgId}`);
    expect(sent).toHaveLength(1);
    expect(text(sent[0]?.payload)).toBe(
      "✅ ₹250 spent\n🍵 Chai & snacks\nUPI · today, 2:00 pm\n📝 chai",
    );
    expect(buttons(sent[0]?.payload ?? {})).toEqual([["↩️ Undo", "✏️ Edit"]]);
  });

  it("offers [Pick category] when none was guessed; credits read 'received from'", async () => {
    const api = fakeApi({
      quickLog: async () => ({
        kind: "saved",
        created: true,
        needsCategory: true,
        transaction: tx({
          direction: "credit",
          amount: "₹5,000",
          category: null,
          payeeName: "papa",
          note: null,
          status: "unconfirmed",
        }),
      }),
    });
    const { bot, sent } = setup(api);
    await bot.handleUpdate(message(OWNER, "got 5000 from papa"));
    expect(text(sent[0]?.payload)).toBe(
      "⬇️ ₹5,000 received from papa\n❔ No category yet\nUPI · today, 2:00 pm",
    );
    expect(buttons(sent[0]?.payload ?? {})).toEqual([["↩️ Undo", "✏️ Edit"], ["🏷️ Pick category"]]);
  });

  it.each([
    ["no_amount", "I couldn't find an amount"],
    ["multiple_amounts", "more than one number"],
    ["amount_out_of_range", "between ₹0.01 and ₹10,00,000"],
    ["date_out_of_range", "in the future or before 2000"],
    ["too_long", "too long"],
  ])("explains an unparseable message (%s)", async (reason, phrase) => {
    const { bot, sent } = setup(
      fakeApi({ quickLog: async () => ({ kind: "unparseable", reason }) }),
    );
    await bot.handleUpdate(message(OWNER, "whatever"));
    expect(text(sent[0]?.payload)).toContain(phrase);
    expect(sent[0]?.payload.reply_markup).toBeUndefined();
  });

  it("says nothing was saved when the API is down, and never logs the text", async () => {
    const { bot, sent, logs } = setup(
      fakeApi({
        quickLog: async () => {
          throw new ApiError("API unreachable: TypeError");
        },
      }),
    );
    await bot.handleUpdate(message(OWNER, "250 masala chai"));
    expect(text(sent[0]?.payload)).toContain("Nothing was saved");
    expect(JSON.stringify(logs)).not.toContain("masala");
  });

  it("does not quick-log unknown commands or stickers", async () => {
    const { bot, sent, api } = setup();
    await bot.handleUpdate(message(OWNER, "/nope"));
    await bot.handleUpdate(sticker());
    expect(api.quickLog).not.toHaveBeenCalled();
    expect(text(sent[0]?.payload)).toContain("I don't know that command");
    expect(text(sent[1]?.payload)).toContain("Send a text message like 250 chai");
  });

  it("/help explains logging and the buttons", async () => {
    const { bot, sent } = setup();
    await bot.handleUpdate(message(OWNER, "/help"));
    expect(text(sent[0]?.payload)).toContain("got 5000 from papa");
    expect(text(sent[0]?.payload)).toContain("/cancel");
  });
});

describe("Undo / Restore", () => {
  it("Undo soft-deletes and shows [Restore]", async () => {
    const { bot, sent, api } = setup();
    await bot.handleUpdate(press(`u:${TX}`));
    expect(api.deleteTransaction).toHaveBeenCalledWith(TX);
    const edit = sent.find((s) => s.method === "editMessageText");
    expect(text(edit?.payload)).toMatch(/^↩️ Undone \(not counted\)\n₹250 spent/);
    expect(buttons(edit?.payload ?? {})).toEqual([["↩️ Restore"]]);
    expect(toastOf(sent)).toBe(TOAST.undone);
  });

  it("Undo on an already-undone entry just says so", async () => {
    const api = fakeApi({
      deleteTransaction: async () => ({ changed: false, transaction: tx({ deleted: true }) }),
    });
    const { bot, sent } = setup(api);
    await bot.handleUpdate(press(`u:${TX}`));
    expect(toastOf(sent)).toBe(TOAST.alreadyUndone);
  });

  it("Restore brings it back with [Undo] [Edit]", async () => {
    const { bot, sent, api } = setup();
    await bot.handleUpdate(press(`r:${TX}`));
    expect(api.restoreTransaction).toHaveBeenCalledWith(TX);
    expect(buttons(sent.find((s) => s.method === "editMessageText")?.payload ?? {})).toEqual([
      ["↩️ Undo", "✏️ Edit"],
    ]);
    expect(toastOf(sent)).toBe(TOAST.restored);
  });

  it("a button for a missing entry answers with a toast, no crash", async () => {
    const { bot, sent } = setup(
      fakeApi({
        deleteTransaction: async () => {
          throw new ApiError("API returned 404", 404, "not_found");
        },
      }),
    );
    await bot.handleUpdate(press(`u:${TX}`));
    expect(toastOf(sent)).toBe(TOAST.gone);
  });

  it("a forged or stale button is ignored with a toast", async () => {
    const { bot, sent, api } = setup();
    await bot.handleUpdate(press("u:not-a-uuid"));
    await bot.handleUpdate(press(`zz:${TX}`));
    expect(api.deleteTransaction).not.toHaveBeenCalled();
    expect(sent.filter((s) => s.method === "answerCallbackQuery")).toHaveLength(2);
    expect(toastOf(sent)).toBe(TOAST.expired);
  });

  it("every button press is answered exactly once", async () => {
    const { bot, sent } = setup();
    for (const data of [
      `u:${TX}`,
      `r:${TX}`,
      `e:${TX}`,
      `x:${TX}`,
      `c:${TX}`,
      `cp:${TX}:1`,
      `cs:${TX}:16`,
      `m:${TX}:cash`,
      `ef:${TX}:dir`,
      `ef:${TX}:method`,
      `ef:${TX}:amount`,
    ]) {
      const before = sent.filter((s) => s.method === "answerCallbackQuery").length;
      await bot.handleUpdate(press(data));
      expect(sent.filter((s) => s.method === "answerCallbackQuery").length).toBe(before + 1);
    }
  });
});

describe("Edit menu", () => {
  it("[Edit] swaps in the edit buttons", async () => {
    const { bot, sent } = setup();
    await bot.handleUpdate(press(`e:${TX}`));
    expect(buttons(sent.find((s) => s.method === "editMessageText")?.payload ?? {})).toEqual([
      ["🏷️ Category", "💰 Amount"],
      ["💳 Method", "📝 Note"],
      ["📅 Date", "🔁 In/Out"],
      ["✂️ Split", "✅ Done"],
    ]);
  });

  it("[Edit] on an undone entry shows it as undone instead", async () => {
    const { bot, sent } = setup(fakeApi({ getTransaction: async () => tx({ deleted: true }) }));
    await bot.handleUpdate(press(`e:${TX}`));
    expect(buttons(sent.find((s) => s.method === "editMessageText")?.payload ?? {})).toEqual([
      ["↩️ Restore"],
    ]);
    expect(toastOf(sent)).toBe(TOAST.undoneFirst);
  });

  it("explains why an entry confirmed by the bank can't change, by button and by text", async () => {
    const api = fakeApi({
      updateTransaction: async () => {
        throw new ApiError("API returned 409", 409, "reconciled");
      },
    });
    const { bot, sent } = setup(api);
    await bot.handleUpdate(press(`ef:${TX}:dir`));
    expect(toastOf(sent)).toBe(TOAST.reconciled);
    await bot.handleUpdate(press(`ef:${TX}:amount`));
    await bot.handleUpdate(message(OWNER, "300"));
    expect(sent.at(-1)?.payload.text).toBe(TOAST.reconciled);
    await bot.handleUpdate(message(OWNER, "300")); // no longer waiting for an amount
    expect(api.quickLog).toHaveBeenCalledOnce();
  });

  it("[In/Out] flips the direction immediately", async () => {
    const { bot, api } = setup();
    await bot.handleUpdate(press(`ef:${TX}:dir`));
    expect(api.updateTransaction).toHaveBeenCalledWith(TX, { direction: "credit" });
  });

  it("[Method] lists methods with the current one ticked; picking one saves it", async () => {
    const { bot, sent, api } = setup();
    await bot.handleUpdate(press(`ef:${TX}:method`));
    const kb = buttons(sent.find((s) => s.method === "editMessageText")?.payload ?? {});
    expect(kb.flat()).toEqual(["✓ UPI", "Card", "Cash", "Net banking", "Other", "⬅️ Back"]);
    await bot.handleUpdate(press(`m:${TX}:cash`));
    expect(api.updateTransaction).toHaveBeenCalledWith(TX, { paymentMethod: "cash" });
  });

  it("[Done] returns to the plain confirmation", async () => {
    const { bot, sent } = setup();
    await bot.handleUpdate(press(`x:${TX}`));
    expect(buttons(sent.find((s) => s.method === "editMessageText")?.payload ?? {})).toEqual([
      ["↩️ Undo", "✏️ Edit"],
    ]);
  });

  it("[Amount] waits for a value, then saves it and refreshes the original message", async () => {
    const api = fakeApi({
      updateTransaction: async () => ({
        kind: "updated",
        transaction: tx({ amount: "₹300", amountPaise: 30_000 }),
      }),
    });
    const { bot, sent } = setup(api);
    await bot.handleUpdate(press(`ef:${TX}:amount`, OWNER, 777));
    expect(text(sent.find((s) => s.method === "sendMessage")?.payload)).toContain(
      "Send the new amount",
    );

    sent.length = 0;
    await bot.handleUpdate(message(OWNER, " 300 "));
    expect(api.quickLog).not.toHaveBeenCalled();
    expect(api.updateTransaction).toHaveBeenCalledWith(TX, { amountText: "300" });
    const refresh = sent.find((s) => s.method === "editMessageText");
    expect(refresh?.payload).toMatchObject({ chat_id: OWNER, message_id: 777 });
    expect(text(refresh?.payload)).toContain("₹300 spent");
    expect(text(sent.find((s) => s.method === "sendMessage")?.payload)).toMatch(
      /^✏️ Updated\n✅ ₹300/,
    );

    // Done waiting: the next message is a normal quick log again.
    await bot.handleUpdate(message(OWNER, "250 chai"));
    expect(api.quickLog).toHaveBeenCalledTimes(1);
  });

  it("a bad typed value is explained and the bot keeps waiting", async () => {
    let calls = 0;
    const api = fakeApi({
      updateTransaction: async () =>
        ++calls === 1
          ? { kind: "invalid", field: "amountText" }
          : { kind: "updated", transaction: tx() },
    });
    const { bot, sent } = setup(api);
    await bot.handleUpdate(press(`ef:${TX}:amount`));
    await bot.handleUpdate(message(OWNER, "abc"));
    expect(text(sent.at(-1)?.payload)).toContain("That's not an amount I can use");
    await bot.handleUpdate(message(OWNER, "300"));
    expect(calls).toBe(2);
    expect(api.quickLog).not.toHaveBeenCalled();
  });

  it("[Note] accepts '-' to remove the note; [Date] sends the typed date to the API", async () => {
    const { bot, api } = setup();
    await bot.handleUpdate(press(`ef:${TX}:note`));
    await bot.handleUpdate(message(OWNER, "-"));
    expect(api.updateTransaction).toHaveBeenLastCalledWith(TX, { note: null });
    await bot.handleUpdate(press(`ef:${TX}:date`));
    await bot.handleUpdate(message(OWNER, "10/12"));
    expect(api.updateTransaction).toHaveBeenLastCalledWith(TX, { dateText: "10/12" });
  });

  it("/cancel stops waiting; the next message is a quick log", async () => {
    const { bot, sent, api } = setup();
    await bot.handleUpdate(press(`ef:${TX}:amount`));
    await bot.handleUpdate(message(OWNER, "/cancel"));
    expect(text(sent.at(-1)?.payload)).toBe("Cancelled. Nothing was changed.");
    await bot.handleUpdate(message(OWNER, "300"));
    expect(api.updateTransaction).not.toHaveBeenCalled();
    expect(api.quickLog).toHaveBeenCalledWith("300", expect.any(String));
    await bot.handleUpdate(message(OWNER, "/cancel"));
    expect(text(sent.at(-1)?.payload)).toBe("Nothing to cancel.");
  });

  it("after 5 minutes the bot stops waiting", async () => {
    const clock = { now: NOW };
    const api = fakeApi();
    const { bot } = setup(api, clock);
    await bot.handleUpdate(press(`ef:${TX}:amount`));
    clock.now = new Date(NOW.getTime() + PENDING_TTL_MS + 1);
    await bot.handleUpdate(message(OWNER, "300"));
    expect(api.updateTransaction).not.toHaveBeenCalled();
    expect(api.quickLog).toHaveBeenCalled();
  });
});

describe("category picker", () => {
  it("shows top-level categories of the right kind; parents with children open a second level", async () => {
    const { bot, sent, api } = setup();
    await bot.handleUpdate(press(`c:${TX}`));
    expect(api.listCategories).toHaveBeenCalledWith("debit");
    const edit = sent.find((s) => s.method === "editMessageText");
    expect(text(edit?.payload)).toContain("Pick a category:");
    expect(buttons(edit?.payload ?? {})).toEqual([["🍽️ Food", "💇 Personal care"], ["⬅️ Back"]]);
    expect(buttonData(edit?.payload ?? {})).toEqual([`cp:${TX}:1`, `cs:${TX}:8`, `e:${TX}`]);
  });

  it("asks for income categories when the entry is money in", async () => {
    const { bot, api } = setup(
      fakeApi({ getTransaction: async () => tx({ direction: "credit" }) }),
    );
    await bot.handleUpdate(press(`c:${TX}`));
    expect(api.listCategories).toHaveBeenCalledWith("credit");
  });

  it("second level: children, 'Just Food' and Back", async () => {
    const { bot, sent } = setup();
    await bot.handleUpdate(press(`cp:${TX}:1`));
    const edit = sent.find((s) => s.method === "editMessageText");
    expect(buttons(edit?.payload ?? {})).toEqual([
      ["🍵 Chai & snacks", "🛒 Groceries"],
      ["🍽️ Just Food"],
      ["⬅️ Back"],
    ]);
    expect(buttonData(edit?.payload ?? {})).toEqual([
      `cs:${TX}:16`,
      `cs:${TX}:17`,
      `cs:${TX}:1`,
      `c:${TX}`,
    ]);
  });

  it("picking a category saves it and shows the confirmation", async () => {
    const { bot, sent, api } = setup();
    await bot.handleUpdate(press(`cs:${TX}:17`));
    expect(api.updateTransaction).toHaveBeenCalledWith(TX, { categoryId: 17 });
    expect(toastOf(sent)).toBe(TOAST.updated);
  });

  it("a category the API refuses is explained in the toast", async () => {
    const { bot, sent } = setup(
      fakeApi({ updateTransaction: async () => ({ kind: "invalid", field: "categoryKind" }) }),
    );
    await bot.handleUpdate(press(`cs:${TX}:40`));
    expect(String(toastOf(sent))).toContain("doesn't fit");
  });

  it("an unknown parent id is treated as a stale button", async () => {
    const { bot, sent } = setup(fakeApi({ listCategories: async () => CATEGORIES }));
    await bot.handleUpdate(press(`cp:${TX}:999`));
    expect(toastOf(sent)).toBe(TOAST.expired);
  });
});
