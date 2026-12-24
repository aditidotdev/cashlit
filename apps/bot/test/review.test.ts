import { describe, expect, it } from "vitest";
import {
  ApiError,
  createApiClient,
  type NextReview,
  type Reconciliation,
  type ReviewCard,
} from "../src/api-client";
import { COMMANDS } from "../src/handlers/commands";
import { statusText, TOAST, transactionText } from "../src/messages";
import {
  buttonData,
  buttons,
  fakeApi,
  message,
  NONE,
  NOW,
  OWNER,
  press,
  type Sent,
  STRANGER,
  setup,
  TX,
  tx,
} from "./helpers";

const REVIEW = "7a1f0c2e-1111-4222-8333-444455556666";
const text = (s: Sent | undefined) => String(s?.payload.text ?? "");
const of = (sent: Sent[], method: string) => sent.filter((s) => s.method === method);
const toast = (sent: Sent[]) => of(sent, "answerCallbackQuery")[0]?.payload.text;

const match: ReviewCard = {
  type: "confirm_match",
  id: REVIEW,
  line: { date: "2026-12-11", direction: "debit", amount: "₹250" },
  transaction: tx({ occurredAt: "2026-12-08T09:30:00Z" }),
};
const missing: ReviewCard = { type: "not_in_statement", id: REVIEW, transaction: tx() };
const fromBank = tx({
  source: "statement",
  category: null,
  note: null,
  occurredAt: "2026-12-11T06:30:00Z",
});
const uncategorised: ReviewCard = { type: "needs_category", transaction: fromBank };
const next =
  (card: ReviewCard | null, remaining = card ? 3 : 0) =>
  async (): Promise<NextReview> => ({
    remaining,
    card,
  });

describe("/review cards", () => {
  it("asks whether two payments are the same", async () => {
    const { bot, sent } = setup(fakeApi({ nextReview: next(match) }));
    await bot.handleUpdate(message(OWNER, "/review"));
    expect(text(sent[0])).toBe(
      [
        "🔎 3 to review",
        "",
        "Is this the same payment?",
        "",
        "You logged:",
        "₹250 spent",
        "🍵 Chai & snacks",
        "UPI · 8 Dec, 3:00 pm",
        "📝 chai",
        "",
        "Your bank shows: ₹250 out on 11 Dec",
      ].join("\n"),
    );
    expect(buttonData(sent[0]?.payload ?? {})).toEqual([
      `ra:${REVIEW}:same`,
      `ra:${REVIEW}:separate`,
    ]);
  });

  it("asks about an entry the bank doesn't show", async () => {
    const { bot, sent } = setup(fakeApi({ nextReview: next(missing) }));
    await bot.handleUpdate(message(OWNER, "/review"));
    expect(text(sent[0])).toContain("This isn't in your bank statement:");
    expect(buttons(sent[0]?.payload ?? {})).toEqual([
      ["💵 It was cash", "🗑️ Duplicate, undo"],
      ["👍 Keep it"],
    ]);
  });

  it("offers categories and Skip, with the day but no time", async () => {
    const { bot, sent, api } = setup(fakeApi({ nextReview: next(uncategorised) }));
    await bot.handleUpdate(message(OWNER, "/review"));
    expect(text(sent[0])).toContain("UPI · 11 Dec\n");
    expect(api.listCategories).toHaveBeenCalledWith("debit");
    expect(buttonData(sent[0]?.payload ?? {})).toEqual([
      `rp:${TX}:1`,
      `rc:${TX}:8`,
      `rk:${TX}`,
      `ef:${TX}:split`,
    ]);
  });

  it("shows a guess to confirm, change, split or skip", async () => {
    const guess: ReviewCard = {
      type: "check_category",
      transaction: tx({ ...fromBank, category: tx().category, status: "unconfirmed" }),
    };
    const { bot, sent } = setup(fakeApi({ nextReview: next(guess) }));
    await bot.handleUpdate(message(OWNER, "/review"));
    expect(text(sent[0])).toContain("(my guess)");
    expect(text(sent[0])).toMatch(/Is this category right\?$/);
    expect(buttonData(sent[0]?.payload ?? {})).toEqual([
      `rc:${TX}:${tx().category?.id}`,
      `rb:${TX}`,
      `ef:${TX}:split`,
      `rk:${TX}`,
    ]);
  });

  it("starts from the button under the weekly summary, as a new message", async () => {
    const { bot, sent } = setup(fakeApi({ nextReview: next(uncategorised) }));
    await bot.handleUpdate(press("rs"));
    expect(text(of(sent, "sendMessage")[0])).toContain("3 to review");
    expect(of(sent, "editMessageText")).toEqual([]);
  });

  it("says so when there is nothing, or when the API is down", async () => {
    const empty = setup();
    await empty.bot.handleUpdate(message(OWNER, "/review"));
    expect(text(empty.sent[0])).toContain("Nothing to review");

    const down = setup(
      fakeApi({
        nextReview: async () => {
          throw new ApiError("API unreachable: TypeError");
        },
      }),
    );
    await down.bot.handleUpdate(message(OWNER, "/review"));
    expect(text(down.sent[0])).toContain("can't reach Cashlit");
  });

  it("ignores strangers", async () => {
    const { bot, sent, api } = setup(fakeApi({ nextReview: next(match) }));
    await bot.handleUpdate(message(STRANGER, "/review"));
    await bot.handleUpdate(press(`ra:${REVIEW}:same`, STRANGER));
    expect(sent).toEqual([]);
    expect(api.nextReview).not.toHaveBeenCalled();
    expect(api.resolveReview).not.toHaveBeenCalled();
  });
});

