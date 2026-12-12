import { paiseToDecimalString } from "./money";
import type { CategoryRef, TransactionView } from "./repo";

/**
 * CSV export of the ledger (D-025). Built in memory and never written to disk
 * by the API; the laptop-only `npm run export:local` script writes a 0600 file.
 */

export const CSV_COLUMNS = [
  "date_ist",
  "amount_inr",
  "direction",
  "category",
  "parent_category",
  "payment_method",
  "account",
  "payee",
  "note",
  "status",
  "source",
  "ref_no",
  "id",
] as const;

/**
 * Spreadsheets run cells that start with = + - @ (or a tab / carriage return) as
 * formulas. A note like "=HYPERLINK(...)" must stay text, so such cells get a
 * leading apostrophe ("CSV injection" guard).
 */
const FORMULA_START = /^[=+\-@\t\r]/;

export function csvCell(value: string | number | null): string {
  if (value === null) return "";
  let text = String(value);
  if (typeof value === "string" && FORMULA_START.test(text)) text = `'${text}`;
  // RFC 4180: quote cells containing a comma, quote or line break; double the quotes.
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

const istParts = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Kolkata",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/** "2026-12-13 14:00" in IST: sorts correctly and every spreadsheet reads it. */
export function istDateTime(d: Date): string {
  const p = Object.fromEntries(istParts.formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

/**
 * Builds the CSV text. Starts with a UTF-8 byte-order mark so Excel shows ₹ and
 * Hindi correctly; CRLF line endings per RFC 4180.
 */
export function buildCsv(rows: TransactionView[], categories: CategoryRef[]): string {
  const nameById = new Map(categories.map((c) => [c.id, c.name]));
  const lines = [CSV_COLUMNS.join(",")];
  for (const t of rows) {
    const parent = t.category?.parentId ? (nameById.get(t.category.parentId) ?? null) : null;
    lines.push(
      [
        istDateTime(t.occurredAt),
        paiseToDecimalString(t.amountPaise),
        t.direction,
        t.category?.name ?? null,
        parent,
        t.paymentMethod,
        t.account.label,
        t.payeeName,
        t.note,
        t.status,
        t.source,
        t.refNo,
        t.id,
      ]
        .map(csvCell)
        .join(","),
    );
  }
  return `﻿${lines.join("\r\n")}\r\n`;
}

/** "cashlit-export-2026-12-13.csv" (IST date). */
export function exportFilename(now: Date): string {
  return `cashlit-export-${istDateTime(now).slice(0, 10)}.csv`;
}
