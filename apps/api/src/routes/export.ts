import { z } from "zod";
import { buildCsv, exportFilename } from "../ledger/export";
import type { LedgerRepo } from "../ledger/repo";
import type { Mailer } from "../mailer";
import { maskEmail, type SettingsRepo } from "../settings";
import { type App, actorOf, parse, safeErrorInfo, UUID } from "./http";

export interface ExportRouteDeps {
  repo: LedgerRepo;
  settings: SettingsRepo;
  /** null when SMTP isn't configured in .env. */
  mailer: Mailer | null;
  now?: () => Date;
}

const emailBody = z.strictObject({ email: z.email().max(254) });
const deleteAllBody = z.strictObject({ confirm: z.literal("DELETE ALL") });
const restoreAllBody = z.strictObject({ batchId: z.string().regex(UUID) });

const dayLabel = new Intl.DateTimeFormat("en-IN", {
  timeZone: "Asia/Kolkata",
  day: "numeric",
  month: "short",
  year: "numeric",
});

/** Export by email, the export address, entry count, and delete-all with its undo. */
export function registerExportRoutes(app: App, deps: ExportRouteDeps): void {
  const now = deps.now ?? (() => new Date());

  app.get("/v1/settings/export-email", async () => {
    const email = await deps.settings.getExportEmail();
    return { email: email ? maskEmail(email) : null };
  });

  app.put("/v1/settings/export-email", async (req) => {
    const { email } = parse(emailBody, req.body);
    await deps.settings.setExportEmail(email, actorOf(req));
    return { email: maskEmail(email) };
  });

  app.post("/v1/export", async (req, reply) => {
    const to = await deps.settings.getExportEmail();
    if (!to) return reply.code(409).send({ error: "no_export_email" });
    if (!deps.mailer) return reply.code(503).send({ error: "email_not_configured" });

    const [rows, categories] = await Promise.all([
      deps.repo.exportRows(),
      deps.repo.listCategories(),
    ]);
    const at = now();
    try {
      await deps.mailer.sendExport({
        to,
        filename: exportFilename(at),
        csv: buildCsv(rows, categories),
        rows: rows.length,
        dateLabel: dayLabel.format(at),
      });
    } catch (err) {
      // SMTP errors can quote addresses; log only the safe parts.
      req.log.error(
        { event: "export_email_failed", error: safeErrorInfo(err) },
        "export email failed",
      );
      return reply.code(502).send({ error: "email_failed" });
    }
    req.log.info({ event: "export_sent", rows: rows.length }, "export emailed");
    return { rows: rows.length, to: maskEmail(to) };
  });

  app.get("/v1/transactions/count", async () => ({ count: await deps.repo.countActive() }));

  app.post("/v1/delete-all", async (req) => {
    parse(deleteAllBody, req.body);
    return deps.repo.softDeleteAll(actorOf(req));
  });

  app.post("/v1/restore-all", async (req) => {
    const { batchId } = parse(restoreAllBody, req.body);
    return deps.repo.restoreAll(batchId, actorOf(req));
  });
}