describe("answering", () => {
  it("turns the card into the entry and sends the next one", async () => {
    const { bot, sent, api } = setup(fakeApi({ nextReview: next(missing) }));
    await bot.handleUpdate(press(`ra:${REVIEW}:same`));
    expect(api.resolveReview).toHaveBeenCalledWith(REVIEW, "same");
    const [edited] = of(sent, "editMessageText");
    expect(text(edited)).toMatch(/^Same payment: counted once\.\n\n✅ ₹250 spent/);
    expect(buttons(edited?.payload ?? {})).toEqual([["↩️ Undo", "✏️ Edit"]]);
    expect(text(of(sent, "sendMessage")[0])).toContain("3 to review");
    expect(toast(sent)).toBe("Linked ✅");
  });

  it("a duplicate can be restored from the answered card", async () => {
    const { bot, sent } = setup(
      fakeApi({
        resolveReview: async () => ({ changed: true, transaction: tx({ deleted: true }) }),
      }),
    );
    await bot.handleUpdate(press(`ra:${REVIEW}:duplicate`));
    expect(buttonData(of(sent, "editMessageText")[0]?.payload ?? {})).toEqual([`r:${TX}`]);
  });

  it("a second tap changes nothing and sends no extra card", async () => {
    const { bot, sent, api } = setup(
      fakeApi({ resolveReview: async () => ({ changed: false, transaction: tx() }) }),
    );
    await bot.handleUpdate(press(`ra:${REVIEW}:keep`));
    expect(toast(sent)).toBe(TOAST.alreadyAnswered);
    expect(of(sent, "sendMessage")).toEqual([]);
    expect(api.nextReview).not.toHaveBeenCalled();
  });

  it("says the answer is saved when only the next card fails", async () => {
    const { bot, sent } = setup(
      fakeApi({
        nextReview: async () => {
          throw new ApiError("API returned 500", 500);
        },
      }),
    );
    await bot.handleUpdate(press(`ra:${REVIEW}:keep`));
    expect(text(of(sent, "sendMessage")[0])).toContain("That's saved");
    expect(toast(sent)).toBe("Kept ✅");
  });

  it.each([
    ["not_found", TOAST.gone],
    ["internal", TOAST.apiDown],
  ])("explains a failed answer (%s)", async (code, expected) => {
    const { bot, sent } = setup(
      fakeApi({
        resolveReview: async () => {
          throw new ApiError("no", 500, code);
        },
      }),
    );
    await bot.handleUpdate(press(`ra:${REVIEW}:keep`));
    expect(toast(sent)).toBe(expected);
    expect(of(sent, "editMessageText")).toEqual([]);
  });
});

