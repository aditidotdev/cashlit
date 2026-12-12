import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";

/**
 * Node tries IPv6 and IPv4 in parallel ("happy eyeballs") and gives each
 * connection attempt only 250 ms. On the home network IPv6 has no route and
 * the IPv4 handshake to api.telegram.org can take longer than 250 ms, so
 * about 1 in 12 requests failed with ETIMEDOUT. 2 s per attempt fixed it
 * (25/25 vs 23/25 in testing). Call once at process start.
 */
export const CONNECT_ATTEMPT_TIMEOUT_MS = 2000;

export function configureOutboundNetwork(): void {
  setDefaultAutoSelectFamilyAttemptTimeout(CONNECT_ATTEMPT_TIMEOUT_MS);
}
