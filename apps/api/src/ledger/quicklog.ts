import { type AppConfig, flattenCategories } from "../config";
import { parseAmountToPaise } from "./money";
import { shiftLocalDays } from "./periods";
import type { Direction } from "./repo";

/**
 * Rule-based quick-log parser: "250 chai", "120 auto cash", "got 5000 from papa".
 * A payment over several categories names its parts: "500 blinkit 300 food 200 makeup".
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
  | "amount_out_of_range"
  /** Split payments: the parts don't add up to the total. */
  | "parts_mismatch"
  /** "rest" was used, but the other parts already reach the total. */
  | "nothing_left"
  | "too_many_parts"
  | "too_few_parts";

/** One category's share of a split payment. */
export interface ParsedPart {
  amountPaise: number;
  /** null when no keyword matched. */
  categorySlug: string | null;
  /** The words that name the part ("makeup"). */
  label: string;
}

/** The two sums that disagree (parts_mismatch and nothing_left only). */
export interface PartSums {
  partsPaise: number;
  totalPaise: number;
}
export interface QuickLogError {
  ok: false;
  reason: QuickLogFailure;
  sums?: PartSums;
}

export interface QuickLogParsed {
  ok: true;
  amountPaise: number;
  direction: Direction;
  paymentMethod: string;
  /** null when no keyword matched (the bot then offers the category picker), or when split. */
  categorySlug: string | null;
  payeeName: string | null;
  note: string | null;
  occurredAt: Date;
  /** Two or more when the payment is split over categories; empty otherwise. They add up to the amount. */
  parts: ParsedPart[];
}

export type QuickLogResult = QuickLogParsed | QuickLogError;

export type QuickLogParser = (text: string, now: Date) => QuickLogResult;

/** Reads the parts of a payment whose total is known: "300 food 200 makeup". */
export type PartsParser = (
  text: string,
  totalPaise: number,
) => { ok: true; parts: ParsedPart[] } | QuickLogError;

