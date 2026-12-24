import { and, eq, sql } from "drizzle-orm";
import type { FieldCipher } from "./crypto";
import type { Db } from "./db/client";
import { auditLog, userSettings } from "./db/schema";
import type { Actor } from "./ledger/repo";
import type { UserScope } from "./users";

/**
 * Small encrypted settings store. Today it holds one value: where /export
 * sends the CSV. The address is personal data, so it's encrypted (D-016).
 */

const EXPORT_EMAIL = "export_email";
const PURPOSE = "user_settings.value";

export interface SettingsRepo {
  getExportEmail(): Promise<string | null>;
  setExportEmail(email: string, actor: Actor): Promise<void>;
}

/** "rohit.k@gmail.com" → "r***@gmail.com": enough to recognise, not to reuse. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf("@");
  if (at < 1) return "***";
  return `${email[0]}***${email.slice(at)}`;
}

/** `user`'s settings only (D-047). */
export function createSettingsRepo(db: Db, cipher: FieldCipher, user: UserScope): SettingsRepo {
  const exportEmail = () =>
    and(eq(userSettings.userId, user()), eq(userSettings.key, EXPORT_EMAIL));
  return {
    async getExportEmail() {
      const [row] = await db
        .select({ valueEnc: userSettings.valueEnc })
        .from(userSettings)
        .where(exportEmail());
      return row ? cipher.decrypt(row.valueEnc, PURPOSE) : null;
    },

    async setExportEmail(email, actor) {
      await db.transaction(async (tx) => {
        const [before] = await tx.select().from(userSettings).where(exportEmail()).for("update");
        const [after] = await tx
          .insert(userSettings)
          .values({ userId: user(), key: EXPORT_EMAIL, valueEnc: cipher.encrypt(email, PURPOSE) })
          .onConflictDoUpdate({
            target: [userSettings.userId, userSettings.key],
            set: { valueEnc: sql`excluded.value_enc`, updatedAt: sql`now()` },
          })
          .returning();
        // Audit holds ciphertext only, like every other audit entry.
        await tx.insert(auditLog).values({
          userId: user(),
          entityType: "setting",
          entityId: EXPORT_EMAIL,
          action: before ? "update" : "create",
          actor,
          before: before ?? null,
          after: after ?? null,
        });
      });
    },
  };
}
