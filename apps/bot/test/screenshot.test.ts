import { Writable } from "node:stream";
import { createLogger } from "@cashlit/shared";
import type { InlineKeyboard } from "grammy";
import { describe, expect, it, vi } from "vitest";
import { ApiError, createApiClient, type ReviewCard, type ScreenshotNews } from "../src/api-client";
import { decode, encode } from "../src/callback-data";
import { screenshotText, statusText, TOAST } from "../src/messages";
import { createScreenshotCheck } from "../src/notifier";
import {
  buttonData,
  buttons,
  fakeApi,
  message,
  NO_FILING,
  NONE,
  NOW,
  OWNER,
  press,
  STRANGER,
  setup,
  TX,
  tx,
} from "./helpers";

const ISSUE = "7a1f0c2e-1111-4222-8333-444455556666";
const entry = tx({ source: "screenshot", category: null, note: null, status: "unconfirmed" });
const saved: ScreenshotNews = {
  id: 5,
  kind: "screenshot_saved",
  transaction: entry,
  typedToo: false,
};
const unread: ScreenshotNews = {
  id: 6,
  kind: "screenshot_unread",
  reason: "no_reference",
  amount: "₹250",
  occurredAt: NOW.toISOString(),
};

describe("the message after a screenshot", () => {
  it("looks like any other entry, and doesn't ask for a confirmation", () => {
    expect(screenshotText(saved, NOW)).toBe(
      [
        "✅ ₹250 spent",
        "❔ No category yet",
        "UPI · today, 2:00 pm",
        "📸 From your screenshot (payee and note aren't shown in chat)",
      ].join("\n"),
    );
  });

  it("points out an entry typed by hand for the same amount", () => {
    expect(screenshotText({ ...saved, typedToo: true }, NOW)).toContain(
      "You also typed an entry of ₹250 for that day. If it's the same payment, tap Undo here.",
    );
    const undone = { ...saved, typedToo: true, transaction: { ...entry, deleted: true } };
    expect(screenshotText(undone, NOW)).not.toContain("You also typed");
  });

  it("says when the payment is already there, undone or not", () => {
    const known: ScreenshotNews = { id: 7, kind: "screenshot_known", transaction: entry };
    expect(screenshotText(known, NOW)).toMatch(/^📸 That payment is already in your ledger:\n\n✅/);
    expect(screenshotText({ ...known, transaction: { ...entry, deleted: true } }, NOW)).toContain(
      "↩️ Undone (not counted)",
    );
  });

  it("says why one couldn't be added, and what it could read", () => {
    expect(screenshotText(unread, NOW)).toBe(
      [
        "📸 I couldn't add that screenshot.",
        "I couldn't find the UPI transaction ID.",
        "What I could read: ₹250 · today, 2:00 pm",
        "",
        "Nothing was saved. Share a full screenshot of the payment's details, or type it, e.g. 250 chai.",
      ].join("\n"),
    );
    const nothing = { ...unread, reason: "something_new", amount: null, occurredAt: null };
    expect(screenshotText(nothing, NOW)).toContain("I couldn't read a Google Pay payment in it.");
    expect(screenshotText(nothing, NOW)).not.toContain("What I could read");
  });
});

describe("sending it", () => {
  function start(news: ScreenshotNews[]) {
    const api = fakeApi({ getScreenshotNews: async () => news });
    const lines: string[] = [];
    const logger = createLogger("test", {
      destination: new Writable({
        write(chunk, _e, cb) {
          lines.push(chunk.toString());
          cb();
        },
      }),
    });
    const send = vi.fn(async (_text: string, _keyboard?: InlineKeyboard): Promise<unknown> => null);
    return {
      api,
      send,
      lines,
      check: createScreenshotCheck({ api, send, logger, now: () => NOW }),
    };
  }

  it("comes with the usual buttons, once", async () => {
    const { api, send, check } = start([saved, unread]);
    await check();
    expect(send).toHaveBeenCalledTimes(2);
    const [first, second] = send.mock.calls;
    expect(buttons({ reply_markup: first?.[1] })).toEqual([
      ["↩️ Undo", "✏️ Edit"],
      ["🏷️ Pick category"],
    ]);
    expect(second?.[1]).toBeUndefined();
    expect(api.markNotificationSent.mock.calls).toEqual([[5], [6]]);
  });

  it("logs an outage once, not every few seconds", async () => {
    const { api, lines, check } = start([]);
    api.getScreenshotNews.mockRejectedValue(new ApiError("API unreachable: TypeError"));
    await check();
    await check();
    expect(lines.filter((l) => l.includes("notification_check_failed"))).toHaveLength(1);
  });
});

