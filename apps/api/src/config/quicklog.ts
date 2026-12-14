import { z } from "zod";
import { firstDuplicate, slug, word } from "./schemas";

const daysBack = z.number().int().min(0).max(31);
const weekday = z.number().int().min(0).max(6);
/** Lower-case words separated by single spaces. */
const phrase = z.string().regex(/^[^\sA-Z]+( [^\sA-Z]+)+$/, "must be two or more lower-case words");

export const quicklogSchema = z
  .strictObject({
    credit_words: z.array(word),
    not_credit_phrases: z.array(phrase),
    filler_words: z.array(word).default([]),
    currency_words: z.array(word).default([]),
    payee_markers: z.strictObject({
      credit: z.array(word),
      debit: z.array(word),
    }),
    split_words: z.strictObject({
      rest: z.array(word),
      joiners: z.array(word),
    }),
    payment_methods: z.record(slug, z.array(word).min(1)),
    default_payment_method: slug,
    date_words: z.record(word, daysBack),
    date_phrases: z.record(phrase, daysBack),
    date_leads: z.array(word),
    last_words: z.array(word),
    /** 0 = Sunday … 6 = Saturday. */
    weekdays: z.record(word, weekday),
    short_weekdays: z.record(word, weekday),
    months: z.record(word, z.number().int().min(1).max(12)),
    days_ago: z.strictObject({
      units: z.record(word, z.number().int().min(1).max(31)),
      endings: z.array(word),
    }),
    quantity_words: z.array(word),
    category_keywords: z.record(slug, z.array(word).min(1)),
  })
  .superRefine((cfg, ctx) => {
    const issue = (path: (string | number)[], message: string) =>
      ctx.addIssue({ code: "custom", path, message });

    // A word must mean one thing to the parser.
    const methodWords = Object.values(cfg.payment_methods).flat();
    const dateWords = [
      ...Object.keys(cfg.date_words),
      ...Object.keys(cfg.weekdays),
      ...Object.keys(cfg.short_weekdays),
      ...Object.keys(cfg.months),
      ...Object.keys(cfg.days_ago.units),
      ...cfg.days_ago.endings,
      ...cfg.last_words,
    ];
    const keywordWords = Object.values(cfg.category_keywords).flat();
    const markerWords = [...cfg.payee_markers.credit, ...cfg.payee_markers.debit];

    const splitWords = [...cfg.split_words.rest, ...cfg.split_words.joiners];

    const groups: [string, string[]][] = [
      ["payment_methods", methodWords],
      ["date_words", dateWords],
      ["category_keywords", keywordWords],
      ["payee_markers", markerWords],
      ["filler_words", cfg.filler_words],
      ["currency_words", cfg.currency_words],
      ["split_words", splitWords],
      ["quantity_words", cfg.quantity_words],
    ];
    for (const [name, words] of groups) {
      const dup = firstDuplicate(words);
      if (dup) issue([name], `word "${dup}" appears more than once`);
    }
    for (let i = 0; i < groups.length; i++) {
      for (let j = i + 1; j < groups.length; j++) {
        const [a, aw] = groups[i] as [string, string[]];
        const [b, bw] = groups[j] as [string, string[]];
        const clash = aw.find((w) => bw.includes(w));
        if (clash) issue([b], `word "${clash}" is also in ${a}`);
      }
    }
    // Credit words may double as category keywords ("salary"), but not as anything else.
    const clashCredit = cfg.credit_words.find(
      (w) =>
        methodWords.includes(w) ||
        dateWords.includes(w) ||
        markerWords.includes(w) ||
        splitWords.includes(w) ||
        cfg.filler_words.includes(w) ||
        cfg.currency_words.includes(w),
    );
    if (clashCredit) issue(["credit_words"], `word "${clashCredit}" is also used elsewhere`);
  });

export type QuicklogConfig = z.infer<typeof quicklogSchema>;
