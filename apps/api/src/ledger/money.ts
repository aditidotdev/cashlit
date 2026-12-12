/**
 * Money is integer paise everywhere (₹12.50 = 1250). These helpers convert
 * between what people type, paise, and what people read, using string and
 * integer maths only: never floats, so there is no 0.1 + 0.2 drift.
 */

// Optional currency prefix, the number, optional "k" (thousand), optional suffix "/-" or "rs"
// (as in "250/-" or "75rs").
// Commas: Indian (1,25,000) or western (1,250,000) grouping; the last group is always 3 digits.
const AMOUNT =
  /^(?:₹|rs\.?|inr)?\s*(\d{1,3}(?:,(?:\d{2}|\d{3}))*,\d{3}|\d+)(?:\.(\d+))?(k)?(?:\s*(?:\/-|rs\.?))?$/i;

const MAX_INPUT_CHARS = 24;

/**
 * "250" → 25000, "₹1,250.50" → 125050, "rs 60" → 6000, "1.5k" → 150000, "250/-" and "250rs" → 25000.
 * Returns null for anything else (negatives, too many decimals, letters, empty).
 * Range limits are the caller's job (config/ledger.yaml).
 */
export function parseAmountToPaise(input: string): number | null {
  const text = input.trim();
  if (text.length === 0 || text.length > MAX_INPUT_CHARS) return null;
  const m = AMOUNT.exec(text);
  if (!m) return null;
  const [, intPart = "", frac = "", thousands] = m;

  const intDigits = intPart.replace(/,/g, "");
  let paise: bigint;
  if (thousands) {
    if (frac.length > 3) return null; // 1.255k = ₹1,255; 1.2555k would be a fraction of a paisa
    paise = BigInt(intDigits) * 100_000n + BigInt(frac.padEnd(3, "0")) * 100n;
  } else {
    if (frac.length > 2) return null;
    paise = BigInt(intDigits) * 100n + BigInt(frac.padEnd(2, "0"));
  }
  return paise <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(paise) : null;
}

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
