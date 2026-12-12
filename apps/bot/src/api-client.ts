import { z } from "zod";

const statusSchema = z.object({
  status: z.literal("ok"),
  db: z.literal("ok"),
  schemaVersion: z.string().nullable(),
  dbTimeUtc: z.string(),
});

export type ApiStatus = z.infer<typeof statusSchema>;

export interface ApiClient {
  getStatus(): Promise<ApiStatus>;
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly statusCode?: number,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** The bot's only way to reach data: the API. It never talks to the database. */
export function createApiClient(opts: {
  baseUrl: string;
  token: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}): ApiClient {
  const fetchFn = opts.fetchFn ?? fetch;
  const base = opts.baseUrl.replace(/\/+$/, "");

  async function get<T>(path: string, schema: z.ZodType<T>): Promise<T> {
    let res: Response;
    try {
      res = await fetchFn(`${base}${path}`, {
        headers: { authorization: `Bearer ${opts.token}`, accept: "application/json" },
        signal: AbortSignal.timeout(opts.timeoutMs ?? 5000),
      });
    } catch (err) {
      throw new ApiError(`API unreachable: ${(err as Error).name}`);
    }
    if (!res.ok) throw new ApiError(`API returned ${res.status}`, res.status);
    const parsed = schema.safeParse(await res.json());
    if (!parsed.success) throw new ApiError("API returned an unexpected response");
    return parsed.data;
  }

  return {
    getStatus: () => get("/v1/status", statusSchema),
  };
}
