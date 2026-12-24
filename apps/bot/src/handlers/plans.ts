import { parseAmountToPaise } from "@cashlit/shared";
import type { Bot, Context } from "grammy";
import { ApiError, type Bill, type BillInput, type Saved } from "../api-client";
import type { BillField, PlanAction } from "../callback-data";
import {
  billEditKeyboard,
  billsKeyboard,
  budgetCategoryKeyboard,
  budgetsKeyboard,
  monthsKeyboard,
  noAmountKeyboard,
  noticeKeyboard,
} from "../keyboards";
import {
  BILL_PROMPTS,
  BILL_RETRY,
  BILL_STEP_OVER,
  BUDGET_AMOUNT_RETRY,
  BUDGET_PICK_PROMPT,
  billLine,
  billsText,
  budgetAmountPrompt,
  budgetsText,
  NO_CATEGORY_LEFT,
  noticeLabel,
  PLAN_SAVE_FAILED,
  PLAN_TOAST,
  SUMMARY_API_DOWN,
  TOAST,
} from "../messages";
import type { BillDraft, BillStep, Pending } from "../pending";
import { editInPlace, type HandlerDeps } from "./shared";

/**
 * /budgets and /bills (D-046): the owner sets budgets and bills here; the API
 * stores them and the reminders read them from there. Nothing is saved until a
 * step's value is checked, and adding a bill saves only after its last step.
 */

const MAX_NAME_CHARS = 40;
/** A bill name with this many digits in a row looks like an account or card number. */
const LONG_NUMBER = /\d{6,}/;
const FIELD_STEP: Record<BillField, BillStep> = {
  name: "name",
  day: "day",
  notice: "notice",
  amount: "amount",
  months: "months",
};
const ADD_ORDER: BillStep[] = ["name", "day", "notice", "amount", "months"];

type BillPending = Extract<Pending, { kind: "bill" }>;
type BudgetPending = Extract<Pending, { kind: "budget" }>;

export function registerPlanCommands(bot: Bot, deps: HandlerDeps): void {
  bot.command("budgets", async (ctx) => {
    try {
      const budgets = await deps.api.getBudgets();
      await ctx.reply(budgetsText(budgets), { reply_markup: budgetsKeyboard(budgets) });
    } catch (err) {
      deps.logger.error({ event: "budgets_api_error", err }, "/budgets failed");
      await ctx.reply(SUMMARY_API_DOWN);
    }
  });

  bot.command("bills", async (ctx) => {
    try {
      const bills = await deps.api.listBills();
      await ctx.reply(billsText(bills), { reply_markup: billsKeyboard(bills) });
    } catch (err) {
      deps.logger.error({ event: "bills_api_error", err }, "/bills failed");
      await ctx.reply(SUMMARY_API_DOWN);
    }
  });
}

/** Runs one /budgets or /bills button; returns the toast to show, if any. */
export async function handlePlanAction(
  ctx: Context,
  action: PlanAction,
  deps: HandlerDeps,
): Promise<string | undefined> {
  deps.logger.info({ event: "callback", action: action.type }, "button pressed");
  try {
    return await runPlanAction(ctx, action, deps);
  } catch (err) {
    if (err instanceof ApiError && err.code === "not_found") return PLAN_TOAST.billGone;
    if (err instanceof ApiError && err.code === "deleted") return PLAN_TOAST.billRemoved;
    throw err;
  }
}

