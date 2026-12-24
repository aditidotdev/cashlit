import { formatIST } from "@cashlit/shared";
import {
  type ApiStatus,
  type Bill,
  type Budget,
  type Budgets,
  type DueNotification,
  type Filing,
  isGuess,
  type Part,
  type Reconciliation,
  type Report,
  type ReviewAnswer,
  type ReviewCard,
  type ScreenshotNews,
  type SourceStatus,
  type Summary,
  type Transaction,
  type Unparseable,
  type UnreadScreenshot,
} from "./api-client";
import type { EditField } from "./callback-data";
import type { BillStep } from "./pending";

/**
 * Everything the bot says. Plain text only (no Markdown/HTML), so nothing the
 * user typed can be misread as formatting. Times are shown in IST.
 *
 * Privacy: Telegram keeps chat history on its servers. A confirmation echoes
 * only what the user typed here; summaries carry totals only. Payees and notes
 * from the bank or a screenshot never reach this file: the API client drops them.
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

/** "today" / "yesterday" / "10 Dec" / "28 Dec 2025" (IST). */
export function dayLabel(iso: string, now: Date = new Date()): string {
  const d = new Date(iso);
  const key = dayKey.format(d);
  const today = dayKey.format(now);
  const yesterday = dayKey.format(new Date(now.getTime() - 86_400_000));
  if (key === today) return "today";
  if (key === yesterday) return "yesterday";
  return (key.slice(0, 4) === today.slice(0, 4) ? shortDay : shortDayYear).format(d);
}

/** "today, 2:05 pm" / "yesterday, 9:00 am" / "10 Dec, 1:15 pm" / "28 Dec 2025, 8:00 pm" (IST). */
export const whenLabel = (iso: string, now: Date = new Date()): string =>
  `${dayLabel(iso, now)}, ${clock.format(new Date(iso)).toLowerCase()}`;

/** "🍽️ Food: ₹300 (food)" */
export const partText = ({ category, amount, label }: Part): string =>
  `${category ? `${category.emoji} ${category.name}` : "❔ No category"}: ${amount}${label ? ` (${label})` : ""}`;

/** The body of a transaction message, without the status line. */
function details(t: Transaction, now: Date): string[] {
  const isTransfer = t.category?.kind === "transfer";
  const money = isTransfer
    ? `${t.amount} moved ${t.direction === "debit" ? "out" : "in"} (not counted as ${t.direction === "debit" ? "spending" : "income"})`
    : t.direction === "debit"
      ? `${t.amount} ${t.payeeName ? `paid to ${t.payeeName}` : "spent"}`
      : `${t.amount} received${t.payeeName ? ` from ${t.payeeName}` : ""}`;
  const category = t.category
    ? `${t.category.emoji} ${t.category.name}${isGuess(t) ? " (my guess)" : ""}`
    : "❔ No category yet";
  const filed = t.parts.length > 0 ? t.parts.map(partText) : [category];
  // A statement gives the day, not the time.
  const fromStatement = t.source === "statement";
  const when = (fromStatement ? dayLabel : whenLabel)(t.occurredAt, now);
  const lines = [money, ...filed, `${methodLabel(t.paymentMethod)} · ${when}`];
  if (fromStatement) lines.push("🏦 From your statement (payee and note aren't shown in chat)");
  if (t.source === "screenshot") {
    lines.push("📸 From your screenshot (payee and note aren't shown in chat)");
  }
  if (t.note) lines.push(`📝 ${t.note}`);
  return lines;
}

