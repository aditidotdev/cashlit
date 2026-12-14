/**
 * What the bot is waiting for the user to type next (e.g. a new amount after
 * tapping Edit → Amount). One slot is enough for a single-user bot. It lives in
 * memory, so a restart just forgets it: the next message is then a normal quick log.
 */

export type EditKind = "amount" | "note" | "date" | "split";

export type PendingData =
  | {
      kind: EditKind;
      txId: string;
      /** The confirmation message to refresh once the value is saved. */
      chatId: number;
      messageId: number;
    }
  /** The address /export should send to. */
  | { kind: "email" };

export type Pending = PendingData & { expiresAt: number };

export const PENDING_TTL_MS = 5 * 60 * 1000;

export class PendingInput {
  private slot: Pending | null = null;

  constructor(private readonly clock: () => number = Date.now) {}

  set(p: PendingData): void {
    this.slot = { ...p, expiresAt: this.clock() + PENDING_TTL_MS };
  }

  /** The current entry if it hasn't expired (expired entries are dropped). */
  peek(): Pending | null {
    if (this.slot && this.slot.expiresAt <= this.clock()) this.slot = null;
    return this.slot;
  }

  /** Clears the slot; returns whether anything was waiting. */
  clear(): boolean {
    const had = this.peek() !== null;
    this.slot = null;
    return had;
  }
}