describe("filing a category", () => {
  it("saves it and goes on after that entry", async () => {
    const { bot, sent, api } = setup(
      fakeApi({ getTransaction: async () => fromBank, nextReview: next(null) }),
    );
    await bot.handleUpdate(press(`rc:${TX}:16`));
    expect(api.updateTransaction).toHaveBeenCalledWith(TX, { categoryId: 16 });
    expect(api.nextReview).toHaveBeenCalledWith(TX);
    expect(text(of(sent, "sendMessage")[0])).toContain("Anything you skipped comes back");
  });

  it("✅ Correct saves the guessed category as the owner's", async () => {
    const guess = tx({ status: "unconfirmed" });
    const { bot, sent, api } = setup(fakeApi({ getTransaction: async () => guess }));
    await bot.handleUpdate(press(`rc:${TX}:${guess.category?.id}`));
    expect(api.updateTransaction).toHaveBeenCalledWith(TX, { categoryId: guess.category?.id });
    expect(toast(sent)).toBe(TOAST.updated);
  });

  it("an old card doesn't overwrite a category chosen since", async () => {
    const { bot, sent, api } = setup();
    await bot.handleUpdate(press(`rc:${TX}:8`));
    expect(api.updateTransaction).not.toHaveBeenCalled();
    expect(toast(sent)).toBe(TOAST.alreadyAnswered);
  });

  it("opens subcategories and goes back, changing only the buttons", async () => {
    const { bot, sent } = setup(fakeApi({ getTransaction: async () => fromBank }));
    await bot.handleUpdate(press(`rp:${TX}:1`));
    await bot.handleUpdate(press(`rb:${TX}`));
    const [child, top] = of(sent, "editMessageReplyMarkup");
    expect(buttonData(child?.payload ?? {})).toEqual([
      `rc:${TX}:16`,
      `rc:${TX}:17`,
      `rc:${TX}:1`,
      `rb:${TX}`,
    ]);
    expect(buttonData(top?.payload ?? {})).toContain(`rk:${TX}`);
    expect(of(sent, "editMessageText")).toEqual([]);
  });

  it("Skip swaps the card for the next one", async () => {
    const { bot, sent, api } = setup(fakeApi({ nextReview: next(uncategorised, 1) }));
    await bot.handleUpdate(press(`rk:${TX}`));
    expect(api.nextReview).toHaveBeenCalledWith(TX);
    expect(text(of(sent, "editMessageText")[0])).toContain("1 to review");
    expect(of(sent, "sendMessage")).toEqual([]);
  });

  it("Skip on the last card removes the buttons", async () => {
    const { bot, sent } = setup();
    await bot.handleUpdate(press(`rk:${TX}`));
    const [edited] = of(sent, "editMessageText");
    expect(text(edited)).toContain("That was the last one");
    expect(buttons(edited?.payload ?? {})).toEqual([]);
  });
});