async function runPlanAction(
  ctx: Context,
  action: PlanAction,
  deps: HandlerDeps,
): Promise<string | undefined> {
  const { api } = deps;
  const showBills = async (removed?: Bill) => {
    const bills = await api.listBills();
    await editInPlace(ctx, billsText(bills, removed), billsKeyboard(bills, removed));
  };
  const findBill = async (id: string) => (await api.listBills()).find((b) => b.id === id);

  switch (action.type) {
    case "budgetList": {
      const budgets = await api.getBudgets();
      await editInPlace(ctx, budgetsText(budgets), budgetsKeyboard(budgets));
      return undefined;
    }

    case "budgetAdd": {
      const [categories, { budgets }] = await Promise.all([
        api.listCategories("debit"),
        api.getBudgets(),
      ]);
      const taken = new Set(budgets.map((b) => b.category.id));
      const free = categories.filter(
        (c) => c.kind === "expense" && c.parentId === null && !taken.has(c.id),
      );
      if (free.length === 0) return NO_CATEGORY_LEFT;
      await editInPlace(ctx, BUDGET_PICK_PROMPT, budgetCategoryKeyboard(free));
      return undefined;
    }

    case "budgetPick": {
      const [categories, { budgets }] = await Promise.all([
        api.listCategories("debit"),
        api.getBudgets(),
      ]);
      const category = categories.find(
        (c) => c.id === action.categoryId && c.kind === "expense" && c.parentId === null,
      );
      if (!category) return TOAST.expired;
      const label = `${category.emoji} ${category.name}`;
      const hasBudget = budgets.some((b) => b.category.id === category.id);
      deps.pending.set({ kind: "budget", categoryId: category.id, label, hasBudget });
      await ctx.reply(budgetAmountPrompt(label, hasBudget));
      return undefined;
    }

    case "billList":
      if (deps.pending.peek()?.kind === "bill") deps.pending.clear();
      await showBills();
      return undefined;

    case "billAdd":
      deps.pending.set({ kind: "bill", billId: null, step: "name", draft: {} });
      await askStep(ctx, "name", []);
      return undefined;

    case "billEdit": {
      const bill = await findBill(action.billId);
      if (!bill) return PLAN_TOAST.billGone;
      await editInPlace(ctx, `${billLine(bill)}\n\nWhat should change?`, billEditKeyboard(bill));
      return undefined;
    }

    case "billField": {
      const bill = await findBill(action.billId);
      if (!bill) return PLAN_TOAST.billGone;
      const step = FIELD_STEP[action.field];
      const months = bill.months ?? [];
      deps.pending.set({ kind: "bill", billId: bill.id, step, draft: { months } });
      await askStep(ctx, step, months);
      return undefined;
    }

    case "billRemove": {
      const removed = await api.removeBill(action.billId);
      await showBills(removed);
      return PLAN_TOAST.removed;
    }

    case "billRestore":
      await api.restoreBill(action.billId);
      await showBills();
      return PLAN_TOAST.restored;

    case "billNotice": {
      const pending = billStep(deps, "notice");
      if (!pending) return BILL_STEP_OVER;
      await editInPlace(ctx, `${BILL_PROMPTS.notice}\n✓ ${noticeLabel(action.days)}`);
      await answer(ctx, pending, { noticeDays: action.days }, deps);
      return undefined;
    }

    case "billNoAmount": {
      const pending = billStep(deps, "amount");
      if (!pending) return BILL_STEP_OVER;
      await editInPlace(ctx, `${BILL_PROMPTS.amount}\n✓ No fixed amount`);
      await answer(ctx, pending, { amountPaise: null }, deps);
      return undefined;
    }

    case "billMonth": {
      const pending = billStep(deps, "months");
      if (!pending) return BILL_STEP_OVER;
      if (action.month === 0) {
        await editInPlace(ctx, `${BILL_PROMPTS.months}\n✓ Every month`);
        await answer(ctx, pending, { months: [] }, deps);
        return undefined;
      }
      const picked = pending.draft.months ?? [];
      const months = picked.includes(action.month)
        ? picked.filter((m) => m !== action.month)
        : [...picked, action.month].sort((a, b) => a - b);
      deps.pending.set({ ...pending, draft: { ...pending.draft, months } });
      await editInPlace(ctx, BILL_PROMPTS.months, monthsKeyboard(months));
      return undefined;
    }

    case "billMonthsDone": {
      const pending = billStep(deps, "months");
      if (!pending) return BILL_STEP_OVER;
      await editInPlace(ctx, BILL_PROMPTS.months);
      await answer(ctx, pending, { months: pending.draft.months ?? [] }, deps);
      return undefined;
    }
  }
}

/** The bill step waiting for this button, or null if it's another one (or none). */
function billStep(deps: HandlerDeps, step: BillStep): BillPending | null {
  const p = deps.pending.peek();
  return p?.kind === "bill" && p.step === step ? p : null;
}

async function askStep(ctx: Context, step: BillStep, months: number[]): Promise<void> {
  const keyboard =
    step === "notice"
      ? noticeKeyboard()
      : step === "amount"
        ? noAmountKeyboard()
        : step === "months"
          ? monthsKeyboard(months)
          : undefined;
  await ctx.reply(`${BILL_PROMPTS[step]}\n/cancel to stop.`, { reply_markup: keyboard });
}

/** A typed value while a budget or bill step waits for one. */
export async function handlePlanInput(
  ctx: Context,
  text: string,
  pending: BudgetPending | BillPending,
  deps: HandlerDeps,
): Promise<void> {
  if (pending.kind === "budget") {
    await budgetInput(ctx, text.trim(), pending, deps);
    return;
  }
  const value = readStep(pending.step, text.trim());
  if (value === null) {
    await ctx.reply(BILL_RETRY[pending.step]);
    return;
  }
  await answer(ctx, pending, value, deps);
}

