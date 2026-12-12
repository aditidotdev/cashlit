import { InlineKeyboard } from "grammy";
import type { Category, Transaction } from "./api-client";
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

/** Top-level categories of the right kind. Parents with children open a second level. */
export function categoryKeyboard(txId: string, categories: Category[]): InlineKeyboard {
  const parents = categories.filter((c) => c.parentId === null);
  const hasChildren = new Set(categories.map((c) => c.parentId).filter((id) => id !== null));
  const buttons = parents.map((p): [string, string] => [
    `${p.emoji} ${p.name}`,
    hasChildren.has(p.id)
      ? encode({ type: "pickChild", txId, parentId: p.id })
      : encode({ type: "setCategory", txId, categoryId: p.id }),
  ]);
  return grid(new InlineKeyboard(), buttons).text("⬅️ Back", encode({ type: "edit", txId }));
}

/** Children of one parent, plus "Just <parent>" and Back. */
export function childCategoryKeyboard(
  txId: string,
  parent: Category,
  categories: Category[],
): InlineKeyboard {
  const children = categories.filter((c) => c.parentId === parent.id);
  const buttons = children.map((c): [string, string] => [
    `${c.emoji} ${c.name}`,
    encode({ type: "setCategory", txId, categoryId: c.id }),
  ]);
  buttons.push([
    `${parent.emoji} Just ${parent.name}`,
    encode({ type: "setCategory", txId, categoryId: parent.id }),
  ]);
  return grid(new InlineKeyboard(), buttons).text("⬅️ Back", encode({ type: "pickCategory", txId }));
}

export function methodKeyboard(txId: string, current: string): InlineKeyboard {
  const buttons = METHODS.map((m): [string, string] => [
    `${m === current ? "✓ " : ""}${methodLabel(m)}`,
    encode({ type: "setMethod", txId, method: m }),
  ]);
  return grid(new InlineKeyboard(), buttons).text("⬅️ Back", encode({ type: "edit", txId }));
}
