import {
  createDb,
  householdInvites,
  householdMembers,
  households,
  users,
} from '@pairflix/db';
import { env } from 'cloudflare:workers';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import {
  acceptInvite,
  createForOwner,
  createInvite,
  InviteInvalidError,
  isMember,
  isOwner,
  listForUser,
} from './household';
import { hashToken } from './crypto';
import { MAX_OWNED_HOUSEHOLDS } from './entitlements';
import { newId, randomToken } from './id';
import { failWritesTo } from '../test/test-helpers';

const db = createDb(env.DB);

/** `createForOwner` for an owner known to be under the cap. */
const createOwned = async (ownerUserId: string, name: string | null) => {
  const household = await createForOwner(db, ownerUserId, name);
  if (!household) throw new Error('household limit reached');
  return household;
};

let seq = 0;
const makeUser = async (): Promise<string> => {
  seq += 1;
  const id = `user_hh_${seq}`;
  const now = new Date();
  await db.insert(users).values({
    id,
    username: `hhuser_${seq}`,
    email: `hh_${seq}@example.com`,
    passwordHash: 'x',
    createdAt: now,
    updatedAt: now,
  });
  return id;
};

describe('isMember / isOwner', () => {
  it('distinguishes owners, plain members, and outsiders', async () => {
    const owner = await makeUser();
    const member = await makeUser();
    const outsider = await makeUser();
    const { id: householdId } = await createOwned(owner, 'Home');
    const invite = await createInvite(db, householdId, owner, null);
    await acceptInvite(db, invite.token, member);

    expect(await isMember(db, householdId, owner)).toBe(true);
    expect(await isOwner(db, householdId, owner)).toBe(true);
    expect(await isMember(db, householdId, member)).toBe(true);
    expect(await isOwner(db, householdId, member)).toBe(false);
    expect(await isMember(db, householdId, outsider)).toBe(false);
    expect(await isOwner(db, householdId, outsider)).toBe(false);
  });
});

describe('createForOwner', () => {
  it('creates the household with the caller as its sole owner', async () => {
    const owner = await makeUser();
    const summary = await createOwned(owner, 'Movie Night');
    expect(summary).toMatchObject({
      name: 'Movie Night',
      role: 'owner',
      memberCount: 1,
    });
    expect(await isOwner(db, summary.id, owner)).toBe(true);
  });

  it('returns null and writes nothing once the owner is at the cap', async () => {
    const owner = await makeUser();
    await Promise.all(
      Array.from({ length: MAX_OWNED_HOUSEHOLDS }, () =>
        createOwned(owner, null)
      )
    );

    expect(await createForOwner(db, owner, 'One too many')).toBeNull();
    const rows = await db
      .select({ name: households.name })
      .from(households)
      .innerJoin(
        householdMembers,
        eq(householdMembers.householdId, households.id)
      )
      .where(eq(householdMembers.userId, owner));
    expect(rows).toHaveLength(MAX_OWNED_HOUSEHOLDS);
    expect(rows.map(r => r.name)).not.toContain('One too many');
  });

  it('lets concurrent creates by one owner reach the cap but never pass it', async () => {
    const owner = await makeUser();
    const results = await Promise.all(
      Array.from({ length: MAX_OWNED_HOUSEHOLDS + 3 }, () =>
        createForOwner(db, owner, null)
      )
    );

    expect(results.filter(r => r !== null)).toHaveLength(MAX_OWNED_HOUSEHOLDS);
    const owned = await db
      .select({ householdId: householdMembers.householdId })
      .from(householdMembers)
      .where(
        and(
          eq(householdMembers.userId, owner),
          eq(householdMembers.role, 'owner')
        )
      );
    expect(owned).toHaveLength(MAX_OWNED_HOUSEHOLDS);
  });

  it('does not count households the user only joined toward the cap', async () => {
    const owner = await makeUser();
    const member = await makeUser();
    const joined = await createOwned(owner, null);
    await acceptInvite(
      db,
      (await createInvite(db, joined.id, owner, null)).token,
      member
    );
    await Promise.all(
      Array.from({ length: MAX_OWNED_HOUSEHOLDS - 1 }, () =>
        createOwned(member, null)
      )
    );

    expect(await createForOwner(db, member, null)).not.toBeNull();
    expect(await createForOwner(db, member, null)).toBeNull();
  });
});

describe('listForUser', () => {
  it('reflects each membership role and the household member count', async () => {
    const owner = await makeUser();
    const member = await makeUser();
    const loner = await makeUser();
    const { id: householdId } = await createOwned(owner, 'Home');
    const invite = await createInvite(db, householdId, owner, null);
    await acceptInvite(db, invite.token, member);

    const ownerView = await listForUser(db, owner);
    expect(ownerView).toHaveLength(1);
    expect(ownerView[0]).toMatchObject({
      id: householdId,
      role: 'owner',
      memberCount: 2,
    });

    const memberView = await listForUser(db, member);
    expect(memberView[0]).toMatchObject({
      id: householdId,
      role: 'member',
      memberCount: 2,
    });

    expect(await listForUser(db, loner)).toEqual([]);
  });
});

