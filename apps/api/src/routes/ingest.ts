import { ParserUnavailable } from "../ingest/parser";
import type { IngestResult, ScreenshotIngest } from "../ingest/screenshot";
import { type App, actorOf, idParams, parse, ValidationError } from "./http";

/**
 * The one route the phone can reach through Tailscale (D-042). Each user has
 * their own token, checked in app.ts before the body is read (D-047). `tailscale serve` may add a
 * slash at the end, so both spellings exist.
 */
const PATH = "/v1/ingest/screenshot";
export const INGEST_PATHS: readonly string[] = [PATH, `${PATH}/`];

export interface IngestRouteDeps {
  screenshots: ScreenshotIngest;
}

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff]);
const STATUS: Record<IngestResult["result"], number> = { saved: 201, duplicate: 200, review: 202 };

const startsWith = (data: Buffer, magic: Buffer) => data.subarray(0, magic.length).equals(magic);

/** Answers say what happened, never what was read: the phone may show or keep them. */
export function registerIngestRoutes(app: App, { screenshots }: IngestRouteDeps): void {
  // Its own scope: no other route accepts images, and this one accepts nothing else.
  app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser(
      ["image/png", "image/jpeg"],
      { parseAs: "buffer" },
      (_req, body, done) => done(null, body),
    );
    for (const url of INGEST_PATHS) {
      scope.post(url, { bodyLimit: MAX_IMAGE_BYTES }, async (req, reply) => {
        const image = req.body;
        if (!Buffer.isBuffer(image) || image.length === 0) throw new ValidationError("image");
        if (!startsWith(image, PNG) && !startsWith(image, JPEG)) {
          return reply.code(415).send({ error: "unsupported_media_type" });
        }
        try {
          const result = await screenshots.ingest(image, actorOf(req));
          req.log.info({ event: "screenshot_ingest", ...result }, "screenshot handled");
          return reply.code(STATUS[result.result]).send(result);
        } catch (err) {
          if (!(err instanceof ParserUnavailable)) throw err;
          req.log.error({ event: "screenshot_parser_failed", reason: err.code }, "not handled");
          return reply.code(503).send({ error: err.code });
        }
      });
    }
  });
}

/** Closing an unreadable screenshot in /review. Uses the normal API token. */
export function registerIssueRoutes(app: App, screenshots: Pick<ScreenshotIngest, "dismiss">) {
  app.post("/v1/review/issues/:id/dismiss", async (req) => {
    const { id } = parse(idParams, req.params, "id");
    return screenshots.dismiss(id, actorOf(req));
  });
}
