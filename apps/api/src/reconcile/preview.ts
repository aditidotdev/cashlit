import { formatPaise } from "../ledger/money";
import type { ImportReport, LineOutcome, StatementLineInput } from ".";

/**
 * The table `npm run statement:import` shows in the terminal before asking.
 * It names payees, so it is for the laptop screen only: never logged or sent.
 */

const OUTCOME: Record<LineOutcome, string> = {
  known: "already imported",
  matched: "matches your entry",
  added: "new",
  held: "will ask: same payment?",
};

/** Bank text goes to a terminal: drop control characters, so it can't send escape codes. */
const plain = (text: string) => text.replace(/[\p{Cc}\p{Cf}]/gu, " ");
const fit = (text: string, width: number) =>
  text.length > width ? `${text.slice(0, width - 1)}…` : text.padEnd(width);
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function previewText(report: ImportReport, lines: readonly StatementLineInput[]): string {
  const c = report.counts;
  const out = [
    `Statement ${report.periodStart} to ${report.periodEnd}${report.lastDayPartial ? " (last day may be incomplete)" : ""}: ${plural(lines.length, "line", "lines")}`,
    "",
    `  ${String(c.matched).padStart(5)}  match entries you logged`,
    `  ${String(c.held).padStart(5)}  might match: /review will ask`,
    `  ${String(c.added - c.history).padStart(5)}  new, to be added`,
    `  ${String(c.history).padStart(5)}  older than your first entry (${report.startDay ?? "nothing logged yet"}): added without asking`,
    `  ${String(c.known).padStart(5)}  imported before: ignored`,
  ];
  if (c.missing > 0) {
    out.push(
      "",
      `${plural(c.missing, "entry", "entries")} you logged ${c.missing === 1 ? "isn't" : "aren't"} in the bank's lines: /review will ask.`,
    );
  }
  for (const g of report.gaps) {
    out.push("", `Not covered by any statement: ${g.from} to ${g.to}. Import those days too.`);
  }
  const shown = report.lines.flatMap((r, i) => {
    const line = lines[i];
    return line && !r.history && r.outcome !== "known" ? [{ ...r, line }] : [];
  });
  if (shown.length > 0) {
    out.push("", "Lines from your first entry onwards:");
    for (const { line, outcome, daysApart } of shown) {
      const amount = `${line.direction === "debit" ? "-" : "+"}${formatPaise(line.amountPaise)}`;
      const who = plain([line.payee, line.note].filter(Boolean).join(" · ") || line.method);
      const apart = daysApart ? ` (${plural(daysApart, "day", "days")} apart)` : "";
      out.push(
        `  ${line.date}  ${amount.padStart(14)}  ${fit(who, 34)}  ${OUTCOME[outcome]}${apart}`,
      );
    }
  }
  return out.join("\n");
}

/** What to do about a refused file, by the code from the parser or the API. */
export function rejectionText(reason: string, row: number | null, day: string | null): string {
  const where = row === null ? "" : ` (row ${row} in the file)`;
  switch (reason) {
    case "wrong_account":
      return "This statement is from a different account than your earlier ones.";
    case "overlap_differs":
      return `This file disagrees with what was imported before for ${day}. Download the statement again; if it still differs, don't import it.`;
    case "balance_chain":
    case "closing_differs":
      return `The balances don't add up${where}, so a line is missing or was misread.`;
    case "bad_period":
      return "The statement's dates make no sense, or it ends in the future.";
    case "wrong_password":
      return "That password doesn't open the file.";
    case "no_file":
      return "There's no file at that path.";
    case "unsupported_type":
      return "Only Excel (.xlsx) statements are supported.";
    default:
      return `The file doesn't look as expected: ${reason}${where}. npm run statement:check shows more.`;
  }
}