describe('createInvite', () => {
  it('stores only the hash of the invite token, and the hash alone cannot be accepted', async () => {
    const owner = await makeUser();
    const joiner = await makeUser();
    const { id: householdId } = await createOwned(owner, null);
    const invite = await createInvite(db, householdId, owner, null);

    const row = await db
      .select()
      .from(householdInvites)
      .where(eq(householdInvites.id, invite.id))
      .get();
    expect(row?.token).toBe(await hashToken(invite.token));
    expect(row?.token).not.toBe(invite.token);

    await expect(
      acceptInvite(db, row?.token ?? '', joiner)
    ).rejects.toBeInstanceOf(InviteInvalidError);
    expect(await isMember(db, householdId, joiner)).toBe(false);
  });
});

describe('acceptInvite', () => {
  it('adds the user as a member and marks the invite consumed', async () => {
    const owner = await makeUser();
    const joiner = await makeUser();
    const { id: householdId } = await createOwned(owner, null);
    const invite = await createInvite(db, householdId, owner, null);

    const result = await acceptInvite(db, invite.token, joiner);
    expect(result.householdId).toBe(householdId);
    expect(await isMember(db, householdId, joiner)).toBe(true);

    const row = await db
      .select()
      .from(householdInvites)
      .where(eq(householdInvites.id, invite.id))
      .get();
    expect(row?.acceptedAt).not.toBeNull();
    expect(row?.acceptedBy).toBe(joiner);
  });

  it('is idempotent for a user who already belongs to the household', async () => {
    const owner = await makeUser();
    const { id: householdId } = await createOwned(owner, null);
    const invite = await createInvite(db, householdId, owner, null);

    await acceptInvite(db, invite.token, owner);

    const memberships = await db
      .select()
      .from(householdMembers)
      .where(
        and(
          eq(householdMembers.householdId, householdId),
          eq(householdMembers.userId, owner)
        )
      );
    expect(memberships).toHaveLength(1);
    // onConflictDoNothing must not downgrade the existing owner row to a plain member.
    expect(await isOwner(db, householdId, owner)).toBe(true);
  });

  it('admits exactly one of two concurrent accepts of one invite by different users', async () => {
    const owner = await makeUser();
    const first = await makeUser();
    const second = await makeUser();
    const { id: householdId } = await createOwned(owner, null);
    const invite = await createInvite(db, householdId, owner, null);

    const results = await Promise.allSettled([
      acceptInvite(db, invite.token, first),
      acceptInvite(db, invite.token, second),
    ]);

    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.filter(r => r.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toBeInstanceOf(InviteInvalidError);
    const joined = [
      await isMember(db, householdId, first),
      await isMember(db, householdId, second),
    ];
    expect(joined.filter(Boolean)).toHaveLength(1);
    const row = await db
      .select()
      .from(householdInvites)
      .where(eq(householdInvites.id, invite.id))
      .get();
    expect(row?.acceptedBy).toBe(joined[0] ? first : second);
  });

  it('rejects a second accept of an already accepted invite', async () => {
    const owner = await makeUser();
    const first = await makeUser();
    const second = await makeUser();
    const { id: householdId } = await createOwned(owner, null);
    const invite = await createInvite(db, householdId, owner, null);
    await acceptInvite(db, invite.token, first);

    await expect(acceptInvite(db, invite.token, second)).rejects.toBeInstanceOf(
      InviteInvalidError
    );
    expect(await isMember(db, householdId, second)).toBe(false);
  });

  it('leaves the invite unaccepted when the membership cannot be saved', async () => {
    const owner = await makeUser();
    const joiner = await makeUser();
    const { id: householdId } = await createOwned(owner, null);
    const invite = await createInvite(db, householdId, owner, null);
    await failWritesTo('household_members', 'INSERT');

    await expect(acceptInvite(db, invite.token, joiner)).rejects.toThrow();

    expect(await isMember(db, householdId, joiner)).toBe(false);
    const row = await db
      .select()
      .from(householdInvites)
      .where(eq(householdInvites.id, invite.id))
      .get();
    expect(row?.acceptedAt).toBeNull();
    expect(row?.acceptedBy).toBeNull();
  });

  it('throws InviteInvalidError for unknown and expired tokens', async () => {
    const owner = await makeUser();
    const joiner = await makeUser();
    const { id: householdId } = await createOwned(owner, null);

    await expect(
      acceptInvite(db, 'nonexistent-token', joiner)
    ).rejects.toBeInstanceOf(InviteInvalidError);

    const token = randomToken();
    const now = new Date();
    await db.insert(householdInvites).values({
      id: newId('invite'),
      householdId,
      token: await hashToken(token),
      invitedEmail: null,
      invitedBy: owner,
      expiresAt: new Date(now.getTime() - 60_000),
      createdAt: now,
    });
    await expect(acceptInvite(db, token, joiner)).rejects.toBeInstanceOf(
      InviteInvalidError
    );
  });
});
