import { type AppConfig, flattenCategories } from "../config";
import { parseAmountToPaise } from "./money";
import { shiftLocalDays } from "./periods";
import type { Direction } from "./repo";

/**
 * Rule-based quick-log parser: "250 chai", "120 auto cash", "got 5000 from papa".
 * No LLM: fast, free and private, and kept even after the LLM arrives (D-021).
 * All word lists live in config/quicklog.yaml.
 *
 * The text is untrusted user input; this only extracts structured fields.
 */

export type QuickLogFailure =
  | "empty"
  | "too_long"
  | "no_amount"
  | "multiple_amounts"
  | "amount_out_of_range";

export interface QuickLogParsed {
  ok: true;
  amountPaise: number;
  direction: Direction;
  paymentMethod: string;
  /** null when no keyword matched (the bot then offers the category picker). */
  categorySlug: string | null;
  payeeName: string | null;
  note: string | null;
  occurredAt: Date;
}

export type QuickLogResult = QuickLogParsed | { ok: false; reason: QuickLogFailure };

export type QuickLogParser = (text: string, now: Date) => QuickLogResult;

const MAX_PAYEE_WORDS = 3;
/** Punctuation trimmed from the ends of a word before matching ("chai." → "chai"). */
const EDGE_PUNCT = /^[.,!?;:()"'[\]]+|[.,!?;:()"'[\]]+$/g;
const NEGATIVE = /^-\s*(?:₹|rs\.?)?\d/i;

interface Token {
  raw: string;
  /** Lower-case, edge punctuation removed: what config words are matched against. */
  word: string;
}

export function createQuickLogParser(config: AppConfig): QuickLogParser {
  const q = config.quicklog;
  const limits = config.ledger.limits;
  const tz = config.ledger.display_timezone;

  const kindBySlug = new Map(flattenCategories(config.categories).map((c) => [c.slug, c.kind]));
  const methodByWord = new Map<string, string>();
  for (const [method, words] of Object.entries(q.payment_methods)) {
    for (const w of words) methodByWord.set(w, method);
  }
  const keywordSlug = new Map<string, string>();
  for (const [slug, words] of Object.entries(q.category_keywords)) {
    for (const w of words) keywordSlug.set(w, slug);
  }
  const daysBack = new Map(Object.entries(q.date_words));
  const creditWords = new Set(q.credit_words);
  const fillerWords = new Set(q.filler_words);
  const currencyWords = new Set(q.currency_words);
  const creditMarkers = new Set(q.payee_markers.credit);
  const debitMarkers = new Set(q.payee_markers.debit);

  /** Words that end a payee name ("to Rohit for movie" → "Rohit"). */
  const stopsPayee = (w: string) =>
    methodByWord.has(w) ||
    daysBack.has(w) ||
    keywordSlug.has(w) ||
    creditWords.has(w) ||
    fillerWords.has(w) ||
    currencyWords.has(w) ||
    creditMarkers.has(w) ||
    debitMarkers.has(w);

  /** The amount in a token, or undefined if it isn't one. Handles "+200" and "250,". */
  function amountOf(raw: string): { paise: number; plus: boolean } | undefined {
    if (NEGATIVE.test(raw)) return { paise: -1, plus: false }; // out of range on purpose
    const plus = raw.startsWith("+");
    const body = (plus ? raw.slice(1) : raw).replace(/[,!?;:.]+$/, "");
    if (!/\d/.test(body)) return undefined;
    const paise = parseAmountToPaise(body);
    return paise === null ? undefined : { paise, plus };
  }

  return (text, now) => {
    const trimmed = text.normalize("NFKC").trim();
    if (trimmed.length === 0) return { ok: false, reason: "empty" };
    if (trimmed.length > limits.max_quicklog_chars) return { ok: false, reason: "too_long" };

    const tokens: Token[] = trimmed
      .split(/\s+/)
      .map((raw) => ({ raw, word: raw.toLowerCase().replace(EDGE_PUNCT, "") }));
    const used = new Array<boolean>(tokens.length).fill(false);

    // 1. Amount: exactly one. A lone "+" before it, or a "+" prefix, means money in.
    let plusSign = false;
    const amounts: { index: number; paise: number }[] = [];
    tokens.forEach((t, i) => {
      if (t.raw === "+") {
        plusSign = true;
        used[i] = true;
        return;
      }
      const a = amountOf(t.raw);
      if (a) {
        amounts.push({ index: i, paise: a.paise });
        if (a.plus) plusSign = true;
      }
    });
    if (amounts.length === 0) return { ok: false, reason: "no_amount" };
    if (amounts.length > 1) return { ok: false, reason: "multiple_amounts" };
    const amount = amounts[0] as { index: number; paise: number };
    if (amount.paise < limits.min_amount_paise || amount.paise > limits.max_amount_paise) {
      return { ok: false, reason: "amount_out_of_range" };
    }
    used[amount.index] = true;

    // 2. Payee: the words after the first marker ("from papa", "to Rohit").
    let payeeName: string | null = null;
    let markerDirection: Direction | null = null;
    const markerIndex = tokens.findIndex(
      (t, i) => !used[i] && (creditMarkers.has(t.word) || debitMarkers.has(t.word)),
    );
    if (markerIndex >= 0) {
      const marker = tokens[markerIndex] as Token;
      const words: string[] = [];
      for (let j = markerIndex + 1; j < tokens.length && words.length < MAX_PAYEE_WORDS; j++) {
        const t = tokens[j] as Token;
        if (used[j] || t.word.length === 0 || stopsPayee(t.word) || amountOf(t.raw)) break;
        words.push(t.raw.replace(EDGE_PUNCT, ""));
        used[j] = true;
      }
      if (words.length > 0) {
        payeeName = words.join(" ").slice(0, limits.max_payee_chars);
        markerDirection = creditMarkers.has(marker.word) ? "credit" : "debit";
      }
      used[markerIndex] = true; // a dangling "to"/"from" is dropped too
    }

    // 3. Direction.
    const hasCreditWord = tokens.some((t) => creditWords.has(t.word));
    const direction: Direction =
      plusSign || hasCreditWord || markerDirection === "credit" ? "credit" : "debit";
    const wantedKind = direction === "debit" ? "expense" : "income";

    // 4. Method, date and category; mark the words that don't belong in the note.
    let paymentMethod: string | null = null;
    let days: number | null = null;
    let categorySlug: string | null = null;
    tokens.forEach((t, i) => {
      if (used[i]) return;
      const method = methodByWord.get(t.word);
      if (method !== undefined) {
        paymentMethod ??= method;
        used[i] = true;
        return;
      }
      const back = daysBack.get(t.word);
      if (back !== undefined) {
        days ??= back;
        used[i] = true;
        return;
      }
      if (currencyWords.has(t.word)) {
        used[i] = true;
        return;
      }
      const slug = keywordSlug.get(t.word);
      if (slug !== undefined) {
        // Keywords stay in the note; the first one that fits the direction wins.
        if (categorySlug === null && kindBySlug.get(slug) === wantedKind) categorySlug = slug;
        return;
      }
      // Pure credit verbs ("got", "received") add nothing to the note.
      if (creditWords.has(t.word)) used[i] = true;
    });

    // 5. Note: what's left, minus leading filler ("paid … for movie" → "movie").
    const rest = tokens.filter((_, i) => !used[i]);
    while (rest.length > 0 && fillerWords.has((rest[0] as Token).word)) rest.shift();
    const note = rest
      .map((t) => t.raw)
      .join(" ")
      .replace(EDGE_PUNCT, "")
      .trim();

    return {
      ok: true,
      amountPaise: amount.paise,
      direction,
      paymentMethod: paymentMethod ?? q.default_payment_method,
      categorySlug,
      payeeName,
      note: note.length > 0 ? note.slice(0, limits.max_note_chars) : null,
      occurredAt: days === null || days === 0 ? now : shiftLocalDays(now, days, tz),
    };
  };
}
