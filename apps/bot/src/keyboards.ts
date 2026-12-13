import { InlineKeyboard } from "grammy";
import type { Category, ReviewAnswer, ReviewCard, Transaction } from "./api-client";
import { encode } from "./callback-data";
import { METHODS, methodLabel } from "./messages";

/** Under a confirmation: [Undo] [Edit] (+ [Pick category]), or [Restore] once undone. */
export function mainKeyboard(t: Transaction): InlineKeyboard {
  if (t.deleted) {
    return new InlineKeyboard().text("↩️ Restore", encode({ type: "restore", txId: t.id }));
  }
  const kb = new InlineKeyboard()
    .text("↩️ Undo", encode({ type: "undo", txId: t.id }))
    .text("✏️ Edit", encode({ type: "edit", txId: t.id }));
  if (t.category === null) {
    kb.row().text("🏷️ Pick category", encode({ type: "pickCategory", txId: t.id }));
  }
  return kb;
}

export function editKeyboard(txId: string): InlineKeyboard {
  const field = (f: "amount" | "note" | "date" | "dir" | "method") =>
    encode({ type: "editField", txId, field: f });
  return new InlineKeyboard()
    .text("🏷️ Category", encode({ type: "pickCategory", txId }))
    .text("💰 Amount", field("amount"))
    .row()
    .text("💳 Method", field("method"))
    .text("📝 Note", field("note"))
    .row()
    .text("📅 Date", field("date"))
    .text("🔁 In/Out", field("dir"))
    .row()
    .text("✅ Done", encode({ type: "done", txId }));
}

/** Two buttons per row keeps longer names readable on a phone. */
function grid(kb: InlineKeyboard, buttons: [label: string, data: string][]): InlineKeyboard {
  buttons.forEach(([label, data], i) => {
    kb.text(label, data);
    if (i % 2 === 1) kb.row();
  });
  if (buttons.length % 2 === 1) kb.row();
  return kb;
}

/** Where a category picker is used: under an entry, or on a /review card (which then moves on). */
type PickerPlace = "entry" | "review";

/** Top-level categories of the right kind. Parents with children open a second level. */
export function categoryKeyboard(
  txId: string,
  categories: Category[],
  place: PickerPlace = "entry",
): InlineKeyboard {
  const review = place === "review";
  const parents = categories.filter((c) => c.parentId === null);
  const hasChildren = new Set(categories.map((c) => c.parentId).filter((id) => id !== null));
  const buttons = parents.map((p): [string, string] => [
    `${p.emoji} ${p.name}`,
    hasChildren.has(p.id)
      ? encode({ type: review ? "reviewParent" : "pickChild", txId, parentId: p.id })
      : encode({ type: review ? "reviewCategory" : "setCategory", txId, categoryId: p.id }),
  ]);
  const kb = grid(new InlineKeyboard(), buttons);
  return review
    ? kb.text("⏭️ Skip", encode({ type: "reviewSkip", txId }))
    : kb.text("⬅️ Back", encode({ type: "edit", txId }));
}

/** Children of one parent, plus "Just <parent>" and Back. */
export function childCategoryKeyboard(
  txId: string,
  parent: Category,
  categories: Category[],
  place: PickerPlace = "entry",
): InlineKeyboard {
  const review = place === "review";
  const set = review ? "reviewCategory" : "setCategory";
  const children = categories.filter((c) => c.parentId === parent.id);
  const buttons = children.map((c): [string, string] => [
    `${c.emoji} ${c.name}`,
    encode({ type: set, txId, categoryId: c.id }),
  ]);
  buttons.push([
    `${parent.emoji} Just ${parent.name}`,
    encode({ type: set, txId, categoryId: parent.id }),
  ]);
  return grid(new InlineKeyboard(), buttons).text(
    "⬅️ Back",
    encode({ type: review ? "reviewBack" : "pickCategory", txId }),
  );
}

/** The answers that fit a /review card. */
export function reviewKeyboard(card: ReviewCard, categories: Category[]): InlineKeyboard {
  if (card.type === "needs_category") {
    return categoryKeyboard(card.transaction.id, categories, "review");
  }
  const answer = (a: ReviewAnswer) =>
    encode({ type: "reviewAnswer", reviewId: card.id, answer: a });
  return card.type === "confirm_match"
    ? new InlineKeyboard()
        .text("✅ Yes, same", answer("same"))
        .text("✖️ No, separate", answer("separate"))
    : new InlineKeyboard()
        .text("💵 It was cash", answer("cash"))
        .text("🗑️ Duplicate, undo", answer("duplicate"))
        .row()
        .text("👍 Keep it", answer("keep"));
}

export function methodKeyboard(txId: string, current: string): InlineKeyboard {
  const buttons = METHODS.map((m): [string, string] => [
    `${m === current ? "✓ " : ""}${methodLabel(m)}`,
    encode({ type: "setMethod", txId, method: m }),
  ]);
  return grid(new InlineKeyboard(), buttons).text("⬅️ Back", encode({ type: "edit", txId }));
}