describe("what reaches the bot", () => {
  const raw = {
    ...entry,
    payeeName: "ROHIT KUMAR",
    payeeFromBank: true,
    note: "chai for Priya",
  };
  const client = (body: unknown) =>
    createApiClient({
      telegramUser: () => 111,
      baseUrl: "http://api",
      token: "t",
      fetchFn: (async () => new Response(JSON.stringify(body))) as typeof fetch,
    });

  it("the payee and note of a screenshot are dropped on arrival", async () => {
    const news = await client({
      notifications: [{ ...saved, transaction: raw }],
    }).getScreenshotNews();
    expect(news).toMatchObject([{ transaction: { payeeName: null, note: null } }]);
    expect(JSON.stringify(news)).not.toMatch(/ROHIT|Priya/);
    expect((await client({ transaction: raw }).getTransaction(TX)).payeeName).toBeNull();
  });
});

describe("/review", () => {
  const card: ReviewCard = {
    type: "unread_screenshot",
    id: ISSUE,
    reason: "no_amount",
    sharedAt: NOW.toISOString(),
    amount: null,
    occurredAt: null,
  };

  it("shows an unreadable screenshot until it is dismissed", async () => {
    const api = fakeApi({ nextReview: async () => ({ remaining: 2, card }) });
    const { bot, sent } = setup(api);
    await bot.handleUpdate(message(OWNER, "/review"));
    expect(String(sent[0]?.payload.text)).toContain(
      "A screenshot you shared today, 2:00 pm couldn't be added.\nI couldn't find the amount.",
    );
    expect(buttonData(sent[0]?.payload ?? {})).toEqual([`rd:${ISSUE}`]);

    api.nextReview.mockResolvedValue({ remaining: 0, card: null });
    sent.length = 0;
    await bot.handleUpdate(press(`rd:${ISSUE}`));
    expect(api.dismissIssue).toHaveBeenCalledWith(ISSUE);
    const texts = sent.map((s) => s.payload.text);
    expect(texts).toContain("🗑️ Dismissed. Nothing was saved from that screenshot.");
    expect(texts).toContain("✅ Nothing to review.");
  });

  it("a second tap says so and sends no new card", async () => {
    const { bot, sent, api } = setup(fakeApi({ dismissIssue: async () => ({ changed: false }) }));
    await bot.handleUpdate(press(`rd:${ISSUE}`));
    expect(sent.some((s) => s.payload.text === TOAST.alreadyAnswered)).toBe(true);
    expect(api.nextReview).not.toHaveBeenCalled();
  });

  it("strangers can't dismiss", async () => {
    const { bot, api } = setup();
    await bot.handleUpdate(press(`rd:${ISSUE}`, STRANGER));
    expect(api.dismissIssue).not.toHaveBeenCalled();
  });

  it("the button survives a round trip", () => {
    const action = { type: "reviewDismiss", issueId: ISSUE } as const;
    expect(decode(encode(action))).toEqual(action);
    expect(decode("rd:nope")).toBeNull();
  });
});

it("/status shows the last screenshot", () => {
  const text = statusText(
    {
      lastImportAt: null,
      coveredUpTo: null,
      gaps: [],
      unexplained: { undone: NONE, held: NONE, missing: NONE, all: NONE },
    },
    0,
    [
      { source: "screenshot", enabled: true, lastSeenAt: NOW.toISOString() },
      { source: "notification", enabled: false, lastSeenAt: null },
    ],
    NO_FILING,
    NOW,
  );
  expect(text).toContain("📡 Google Pay screenshots: last seen today, 2:00 pm");
  expect(text).toContain("Not set up: Google Pay notifications");
});
