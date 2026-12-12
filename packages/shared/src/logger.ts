import pino, { type Logger, type LoggerOptions } from "pino";
import { getRedactor } from "./redact";

export type { Logger } from "pino";

/** Keys handled by serializers below (they redact their own output). */
const SERIALIZED_KEYS = new Set(["req", "res", "err"]);

interface RequestLike {
  method?: string;
  url?: string;
  ip?: string;
  socket?: { remoteAddress?: string };
}

/**
 * Structured JSON logger with redaction that callers can't forget:
 * - message strings: redacted in the logMethod hook
 * - merged objects: redacted in formatters.log (except req/res/err)
 * - req/res/err: minimal serializers whose output is redacted
 * - base bindings: redacted in formatters.bindings
 * - child() bindings: pino skips formatters.bindings for children, so child() is
 *   wrapped below (inherited by grandchildren through the prototype chain)
 */
export function createLogger(
  service: string,
  options: { level?: string; destination?: pino.DestinationStream } = {},
): Logger {
  const redactor = getRedactor();
  const config: LoggerOptions = {
    level: options.level ?? process.env.LOG_LEVEL ?? "info",
    base: { service },
    timestamp: pino.stdTimeFunctions.isoTime, // UTC ISO-8601
    formatters: {
      level: (label) => ({ level: label }),
      bindings: (bindings) => redactor.redactValue(bindings),
      log: (obj) => {
        const out: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(obj)) {
          out[key] = SERIALIZED_KEYS.has(key) ? value : redactor.redactValue({ [key]: value })[key];
        }
        return out;
      },
    },
    serializers: {
      req: (req: RequestLike) =>
        redactor.redactValue({
          method: req.method,
          url: req.url,
          remoteAddress: req.ip ?? req.socket?.remoteAddress,
        }),
      res: (res: { statusCode?: number }) => ({ statusCode: res.statusCode }),
      err: (err: Error) => redactor.redactValue(pino.stdSerializers.err(err)),
    },
    hooks: {
      logMethod(args, method) {
        const safe = args.map((arg) =>
          typeof arg === "string" ? redactor.redactString(arg) : arg,
        );
        return method.apply(this, safe as Parameters<typeof method>);
      },
    },
  };
  const logger = options.destination ? pino(config, options.destination) : pino(config);
  const originalChild = logger.child;
  // A plain function (not bound): `this` is whichever logger child() was called on.
  logger.child = function (this: Logger, bindings, childOptions) {
    return originalChild.call(this, redactor.redactValue(bindings), childOptions);
  } as typeof logger.child;
  return logger;
}
