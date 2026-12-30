import { authTokens, createDb, users } from '@pairflix/db';
import {
  TasteOnboardingRequestSchema,
  TotpDisableRequestSchema,
  TotpEnrollRequestSchema,
  TotpVerifyRequestSchema,
  UpdateEmailRequestSchema,
  UpdatePasswordRequestSchema,
  UpdatePreferencesRequestSchema,
  UpdateUsernameRequestSchema,
} from '@pairflix/lib.validation';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import { auditInfo } from '../lib/audit';
import { invalidateRecoveryTokens } from '../lib/authTokens';
import {
  buildOtpAuthUrl,
  generateBackupCodes,
  generateTotpSecret,
  verifyTotpCode,
} from '../lib/totp';
import {
  decryptSecret,
  encryptSecret,
  hashPassword,
  hashToken,
  verifyPassword,
} from '../lib/crypto';
import { isUniqueConstraintViolation } from '../lib/dbErrors';
import { sendVerificationEmail } from '../lib/email';
import { randomToken } from '../lib/id';
import { deleteOtherSessions } from '../lib/session';
import { buildOnboardingDeck, submitOnboarding } from '../lib/tasteOnboarding';
import { verifySecondFactor } from '../lib/two-factor';
import { authedUserId, requireAuth } from '../middleware/auth';
import { ipRateLimit } from '../middleware/ip-rate-limit';
import { validate } from '../middleware/validate';
import type { AppEnv } from '../types';
import { log } from '../lib/log';

const VERIFY_EMAIL_TTL_MS = 24 * 60 * 60 * 1000;
/** Same per-IP budget `routes/auth.ts` uses for its unauthenticated routes. Applied to every
 * route here that checks a TOTP code or the current password: neither has another attempt
 * counter on these routes. */
const IP_RATE_LIMIT = 5;
const IP_RATE_WINDOW_MINUTES = 15;

/**
 * 2FA management plus profile updates (username/email/password/preferences) -- avatar isn't part
 * of this pass, nothing in the schema or either frontend app references one yet.
 */
export const meRoutes = new Hono<AppEnv>();

meRoutes.use('*', requireAuth);

const totpEnrollRateLimit = ipRateLimit({
  routeName: '2fa-enroll',
  limit: IP_RATE_LIMIT,
  windowMinutes: IP_RATE_WINDOW_MINUTES,
});

meRoutes.post(
  '/2fa/enroll',
  totpEnrollRateLimit,
  validate('json', TotpEnrollRequestSchema),
  async c => {
    const userId = authedUserId(c);
    const sessionSecret = c.env.SESSION_SECRET;
    if (!sessionSecret) {
      return c.json(
        { error: 'Two-factor authentication is not available' },
        501
      );
    }

    const input = c.req.valid('json');

    const db = createDb(c.env.DB);
    const user = await db
      .select()
      .from(users)
      .where(eq(users.id, userId))
      .get();
    if (!user) return c.json({ error: 'Not found' }, 404);
    if (user.totpEnabled)
      return c.json({ error: '2FA is already enabled' }, 409);
    if (!(await verifyPassword(input.currentPassword, user.passwordHash))) {
      return c.json({ error: 'Current password is incorrect' }, 401);
    }

    const secret = generateTotpSecret();
    const encrypted = await encryptSecret(secret, sessionSecret);
    await db
      .update(users)
      .set({ totpSecret: encrypted })
      .where(eq(users.id, userId));
    // The plaintext secret is only ever returned here, for the user's authenticator app -- the
    // stored copy is encrypted (see decryptSecret at the read sites).
    return c.json({
      data: { secret, otpauthUrl: buildOtpAuthUrl(secret, user.email) },
    });
  }
);

const totpVerifyRateLimit = ipRateLimit({
  routeName: '2fa-verify',
  limit: IP_RATE_LIMIT,
  windowMinutes: IP_RATE_WINDOW_MINUTES,
});

