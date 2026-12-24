import { describe, expect, it } from "vitest";
import { type Action, decode, encode } from "../src/callback-data";
import { whenLabel } from "../src/messages";
import { PENDING_TTL_MS, PendingInput } from "../src/pending";
import { runAsTelegramUser } from "../src/user";
import { TX } from "./helpers";

describe("callback data", () => {
  const actions: Action[] = [
    { type: "undo", txId: TX },
    { type: "restore", txId: TX },
    { type: "edit", txId: TX },
    { type: "done", txId: TX },
    { type: "editField", txId: TX, field: "amount" },
    { type: "editField", txId: TX, field: "dir" },
    { type: "pickCategory", txId: TX },
    { type: "pickChild", txId: TX, parentId: 1 },
    { type: "setCategory", txId: TX, categoryId: 32_767 },
    { type: "setMethod", txId: TX, method: "netbanking" },
    { type: "exportSend" },
    { type: "exportChange" },
    { type: "exportCancel" },
    { type: "deleteAllYes" },
    { type: "deleteAllNo" },
    { type: "deleteAllUndo", batchId: TX },
    { type: "reviewAnswer", reviewId: TX, answer: "same" },
    { type: "reviewAnswer", reviewId: TX, answer: "duplicate" },
    { type: "reviewCategory", txId: TX, categoryId: 32_767 },
    { type: "reviewParent", txId: TX, parentId: 1 },
    { type: "reviewBack", txId: TX },
    { type: "reviewSkip", txId: TX },
  ];

  it.each(actions.map((a) => [a.type, a] as const))("%s round-trips", (_t, action) => {
    expect(decode(encode(action))).toEqual(action);
  });

  it("the longest payloads fit Telegram's 64-byte limit", () => {
    for (const a of actions) expect(Buffer.byteLength(encode(a))).toBeLessThanOrEqual(64);
    expect(encode({ type: "setCategory", txId: TX, categoryId: 32_767 })).toHaveLength(45); // "cs:" + uuid + ":" + 5 digits
  });

  it("exact wire format of the bulk buttons", () => {
    expect(encode({ type: "exportSend" })).toBe("ex:send");
    expect(encode({ type: "deleteAllUndo", batchId: TX })).toBe(`da:undo:${TX}`);
  });

  it("refuses to build an oversized payload", () => {
    expect(() => encode({ type: "setMethod", txId: TX, method: "x".repeat(40) })).toThrow(
      /64 bytes/,
    );
  });

  it.each([
    "",
    "u:",
    "u:not-a-uuid",
    `u:${TX}:extra`,
    `U:${TX}`,
    `ef:${TX}:delete`,
    `ra:${TX}:maybe`,
    `rc:${TX}:0`,
    `rk:${TX}:1`,
    `cs:${TX}:0`,
    `cs:${TX}:-1`,
    `cs:${TX}:123456`,
    `m:${TX}:CASH`,
    `m:${TX}:a b`,
    "da:yes:1",
    "da:undo:",
    "da:undo:nope",
    "ex:sendx",
    "EX:send",
  ])("rejects %j", (data) => {
    expect(decode(data)).toBeNull();
  });
});

describe("whenLabel (IST)", () => {
  const now = new Date("2026-12-13T08:30:00Z"); // 13 Dec, 14:00 IST
  it.each([
    ["2026-12-13T08:30:00Z", "today, 2:00 pm"],
    ["2026-12-12T18:30:00Z", "today, 12:00 am"], // IST midnight
    ["2026-12-12T18:29:00Z", "yesterday, 11:59 pm"],
    ["2026-12-10T03:45:00Z", "10 Dec, 9:15 am"],
    ["2025-12-28T14:30:00Z", "28 Dec 2025, 8:00 pm"],
  ])("%s → %s", (iso, label) => {
    expect(whenLabel(iso, now)).toBe(label);
  });
});

describe("PendingInput", () => {
  it("keeps one slot per user (D-047)", () => {
    const p = new PendingInput(() => 0);
    runAsTelegramUser(1, () => p.set({ kind: "note", txId: TX, chatId: 1, messageId: 2 }));
    expect(runAsTelegramUser(2, () => p.peek())).toBeNull();
    expect(runAsTelegramUser(2, () => p.clear())).toBe(false);
    expect(runAsTelegramUser(1, () => p.peek()?.kind)).toBe("note");
  });

  it("refuses to work for nobody", () => {
    expect(() => new PendingInput().peek()).toThrow("no Telegram user in scope");
  });

  it("holds one value until cleared or expired", () =>
    runAsTelegramUser(1, () => {
      let t = 0;
      const p = new PendingInput(() => t);
      expect(p.peek()).toBeNull();
      p.set({ kind: "amount", txId: TX, chatId: 1, messageId: 2 });
      expect(p.peek()?.kind).toBe("amount");
      t = PENDING_TTL_MS - 1;
      expect(p.peek()).not.toBeNull();
      t = PENDING_TTL_MS;
      expect(p.peek()).toBeNull();
      expect(p.clear()).toBe(false);
      p.set({ kind: "note", txId: TX, chatId: 1, messageId: 2 });
      expect(p.clear()).toBe(true);
      expect(p.peek()).toBeNull();
    }));
});