async function budgetInput(
  ctx: Context,
  text: string,
  pending: BudgetPending,
  deps: HandlerDeps,
): Promise<void> {
  const paise = /^0+$/.test(text) ? 0 : parseAmountToPaise(text);
  if (paise === null) {
    await ctx.reply(BUDGET_AMOUNT_RETRY);
    return;
  }
  try {
    if (paise === 0) {
      await deps.api.removeBudget(pending.categoryId);
    } else {
      const saved = await deps.api.setBudget(pending.categoryId, paise);
      if (saved.kind === "invalid") {
        if (saved.field === "categoryId") {
          deps.pending.clear();
          await ctx.reply(TOAST.expired);
        } else {
          await ctx.reply(`That amount is too large. ${BUDGET_AMOUNT_RETRY}`);
        }
        return;
      }
    }
    deps.pending.clear();
    deps.logger.info({ event: "budget_saved", removed: paise === 0 }, "budget saved");
    const budgets = await deps.api.getBudgets();
    await ctx.reply(`✅ Saved\n${budgetsText(budgets)}`, {
      reply_markup: budgetsKeyboard(budgets),
    });
  } catch (err) {
    deps.logger.error({ event: "budget_api_error", err }, "budget not saved");
    await ctx.reply(PLAN_SAVE_FAILED);
  }
}

/** The typed value for a step, or null if it doesn't fit. */
function readStep(step: BillStep, text: string): BillDraft | null {
  switch (step) {
    case "name":
      return text.length > 0 && text.length <= MAX_NAME_CHARS && !LONG_NUMBER.test(text)
        ? { name: text }
        : null;
    case "day": {
      const m = /^(\d{1,2})(?:st|nd|rd|th)?$/i.exec(text);
      const day = Number(m?.[1]);
      return m && day >= 1 && day <= 31 ? { day } : null;
    }
    case "notice": {
      const days = /^\d{1,2}$/.test(text) ? Number(text) : -1;
      return days >= 0 && days <= 20 ? { noticeDays: days } : null;
    }
    case "amount": {
      if (text === "-") return { amountPaise: null };
      const paise = parseAmountToPaise(text);
      return paise !== null && paise > 0 ? { amountPaise: paise } : null;
    }
    case "months":
      return null;
  }
}

/** Fields the API names when it refuses a bill, and the step that asks for each. */
const STEP_OF_FIELD: Record<string, BillStep> = {
  name: "name",
  day: "day",
  noticeDays: "notice",
  amountPaise: "amount",
  months: "months",
};

/**
 * One step answered. Changing a bill saves at once; adding one asks the next
 * step, and saves after the last.
 */
async function answer(
  ctx: Context,
  pending: BillPending,
  value: BillDraft,
  deps: HandlerDeps,
): Promise<void> {
  const draft = { ...pending.draft, ...value };
  const next = pending.billId === null ? ADD_ORDER[ADD_ORDER.indexOf(pending.step) + 1] : undefined;
  if (next !== undefined) {
    deps.pending.set({ ...pending, step: next, draft });
    await askStep(ctx, next, draft.months ?? []);
    return;
  }

  const months = draft.months?.length ? draft.months : null;
  let saved: Saved<Bill>;
  try {
    if (pending.billId === null) {
      saved = await deps.api.addBill({
        name: draft.name as string,
        day: draft.day as number,
        noticeDays: draft.noticeDays as number,
        amountPaise: draft.amountPaise ?? null,
        months,
      });
    } else {
      saved = await deps.api.updateBill(
        pending.billId,
        changeOf(pending.step, { ...draft, months }),
      );
    }
  } catch (err) {
    if (err instanceof ApiError && (err.code === "not_found" || err.code === "deleted")) {
      deps.pending.clear();
      await ctx.reply(err.code === "deleted" ? PLAN_TOAST.billRemoved : PLAN_TOAST.billGone);
      return;
    }
    deps.logger.error({ event: "bill_api_error", err }, "bill not saved");
    await ctx.reply(PLAN_SAVE_FAILED);
    return;
  }
  if (saved.kind === "invalid") {
    // Ask again for the value the API refused; the rest of the draft stays.
    const step = STEP_OF_FIELD[saved.field] ?? pending.step;
    deps.pending.set({ ...pending, step, draft });
    await ctx.reply(BILL_RETRY[step]);
    if (step !== pending.step || step === "notice" || step === "months")
      await askStep(ctx, step, draft.months ?? []);
    return;
  }
  deps.pending.clear();
  deps.logger.info({ event: "bill_saved", added: pending.billId === null }, "bill saved");
  await ctx.reply(`✅ Saved\n${billLine(saved.value)}`, {
    reply_markup: billsKeyboard([], undefined, true),
  });
}

/** Only the field this step changes. */
function changeOf(
  step: BillStep,
  draft: Omit<BillDraft, "months"> & { months: number[] | null },
): Partial<BillInput> {
  switch (step) {
    case "name":
      return { name: draft.name };
    case "day":
      return { day: draft.day };
    case "notice":
      return { noticeDays: draft.noticeDays };
    case "amount":
      return { amountPaise: draft.amountPaise ?? null };
    case "months":
      return { months: draft.months };
  }
}