meRoutes.post(
  '/2fa/verify',
  totpVerifyRateLimit,
  validate('json', TotpVerifyRequestSchema),
  async c => {
    const userId = authedUserId(c);
    const sessionSecret = c.env.SESSION_SECRET;
    if (!sessionSecret) {
      return c.json(
        { error: 'Two-factor authentication is not available' },
        501
      );
    }

    const input = c.req.valid('json');

    const db = createDb(c.env.DB);
    const user = await db
      .select()
      .from(users)
      .where(eq(users.id, userId))
      .get();
    if (!user) return c.json({ error: 'Not found' }, 404);
    if (!user.totpSecret)
      return c.json({ error: 'Start 2FA enrollment first' }, 400);

    // A corrupted secret or a SESSION_SECRET rotated since /2fa/enroll shouldn't 500 a user-facing
    // auth flow -- treat it the same as an invalid code below.
    let totpSecret: string;
    try {
      totpSecret = await decryptSecret(user.totpSecret, sessionSecret);
    } catch (error) {
      log.error('totp secret decrypt failed', {}, error);
      return c.json({ error: 'Invalid or expired code' }, 401);
    }
    if (!(await verifyTotpCode(totpSecret, input.code))) {
      return c.json({ error: 'Invalid or expired code' }, 401);
    }

    const backupCodes = generateBackupCodes();
    const backupCodeHashes = await Promise.all(
      backupCodes.map(code => hashPassword(code))
    );
    await db
      .update(users)
      .set({
        totpEnabled: true,
        totpBackupCodes: JSON.stringify(backupCodeHashes),
      })
      .where(eq(users.id, userId));

    await auditInfo(db, '2FA enrolled', 'auth', { userId, email: user.email });

    return c.json({ data: { backupCodes } });
  }
);

const totpDisableRateLimit = ipRateLimit({
  routeName: '2fa-disable',
  limit: IP_RATE_LIMIT,
  windowMinutes: IP_RATE_WINDOW_MINUTES,
});

meRoutes.post(
  '/2fa/disable',
  totpDisableRateLimit,
  validate('json', TotpDisableRequestSchema),
  async c => {
    const userId = authedUserId(c);
    const input = c.req.valid('json');

    const db = createDb(c.env.DB);
    const user = await db
      .select()
      .from(users)
      .where(eq(users.id, userId))
      .get();
    if (!user) return c.json({ error: 'Not found' }, 404);
    if (!user.totpEnabled) return c.json({ error: '2FA is not enabled' }, 400);
    if (!(await verifyPassword(input.currentPassword, user.passwordHash))) {
      return c.json({ error: 'Current password is incorrect' }, 401);
    }
    if (
      !(await verifySecondFactor(user, input.code, c.env.SESSION_SECRET ?? ''))
        .ok
    ) {
      return c.json({ error: 'Invalid or expired code' }, 401);
    }

    // One batch, so the other devices are signed out exactly when 2FA goes off, never later.
    const disableTotp = db
      .update(users)
      .set({ totpEnabled: false, totpSecret: null, totpBackupCodes: null })
      .where(eq(users.id, userId));
    const currentSessionId = getCookie(c, 'session');
    if (currentSessionId) {
      await db.batch([
        disableTotp,
        deleteOtherSessions(db, userId, await hashToken(currentSessionId)),
      ]);
    } else {
      await disableTotp;
    }

    await auditInfo(db, '2FA disabled', 'auth', { userId, email: user.email });

    return c.body(null, 204);
  }
);

meRoutes.patch(
  '/username',
  validate('json', UpdateUsernameRequestSchema),
  async c => {
    const userId = authedUserId(c);
    const input = c.req.valid('json');

    const db = createDb(c.env.DB);
    const existing = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.username, input.username))
      .get();
    if (existing && existing.id !== userId) {
      return c.json({ error: 'username_taken' }, 409);
    }

    // The check above isn't atomic with this write -- a concurrent request can still claim
    // `username` in between. Drizzle's SQLite update builder has no onConflictDoNothing (that's
    // insert-only, see '/register' above), so the write itself is guarded by catching the
    // underlying unique-constraint violation instead, same intent as '/verify-email's re-check
    // immediately before its write: a genuine race must 409, not throw past this handler.
    let updated: { id: string; username: string } | undefined;
    try {
      updated = await db
        .update(users)
        .set({ username: input.username, updatedAt: new Date() })
        .where(eq(users.id, userId))
        .returning({ id: users.id, username: users.username })
        .get();
    } catch (error) {
      if (isUniqueConstraintViolation(error)) {
        return c.json({ error: 'username_taken' }, 409);
      }
      throw error;
    }
    if (!updated) return c.json({ error: 'Not found' }, 404);

    await auditInfo(db, 'Username changed', 'auth', { userId });
    return c.json({ data: updated });
  }
);

/**
 * Doesn't change `users.email` directly -- creates a 'change_email' auth token (see
 * `authTokens.newEmail`) and emails the confirmation link to the NEW address, so the swap only
 * happens once the caller has proven they actually control it (same token consumed by
 * `POST /api/auth/verify-email`). Mirrors how registration itself requires verification before
 * the address is trusted.
 */
const emailChangeRateLimit = ipRateLimit({
  routeName: 'me-email',
  limit: IP_RATE_LIMIT,
  windowMinutes: IP_RATE_WINDOW_MINUTES,
});

