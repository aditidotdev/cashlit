import { describe, expect, it } from "vitest";
import {
  type ApiClient,
  ApiError,
  type Category,
  createApiClient,
  type Part,
} from "../src/api-client";
import { decode, encode } from "../src/callback-data";
import { TOAST } from "../src/messages";
import {
  buttonData,
  buttons,
  CATEGORIES,
  fakeApi,
  message,
  OWNER,
  press,
  type Sent,
  setup,
  TX,
  tx,
} from "./helpers";

const [FOOD, CARE] = CATEGORIES as [Category, Category];
const PARTS: Part[] = [
  { position: 1, amount: "₹300", category: FOOD, label: "food" },
  { position: 2, amount: "₹200", category: CARE, label: "makeup" },
];
const order = (over: Parameters<typeof tx>[0] = {}) =>
  tx({
    amountPaise: 50_000,
    amount: "₹500",
    category: null,
    note: "blinkit",
    parts: PARTS,
    ...over,
  });
const unfiled = () =>
  order({ parts: [PARTS[0] as Part, { ...(PARTS[1] as Part), category: null, label: "xyz" }] });
const TEXT =
  "✅ ₹500 spent\n🍽️ Food: ₹300 (food)\n💇 Personal care: ₹200 (makeup)\nUPI · today, 2:00 pm\n📝 blinkit";

const of = (sent: Sent[], method: string) => sent.filter((s) => s.method === method);
const text = (s: Sent | undefined) => String(s?.payload.text ?? "");
const toast = (sent: Sent[]) => of(sent, "answerCallbackQuery")[0]?.payload.text;
const saved =
  (transaction = order()): ApiClient["quickLog"] =>
  async () => ({ kind: "saved", created: true, needsCategory: false, transaction });

describe("logging a split payment", () => {
  it("shows every part with its category", async () => {
    const { bot, sent } = setup(fakeApi({ quickLog: saved() }));
    await bot.handleUpdate(message(OWNER, "500 blinkit 300 food 200 makeup"));
    expect(text(sent[0])).toBe(TEXT);
    expect(buttons(sent[0]?.payload ?? {})).toEqual([["↩️ Undo", "✏️ Edit"]]);
  });

  it("asks for a category when a part has none", async () => {
    const { bot, sent } = setup(fakeApi({ quickLog: saved(unfiled()) }));
    await bot.handleUpdate(message(OWNER, "500 blinkit 300 food 200 xyz"));
    expect(text(sent[0])).toContain("❔ No category: ₹200 (xyz)");
    expect(buttonData(sent[0]?.payload ?? {})).toContain(`c:${TX}`);
  });

  it("says by how much the parts are off", async () => {
    const sums = { parts: "₹480", total: "₹500" };
    const quickLog = async () => ({ kind: "unparseable", reason: "parts_mismatch", sums }) as const;
    const { bot, sent } = setup(fakeApi({ quickLog }));
    await bot.handleUpdate(message(OWNER, "500 blinkit 300 food 180 makeup"));
    expect(text(sent[0])).toContain("The parts add up to ₹480, but the total is ₹500.");
  });
});

describe("✂️ Split", () => {
  const press2 = async (api: ReturnType<typeof fakeApi>, reply: string) => {
    const s = setup(api);
    await s.bot.handleUpdate(press(`ef:${TX}:split`));
    s.sent.length = 0;
    await s.bot.handleUpdate(message(OWNER, reply));
    return s;
  };

  it("is offered for money out only", async () => {
    for (const [direction, offered] of [
      ["debit", true],
      ["credit", false],
    ] as const) {
      const { bot, sent } = setup(fakeApi({ getTransaction: async () => tx({ direction }) }));
      await bot.handleUpdate(press(`e:${TX}`));
      const data = buttonData(of(sent, "editMessageText")[0]?.payload ?? {});
      expect(data.includes(`ef:${TX}:split`)).toBe(offered);
    }
  });

  it("states the total, then sends the typed parts", async () => {
    const api = fakeApi({
      updateTransaction: async () => ({ kind: "updated", transaction: order() }),
    });
    const { bot, sent } = setup(api);
    await bot.handleUpdate(press(`ef:${TX}:split`));
    expect(text(of(sent, "sendMessage")[0])).toContain("This payment is ₹250.");
    await bot.handleUpdate(message(OWNER, "300 food 200 makeup"));
    expect(api.updateTransaction).toHaveBeenCalledWith(TX, { splitText: "300 food 200 makeup" });
    expect(text(of(sent, "sendMessage")[1])).toContain(TEXT);
  });

  it("'-' removes the split", async () => {
    const api = fakeApi();
    await press2(api, "-");
    expect(api.updateTransaction).toHaveBeenCalledWith(TX, { splitText: null });
  });

  it("explains a mismatch and keeps waiting", async () => {
    const sums = { parts: "₹480", total: "₹500" };
    const api = fakeApi({
      updateTransaction: async () => ({ kind: "unparseable", reason: "parts_mismatch", sums }),
    });
    const { bot, sent } = await press2(api, "300 food 180 makeup");
    expect(text(of(sent, "sendMessage")[0])).toContain("add up to ₹480");
    await bot.handleUpdate(message(OWNER, "300 food 200 makeup"));
    expect(api.updateTransaction).toHaveBeenCalledTimes(2);
    expect(api.quickLog).not.toHaveBeenCalled();
  });
});

