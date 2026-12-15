import { InlineKeyboard } from "grammy";
import {
  type Category,
  needsCategory,
  type ReviewAnswer,
  type ReviewCard,
  type Transaction,
} from "./api-client";
import { type EditField, encode } from "./callback-data";
import { METHODS, methodLabel, partText } from "./messages";

/** Under a confirmation: [Undo] [Edit] (+ [Pick category]), or [Restore] once undone. */
export function mainKeyboard(t: Transaction): InlineKeyboard {
  if (t.deleted) {
    return new InlineKeyboard().text("↩️ Restore", encode({ type: "restore", txId: t.id }));
  }
  const kb = new InlineKeyboard()
    .text("↩️ Undo", encode({ type: "undo", txId: t.id }))
    .text("✏️ Edit", encode({ type: "edit", txId: t.id }));
  if (needsCategory(t)) {
    kb.row().text("🏷️ Pick category", encode({ type: "pickCategory", txId: t.id }));
  }
  return kb;
}

export function editKeyboard({ id: txId, direction }: Transaction): InlineKeyboard {
  const field = (f: EditField) => encode({ type: "editField", txId, field: f });
  const kb = new InlineKeyboard()
    .text("🏷️ Category", encode({ type: "pickCategory", txId }))
    .text("💰 Amount", field("amount"))
    .row()
    .text("💳 Method", field("method"))
    .text("📝 Note", field("note"))
    .row()
    .text("📅 Date", field("date"))
    .text("🔁 In/Out", field("dir"))
    .row();
  if (direction === "debit") kb.text("✂️ Split", field("split"));
  return kb.text("✅ Done", encode({ type: "done", txId }));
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

/** Which part of a split entry to file. */
export function partsKeyboard(t: Transaction): InlineKeyboard {
  const kb = new InlineKeyboard();
  for (const p of t.parts) {
    kb.text(partText(p), encode({ type: "pickPart", txId: t.id, position: p.position })).row();
  }
  return kb.text("⬅️ Back", encode({ type: "edit", txId: t.id }));
}

/** Both category levels for one part. Without `parent`, the first. */
export function partCategoryKeyboard(
  txId: string,
  position: number,
  categories: Category[],
  parent?: Category,
): InlineKeyboard {
  const set = (c: Category) =>
    encode({ type: "setPartCategory", txId, position, categoryId: c.id });
  // Only spending can be part of a purchase.
  const usable = categories.filter((c) => c.kind === "expense");
  if (parent) {
    const buttons = usable
      .filter((c) => c.parentId === parent.id)
      .map((c): [string, string] => [`${c.emoji} ${c.name}`, set(c)]);
    buttons.push([`${parent.emoji} Just ${parent.name}`, set(parent)]);
    return grid(new InlineKeyboard(), buttons).text(
      "⬅️ Back",
      encode({ type: "pickPart", txId, position }),
    );
  }
  const buttons = usable
    .filter((c) => c.parentId === null)
    .map((c): [string, string] => [
      `${c.emoji} ${c.name}`,
      usable.some((child) => child.parentId === c.id)
        ? encode({ type: "pickPartChild", txId, position, parentId: c.id })
        : set(c),
    ]);
  return grid(new InlineKeyboard(), buttons).text("⬅️ Back", encode({ type: "pickCategory", txId }));
}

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
    const t = card.transaction;
    if (t.parts.length > 0) {
      return mainKeyboard(t)
        .row()
        .text("⏭️ Skip", encode({ type: "reviewSkip", txId: t.id }));
    }
    const kb = categoryKeyboard(t.id, categories, "review");
    return t.direction === "debit"
      ? kb.text("✂️ Split", encode({ type: "editField", txId: t.id, field: "split" }))
      : kb;
  }
  if (card.type === "check_category") {
    const { id: txId, category, direction } = card.transaction;
    const kb = new InlineKeyboard();
    if (category) {
      kb.text("✅ Correct", encode({ type: "reviewCategory", txId, categoryId: category.id }));
    }
    kb.text("🏷️ Change", encode({ type: "reviewBack", txId })).row();
    if (direction === "debit") {
      kb.text("✂️ Split", encode({ type: "editField", txId, field: "split" }));
    }
    return kb.text("⏭️ Skip", encode({ type: "reviewSkip", txId }));
  }
  if (card.type === "unread_screenshot") {
    return new InlineKeyboard().text(
      "🗑️ Dismiss",
      encode({ type: "reviewDismiss", issueId: card.id }),
    );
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

/** Under a report: straight to the open questions, if there are any. */
export const reportKeyboard = (toReview: number): InlineKeyboard | undefined =>
  toReview === 0
    ? undefined
    : new InlineKeyboard().text(`🔎 Review ${toReview}`, encode({ type: "reviewStart" }));

export function methodKeyboard(txId: string, current: string): InlineKeyboard {
  const buttons = METHODS.map((m): [string, string] => [
    `${m === current ? "✓ " : ""}${methodLabel(m)}`,
    encode({ type: "setMethod", txId, method: m }),
  ]);
  return grid(new InlineKeyboard(), buttons).text("⬅️ Back", encode({ type: "edit", txId }));
}