meRoutes.post(
  '/email',
  emailChangeRateLimit,
  validate('json', UpdateEmailRequestSchema),
  async c => {
    const userId = authedUserId(c);
    const input = c.req.valid('json');

    const db = createDb(c.env.DB);
    const user = await db
      .select()
      .from(users)
      .where(eq(users.id, userId))
      .get();
    if (!user) return c.json({ error: 'Not found' }, 404);
    if (!(await verifyPassword(input.password, user.passwordHash))) {
      return c.json({ error: 'Current password is incorrect' }, 401);
    }
    if (input.email === user.email) {
      return c.json({ error: 'That is already your email address' }, 400);
    }

    const existing = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, input.email))
      .get();
    if (existing) return c.json({ error: 'email_taken' }, 409);

    const token = randomToken();
    const now = new Date();
    await db.insert(authTokens).values({
      id: await hashToken(token),
      userId,
      purpose: 'change_email',
      newEmail: input.email,
      expiresAt: new Date(now.getTime() + VERIFY_EMAIL_TTL_MS),
      createdAt: now,
    });
    await sendVerificationEmail(c.env, input.email, token);

    await auditInfo(db, 'Email change requested', 'auth', {
      userId,
      newEmail: input.email,
    });
    return c.json({ data: { pending: true } });
  }
);

const passwordChangeRateLimit = ipRateLimit({
  routeName: 'me-password',
  limit: IP_RATE_LIMIT,
  windowMinutes: IP_RATE_WINDOW_MINUTES,
});

meRoutes.post(
  '/password',
  passwordChangeRateLimit,
  validate('json', UpdatePasswordRequestSchema),
  async c => {
    const userId = authedUserId(c);
    const input = c.req.valid('json');

    const db = createDb(c.env.DB);
    const user = await db
      .select()
      .from(users)
      .where(eq(users.id, userId))
      .get();
    if (!user) return c.json({ error: 'Not found' }, 404);
    if (!(await verifyPassword(input.currentPassword, user.passwordHash))) {
      return c.json({ error: 'Current password is incorrect' }, 401);
    }

    const updatePassword = db
      .update(users)
      .set({
        passwordHash: await hashPassword(input.newPassword),
        updatedAt: new Date(),
      })
      .where(eq(users.id, userId));
    // One batch, so the other devices are signed out exactly when the new password lands, never later.
    const currentSessionId = getCookie(c, 'session');
    if (currentSessionId) {
      await db.batch([
        updatePassword,
        invalidateRecoveryTokens(db, userId),
        deleteOtherSessions(db, userId, await hashToken(currentSessionId)),
      ]);
    } else {
      await db.batch([updatePassword, invalidateRecoveryTokens(db, userId)]);
    }

    await auditInfo(db, 'Password changed', 'auth', { userId });
    return c.body(null, 204);
  }
);

meRoutes.patch(
  '/preferences',
  validate('json', UpdatePreferencesRequestSchema),
  async c => {
    const userId = authedUserId(c);
    const input = c.req.valid('json');

    const db = createDb(c.env.DB);
    const user = await db
      .select({ preferences: users.preferences })
      .from(users)
      .where(eq(users.id, userId))
      .get();
    if (!user) return c.json({ error: 'Not found' }, 404);

    const preferences = { ...user.preferences, ...input.preferences };
    await db
      .update(users)
      .set({ preferences, updatedAt: new Date() })
      .where(eq(users.id, userId));

    return c.json({ data: { preferences } });
  }
);

/**
 * Skippable, shown once per household member at their own join moment (routes/households.ts's
 * create and accept-invite flows navigate the client here first -- see apps/client's
 * CreateHouseholdPage/AcceptInvitePage). Both routes below run synchronously, not via
 * `c.executionCtx.waitUntil` -- unlike the ongoing thumbs-recompute in lib/tasteRecompute.ts, this
 * is a one-time, user-initiated action with no reason to defer.
 */
meRoutes.get('/taste-onboarding/deck', async c => {
  const cards = await buildOnboardingDeck(c.env);
  return c.json({ data: { cards } });
});

meRoutes.post(
  '/taste-onboarding',
  validate('json', TasteOnboardingRequestSchema),
  async c => {
    const userId = authedUserId(c);
    const input = c.req.valid('json');

    const db = createDb(c.env.DB);
    await submitOnboarding(db, userId, {
      likedGenreIds: input.likedGenreIds,
      swipes: input.swipes,
      providers: input.providers,
    });

    return c.json({ data: { ok: true } });
  }
);
