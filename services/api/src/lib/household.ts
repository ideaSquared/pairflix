import {
  households,
  householdInvites,
  householdMembers,
  type Database,
} from '@pairflix/db';
import { and, count, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import { hashToken } from './crypto';
import { MAX_OWNED_HOUSEHOLDS } from './entitlements';
import { GoneError } from './errors';
import { newId, randomToken } from './id';

const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export const isMember = async (
  db: Database,
  householdId: string,
  userId: string
): Promise<boolean> => {
  const row = await db
    .select({ userId: householdMembers.userId })
    .from(householdMembers)
    .where(
      and(
        eq(householdMembers.householdId, householdId),
        eq(householdMembers.userId, userId)
      )
    )
    .get();
  return row !== undefined;
};

export const isOwner = async (
  db: Database,
  householdId: string,
  userId: string
): Promise<boolean> => {
  const row = await db
    .select({ userId: householdMembers.userId })
    .from(householdMembers)
    .where(
      and(
        eq(householdMembers.householdId, householdId),
        eq(householdMembers.userId, userId),
        eq(householdMembers.role, 'owner')
      )
    )
    .get();
  return row !== undefined;
};

export type HouseholdSummary = {
  id: string;
  name: string | null;
  role: 'owner' | 'member';
  joinedAt: Date;
  memberCount: number;
};

export const listForUser = async (
  db: Database,
  userId: string
): Promise<HouseholdSummary[]> => {
  const memberships = await db
    .select({
      householdId: householdMembers.householdId,
      role: householdMembers.role,
      joinedAt: householdMembers.joinedAt,
    })
    .from(householdMembers)
    .where(eq(householdMembers.userId, userId));
  if (memberships.length === 0) return [];

  const householdIds = memberships.map(m => m.householdId);
  const [rows, counts] = await Promise.all([
    db.select().from(households).where(inArray(households.id, householdIds)),
    db
      .select({ householdId: householdMembers.householdId, total: count() })
      .from(householdMembers)
      .where(inArray(householdMembers.householdId, householdIds))
      .groupBy(householdMembers.householdId),
  ]);
  const householdById = new Map(rows.map(h => [h.id, h]));
  const countByHousehold = new Map(counts.map(c => [c.householdId, c.total]));

  return memberships.flatMap(m => {
    const household = householdById.get(m.householdId);
    if (!household) return [];
    return [
      {
        id: household.id,
        name: household.name,
        role: m.role,
        joinedAt: m.joinedAt,
        memberCount: countByHousehold.get(m.householdId) ?? 1,
      },
    ];
  });
};

/** Creates a household owned by `ownerUserId`, or returns null when they already own
 * `MAX_OWNED_HOUSEHOLDS`. The count and the insert are one statement inside one batch, so
 * concurrent creates can't each pass the check and overshoot the cap. */
export const createForOwner = async (
  db: Database,
  ownerUserId: string,
  name: string | null
): Promise<HouseholdSummary | null> => {
  const householdId = newId('household');
  const now = new Date();
  const ownedCount = db
    .select({ total: count() })
    .from(householdMembers)
    .where(
      and(
        eq(householdMembers.userId, ownerUserId),
        eq(householdMembers.role, 'owner')
      )
    );
  // INSERT ... SELECT lists every column in table order: id, name, created_at, updated_at for
  // `households`; household_id, user_id, role, joined_at for `household_members`.
  const [created] = await db.batch([
    db
      .insert(households)
      .select(
        sql`select ${householdId}, ${name}, ${now.getTime()}, ${now.getTime()} where (${ownedCount}) < ${MAX_OWNED_HOUSEHOLDS}`
      )
      .returning({ id: households.id }),
    db
      .insert(householdMembers)
      .select(
        sql`select ${householdId}, ${ownerUserId}, 'owner', ${now.getTime()} where exists (select 1 from ${households} where ${households.id} = ${householdId})`
      ),
  ]);
  if (!created[0]) return null;
  return {
    id: householdId,
    name,
    role: 'owner',
    joinedAt: now,
    memberCount: 1,
  };
};

export type InviteSummary = {
  id: string;
  token: string;
  invitedEmail: string | null;
  expiresAt: Date;
  acceptedAt: Date | null;
};

export const createInvite = async (
  db: Database,
  householdId: string,
  invitedBy: string,
  invitedEmail: string | null
): Promise<InviteSummary> => {
  const id = newId('invite');
  const token = randomToken();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + INVITE_TTL_MS);
  await db.insert(householdInvites).values({
    id,
    householdId,
    token: await hashToken(token),
    invitedEmail,
    invitedBy,
    expiresAt,
    createdAt: now,
  });
  return { id, token, invitedEmail, expiresAt, acceptedAt: null };
};

export class InviteInvalidError extends GoneError {
  constructor() {
    super('invite_invalid_or_expired');
    this.name = 'InviteInvalidError';
  }
}

/** Idempotent -- accepting an invite for a household the user already belongs to just marks the
 * invite consumed without creating a duplicate membership. */
export const acceptInvite = async (
  db: Database,
  token: string,
  userId: string
): Promise<{ householdId: string }> => {
  // Claim the invite and join in one batch: only the request whose conditional update marks it
  // accepted may join, so two users racing for one invite cannot both get in, and a failed join
  // rolls the claim back so the invite stays usable.
  const now = new Date();
  const tokenHash = await hashToken(token);
  const claimedByThisRequest = and(
    eq(householdInvites.token, tokenHash),
    eq(householdInvites.acceptedBy, userId),
    eq(householdInvites.acceptedAt, now)
  );
  const [claimed] = await db.batch([
    db
      .update(householdInvites)
      .set({ acceptedAt: now, acceptedBy: userId })
      .where(
        and(
          eq(householdInvites.token, tokenHash),
          isNull(householdInvites.acceptedAt),
          gt(householdInvites.expiresAt, now)
        )
      )
      .returning({ householdId: householdInvites.householdId }),
    // onConflictDoNothing: the user may already belong to the household (the owner opening their
    // own invite), and an existing row must not be downgraded.
    db
      .insert(householdMembers)
      .select(
        db
          .select({
            householdId: householdInvites.householdId,
            userId: sql<string>`${userId}`.as('user_id'),
            role: sql<'member'>`'member'`.as('role'),
            joinedAt: sql<Date>`${now.getTime()}`.as('joined_at'),
          })
          .from(householdInvites)
          .where(claimedByThisRequest)
      )
      .onConflictDoNothing(),
  ]);
  const invite = claimed[0];
  if (!invite) throw new InviteInvalidError();

  return { householdId: invite.householdId };
};
