import type { Logger } from "@cashlit/shared";
import Fastify from "fastify";
import { isValidBearer } from "./auth";
import { type ExportRouteDeps, registerExportRoutes } from "./routes/export";
import { registerErrorHandler } from "./routes/http";
import {
  INGEST_PATHS,
  type IngestRouteDeps,
  registerIngestRoutes,
  registerIssueRoutes,
} from "./routes/ingest";
import { type LedgerRouteDeps, registerLedgerRoutes } from "./routes/ledger";
import { type NotificationRouteDeps, registerNotificationRoutes } from "./routes/notifications";
import { type ReconcileRouteDeps, registerReconcileRoutes } from "./routes/reconcile";
import type { StatusRepo } from "./status";

export interface AppDeps {
  logger: Logger;
  internalToken: string;
  statusRepo: StatusRepo;
  ledger: LedgerRouteDeps;
  exports: Omit<ExportRouteDeps, "repo" | "now">;
  reconcile: ReconcileRouteDeps;
  notifications: NotificationRouteDeps;
  /** token undefined: the phone's route doesn't exist. */
  ingest: Omit<IngestRouteDeps, "token"> & { token: string | undefined };
}

/** Routes that don't need the bearer token. Everything else does. */
const PUBLIC_ROUTES = new Set(["/v1/health"]);

export function buildApp(deps: AppDeps) {
  const app = Fastify({
    loggerInstance: deps.logger,
    bodyLimit: 64 * 1024,
    return503OnClosing: true,
  });

  app.addHook("onRequest", async (req, reply) => {
    const route = req.routeOptions.url;
    if (route && PUBLIC_ROUTES.has(route)) return;
    // The phone's token opens the phone's route and nothing else, and no other token opens it.
    const isIngest = route !== undefined && INGEST_PATHS.includes(route);
    const token = isIngest ? deps.ingest.token : deps.internalToken;
    if (token === undefined || !isValidBearer(req.headers.authorization, token)) {
      req.log.warn({ event: "auth_rejected", route: route ?? "unknown" }, "rejected request");
      return reply.code(401).send({ error: "unauthorized" });
    }
  });

  registerErrorHandler(app);

  app.get("/v1/health", async () => ({ status: "ok" }));

  app.get("/v1/status", async (req, reply) => {
    try {
      const info = await deps.statusRepo.getStatus();
      return {
        status: "ok",
        db: "ok",
        schemaVersion: info.schemaVersion,
        dbTimeUtc: info.dbTime.toISOString(),
      };
    } catch (err) {
      req.log.error({ event: "status_db_error", err }, "database check failed");
      return reply.code(503).send({ status: "degraded", db: "down" });
    }
  });

  registerLedgerRoutes(app, {
    ...deps.ledger,
    afterChange: () => deps.reconcile.reconciler.settle(),
  });
  registerExportRoutes(app, { ...deps.exports, repo: deps.ledger.repo, now: deps.ledger.now });
  registerReconcileRoutes(app, {
    ...deps.reconcile,
    config: deps.ledger.config,
    now: deps.ledger.now,
  });
  registerNotificationRoutes(app, { ...deps.notifications, now: deps.ledger.now });
  const { token, screenshots } = deps.ingest;
  registerIssueRoutes(app, screenshots);
  if (token !== undefined) registerIngestRoutes(app, { token, screenshots });

  return app;
}
