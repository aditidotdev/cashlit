import { type Day, daysBetween } from "./days";

/**
 * Pairs bank lines with ledger entries. Pure: no database, same input, same output.
 *
 * Only an entry with the same direction and amount can stand for a line. Then, in order:
 *  1. the same reference number;
 *  2. the same day;
 *  3. the closest days within the window: as many pairs as possible, then the
 *     smallest total distance.
 * Same-day pairs are settled before the rest, so three ₹20 teas on three days
 * pair day by day and never shift along to make one more pair.
 */

export interface MatchItem {
  day: Day;
  direction: "debit" | "credit";
  amountPaise: number;
  refNo: string | null;
}
export interface MatchOptions {
  autoDays: number;
  windowDays: number;
}
export interface Match {
  /** Index into `lines`. */
  line: number;
  /** Index into `entries`. */
  entry: number;
  daysApart: number;
  /** False: too far apart to link without asking. */
  certain: boolean;
}

const distance = (a: MatchItem, b: MatchItem) => Math.abs(daysBetween(a.day, b.day));
/** Two different reference numbers are two different payments. */
const refsClash = (a: MatchItem, b: MatchItem) =>
  a.refNo !== null && b.refNo !== null && a.refNo !== b.refNo;

/**
 * Best pairing of two day-sorted lists that never crosses (a crossing pair is
 * never shorter). Classic alignment table; groups here are a handful of items.
 */
function align(
  lines: number[],
  entries: number[],
  cost: (line: number, entry: number) => number | null,
): [line: number, entry: number][] {
  type Best = { pairs: number; cost: number };
  const better = (a: Best, b: Best) => (a.pairs !== b.pairs ? a.pairs > b.pairs : a.cost < b.cost);
  const n = lines.length;
  const m = entries.length;
  // best[i][j]: best result using lines from i on and entries from j on.
  const best: Best[][] = Array.from({ length: n + 1 }, () =>
    Array.from({ length: m + 1 }, () => ({ pairs: 0, cost: 0 })),
  );
  const at = (i: number, j: number) => (best[i] as Best[])[j] as Best;
  const paired = (i: number, j: number): Best | null => {
    const c = cost(lines[i] as number, entries[j] as number);
    if (c === null) return null;
    const rest = at(i + 1, j + 1);
    return { pairs: rest.pairs + 1, cost: rest.cost + c };
  };
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      let top = at(i + 1, j);
      if (better(at(i, j + 1), top)) top = at(i, j + 1);
      const pair = paired(i, j);
      if (pair && !better(top, pair)) top = pair;
      (best[i] as Best[])[j] = top;
    }
  }
  const out: [number, number][] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    const here = at(i, j);
    const pair = paired(i, j);
    if (pair && pair.pairs === here.pairs && pair.cost === here.cost) {
      out.push([lines[i++] as number, entries[j++] as number]);
    } else if (at(i + 1, j).pairs === here.pairs && at(i + 1, j).cost === here.cost) i++;
    else j++;
  }
  return out;
}

export function matchLines(
  lines: readonly MatchItem[],
  entries: readonly MatchItem[],
  { autoDays, windowDays }: MatchOptions,
): Match[] {
  const freeEntries = new Set(entries.keys());
  const freeLines = new Set(lines.keys());
  const matches: Match[] = [];
  const take = (line: number, entry: number, certain?: boolean) => {
    const daysApart = distance(lines[line] as MatchItem, entries[entry] as MatchItem);
    matches.push({ line, entry, daysApart, certain: certain ?? daysApart <= autoDays });
    freeLines.delete(line);
    freeEntries.delete(entry);
  };

  // 1. Same reference number (and amount and direction: a refund can reuse the number).
  const refKey = (i: MatchItem) => `${i.refNo}|${i.direction}|${i.amountPaise}`;
  const byRef = new Map<string, number>();
  for (const [e, item] of entries.entries()) if (item.refNo !== null) byRef.set(refKey(item), e);
  for (const [l, item] of lines.entries()) {
    const e = item.refNo === null ? undefined : byRef.get(refKey(item));
    if (e !== undefined && freeEntries.has(e)) take(l, e, true);
  }

  // 2 and 3, within each direction and amount.
  const groups = new Map<string, { lines: number[]; entries: number[] }>();
  const group = (i: MatchItem) => {
    const key = `${i.direction}|${i.amountPaise}`;
    let g = groups.get(key);
    if (!g) {
      g = { lines: [], entries: [] };
      groups.set(key, g);
    }
    return g;
  };
  for (const l of freeLines) group(lines[l] as MatchItem).lines.push(l);
  for (const e of freeEntries) group(entries[e] as MatchItem).entries.push(e);

  for (const g of groups.values()) {
    for (const maxDays of [0, windowDays]) {
      const byDay = (items: readonly MatchItem[]) => (a: number, b: number) =>
        (items[a] as MatchItem).day.localeCompare((items[b] as MatchItem).day) || a - b;
      const pairs = align(
        g.lines.filter((l) => freeLines.has(l)).sort(byDay(lines)),
        g.entries.filter((e) => freeEntries.has(e)).sort(byDay(entries)),
        (l, e) => {
          const line = lines[l] as MatchItem;
          const entry = entries[e] as MatchItem;
          const d = distance(line, entry);
          return d > maxDays || refsClash(line, entry) ? null : d;
        },
      );
      for (const [l, e] of pairs) take(l, e);
    }
  }
  return matches.sort((a, b) => a.line - b.line);
}
