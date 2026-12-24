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
import { type PlansRouteDeps, registerPlanRoutes } from "./routes/plans";
import { type ReconcileRouteDeps, registerReconcileRoutes } from "./routes/reconcile";
import type { StatusRepo } from "./status";
import { runAsUser, type UsersRepo } from "./users";

export interface AppDeps {
  logger: Logger;
  internalToken: string;
  statusRepo: StatusRepo;
  ledger: LedgerRouteDeps;
  exports: Omit<ExportRouteDeps, "repo" | "now">;
  reconcile: ReconcileRouteDeps;
  notifications: NotificationRouteDeps;
  plans: PlansRouteDeps;
  /** Who a request is for (D-047). */
  users: Pick<UsersRepo, "idForTelegram" | "idForIngestToken">;
  /** enabled false: the phone's route doesn't exist. */
  ingest: IngestRouteDeps & { enabled: boolean };
}

/** Routes that don't need the bearer token. Everything else does. */
const PUBLIC_ROUTES = new Set(["/v1/health"]);
/** Routes about the server, not about anyone's money: they need the token but no user. */
const SERVER_ROUTES = new Set(["/v1/status"]);
/** The bot names the Telegram user it is acting for. */
const USER_HEADER = "x-cashlit-user";
const TELEGRAM_ID = /^[1-9][0-9]{0,15}$/;

declare module "fastify" {
  interface FastifyRequest {
    /** The user this request is for; set before the body is read. */
    userId?: string;
  }
}

export function buildApp(deps: AppDeps) {
  const app = Fastify({
    loggerInstance: deps.logger,
    bodyLimit: 64 * 1024,
    return503OnClosing: true,
  });

  app.addHook("onRequest", async (req, reply) => {
    const route = req.routeOptions.url;
    if (route && PUBLIC_ROUTES.has(route)) return;
    const reject = () => {
      req.log.warn({ event: "auth_rejected", route: route ?? "unknown" }, "rejected request");
      return reply.code(401).send({ error: "unauthorized" });
    };

    // The phone's token opens the phone's route and nothing else, and no other token
    // opens it. Each user has their own: the token says whose screenshot it is.
    if (route !== undefined && INGEST_PATHS.includes(route)) {
      const header = req.headers.authorization;
      const token = header?.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
      const userId = token.length >= 32 ? await deps.users.idForIngestToken(token) : null;
      if (userId === null) return reject();
      req.userId = userId;
      return;
    }

    if (!isValidBearer(req.headers.authorization, deps.internalToken)) return reject();
    // No such route: the not-found handler answers, and it reads no data.
    if (route === undefined || SERVER_ROUTES.has(route)) return;
    // Only the bot holds the internal token, and it names the Telegram user who wrote.
    const named = req.headers[USER_HEADER];
    const userId =
      typeof named === "string" && TELEGRAM_ID.test(named)
        ? await deps.users.idForTelegram(Number(named))
        : null;
    if (userId === null) {
      req.log.warn({ event: "user_rejected", route: route ?? "unknown" }, "unknown user");
      return reply.code(403).send({ error: "unknown_user" });
    }
    req.userId = userId;
  });

  // Everything the handler does runs as that user: every query filters on them,
  // and one without a user throws (see users.ts).
  app.addHook("preHandler", (req, _reply, done) => {
    if (req.userId === undefined) return done();
    runAsUser(req.userId, done);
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
  registerPlanRoutes(app, {
    ...deps.plans,
    repo: deps.ledger.repo,
    config: deps.ledger.config,
    now: deps.ledger.now,
  });
  const { enabled, screenshots } = deps.ingest;
  registerIssueRoutes(app, screenshots);
  if (enabled) registerIngestRoutes(app, { screenshots });

  return app;
}