describe("categories of a split entry", () => {
  const api = () => fakeApi({ getTransaction: async () => unfiled() });

  it("asks which part, then offers spending categories only", async () => {
    const transfers: Category = { ...FOOD, id: 43, name: "Transfers", kind: "transfer" };
    const { bot, sent } = setup(
      fakeApi({
        getTransaction: async () => unfiled(),
        listCategories: async () => [...CATEGORIES, transfers],
      }),
    );
    await bot.handleUpdate(press(`c:${TX}`));
    await bot.handleUpdate(press(`pt:${TX}:2`));
    await bot.handleUpdate(press(`pp:${TX}:2:1`));
    const [which, top, children] = of(sent, "editMessageText").map((s) => buttonData(s.payload));
    expect(which).toEqual([`pt:${TX}:1`, `pt:${TX}:2`, `e:${TX}`]);
    expect(top).toEqual([`pp:${TX}:2:1`, `ps:${TX}:2:8`, `c:${TX}`]);
    expect(children).toEqual([`ps:${TX}:2:16`, `ps:${TX}:2:17`, `ps:${TX}:2:1`, `pt:${TX}:2`]);
  });

  it("files the chosen part", async () => {
    const a = api();
    const { bot } = setup(a);
    await bot.handleUpdate(press(`ps:${TX}:2:8`));
    expect(a.updateTransaction).toHaveBeenCalledWith(TX, {
      partCategory: { position: 2, categoryId: 8 },
    });
  });

  it("a button for a part that is gone has expired", async () => {
    const { bot, sent } = setup(fakeApi());
    await bot.handleUpdate(press(`pt:${TX}:2`));
    expect(toast(sent)).toBe(TOAST.expired);
  });

  it("explains why amount, direction and category are fixed", async () => {
    const refuse = async () => {
      throw new ApiError("API returned 409", 409, "split");
    };
    const { bot, sent } = setup(fakeApi({ updateTransaction: refuse }));
    await bot.handleUpdate(press(`ef:${TX}:dir`));
    expect(toast(sent)).toBe(TOAST.split);
    expect(TOAST.split.length).toBeLessThanOrEqual(200); // Telegram's limit for a toast
  });
});

describe("/review", () => {
  const card = (transaction = order()) =>
    fakeApi({
      nextReview: async () => ({ remaining: 1, card: { type: "needs_category", transaction } }),
    });

  it("offers to split a payment from the statement", async () => {
    const t = tx({ source: "statement", category: null, note: null });
    const { bot, sent } = setup(card(t));
    await bot.handleUpdate(message(OWNER, "/review"));
    expect(buttonData(sent[0]?.payload ?? {})).toContain(`ef:${TX}:split`);
  });

  it("a split with an unfiled part leads to the part picker, or Skip", async () => {
    const { bot, sent } = setup(card(unfiled()));
    await bot.handleUpdate(message(OWNER, "/review"));
    expect(buttonData(sent[0]?.payload ?? {})).toEqual([
      `u:${TX}`,
      `e:${TX}`,
      `c:${TX}`,
      `rk:${TX}`,
    ]);
  });
});

describe("wire formats", () => {
  it("the longest part buttons fit in 64 bytes and decode to themselves", () => {
    for (const action of [
      { type: "pickPart", txId: TX, position: 99 },
      { type: "pickPartChild", txId: TX, position: 99, parentId: 32767 },
      { type: "setPartCategory", txId: TX, position: 99, categoryId: 32767 },
    ] as const) {
      expect(decode(encode(action))).toEqual(action);
    }
    expect(decode(`ps:${TX}:0:8`)).toBeNull();
    expect(decode(`ps:${TX}:100:8`)).toBeNull();
  });

  it("reads parts; the bank's payee and note of a split entry are still dropped", async () => {
    const body = {
      transaction: {
        ...order({ source: "statement", payeeName: "BLINKIT", note: "UPI note" }),
        payeeFromBank: true,
      },
    };
    const client = createApiClient({
      telegramUser: () => 111,
      baseUrl: "http://127.0.0.1:1",
      token: "t",
      fetchFn: async () => Response.json(body),
    });
    expect(await client.getTransaction(TX)).toMatchObject({
      parts: PARTS,
      payeeName: null,
      note: null,
    });
  });

  it("passes on why typed parts were refused", async () => {
    const sums = { parts: "₹480", total: "₹500" };
    const client = createApiClient({
      telegramUser: () => 111,
      baseUrl: "http://127.0.0.1:1",
      token: "t",
      fetchFn: async () =>
        Response.json({ error: "unparseable", reason: "parts_mismatch", sums }, { status: 422 }),
    });
    expect(await client.updateTransaction(TX, { splitText: "x" })).toEqual({
      kind: "unparseable",
      reason: "parts_mismatch",
      sums,
    });
  });
});
