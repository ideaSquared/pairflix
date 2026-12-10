import { authTokens, type Database } from '@pairflix/db';
import { and, eq, inArray, isNull } from 'drizzle-orm';

/** Statement (not yet run) that consumes every unredeemed reset / email-change link for a user.
 * Run it in the same `db.batch` as the password write, so a link emailed before the change can't
 * be redeemed afterwards and the two commit together. */
export const invalidateRecoveryTokens = (db: Database, userId: string) =>
  db
    .update(authTokens)
    .set({ consumedAt: new Date() })
    .where(
      and(
        eq(authTokens.userId, userId),
        inArray(authTokens.purpose, ['password_reset', 'change_email']),
        isNull(authTokens.consumedAt)
      )
    );
