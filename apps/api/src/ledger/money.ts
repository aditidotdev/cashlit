/**
 * Money is integer paise everywhere (₹12.50 = 1250). These helpers convert
 * between what people type, paise, and what people read, using string and
 * integer maths only: never floats, so there is no 0.1 + 0.2 drift.
 */

/** Read in one place, so the bot and the API agree on what an amount is. */
export { parseAmountToPaise } from "@cashlit/shared";

function assertPaise(paise: number): void {
  if (!Number.isSafeInteger(paise)) throw new Error("paise must be a safe integer");
}

const indianGrouping = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 0 });

/** 25000 → "₹250", 125050 → "₹1,250.50", 12500000 → "₹1,25,000", -500 → "-₹5". */
export function formatPaise(paise: number): string {
  assertPaise(paise);
  const sign = paise < 0 ? "-" : "";
  const abs = Math.abs(paise);
  const rupees = Math.trunc(abs / 100);
  const rest = abs % 100;
  const decimals = rest === 0 ? "" : `.${String(rest).padStart(2, "0")}`;
  return `${sign}₹${indianGrouping.format(rupees)}${decimals}`;
}

/** 125050 → "1250.50" (for CSV: plain digits, always two decimals). */
export function paiseToDecimalString(paise: number): string {
  assertPaise(paise);
  const sign = paise < 0 ? "-" : "";
  const abs = Math.abs(paise);
  return `${sign}${Math.trunc(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}

/** Postgres returns SUM(bigint) as a string; convert it without losing precision silently. */
export function sumToPaise(value: string | number | null): number {
  if (value === null) return 0;
  const n = BigInt(value);
  if (n > BigInt(Number.MAX_SAFE_INTEGER) || n < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new Error("sum is outside the safe integer range");
  }
  return Number(n);
}
