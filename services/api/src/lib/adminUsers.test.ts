import {
  authTokens,
  createDb,
  households,
  householdInvites,
  sessions,
  users,
} from '@pairflix/db';
import { env } from 'cloudflare:workers';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { newId, randomToken } from './id';
import {
  deleteUser,
  forcePasswordReset,
  resendVerification,
  resetPassword,
} from './adminUsers';
import { hashToken } from './crypto';
import { failWritesTo } from '../test/test-helpers';

const db = createDb(env.DB);

let seq = 0;

const makeUser = async (): Promise<string> => {
  seq += 1;
  const id = `user_admin_${seq}`;
  const now = new Date();
  await db.insert(users).values({
    id,
    username: `adminuser_${seq}`,
    email: `admin_${seq}@example.com`,
    passwordHash: 'x',
    createdAt: now,
    updatedAt: now,
  });
  return id;
};

const makeHousehold = async (): Promise<string> => {
  seq += 1;
  const id = `hh_admin_${seq}`;
  const now = new Date();
  await db
    .insert(households)
    .values({ id, name: id, createdAt: now, updatedAt: now });
  return id;
};

describe('deleteUser', () => {
  it('deletes a user who sent a household invite, cascading the invite', async () => {
    const inviter = await makeUser();
    const householdId = await makeHousehold();
    const inviteId = newId('invite');
    const now = new Date();
    await db.insert(householdInvites).values({
      id: inviteId,
      householdId,
      token: randomToken(),
      invitedBy: inviter,
      expiresAt: new Date(now.getTime() + 60_000),
      createdAt: now,
    });

    const deleted = await deleteUser(db, inviter);

    expect(deleted).toBe(true);
    const remainingInvites = await db
      .select({ id: householdInvites.id })
      .from(householdInvites)
      .where(eq(householdInvites.id, inviteId));
    expect(remainingInvites).toHaveLength(0);
  });
});

describe('resendVerification', () => {
  it('stores only the hash of the returned verify-email token', async () => {
    const userId = await makeUser();

    const result = await resendVerification(db, userId);
    if (typeof result === 'string') throw new Error(`unexpected ${result}`);

    const rows = await db
      .select({ id: authTokens.id })
      .from(authTokens)
      .where(
        and(
          eq(authTokens.userId, userId),
          eq(authTokens.purpose, 'verify_email')
        )
      );
    expect(rows).toEqual([{ id: await hashToken(result.token) }]);
  });
});

const addSession = async (userId: string): Promise<void> => {
  const now = Date.now();
  await db.insert(sessions).values({
    id: await hashToken(randomToken()),
    userId,
    expiresAt: new Date(now + 60_000),
    createdAt: new Date(now),
  });
};

const verifyEmailTokenIds = async (userId: string): Promise<string[]> =>
  (
    await db
      .select({ id: authTokens.id })
      .from(authTokens)
      .where(
        and(
          eq(authTokens.userId, userId),
          eq(authTokens.purpose, 'verify_email')
        )
      )
  ).map(row => row.id);

const sessionCount = async (userId: string): Promise<number> =>
  (
    await db
      .select({ id: sessions.id })
      .from(sessions)
      .where(eq(sessions.userId, userId))
  ).length;

describe('resendVerification atomicity', () => {
  it('keeps the earlier link when the new one cannot be stored', async () => {
    const userId = await makeUser();
    const first = await resendVerification(db, userId);
    if (typeof first === 'string') throw new Error(`unexpected ${first}`);
    await failWritesTo('auth_tokens', 'INSERT');

    await expect(resendVerification(db, userId)).rejects.toThrow();

    expect(await verifyEmailTokenIds(userId)).toEqual([
      await hashToken(first.token),
    ]);
  });
});

describe('resetPassword', () => {
  it('sets a new password and signs the user out everywhere', async () => {
    const userId = await makeUser();
    await addSession(userId);

    const result = await resetPassword(db, userId);

    expect(result?.newPassword).toHaveLength(16);
    expect(await sessionCount(userId)).toBe(0);
  });

  it('keeps the old password when the sessions cannot be revoked', async () => {
    const userId = await makeUser();
    await addSession(userId);
    await failWritesTo('sessions', 'DELETE');

    await expect(resetPassword(db, userId)).rejects.toThrow();

    const user = await db
      .select({ passwordHash: users.passwordHash })
      .from(users)
      .where(eq(users.id, userId))
      .get();
    expect(user?.passwordHash).toBe('x');
    expect(await sessionCount(userId)).toBe(1);
  });
});

describe('forcePasswordReset', () => {
  it('issues no link and leaves the account alone when the sessions cannot be revoked', async () => {
    const userId = await makeUser();
    await addSession(userId);
    await failWritesTo('sessions', 'DELETE');

    await expect(forcePasswordReset(db, userId)).rejects.toThrow();

    const user = await db
      .select({ passwordResetRequired: users.passwordResetRequired })
      .from(users)
      .where(eq(users.id, userId))
      .get();
    expect(user?.passwordResetRequired).toBe(false);
    const resetTokens = await db
      .select({ id: authTokens.id })
      .from(authTokens)
      .where(
        and(
          eq(authTokens.userId, userId),
          eq(authTokens.purpose, 'password_reset')
        )
      );
    expect(resetTokens).toHaveLength(0);
    expect(await sessionCount(userId)).toBe(1);
  });
});
