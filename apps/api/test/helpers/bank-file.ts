import type { StatementInput, StatementLineInput } from "../../src/reconcile";

type LineSpec = [date: string, rupees: number, details?: Partial<StatementLineInput>];

/** A made-up bank account: every file cut from it has consistent balances. */
export function bankAccount(specs: LineSpec[], openingRupees = 10_000) {
  let balancePaise = openingRupees * 100;
  const lines = specs.map(([date, rupees, details], i): StatementLineInput => {
    const signed = Math.round(rupees * 100);
    balancePaise += signed;
    return {
      row: i + 7,
      date,
      direction: signed < 0 ? "debit" : "credit",
      amountPaise: Math.abs(signed),
      balancePaise,
      method: "upi",
      refNo: String(600_000_000_000 + i),
      payee: "SHOP",
      upiId: "shop123",
      note: null,
      kind: null,
      ...details,
    };
  });
  return {
    /** The statement the bank would give for these days. */
    file(
      periodStart: string,
      periodEnd: string,
      over: Partial<StatementInput> = {},
    ): StatementInput {
      const inside = lines.filter((l) => l.date >= periodStart && l.date <= periodEnd);
      const before = lines.filter((l) => l.date < periodStart).at(-1);
      const openingPaise = before?.balancePaise ?? openingRupees * 100;
      return {
        accountLast4: "2345",
        periodStart,
        periodEnd,
        lastDayPartial: false,
        openingPaise,
        closingPaise: inside.at(-1)?.balancePaise ?? openingPaise,
        lines: inside,
        ...over,
      };
    },
  };
}