describe("what the bank says about people stays out of the chat", () => {
  const raw = {
    ...tx({ category: null }),
    payeeName: "BANKNAME",
    payeeFromBank: true,
    note: "BANKNOTE",
    source: "statement",
  };
  const matched = { ...raw, source: "manual", note: "my note" };

  /** The real client, with the API's answer replaced. */
  const answering = (transaction: unknown) =>
    createApiClient({
      telegramUser: () => 111,
      baseUrl: "http://x",
      token: "t",
      fetchFn: (async (url: string) =>
        new Response(
          JSON.stringify(
            url.includes("/categories")
              ? { categories: [] }
              : url.includes("/review/next")
                ? { remaining: 1, card: { type: "needs_category", transaction } }
                : { changed: true, transaction },
          ),
        )) as unknown as typeof fetch,
    });

  it.each([
    ["an entry added from a statement", raw],
    ["an entry I logged that the bank filled in", matched],
  ])("on every screen: %s", async (_name, transaction) => {
    const { bot, sent, logs } = setup(answering(transaction));
    await bot.handleUpdate(message(OWNER, "/review"));
    for (const data of [
      `u:${TX}`,
      `r:${TX}`,
      `e:${TX}`,
      `x:${TX}`,
      `c:${TX}`,
      `ef:${TX}:method`,
      `cs:${TX}:16`,
      `ra:${REVIEW}:same`,
      `rc:${TX}:16`,
      `rk:${TX}`,
    ]) {
      await bot.handleUpdate(press(data));
    }
    expect(sent.length).toBeGreaterThan(15);
    expect(JSON.stringify([sent, logs])).not.toMatch(/BANKNAME|BANKNOTE/);
  });

  it("keeps what I typed", async () => {
    const t = await answering({
      ...matched,
      payeeName: "papa",
      payeeFromBank: false,
    }).getTransaction(TX);
    expect(transactionText(t, NOW)).toContain("paid to papa");
    expect(transactionText(t, NOW)).toContain("my note");
  });
});

describe("/status", () => {
  const imported: Reconciliation = {
    lastImportAt: "2026-12-13T07:30:00Z",
    coveredUpTo: "2026-12-12",
    gaps: [{ from: "2026-11-29", to: "2026-12-02" }],
    unexplained: {
      undone: { count: 1, total: "₹80" },
      held: NONE,
      missing: { count: 2, total: "₹120" },
      all: { count: 3, total: "₹200" },
    },
  };
  const sources = [
    { source: "manual", enabled: true, lastSeenAt: null },
    { source: "statement", enabled: true, lastSeenAt: null },
    { source: "sms", enabled: false, lastSeenAt: null },
    { source: "email", enabled: false, lastSeenAt: null },
    { source: "notification", enabled: false, lastSeenAt: null },
  ];

  it("shows coverage, differences and open questions", () => {
    expect(
      statusText(imported, 4, sources, { arrived: 20, filed: 14, guessed: 16, corrected: 2 }, NOW),
    ).toBe(
      [
        "📊 Status",
        "",
        "🏦 Last import: today, 1:00 pm",
        "Covered up to 12 Dec",
        "⚠️ No statement for 29 Nov – 2 Dec",
        "⚠️ Unexplained: 3 (₹200)",
        "• 2 you logged, not in the statement",
        "• 1 in the statement, but undone here",
        "",
        "🔎 4 to review: /review",
        "🤖 I filed 14 of 20 entries myself (70%), 2 corrected in the last 30 days",
        "Not set up: SMS, Email, Google Pay notifications",
      ].join("\n"),
    );
  });

  it("answers before the first import, and when the API is down", async () => {
    const fresh = setup(fakeApi({ getSources: async () => sources }));
    await fresh.bot.handleUpdate(message(OWNER, "/status"));
    expect(text(fresh.sent[0])).toContain("No statement imported yet");
    expect(text(fresh.sent[0])).toContain("Nothing to review");

    const down = setup(
      fakeApi({
        getReconciliation: async () => {
          throw new ApiError("API unreachable: TypeError");
        },
      }),
    );
    await down.bot.handleUpdate(message(OWNER, "/status"));
    expect(text(down.sent[0])).toContain("can't reach Cashlit");
  });

  it("both commands are in the bot's menu", () => {
    expect(COMMANDS.map((c) => c.command)).toEqual(expect.arrayContaining(["review", "status"]));
  });
});
