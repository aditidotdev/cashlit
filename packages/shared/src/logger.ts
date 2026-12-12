import pino, { type Logger, type LoggerOptions } from "pino";
import { getRedactor } from "./redact";

export type { Logger } from "pino";

/**
 * Structured JSON logger. Every message string, merged object and child
 * binding passes through the redactor before it is written, so callers
 * can't forget to redact.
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
    },
    hooks: {
      logMethod(args, method) {
        const safe = args.map((arg) => redactor.redactValue(arg));
        return method.apply(this, safe as Parameters<typeof method>);
      },
    },
  };
  return options.destination ? pino(config, options.destination) : pino(config);
}
