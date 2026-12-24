import { z } from "zod";
import type { AppConfig } from "../config";
import { formatPaise } from "../ledger/money";
import { periodBounds } from "../ledger/periods";
import type { LedgerRepo } from "../ledger/repo";
import { budgetStatuses } from "../notifications";
import type { Bill, PlansRepo } from "../plans";
import { dayOf } from "../reconcile/days";
import { nextDue } from "../reports/schedule";
import { type App, actorOf, idParams, parse } from "./http";
import { budgetDto } from "./notifications";

export interface PlansRouteDeps {
  plans: PlansRepo;
}

const categoryParams = z.strictObject({
  id: z
    .string()
    .regex(/^[1-9][0-9]{0,4}$/)
    .transform(Number),
});

/** Checked again in the repo; this only rejects the wrong shapes. */
const paise = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const budgetBody = z.strictObject({ amountPaise: paise });
const billFields = {
  name: z.string().max(200),
  day: z.number().int(),
  noticeDays: z.number().int(),
  amountPaise: paise.nullable(),
  months: z.array(z.number().int()).max(12).nullable(),
};
const newBillBody = z.strictObject(billFields);
const billPatchBody = z
  .strictObject(billFields)
  .partial()
  .refine((p) => Object.keys(p).length > 0, "nothing to change");

/** Budgets and bills the owner sets in the chat (D-046). */
export function registerPlanRoutes(
  app: App,
  {
    plans,
    repo,
    config,
    now = () => new Date(),
  }: PlansRouteDeps & { repo: LedgerRepo; config: AppConfig; now?: () => Date },
): void {
  const tz = config.ledger.display_timezone;

  /** The owner's own bill name goes to the chat: it's what the reminders show anyway. */
  const billDto = (b: Bill) => ({
    ...b,
    amount: b.amountPaise === null ? null : formatPaise(b.amountPaise),
    nextDue: nextDue(dayOf(now(), tz), b),
  });

  app.get("/v1/budgets", async () => {
    const month = periodBounds("month", now(), tz);
    const statuses = budgetStatuses(await plans.listBudgets(), await repo.summary(month));
    return {
      month: { firstDay: month.firstDay, lastDay: month.lastDay },
      budgets: statuses.map(budgetDto),
    };
  });

  app.put("/v1/budgets/:id", async (req) => {
    const { id } = parse(categoryParams, req.params, "id");
    const { amountPaise } = parse(budgetBody, req.body);
    const b = await plans.setBudget(id, amountPaise, actorOf(req));
    return { ...b, amount: formatPaise(b.amountPaise) };
  });

  app.delete("/v1/budgets/:id", async (req) => {
    const { id } = parse(categoryParams, req.params, "id");
    return { removed: await plans.removeBudget(id, actorOf(req)) };
  });

  app.get("/v1/bills", async () => ({ bills: (await plans.listBills()).map(billDto) }));

  app.post("/v1/bills", async (req, reply) => {
    const body = parse(newBillBody, req.body);
    return reply.code(201).send(billDto(await plans.addBill(body, actorOf(req))));
  });

  app.patch("/v1/bills/:id", async (req) => {
    const { id } = parse(idParams, req.params, "id");
    const patch = parse(billPatchBody, req.body);
    return billDto(await plans.updateBill(id, patch, actorOf(req)));
  });

  app.delete("/v1/bills/:id", async (req) => {
    const { id } = parse(idParams, req.params, "id");
    return billDto(await plans.removeBill(id, actorOf(req)));
  });

  app.post("/v1/bills/:id/restore", async (req) => {
    const { id } = parse(idParams, req.params, "id");
    return billDto(await plans.restoreBill(id, actorOf(req)));
  });
}
