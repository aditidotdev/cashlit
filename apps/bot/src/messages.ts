import { formatIST } from "@cashlit/shared";
import type { ApiStatus, Transaction } from "./api-client";
import type { EditField } from "./callback-data";

/**
 * Everything the bot says. Plain text only (no Markdown/HTML), so nothing the
 * user typed can be misread as formatting. Times are shown in IST.
 *
 * Privacy: Telegram keeps chat history on its servers. A confirmation echoes
 * only what the user just typed; summaries (Stage 1 step 8) carry totals only.
 */

const IST = "Asia/Kolkata";

const METHOD_LABELS: Record<string, string> = {
  upi: "UPI",
  card: "Card",
  cash: "Cash",
  netbanking: "Net banking",
  other: "Other",
};
/** Methods offered in the Edit → Method menu, in this order. The API validates them. */
export const METHODS = Object.keys(METHOD_LABELS);

export const methodLabel = (method: string): string => METHOD_LABELS[method] ?? method;

const dayKey = new Intl.DateTimeFormat("en-CA", {
  timeZone: IST,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const shortDay = new Intl.DateTimeFormat("en-IN", {
  timeZone: IST,
  day: "numeric",
  month: "short",
});
const shortDayYear = new Intl.DateTimeFormat("en-IN", {
  timeZone: IST,
  day: "numeric",
  month: "short",
  year: "numeric",
});
const clock = new Intl.DateTimeFormat("en-IN", {
  timeZone: IST,
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});

/** "today, 2:05 pm" / "yesterday, 9:00 am" / "10 Dec, 1:15 pm" / "28 Dec 2025, 8:00 pm" (IST). */
export function whenLabel(iso: string, now: Date = new Date()): string {
  const d = new Date(iso);
  const key = dayKey.format(d);
  const today = dayKey.format(now);
  const yesterday = dayKey.format(new Date(now.getTime() - 86_400_000));
  let day: string;
  if (key === today) day = "today";
  else if (key === yesterday) day = "yesterday";
  else if (key.slice(0, 4) === today.slice(0, 4)) day = shortDay.format(d);
  else day = shortDayYear.format(d);
  return `${day}, ${clock.format(d).toLowerCase()}`;
}

/** The body of a transaction message, without the status line. */
function details(t: Transaction, now: Date): string[] {
  const money =
    t.direction === "debit"
      ? `${t.amount} ${t.payeeName ? `paid to ${t.payeeName}` : "spent"}`
      : `${t.amount} received${t.payeeName ? ` from ${t.payeeName}` : ""}`;
  const category = t.category ? `${t.category.emoji} ${t.category.name}` : "❔ No category yet";
  const lines = [
    money,
    category,
    `${methodLabel(t.paymentMethod)} · ${whenLabel(t.occurredAt, now)}`,
  ];
  if (t.note) lines.push(`📝 ${t.note}`);
  return lines;
}

/** The message under a logged entry. */
export function transactionText(t: Transaction, now: Date = new Date()): string {
  const [first, ...rest] = details(t, now);
  if (t.deleted) return ["↩️ Undone (not counted)", first, ...rest].join("\n");
  const icon = t.direction === "credit" ? "⬇️" : "✅";
  return [`${icon} ${first}`, ...rest].join("\n");
}

export function startReply(status: ApiStatus): string {
  return [
    "Cashlit is running ✅",
    `DB ok · schema v${status.schemaVersion ?? "?"} · ${formatIST(status.dbTimeUtc)}`,
    "",
    "Log an expense by sending a message like:",
    "250 chai",
    "120 auto cash",
    "got 5000 from papa",
    "",
    "/help shows more.",
  ].join("\n");
}

export const START_REPLY_API_DOWN =
  "Cashlit is running, but I can't reach the database right now ⚠️ Try again in a minute.";

export const HELP_REPLY = [
  "📒 Log money by sending one message:",
  "250 chai → ₹250 on Chai & snacks (UPI)",
  "120 auto cash → paid in cash",
  "₹1,250.50 groceries card",
  "1.5k rent netbanking → ₹1,500",
  "90 lunch yesterday → dated yesterday",
  "got 5000 from papa → money in, from papa",
  "+200 refund → money in",
  "",
  "Under each entry:",
  "↩️ Undo removes it from totals (Restore brings it back)",
  "✏️ Edit changes category, amount, method, note, date or in/out",
  "🏷️ Pick category appears when I couldn't guess one",
  "",
  "/cancel stops an edit in progress.",
].join("\n");

export const API_DOWN_REPLY =
  "I can't reach Cashlit right now ⚠️ Nothing was saved. Try again in a minute.";

export const NON_TEXT_REPLY =
  "Send a text message like 250 chai to log an expense. /help shows more.";

export const UNKNOWN_COMMAND_REPLY = "I don't know that command. /help shows what I can do.";

const EXAMPLES = "Try:\n250 chai\n120 auto cash\ngot 5000 from papa";

/** Reply for quick-log text the API couldn't read (reason from the API). */
export function unparseableReply(reason: string): string {
  switch (reason) {
    case "multiple_amounts":
      return 'I found more than one number, so I\'m not sure which is the amount. Use one number, e.g. "250 chai for two".';
    case "amount_out_of_range":
      return "The amount must be between ₹0.01 and ₹10,00,000.";
    case "too_long":
      return "That message is too long (200 characters max).";
    default:
      return `I couldn't find an amount. ${EXAMPLES}`;
  }
}

/** Prompt sent when an Edit button needs a typed value. */
export function editPrompt(field: Extract<EditField, "amount" | "note" | "date">): string {
  switch (field) {
    case "amount":
      return "Send the new amount, e.g. 300 or 1,250.50.\n/cancel to stop.";
    case "note":
      return "Send the new note (200 characters max), or - to remove it.\n/cancel to stop.";
    case "date":
      return "Send the date, e.g. 10/12, 10/12/2026 or yesterday.\n/cancel to stop.";
  }
}

/** Reply when the API rejected a typed value (field name from the API). */
export function invalidInputReply(field: string): string {
  switch (field) {
    case "amountText":
    case "amountPaise":
      return "That's not an amount I can use. Try 300 or 1,250.50 (₹0.01 to ₹10,00,000).";
    case "dateText":
      return "I couldn't read that date. Try 10/12, 10/12/2026 or yesterday.";
    case "occurredAt":
      return "That date can't be used: it's in the future or before 2000.";
    case "note":
      return "That note is too long (200 characters max).";
    case "categoryKind":
      return "That category doesn't fit: pick an income category for money in, an expense one for money out.";
    default:
      return "That value can't be used.";
  }
}

export const TOAST = {
  alreadyUndone: "That entry was already undone",
  alreadyRestored: "That entry is already counted",
  undone: "Undone ↩️",
  restored: "Restored ✅",
  updated: "Updated ✅",
  gone: "That entry no longer exists",
  undoneFirst: "That entry is undone. Restore it first.",
  expired: "That button is no longer valid",
  apiDown: "Can't reach Cashlit right now ⚠️",
} as const;