/** The message under a logged entry. */
export function transactionText(t: Transaction, now: Date = new Date()): string {
  const [first, ...rest] = details(t, now);
  if (t.deleted) return ["↩️ Undone (not counted)", first, ...rest].join("\n");
  const icon = t.category?.kind === "transfer" ? "🔄" : t.direction === "credit" ? "⬇️" : "✅";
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
  "250 chai → ₹250 on Eating out / Ordered (UPI)",
  "120 auto cash → paid in cash",
  "₹1,250.50 groceries card",
  "1.5k rent netbanking → ₹1,500",
  "200 transport → any category name works",
  "90 lunch yesterday → dated yesterday (also 10/12, 10 dec, friday, 2 days ago)",
  "got 5000 from papa → money in, from papa",
  "500 blinkit 300 food 200 makeup → one payment, two categories",
  "500 blinkit 300 food rest makeup → the same, rest takes what's left",
  "+200 refund → money in",
  "",
  "Totals by category:",
  "/today · /week (Monday to Sunday) · /month",
  "Cash withdrawals and moves between your own accounts: pick a 🔄 Transfers category, so they don't count as spending.",
  "",
  "Under each entry:",
  "↩️ Undo removes it from totals (Restore brings it back)",
  "✏️ Edit changes category, amount, method, note, date or in/out, or splits it over categories",
  "🏷️ Pick category appears when I couldn't guess one",
  "",
  "/budgets sets a monthly budget per category; I warn you when one runs ahead of the month.",
  "/bills lists bills to remind you of, a few days before each is due.",
  "/review asks about payments without a category, categories I guessed, and anything your bank statement left open.",
  "/status shows how far your statements reach and how much I file by myself.",
  "/export emails you a CSV of everything.",
  "/delete_all deletes every entry (with undo).",
  "/cancel stops an edit in progress.",
].join("\n");

export const API_DOWN_REPLY =
  "I can't reach Cashlit right now ⚠️ Nothing was saved. Try again in a minute.";

export const NON_TEXT_REPLY =
  "Send a text message like 250 chai to log an expense. /help shows more.";

export const UNKNOWN_COMMAND_REPLY = "I don't know that command. /help shows what I can do.";

const EXAMPLES = "Try:\n250 chai\n120 auto cash\ngot 5000 from papa";

/** Reply for quick-log text the API couldn't read (reason from the API). */
export function unparseableReply({ reason, sums }: Pick<Unparseable, "reason" | "sums">): string {
  switch (reason) {
    case "parts_mismatch":
      return sums
        ? `The parts add up to ${sums.parts}, but the total is ${sums.total}. Fix a number, or write rest for one part, e.g. "rest makeup".`
        : "The parts don't add up to the total.";
    case "nothing_left":
      return `There's nothing left for "rest": the other parts already add up to ${sums?.parts ?? "the total"}${sums ? ` of ${sums.total}` : ""}.`;
    case "too_many_parts":
      return "That's too many parts for one payment.";
    case "too_few_parts":
      return 'Send at least two parts, e.g. "300 food 200 makeup" or "300 food rest makeup".';
    case "multiple_amounts":
      return 'I found more than one number, so I\'m not sure which is the amount. Use one number, e.g. "250 chai for two".\nFor one payment over several categories, send the total first, then each part with its name: "500 blinkit 300 food 200 makeup".';
    case "amount_out_of_range":
      return "The amount must be between ₹0.01 and ₹10,00,000.";
    case "date_out_of_range":
      return "That date can't be used: it's in the future or before 2000.";
    case "too_long":
      return "That message is too long (200 characters max).";
    default:
      return `I couldn't find an amount. ${EXAMPLES}`;
  }
}

/** Prompt sent when an Edit button needs a typed value. */
export function editPrompt(
  field: Extract<EditField, "amount" | "note" | "date" | "split">,
  t: Transaction,
): string {
  switch (field) {
    case "split":
      return [
        `This payment is ${t.amount}. Send its parts, e.g. "300 food 200 makeup" or "300 food rest makeup".`,
        ...(t.parts.length > 0 ? ["Send - to remove the split."] : []),
        "/cancel to stop.",
      ].join("\n");
    case "amount":
      return "Send the new amount, e.g. 300 or 1,250.50.\n/cancel to stop.";
    case "note":
      return "Send the new note (200 characters max), or - to remove it.\n/cancel to stop.";
    case "date":
      return "Send the date, e.g. 10/12, 10 dec 2026, friday or yesterday.\n/cancel to stop.";
  }
}

