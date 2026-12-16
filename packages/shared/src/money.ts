/** What people type as an amount, in integer paise: never floats. */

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
