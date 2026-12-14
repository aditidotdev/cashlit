import type { IncomingMessage, ServerResponse } from "node:http";
import type { Logger } from "@cashlit/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest, RawServerDefault } from "fastify";
import { z } from "zod";
import type { AUDIT_ACTORS } from "../db/schema";
import { LedgerError } from "../ledger/repo";

/**
 * Shared HTTP plumbing for the API routes: validation, actor header and error
 * mapping. Error responses never contain what the client sent (D-022).
 */

/** The Fastify instance built in app.ts (it uses the redacting logger). */
export type App = FastifyInstance<
  RawServerDefault,
  IncomingMessage,
  ServerResponse<IncomingMessage>,
  Logger
>;

/** Thrown by `parse` and turned into `400 { error: "invalid", field }`. */
export class ValidationError extends Error {
  constructor(readonly field: string) {
    super(`invalid: ${field}`);
    this.name = "ValidationError";
  }
}

/** Validates input with zod; on failure names the first bad field, never its value. */
export function parse<S extends z.ZodType>(
  schema: S,
  data: unknown,
  fallbackField = "body",
): z.infer<S> {
  const result = schema.safeParse(data);
  if (!result.success) {
    const path = result.error.issues[0]?.path ?? [];
    throw new ValidationError(path.length > 0 ? path.join(".") : fallbackField);
  }
  return result.data;
}

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const idParams = z.object({ id: z.string().regex(UUID) });

const writeActors = [
  "bot",
  "dashboard",
  "script",
] as const satisfies readonly (typeof AUDIT_ACTORS)[number][];
const actorHeader = z.enum(writeActors).optional();

/** Who is making the change, for the audit log: `x-cashlit-actor: bot | dashboard | script`, default `api`. */
export function actorOf(req: FastifyRequest): (typeof AUDIT_ACTORS)[number] {
  return parse(actorHeader, req.headers["x-cashlit-actor"], "x-cashlit-actor") ?? "api";
}

/**
 * Error details safe to log: type, Postgres code and constraint, stack frames.
 * Not the message: drizzle puts query parameters in it.
 */
export function safeErrorInfo(err: unknown): Record<string, unknown> {
  const e = err as {
    name?: string;
    code?: string;
    stack?: string;
    cause?: { code?: string; constraint_name?: string };
  };
  return {
    type: e?.name ?? typeof err,
    code: e?.cause?.code ?? e?.code,
    constraint: e?.cause?.constraint_name,
    frames: e?.stack
      ?.split("\n")
      .slice(1, 8)
      .map((l) => l.trim()),
  };
}

/** Maps every error to a fixed, generic JSON body. */
export function registerErrorHandler(app: App): void {
  app.setErrorHandler((err: unknown, req: FastifyRequest, reply: FastifyReply) => {
    if (err instanceof ValidationError) {
      return reply.code(400).send({ error: "invalid", field: err.field });
    }
    if (err instanceof LedgerError) {
      if (err.code === "not_found") return reply.code(404).send({ error: "not_found" });
      if (err.code === "deleted" || err.code === "reconciled" || err.code === "split") {
        return reply.code(409).send({ error: err.code });
      }
      return reply.code(400).send({ error: "invalid", field: err.field ?? "body" });
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status === 413) return reply.code(413).send({ error: "too_large" });
    if (status === 415) return reply.code(415).send({ error: "unsupported_media_type" });
    if (status !== undefined && status >= 400 && status < 500) {
      // Malformed JSON and the like. Fastify's own message can quote the body, so it's not sent.
      return reply.code(400).send({ error: "bad_request" });
    }
    req.log.error({ event: "unhandled_error", error: safeErrorInfo(err) }, "request failed");
    return reply.code(500).send({ error: "internal" });
  });

  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: "not_found" }));
}