/** Reply when the API rejected a typed value (field name from the API). */
export function invalidInputReply(field: string): string {
  switch (field) {
    case "amountText":
    case "amountPaise":
      return "That's not an amount I can use. Try 300 or 1,250.50 (₹0.01 to ₹10,00,000).";
    case "dateText":
      return "I couldn't read that date. Try 10/12, 10 dec 2026, friday or yesterday.";
    case "occurredAt":
      return "That date can't be used: it's in the future or before 2000.";
    case "note":
      return "That note is too long (200 characters max).";
    case "categoryKind":
      return "That category doesn't fit: pick an income category for money in, an expense one for money out, or Transfers for either.";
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
  reconciled:
    "Your bank statement confirms this entry, so its amount, direction and account can't change.",
  split: "This entry is split. Change it with ✏️ Edit → ✂️ Split (send - to remove the split) first.",
  alreadyAnswered: "Already answered",
  expired: "That button is no longer valid",
  apiDown: "Can't reach Cashlit right now ⚠️",
} as const;

// ---------------------------------------------------------------------------
// Summaries (/today, /week, /month): categories and totals only, never notes
// or payees, because Telegram keeps chat history on its servers.
// ---------------------------------------------------------------------------

/** "YYYY-MM-DD" is a calendar date, so format it in UTC to avoid any shift. */
const calDay = new Intl.DateTimeFormat("en-IN", {
  timeZone: "UTC",
  day: "numeric",
  month: "short",
});
const calWeekday = new Intl.DateTimeFormat("en-IN", {
  timeZone: "UTC",
  weekday: "short",
  day: "numeric",
  month: "short",
});
const calMonth = new Intl.DateTimeFormat("en-IN", {
  timeZone: "UTC",
  month: "long",
  year: "numeric",
});
const asDate = (day: string) => new Date(`${day}T00:00:00Z`);

/** "7–13 Dec" / "29 Dec – 4 Jan" / "7 Dec". */
function dayRange(from: string, to: string): string {
  const last = calDay.format(asDate(to));
  if (from === to) return last;
  return from.slice(0, 7) === to.slice(0, 7)
    ? `${asDate(from).getUTCDate()}–${last}`
    : `${calDay.format(asDate(from))} – ${last}`;
}

/** "Today · Sun, 13 Dec" / "This week · 7–13 Dec" / "This week · 29 Dec – 4 Jan" / "December 2026". */
export function periodTitle(s: Pick<Summary, "period" | "firstDay" | "lastDay">): string {
  const first = asDate(s.firstDay);
  switch (s.period) {
    case "today":
      return `Today · ${calWeekday.format(first)}`;
    case "week":
      return `This week · ${dayRange(s.firstDay, s.lastDay)}`;
    case "month":
      return calMonth.format(first);
  }
}

const entries = (n: number) => `${n} ${n === 1 ? "entry" : "entries"}`;

function sideLines(side: Summary["debit"]): string[] {
  return side.byCategory.map((l) =>
    l.category
      ? `${l.category.emoji} ${l.category.name} — ${l.total}`
      : `❔ No category — ${l.total}`,
  );
}

/** Spent, received and moved, with the categories. */
function totalLines(s: Summary): string[] {
  const lines = [`💸 Spent ${s.debit.total} · ${entries(s.debit.count)}`, ...sideLines(s.debit)];
  if (s.credit.count > 0) {
    lines.push(
      "",
      `💰 Received ${s.credit.total} · ${entries(s.credit.count)}`,
      ...sideLines(s.credit),
    );
  }
  if (s.moved.count > 0) {
    lines.push("", `🔄 Moved ${s.moved.total} · ${entries(s.moved.count)} (not counted above)`);
  }
  return lines;
}

export function summaryText(s: Summary): string {
  const lines = [`📅 ${periodTitle(s)}`];
  if (s.count === 0) return [...lines, "Nothing logged yet."].join("\n");

  lines.push("", ...totalLines(s));
  if (s.debit.byCategory.some((l) => l.category === null)) {
    lines.push("", "Tip: tap ✏️ Edit → 🏷️ Category under an entry to file it.");
  }
  return lines.join("\n");
}

export const SUMMARY_API_DOWN = "I can't reach Cashlit right now ⚠️ Try again in a minute.";

// ---------------------------------------------------------------------------
// /export and /delete_all. The chat never shows the full email address.
// ---------------------------------------------------------------------------

export const ASK_EMAIL =
  "Where should I send the export? Type your email address.\nI keep it encrypted and use it only for /export. /cancel to stop.";
export const INVALID_EMAIL = "That doesn't look like an email address. Send it again, or /cancel.";

export const exportConfirmText = (count: number, masked: string) =>
  [
    `📤 Email ${entries(count)} as a CSV file to ${masked}?`,
    "The file has every detail (notes and payees). It stays in that inbox until you delete it.",
  ].join("\n");

export const emailSavedText = (masked: string) =>
  `✅ Saved ${masked}. I deleted your message so the address isn't left in this chat.`;

export const exportSentText = (rows: number, masked: string) =>
  `📤 Sent ${entries(rows)} to ${masked}. Check your inbox (and spam).`;

export const EXPORT_CANCELLED = "Export cancelled. Nothing was sent.";
export const EXPORT_NOT_CONFIGURED =
  "Email isn't set up on the server yet ⚠️ Add SMTP_USER and SMTP_APP_PASSWORD to .env and restart the API (see .env.example).";
export const EXPORT_FAILED =
  "Gmail didn't accept the email ⚠️ Nothing was sent. Check the app password in .env, then try /export again.";

export const NOTHING_TO_DELETE = "There's nothing to delete.";
export const deleteAllConfirmText = (count: number) =>
  [
    `⚠️ Delete all ${entries(count)}?`,
    "They disappear from totals and exports. You can undo right after.",
    "(A full wipe is only possible on the laptop: npm run db:purge.)",
  ].join("\n");
export const deletedAllText = (count: number) =>
  `🗑️ Deleted ${entries(count)}. Tap Undo to bring them back.`;
export const restoredAllText = (count: number) =>
  count === 0 ? "Nothing to restore: already restored." : `↩️ Restored ${entries(count)}.`;
export const DELETE_ALL_CANCELLED = "Cancelled. Nothing was deleted.";
export const DELETE_ALL_EXPIRED = "That confirmation expired. Send /delete_all again.";

// ---------------------------------------------------------------------------
// /review and /status
// ---------------------------------------------------------------------------

export function reviewText(remaining: number, card: ReviewCard, now: Date = new Date()): string {
  const lines = [`🔎 ${remaining} to review`, ""];
  if (card.type === "unread_screenshot") {
    lines.push(
      `A screenshot you shared ${whenLabel(card.sharedAt, now)} couldn't be added.`,
      ...unreadLines(card, now),
    );
    return lines.join("\n");
  }
  const entry = details(card.transaction, now);
  switch (card.type) {
    case "confirm_match": {
      const { amount, direction, date } = card.line;
      lines.push(
        "Is this the same payment?",
        "",
        "You logged:",
        ...entry,
        "",
        `Your bank shows: ${amount} ${direction === "debit" ? "out" : "in"} on ${calDay.format(asDate(date))}`,
      );
      break;
    }
    case "not_in_statement":
      lines.push("This isn't in your bank statement:", "", ...entry);
      break;
    case "needs_category":
      lines.push(...entry, "", "Pick a category:");
      break;
    case "check_category":
      lines.push(...entry, "", "Is this category right?");
      break;
  }
  return lines.join("\n");
}

export const reviewDoneText = (skippedSome: boolean): string =>
  skippedSome
    ? "✅ That was the last one. Anything you skipped comes back with /review."
    : "✅ Nothing to review.";

const UNREAD_REASON: Record<string, string> = {
  no_amount: "I couldn't find the amount.",
  no_reference: "I couldn't find the UPI transaction ID.",
  no_direction: "I couldn't tell whether you paid or received it.",
  no_date: "I couldn't find a date I can use.",
  unclear: "Some of the numbers weren't clear enough to be sure.",
  not_completed: "It doesn't say the payment was completed.",
};

/** Why a screenshot wasn't added, what could be read, and what to do. */
function unreadLines({ reason, amount, occurredAt }: UnreadScreenshot, now: Date): string[] {
  const read = [amount, occurredAt === null ? null : whenLabel(occurredAt, now)].filter(Boolean);
  return [
    UNREAD_REASON[reason] ?? "I couldn't read a Google Pay payment in it.",
    ...(read.length > 0 ? [`What I could read: ${read.join(" · ")}`] : []),
    "",
    "Nothing was saved. Share a full screenshot of the payment's details, or type it, e.g. 250 chai.",
  ];
}

export const SCREENSHOT_DISMISSED = "🗑️ Dismissed. Nothing was saved from that screenshot.";

/** The bot's answer to a screenshot shared from the phone. */
export function screenshotText(news: ScreenshotNews, now: Date = new Date()): string {
  switch (news.kind) {
    case "screenshot_saved": {
      const t = news.transaction;
      const text = transactionText(t, now);
      return news.typedToo && !t.deleted
        ? `${text}\n\n⚠️ You also typed an entry of ${t.amount} for that day. If it's the same payment, tap Undo here.`
        : text;
    }
    case "screenshot_known":
      return `📸 That payment is already in your ledger:\n\n${transactionText(news.transaction, now)}`;
    case "screenshot_unread":
      return ["📸 I couldn't add that screenshot.", ...unreadLines(news, now)].join("\n");
  }
}

const ANSWERED: Record<ReviewAnswer, string> = {
  same: "Same payment: counted once.",
  separate: "Two separate payments: both are counted. This is the one you logged:",
  cash: "Changed to cash.",
  duplicate: "Removed as a duplicate.",
  keep: "Kept. I won't ask about it again.",
};
export const REVIEW_ANSWER_TOAST: Record<ReviewAnswer, string> = {
  same: "Linked ✅",
  separate: "Kept as two ✅",
  cash: "Changed to cash ✅",
  duplicate: "Undone ↩️",
  keep: "Kept ✅",
};

/** What an answered card turns into: the answer, then the entry as it is now. */
export const answeredText = (answer: ReviewAnswer, t: Transaction, now?: Date): string =>
  `${ANSWERED[answer]}\n\n${transactionText(t, now)}`;

export const REVIEW_API_DOWN = SUMMARY_API_DOWN;
export const REVIEW_NEXT_FAILED =
  "That's saved, but I couldn't load the next one ⚠️ Send /review to go on.";

const SOURCE_LABELS: Record<string, string> = {
  sms: "SMS",
  email: "Email",
  notification: "Google Pay notifications",
  screenshot: "Google Pay screenshots",
};

export function statusText(
  r: Reconciliation,
  toReview: number,
  sources: readonly SourceStatus[],
  filing: Filing,
  now: Date = new Date(),
): string {
  const lines = ["📊 Status", ""];
  if (r.lastImportAt === null || r.coveredUpTo === null) {
    lines.push("🏦 No statement imported yet.");
  } else {
    lines.push(
      `🏦 Last import: ${whenLabel(r.lastImportAt, now)}`,
      `Covered up to ${calDay.format(asDate(r.coveredUpTo))}`,
    );
    for (const g of r.gaps) lines.push(`⚠️ No statement for ${dayRange(g.from, g.to)}`);
    const { all, undone, held, missing } = r.unexplained;
    if (all.count === 0) lines.push("✅ No unexplained differences");
    else {
      lines.push(`⚠️ Unexplained: ${all.count} (${all.total})`);
      if (held.count > 0) lines.push(`• ${held.count} might match an entry you logged`);
      if (missing.count > 0) lines.push(`• ${missing.count} you logged, not in the statement`);
      if (undone.count > 0) lines.push(`• ${undone.count} in the statement, but undone here`);
    }
  }
  lines.push("", toReview === 0 ? "🔎 Nothing to review" : `🔎 ${toReview} to review: /review`);
  if (filing.arrived > 0) lines.push(`${filingLine(filing)} in the last 30 days`);

  const off = sources.filter((s) => !s.enabled).map((s) => SOURCE_LABELS[s.source] ?? s.source);
  const live = sources.filter((s) => s.enabled && s.source in SOURCE_LABELS);
  for (const s of live) {
    const seen = s.lastSeenAt ? `last seen ${whenLabel(s.lastSeenAt, now)}` : "nothing yet";
    lines.push(`📡 ${SOURCE_LABELS[s.source]}: ${seen}`);
  }
  if (off.length > 0) lines.push(`Not set up: ${off.join(", ")}`);
  return lines.join("\n");
}

/** "🤖 I filed 14 of 20 entries myself (70%), 2 corrected" */
function filingLine({ arrived, filed, corrected }: Filing): string {
  const percent = Math.floor((filed * 100) / arrived);
  return `🤖 I filed ${filed} of ${entries(arrived)} myself (${percent}%)${corrected > 0 ? `, ${corrected} corrected` : ""}`;
}

/** Under budget: the share used. Crossed: how much was spent past it. */
const budgetLine = ({ category, spent, budget, percent, over }: Budget): string =>
  `${percent >= 100 ? "🔴" : "•"} ${category.emoji} ${category.name}: ${spent} of ${budget} (${over ? `${over} over` : `${percent}%`})`;

/** The weekly summary and the monthly report. Categories and totals only. */
function reportText(r: Report): string {
  const { summary: s, change } = r;
  const weekly = r.kind === "weekly_report";
  const period = weekly ? "week" : "month";
  const title = weekly
    ? `Week of ${dayRange(s.firstDay, s.lastDay)}`
    : calMonth.format(asDate(s.firstDay));
  const lines = [`📅 ${title}`, "", ...totalLines(s)];
  if (change) {
    lines.push(
      "",
      change.paise === 0
        ? `Spending: the same as the ${period} before`
        : `Spending: ${change.amount} ${change.paise > 0 ? "more" : "less"} than the ${period} before`,
    );
  }
  if (r.budgets.length > 0) {
    const month = calMonth.format(asDate(s.lastDay));
    lines.push("", weekly ? `🎯 Budgets for ${month} so far` : "🎯 Budgets");
    lines.push(...r.budgets.map(budgetLine));
  }
  lines.push("");
  if (r.filing.arrived > 0) lines.push(filingLine(r.filing));
  lines.push(
    r.coveredUpTo === null
      ? "🏦 No bank statement imported yet: payments you didn't log are missing."
      : r.coveredUpTo >= s.lastDay
        ? "🏦 Checked against your bank statement."
        : `🏦 Your bank statements reach ${calDay.format(asDate(r.coveredUpTo))}: later payments you didn't log are missing.`,
  );
  return lines.join("\n");
}

function billText({
  name,
  amount,
  dueDay,
  daysLeft,
}: Extract<DueNotification, { kind: "bill_due" }>): string {
  const what = `🧾 ${name}${amount ? ` (${amount})` : ""}`;
  const day = calDay.format(asDate(dueDay));
  if (daysLeft < 0) return `${what} was due on ${day}.`;
  if (daysLeft === 0) return `${what} is due today.`;
  return `${what} is due on ${day}, ${daysLeft === 1 ? "tomorrow" : `in ${daysLeft} days`}.`;
}

/** Reminders the bot sends on its own. */
export function reminderText(r: DueNotification): string {
  switch (r.kind) {
    case "weekly_report":
    case "monthly_report":
      return reportText(r);
    case "bill_due":
      return billText(r);
    case "budget_alert": {
      const name = `${r.category.emoji} ${r.category.name}`;
      const numbers = `${r.spent} of ${r.budget} this month`;
      return r.level === "over"
        ? `🔴 ${name}: the budget is used up (${numbers}).`
        : `🟠 ${name}: ${r.percent}% of the budget used by ${calDay.format(asDate(r.day))} (${numbers}).`;
    }
    case "statement_stale": {
      const day = calDay.format(asDate(r.coveredUpTo));
      return [
        `⏰ Your bank statements only reach ${day}, ${r.daysAgo} days ago.`,
        `Download one from SBI that starts on ${day} or earlier, and import it on the laptop:`,
        "npm run statement:import -- data/inbox/FILE.xlsx",
      ].join("\n");
    }
  }
}

// ---------------------------------------------------------------------------
// /budgets and /bills (D-046). Bill names are the owner's own words, typed here.
// ---------------------------------------------------------------------------

export function budgetsText({ month, budgets }: Budgets): string {
  if (budgets.length === 0) {
    return [
      "💰 No budgets yet.",
      "Add one per category: I tell you when spending runs ahead of the month, and when it's used up.",
    ].join("\n");
  }
  return [
    `💰 Budgets, ${calMonth.format(asDate(month.firstDay))}`,
    ...budgets.map(budgetLine),
  ].join("\n");
}

export const BUDGET_PICK_PROMPT = "Which category? Its sub-categories count towards it.";
export const NO_CATEGORY_LEFT = "Every category already has a budget. Tap ✏️ to change one.";

export const budgetAmountPrompt = (label: string, hasBudget: boolean): string =>
  [
    `How much a month for ${label}? For example 5000 or 5k.`,
    hasBudget ? "0 removes the budget. /cancel to stop." : "/cancel to stop.",
  ].join("\n");

export const BUDGET_AMOUNT_RETRY =
  "Send an amount like 5000 or 5k (0 removes the budget), or /cancel.";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const monthShort = (m: number): string => MONTHS[m - 1] ?? "?";

const ordinal = (n: number): string => {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  return `${n}${["th", "st", "nd", "rd"][n % 10] ?? "th"}`;
};

/** "the 5th of every month" / "the last day of Mar and Sep". */
export function billWhen({ day, months }: Pick<Bill, "day" | "months">): string {
  const which = day === 31 ? "the last day" : `the ${ordinal(day)}`;
  const of = months === null ? "every month" : months.map(monthShort).join(", ");
  return `${which} of ${of}`;
}

export const noticeLabel = (days: number): string =>
  days === 0 ? "on the day" : days === 1 ? "1 day before" : `${days} days before`;

export function billLine(b: Bill): string {
  const amount = b.amount ? `, ${b.amount}` : "";
  return `🧾 ${b.name}${amount}: ${billWhen(b)}. Reminder ${noticeLabel(b.noticeDays)}. Next: ${calDay.format(asDate(b.nextDue))}`;
}

export function billsText(bills: Bill[], removed?: Bill): string {
  const lines =
    bills.length === 0
      ? ["🧾 No bills yet. Add one and I remind you a few days before it's due."]
      : ["🧾 Bills", ...bills.map(billLine)];
  if (removed) lines.push("", `Removed ${removed.name}.`);
  return lines.join("\n");
}

/** What each step of adding or changing a bill asks. */
export const BILL_PROMPTS: Record<BillStep, string> = {
  name: "What is the bill called? For example Rent or Phone. Leave out account and card numbers.",
  day: "Which day of the month is it due? 1 to 31 (31 means the last day of the month).",
  notice: "How many days before should I remind you?",
  amount: "How much is it? For example 1500. Tap ⏭️ if it changes every time.",
  months: "Which months? Tap the months, then ✅ Done. Or tap Every month.",
};

export const BILL_RETRY: Record<BillStep, string> = {
  name: "Send a name of up to 40 characters, without long numbers, or /cancel.",
  day: "Send a day from 1 to 31, or /cancel.",
  notice: "Tap one of the buttons above, or send a number of days from 0 to 20. /cancel to stop.",
  amount: "Send an amount like 1500, - for no fixed amount, or /cancel.",
  months: "Tap the months above, then ✅ Done. /cancel to stop.",
};

export const BILL_STEP_OVER = "That step is over. /bills to start again.";
export const PLAN_SAVE_FAILED = "I couldn't save that ⚠️ Send it again, or /cancel.";

export const PLAN_TOAST = {
  billGone: "That bill no longer exists",
  billRemoved: "That bill was removed. /bills shows the others.",
  removed: "Removed 🗑️",
  restored: "Restored ✅",
} as const;