const MAX_PAYEE_WORDS = 3;
/** Punctuation trimmed from the ends of a word before matching ("chai." → "chai"). */
const EDGE_PUNCT = /^[.,!?;:()"'[\]]+|[.,!?;:()"'[\]]+$/g;
const NEGATIVE = /^-\s*(?:₹|rs\.?)?\d/i;

/** Where a part's number is in the text; paise = null for "rest". */
interface Marker {
  index: number;
  paise: number | null;
}

interface Token {
  raw: string;
  /** Lower-case, edge punctuation removed: what config words are matched against. */
  word: string;
}

/** The word lists and the steps both parsers share. */
function createVocabulary(config: AppConfig) {
  const q = config.quicklog;
  const limits = config.ledger.limits;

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
  const restWords = new Set(q.split_words.rest);
  const joiners = new Set(q.split_words.joiners);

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

  const tokenize = (text: string): Token[] =>
    text.split(/\s+/).map((raw) => ({ raw, word: raw.toLowerCase().replace(EDGE_PUNCT, "") }));

  const isJoiner = (t: Token) => joiners.has(t.word) || t.word.length === 0;

  /** What a part is called: its words without "for", "and", "rs" around them. */
  function labelOf(words: Token[]): string {
    const noise = (t: Token | undefined) =>
      t !== undefined && (isJoiner(t) || fillerWords.has(t.word) || currencyWords.has(t.word));
    const kept = [...words];
    while (noise(kept[0])) kept.shift();
    while (noise(kept.at(-1))) kept.pop();
    return kept
      .map((t) => t.raw)
      .join(" ")
      .replace(EDGE_PUNCT, "")
      .trim();
  }

  const expenseSlug = (words: Token[]): string | null => {
    for (const t of words) {
      const slug = keywordSlug.get(t.word);
      if (slug !== undefined && kindBySlug.get(slug) === "expense") return slug;
    }
    return null;
  };

  /**
   * Pairs each number (or "rest", paise = null) with its words. People write both
   * "300 food 200 makeup" and "food 300 makeup 200"; whichever way gives every
   * part a label wins. null: neither does, so it isn't a split we can trust.
   *
   * `markers` are positions in `tokens`; `used` tokens belong to something else.
   * With `oneWordFirst`, only the last word before the first number can be its
   * label: the words before that describe the whole payment ("blinkit food 300").
   */
  function readParts(
    tokens: Token[],
    used: boolean[],
    start: number,
    markers: Marker[],
    totalPaise: number,
    oneWordFirst: boolean,
  ): { parts: ParsedPart[]; labelTokens: number[] } | QuickLogError | null {
    const between = (from: number, to: number): number[] =>
      tokens.flatMap((_, i) => (i >= from && i < to && !used[i] ? [i] : []));
    const words = (indexes: number[]) => indexes.map((i) => tokens[i] as Token);
    const named = (indexes: number[]) => labelOf(words(indexes)).length > 0;

    const before = between(start, markers[0]?.index ?? start);
    const after = markers.map((m, i) =>
      between(m.index + 1, markers[i + 1]?.index ?? tokens.length),
    );
    let labels = after;
    if (!labels.every(named)) {
      const first = before.filter((i) => named([i]));
      labels = [oneWordFirst ? first.slice(-1) : before, ...after.slice(0, -1)];
      const trailing = after.at(-1) as number[];
      const restAt = markers.findIndex((m) => m.paise === null);
      if (restAt >= 0) {
        // "rest" is always followed by its words ("food 300 rest makeup"). Without them,
        // "500 blinkit 300 food rest" would read as 300 for blinkit and 200 for food.
        if (restAt !== markers.length - 1 || named(labels.at(-1) as number[])) return null;
        labels = [...labels.slice(0, -1), trailing];
      } else if (named(trailing)) return null;
      if (!labels.every(named)) return null;
    }

    if (markers.length > limits.max_parts) return { ok: false, reason: "too_many_parts" };
    const given = markers.reduce((sum, m) => sum + (m.paise ?? 0), 0);
    const sums = { partsPaise: given, totalPaise };
    const hasRest = markers.some((m) => m.paise === null);
    if (hasRest && given >= totalPaise) return { ok: false, reason: "nothing_left", sums };
    if (!hasRest && given !== totalPaise) return { ok: false, reason: "parts_mismatch", sums };
    return {
      parts: markers.map((m, i) => {
        const own = words(labels[i] as number[]);
        return {
          amountPaise: m.paise ?? totalPaise - given,
          categorySlug: expenseSlug(own),
          label: labelOf(own).slice(0, limits.max_note_chars),
        };
      }),
      labelTokens: labels.flat(),
    };
  }

  return {
    methodByWord,
    keywordSlug,
    kindBySlug,
    daysBack,
    creditWords,
    fillerWords,
    currencyWords,
    creditMarkers,
    debitMarkers,
    restWords,
    stopsPayee,
    amountOf,
    tokenize,
    isJoiner,
    readParts,
  };
}

export function createPartsParser(config: AppConfig): PartsParser {
  const limits = config.ledger.limits;
  const { amountOf, readParts, restWords, tokenize } = createVocabulary(config);

  return (text, totalPaise) => {
    const trimmed = text.normalize("NFKC").trim();
    if (trimmed.length === 0) return { ok: false, reason: "empty" };
    if (trimmed.length > limits.max_quicklog_chars) return { ok: false, reason: "too_long" };
    const tokens = tokenize(trimmed);
    let markers = tokens.flatMap((t, index): Marker[] => {
      if (restWords.has(t.word)) return [{ index, paise: null }];
      const amount = amountOf(t.raw);
      return amount ? [{ index, paise: amount.paise }] : [];
    });
    if (markers.some((m) => m.paise !== null && m.paise < limits.min_amount_paise)) {
      return { ok: false, reason: "amount_out_of_range" };
    }
    if (markers.filter((m) => m.paise === null).length > 1) {
      return { ok: false, reason: "multiple_amounts" };
    }
    // The total may be repeated in front, as in a quick log: "500 blinkit 300 food 200 makeup".
    const restated = markers.length > 2 && markers[0]?.paise === totalPaise;
    const start = restated ? (markers[0]?.index ?? 0) + 1 : 0;
    if (restated) markers = markers.slice(1);
    if (markers.length < 2) return { ok: false, reason: "too_few_parts" };

    const used = new Array<boolean>(tokens.length).fill(false);
    const read = readParts(tokens, used, start, markers, totalPaise, restated);
    if (read === null) return { ok: false, reason: "multiple_amounts" };
    return "parts" in read ? { ok: true, parts: read.parts } : read;
  };
}

export function createQuickLogParser(config: AppConfig): QuickLogParser {
  const q = config.quicklog;
  const limits = config.ledger.limits;
  const tz = config.ledger.display_timezone;
  const {
    methodByWord,
    keywordSlug,
    kindBySlug,
    daysBack,
    creditWords,
    fillerWords,
    currencyWords,
    creditMarkers,
    debitMarkers,
    restWords,
    stopsPayee,
    amountOf,
    tokenize,
    isJoiner,
    readParts,
  } = createVocabulary(config);

  return (text, now) => {
    const trimmed = text.normalize("NFKC").trim();
    if (trimmed.length === 0) return { ok: false, reason: "empty" };
    if (trimmed.length > limits.max_quicklog_chars) return { ok: false, reason: "too_long" };

    const tokens = tokenize(trimmed);
    const used = new Array<boolean>(tokens.length).fill(false);

    // 1. Amount: the only number, or the first one when the rest are parts of it.
    // A lone "+" before it, or a "+" prefix, means money in.
    let plusSign = false;
    const amounts: { index: number; paise: number }[] = [];
    tokens.forEach((t, i) => {
      if (t.raw === "+") {
        if (amounts.length === 0) plusSign = true; // later ones join parts: "300 food + 200 makeup"
        used[i] = true;
        return;
      }
      const a = amountOf(t.raw);
      if (a) {
        if (a.plus && amounts.length === 0) plusSign = true;
        amounts.push({ index: i, paise: a.paise });
      }
    });
    const amount = amounts[0];
    if (!amount) return { ok: false, reason: "no_amount" };
    const rest = tokens.flatMap((t, index) =>
      index > amount.index && restWords.has(t.word) ? [{ index, paise: null }] : [],
    );
    // Two bare numbers ("2 samosa 40") stay an error: it's a guess which one is the amount.
    const isSplit = amounts.length > 2 || (amounts.length === 2 && rest.length === 1);
    if (amounts.length > 1 && (!isSplit || rest.length > 1)) {
      return { ok: false, reason: "multiple_amounts" };
    }
    const tooSmall = amounts.some((a) => a.paise < limits.min_amount_paise);
    if (tooSmall || amount.paise > limits.max_amount_paise) {
      return { ok: false, reason: "amount_out_of_range" };
    }
    used[amount.index] = true;
    const markers = isSplit ? [...amounts.slice(1), ...rest].sort((a, b) => a.index - b.index) : [];
    for (const m of markers) used[m.index] = true;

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
    // "500 from blinkit 300 food 200 makeup" is an order: money in is never split.
    const fromMeansCredit = markerDirection === "credit" && !isSplit;
    const direction: Direction = plusSign || hasCreditWord || fromMeansCredit ? "credit" : "debit";
    if (isSplit && direction === "credit") return { ok: false, reason: "multiple_amounts" };
    const wantedKind = direction === "debit" ? "expense" : "income";

    // 4. Method, date and category (of the whole payment, unless it is split); mark the words that don't belong in the note.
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

    // 5. Parts: the words around each further number. They leave the note.
    let parts: ParsedPart[] = [];
    if (isSplit) {
      const read = readParts(tokens, used, amount.index + 1, markers, amount.paise, true);
      if (read === null) return { ok: false, reason: "multiple_amounts" };
      if (!("parts" in read)) return read;
      parts = read.parts;
      for (const i of read.labelTokens) used[i] = true;
      categorySlug = null;
    }

    // 6. Note: what's left, minus leading filler ("paid … for movie" → "movie").
    const left = tokens.filter((t, i) => !used[i] && !(isSplit && isJoiner(t)));
    while (left.length > 0 && fillerWords.has((left[0] as Token).word)) left.shift();
    const note = left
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
      parts,
    };
  };
}
