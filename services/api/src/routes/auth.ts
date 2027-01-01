import {
  authTokens,
  createDb,
  sessions,
  users,
  type Database,
} from '@pairflix/db';
import {
  ForgotPasswordRequestSchema,
  LoginRequestSchema,
  RegisterRequestSchema,
  ResendVerificationRequestSchema,
  ResetPasswordRequestSchema,
  VerifyEmailRequestSchema,
} from '@pairflix/lib.validation';
import {
  and,
  DrizzleQueryError,
  eq,
  exists,
  gt,
  isNull,
  lte,
  ne,
  or,
  sql,
} from 'drizzle-orm';
import { Hono, type Context } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import { auditInfo } from '../lib/audit';
import { invalidateRecoveryTokens } from '../lib/authTokens';
import {
  hashPassword,
  hashToken,
  timingSafeEqual,
  verifyPassword,
} from '../lib/crypto';
import { isUniqueConstraintViolation } from '../lib/dbErrors';
import { sendPasswordResetEmail, sendVerificationEmail } from '../lib/email';
import { newId, randomToken } from '../lib/id';
import {
  FAILED_ATTEMPT_LIMIT,
  LOCKOUT_MS,
  deleteAllSessions,
  endSession,
  startSession,
} from '../lib/session';
import { verifySecondFactor } from '../lib/two-factor';
import { authedUserId, requireAuth } from '../middleware/auth';
import { requireCsrfToken } from '../middleware/csrf';
import { ipRateLimit, userRateLimit } from '../middleware/ip-rate-limit';
import { validate } from '../middleware/validate';
import type { AppEnv, Bindings } from '../types';
import { log } from '../lib/log';

export const authRoutes = new Hono<AppEnv>();

const VERIFY_EMAIL_TTL_MS = 24 * 60 * 60 * 1000;
const PASSWORD_RESET_TTL_MS = 60 * 60 * 1000;
/** Default budget for the limited routes below -- per IP, except '/verify-email/resend', which is
 * per user. '/login' additionally has its own account-level
 * lockout (see `recordFailure` below), but that alone lets anyone lock any account by email alone,
 * so it's not a substitute for an IP budget. */
const IP_RATE_LIMIT = 5;
const IP_RATE_WINDOW_MINUTES = 15;

/** Fixed-format PBKDF2 hash, never a real password -- run against an unknown email's login
 * attempt so `verifyPassword` takes the same time whether or not the email is registered.
 * Skipping the hash entirely for a missing user (the previous behavior) leaked account existence
 * through response timing. */
const DUMMY_PASSWORD_HASH =
  'pbkdf2$100000$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';

/** Finishes account-email work after the response, so neither its outcome nor its duration can reach
 * the caller: on a public route either one would tell a registered address from an unknown one. */
const finishAfterResponse = (
  c: Context<AppEnv>,
  userId: string,
  work: Promise<void>
): void => {
  c.executionCtx.waitUntil(
    work.catch(error => {
      // DrizzleQueryError's message lists the bound values; its cause describes the failure only.
      const loggable = error instanceof DrizzleQueryError ? error.cause : error;
      log.error('account email failed', { userId }, loggable);
    })
  );
};

authRoutes.get('/csrf-token', c => {
  const token = randomToken();
  setCookie(c, 'csrfToken', token, {
    secure: c.env.ENVIRONMENT !== 'development',
    sameSite: 'Lax',
    path: '/',
    maxAge: 24 * 60 * 60,
  });
  return c.json({ csrfToken: token });
});

const registerRateLimit = ipRateLimit({
  routeName: 'register',
  limit: IP_RATE_LIMIT,
  windowMinutes: IP_RATE_WINDOW_MINUTES,
});

authRoutes.post(
  '/register',
  registerRateLimit,
  validate('json', RegisterRequestSchema),
  async c => {
    const input = c.req.valid('json');

    const db = createDb(c.env.DB);
    const existingEmail = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, input.email))
      .get();
    if (existingEmail)
      return c.json({ error: 'That email is already registered' }, 409);
    const existingUsername = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.username, input.username))
      .get();
    if (existingUsername)
      return c.json({ error: 'That username is already taken' }, 409);

    const userId = newId('user');
    const now = new Date();
    const verifyToken = randomToken();
    const verifyTokenId = await hashToken(verifyToken);
    const passwordHash = await hashPassword(input.password);
    // One batch, so an account never exists without its verification token. The two checks above
    // aren't atomic with it -- a concurrent registration for the same email/username can slip in
    // between -- so the unique constraint is what settles a genuine race, as a 409.
    try {
      await db.batch([
        db.insert(users).values({
          id: userId,
          username: input.username,
          email: input.email,
          passwordHash,
          createdAt: now,
          updatedAt: now,
        }),
        db.insert(authTokens).values({
          id: verifyTokenId,
          userId,
          purpose: 'verify_email',
          expiresAt: new Date(now.getTime() + VERIFY_EMAIL_TTL_MS),
          createdAt: now,
        }),
      ]);
    } catch (error) {
      if (!isUniqueConstraintViolation(error)) throw error;
      return c.json(
        { error: 'That email or username is already registered' },
        409
      );
    }
    finishAfterResponse(
      c,
      userId,
      sendVerificationEmail(c.env, input.email, verifyToken)
    );

    await auditInfo(db, 'User registered', 'auth', {
      userId,
      email: input.email,
    });

    // No session here -- email verification is required before login (see '/login' below), so
    // registering doesn't grant access on its own.
    return c.json(
      {
        data: {
          id: userId,
          username: input.username,
          email: input.email,
        },
      },
      201
    );
  }
);

const LOGIN_FAILED_MESSAGE = `Invalid email or password. After ${FAILED_ATTEMPT_LIMIT} failed attempts, wait ${LOCKOUT_MS / 60_000} minutes before trying again.`;

const loginRateLimit = ipRateLimit({
  routeName: 'login',
  limit: IP_RATE_LIMIT,
  windowMinutes: IP_RATE_WINDOW_MINUTES,
});

authRoutes.post(
  '/login',
  loginRateLimit,
  requireCsrfToken,
  validate('json', LoginRequestSchema, { omitDetails: true }),
  async c => {
    const input = c.req.valid('json');

    const db = createDb(c.env.DB);
    const user = await db
      .select()
      .from(users)
      .where(eq(users.email, input.email))
      .get();

    // Unknown email: leave lockout state untouched (there's no user row to update), so this stays
    // indistinguishable from a bad password -- no side channel reveals whether the email is registered.
    const recordFailure = async (
      knownUser: NonNullable<typeof user>
    ): Promise<void> => {
      // Incremented in SQL, not from the row read above: concurrent failures must each count. A
      // failure landing while another request's lock is active is not counted, so it can neither
      // clear nor shorten that lock.
      const now = Date.now();
      const next = sql`${users.failedLoginAttempts} + 1`;
      const reachesLimit = sql`${next} >= ${FAILED_ATTEMPT_LIMIT}`;
      await db
        .update(users)
        .set({
          failedLoginAttempts: sql`case when ${reachesLimit} then 0 else ${next} end`,
          lockedUntil: sql`case when ${reachesLimit} then ${now + LOCKOUT_MS} else null end`,
        })
        .where(
          and(
            eq(users.id, knownUser.id),
            or(isNull(users.lockedUntil), lte(users.lockedUntil, new Date(now)))
          )
        );
    };

    const isLocked = Boolean(
      user?.lockedUntil && user.lockedUntil.getTime() > Date.now()
    );
    // Always run a real PBKDF2 verify, even for an unknown email, so response timing doesn't
    // reveal whether the email is registered -- `DUMMY_PASSWORD_HASH` costs the same to check as a
    // real stored hash.
    const passwordValid = user
      ? await verifyPassword(input.password, user.passwordHash)
      : await verifyPassword(input.password, DUMMY_PASSWORD_HASH).then(
          () => false
        );

    // A locked account gets this answer for every password, the same one an unknown email gets. The
    // message mentions the wait for everyone, so a locked-out owner knows to wait.
    if (!user || !passwordValid || isLocked) {
      // Skip bookkeeping for an already-locked account: incrementing `failedLoginAttempts` here
      // would read as `locked = attempts >= FAILED_ATTEMPT_LIMIT` on a freshly-reset counter and
      // clear `lockedUntil` early. A wrong password never reveals suspension/ban/pending status
      // either -- those only fire below, once the password is confirmed correct.
      if (user && !isLocked) await recordFailure(user);
      return c.json({ error: LOGIN_FAILED_MESSAGE }, 401);
    }

    if (user.status === 'suspended') {
      return c.json(
        { error: 'Account suspended', details: ['Contact support for help'] },
        403
      );
    }
    if (user.status === 'banned') {
      return c.json(
        { error: 'Account banned', details: ['Contact support for help'] },
        403
      );
    }

    // An admin force-password-reset must be completed before the old password works again.
    if (user.passwordResetRequired) {
      return c.json(
        {
          error: 'You must reset your password before logging in',
          details: ['Check your email for reset instructions.'],
        },
        403
      );
    }

    if (user.totpEnabled) {
      if (!input.totpCode) {
        // Password already verified above -- this isn't a bad-credentials attempt, so it must
        // not count toward the lockout (recordFailure below is for wrong passwords elsewhere in
        // this handler).
        return c.json({ error: 'TOTP code required' }, 401);
      }
      const result = await verifySecondFactor(
        user,
        input.totpCode,
        c.env.SESSION_SECRET ?? ''
      );
      if (!result.ok) {
        await recordFailure(user);
        return c.json({ error: 'Invalid or expired code' }, 401);
      }
      if (result.consumedBackupCodes) {
        // Spend the code only if the stored list is still the one it was checked against, so two
        // concurrent logins cannot both use the same backup code.
        const spent = await db
          .update(users)
          .set({ totpBackupCodes: result.consumedBackupCodes })
          .where(
            and(
              eq(users.id, user.id),
              eq(users.totpBackupCodes, user.totpBackupCodes ?? '')
            )
          )
          .returning({ id: users.id })
          .get();
        if (!spent) {
          await recordFailure(user);
          return c.json({ error: 'Invalid or expired code' }, 401);
        }
      }
    }

    await db
      .update(users)
      .set({ failedLoginAttempts: 0, lockedUntil: null })
      .where(eq(users.id, user.id));

    if (!user.emailVerified) {
      return c.json(
        {
          error: 'Verify your email before logging in',
          details: [
            'Check your inbox for the verification link, or request a new one below.',
          ],
        },
        403
      );
    }
    if (user.status === 'pending') {
      return c.json(
        {
          error: 'Your account is pending activation',
          details: ['Contact support for help.'],
        },
        403
      );
    }

    await auditInfo(db, 'User logged in', 'auth', {
      userId: user.id,
      email: user.email,
    });

    await startSession(c, db, user.id);

    // Only set once the session actually exists -- best-effort from here on, since the login has
    // already succeeded (the client already has a session cookie): a failure updating this
    // bookkeeping column shouldn't turn an otherwise-successful login into a 500. Setting it any
    // earlier risks the reverse problem this fixes -- a non-null "Last Login" (which the admin CSV
    // export treats as a real last-successful-login timestamp) even though `startSession` itself
    // then failed and no session was actually granted.
    try {
      await db
        .update(users)
        .set({ lastLogin: new Date() })
        .where(eq(users.id, user.id));
    } catch (error) {
      log.error('last login update failed', {}, error);
    }

    return c.json({
      data: { id: user.id, username: user.username, email: user.email },
    });
  }
);

authRoutes.post('/logout', async c => {
  const token = getCookie(c, 'session');
  if (token) {
    const db = createDb(c.env.DB);
    const user = await db
      .select({ id: users.id, email: users.email })
      .from(sessions)
      .innerJoin(users, eq(sessions.userId, users.id))
      .where(eq(sessions.id, await hashToken(token)))
      .get();
    await endSession(c, db, token);
    if (user) {
      await auditInfo(db, 'User logged out', 'auth', {
        userId: user.id,
        email: user.email,
      });
    }
  }
  return c.body(null, 204);
});

authRoutes.get('/me', async c => {
  const userId = c.get('userId');
  if (!userId) return c.json({ error: 'Authentication required' }, 401);

  const db = createDb(c.env.DB);
  const user = await db
    .select({
      id: users.id,
      username: users.username,
      email: users.email,
      role: users.role,
      status: users.status,
      emailVerified: users.emailVerified,
      totpEnabled: users.totpEnabled,
      preferences: users.preferences,
      createdAt: users.createdAt,
    })
    .from(users)
    .where(eq(users.id, userId))
    .get();
  if (!user) return c.json({ error: 'Not found' }, 404);
  return c.json({ data: user });
});

/** Twice the default: opening the link again, or reloading the page, sends another request. */
const verifyEmailRateLimit = ipRateLimit({
  routeName: 'verify-email',
  limit: 10,
  windowMinutes: IP_RATE_WINDOW_MINUTES,
});

authRoutes.post(
  '/verify-email',
  verifyEmailRateLimit,
  validate('json', VerifyEmailRequestSchema),
  async c => {
    const input = c.req.valid('json');

    const db = createDb(c.env.DB);
    const row = await db
      .select()
      .from(authTokens)
      .where(
        and(
          eq(authTokens.id, await hashToken(input.token)),
          or(
            eq(authTokens.purpose, 'verify_email'),
            eq(authTokens.purpose, 'change_email')
          )
        )
      )
      .get();
    if (!row || row.consumedAt || row.expiresAt.getTime() < Date.now()) {
      return c.json({ error: 'Invalid or expired verification link' }, 400);
    }

    // A 'change_email' token swaps in its `newEmail` (already proven reachable by this click) --
    // a 'verify_email' token just confirms the address the account already has. `/api/me/email`
    // already checked `newEmail` was free when this token was issued, but that was possibly days
    // ago -- re-check immediately before the write so a since-claimed address 409s cleanly instead
    // of throwing on the `users.email` unique constraint.
    if (row.purpose === 'change_email' && row.newEmail) {
      const claimed = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.email, row.newEmail))
        .get();
      if (claimed) return c.json({ error: 'email_taken' }, 409);
    }
    const updates =
      row.purpose === 'change_email' && row.newEmail
        ? { email: row.newEmail, emailVerified: true }
        : { emailVerified: true };

    // Claim the token and apply it in one batch: only the request whose conditional update flips it
    // to consumed may change the account, so a concurrent submission of the same link gets a 400,
    // and a failed account write rolls the claim back so the link stays usable.
    const now = new Date();
    const claimToken = db
      .update(authTokens)
      .set({ consumedAt: now })
      .where(
        and(
          eq(authTokens.id, row.id),
          isNull(authTokens.consumedAt),
          gt(authTokens.expiresAt, now)
        )
      )
      .returning({ id: authTokens.id });
    const updateUser = db
      .update(users)
      .set(updates)
      .where(
        and(
          eq(users.id, row.userId),
          exists(
            db
              .select({ id: authTokens.id })
              .from(authTokens)
              .where(
                and(eq(authTokens.id, row.id), eq(authTokens.consumedAt, now))
              )
          )
        )
      )
      .returning({ id: users.id, email: users.email });
    // A changed address also retires reset and email-change links sent before the change.
    const [claimedRows, updatedRows] =
      row.purpose === 'change_email'
        ? await db.batch([
            claimToken,
            updateUser,
            invalidateRecoveryTokens(db, row.userId),
          ])
        : await db.batch([claimToken, updateUser]);
    if (!claimedRows[0]) {
      return c.json({ error: 'Invalid or expired verification link' }, 400);
    }
    const verified = updatedRows[0];
    if (verified) {
      await auditInfo(db, 'Email verified', 'auth', {
        userId: verified.id,
        email: verified.email,
      });
    }
    return c.json({ data: { verified: true } });
  }
);

const verifyEmailResendRateLimit = userRateLimit({
  routeName: 'verify-email-resend',
  limit: IP_RATE_LIMIT,
  windowMinutes: IP_RATE_WINDOW_MINUTES,
});

authRoutes.post(
  '/verify-email/resend',
  requireAuth,
  verifyEmailResendRateLimit,
  async c => {
    const userId = authedUserId(c);
    const db = createDb(c.env.DB);
    const user = await db
      .select({
        id: users.id,
        email: users.email,
        emailVerified: users.emailVerified,
      })
      .from(users)
      .where(eq(users.id, userId))
      .get();
    if (!user) return c.json({ error: 'Not found' }, 404);
    if (user.emailVerified) return c.json({ data: { alreadyVerified: true } });

    await reissueVerification(c.env, db, user);
    return c.json({ data: { sent: true } });
  }
);

const reissueVerification = async (
  env: Bindings,
  db: Database,
  user: { id: string; email: string }
): Promise<void> => {
  const verifyToken = randomToken();
  await db.insert(authTokens).values({
    id: await hashToken(verifyToken),
    userId: user.id,
    purpose: 'verify_email',
    expiresAt: new Date(Date.now() + VERIFY_EMAIL_TTL_MS),
    createdAt: new Date(),
  });
  await sendVerificationEmail(env, user.email, verifyToken);
  await auditInfo(db, 'Verification email resent', 'auth', {
    userId: user.id,
    email: user.email,
  });
};

/**
 * Unauthenticated counterpart to '/verify-email/resend' -- registering no longer starts a session
 * (see '/register' above), so someone who missed the first email has no session to resend it with.
 * Same anti-enumeration shape as '/forgot-password': always the same response either way.
 */
const resendVerificationRateLimit = ipRateLimit({
  routeName: 'resend-verification',
  limit: IP_RATE_LIMIT,
  windowMinutes: IP_RATE_WINDOW_MINUTES,
});

authRoutes.post(
  '/resend-verification',
  resendVerificationRateLimit,
  validate('json', ResendVerificationRequestSchema),
  async c => {
    const input = c.req.valid('json');

    const db = createDb(c.env.DB);
    const user = await db
      .select({
        id: users.id,
        email: users.email,
        emailVerified: users.emailVerified,
      })
      .from(users)
      .where(eq(users.email, input.email))
      .get();
    if (user && !user.emailVerified) {
      finishAfterResponse(c, user.id, reissueVerification(c.env, db, user));
    }
    // Same response either way -- must never reveal whether an email is registered or verified.
    return c.json({ data: { sent: true } });
  }
);

const issuePasswordReset = async (
  env: Bindings,
  db: Database,
  user: { id: string; email: string; passwordResetRequired: boolean }
): Promise<void> => {
  // A new request supersedes any earlier unconsumed reset link for this user -- otherwise an
  // older, still-valid token stays usable alongside the new one.
  const resetToken = randomToken();
  const resetTokenId = await hashToken(resetToken);
  const unconsumedReset = and(
    eq(authTokens.userId, user.id),
    eq(authTokens.purpose, 'password_reset'),
    isNull(authTokens.consumedAt)
  );
  await db.batch([
    db.insert(authTokens).values({
      id: resetTokenId,
      userId: user.id,
      purpose: 'password_reset',
      forcedByAdmin: user.passwordResetRequired,
      expiresAt: new Date(Date.now() + PASSWORD_RESET_TTL_MS),
      createdAt: new Date(),
    }),
    db
      .delete(authTokens)
      .where(and(unconsumedReset, ne(authTokens.id, resetTokenId))),
  ]);
  await sendPasswordResetEmail(env, user.email, resetToken);
  await auditInfo(db, 'Password reset requested', 'auth', {
    userId: user.id,
    email: user.email,
  });
};

const forgotPasswordRateLimit = ipRateLimit({
  routeName: 'forgot-password',
  limit: IP_RATE_LIMIT,
  windowMinutes: IP_RATE_WINDOW_MINUTES,
});

authRoutes.post(
  '/forgot-password',
  forgotPasswordRateLimit,
  validate('json', ForgotPasswordRequestSchema),
  async c => {
    const input = c.req.valid('json');

    const db = createDb(c.env.DB);
    const user = await db
      .select({
        id: users.id,
        email: users.email,
        passwordResetRequired: users.passwordResetRequired,
      })
      .from(users)
      .where(eq(users.email, input.email))
      .get();
    if (user) {
      finishAfterResponse(c, user.id, issuePasswordReset(c.env, db, user));
    }
    // Same response either way -- this endpoint must never reveal whether an email is registered.
    return c.json({ data: { sent: true } });
  }
);

const resetPasswordRateLimit = ipRateLimit({
  routeName: 'reset-password',
  limit: IP_RATE_LIMIT,
  windowMinutes: IP_RATE_WINDOW_MINUTES,
});

authRoutes.post(
  '/reset-password',
  resetPasswordRateLimit,
  requireCsrfToken,
  validate('json', ResetPasswordRequestSchema),
  async c => {
    const input = c.req.valid('json');

    const db = createDb(c.env.DB);
    // Claim the token first: only the request whose conditional update flips it to consumed may
    // change the password, so a link deleted, superseded or already used since it was issued
    // (or by a concurrent submission) is rejected without side effects.
    const now = new Date();
    const claimed = await db
      .update(authTokens)
      .set({ consumedAt: now })
      .where(
        and(
          eq(authTokens.id, await hashToken(input.token)),
          eq(authTokens.purpose, 'password_reset'),
          isNull(authTokens.consumedAt),
          gt(authTokens.expiresAt, now)
        )
      )
      .returning({ userId: authTokens.userId })
      .get();
    if (!claimed)
      return c.json({ error: 'Invalid or expired reset link' }, 400);

    // Completing a reset clears a required reset and restores the 'pending' it caused; an admin
    // hold (pending without the flag) and every other status stay untouched. The CASE reads the
    // status at write time, so a ban landing meanwhile is not overwritten.
    // The batch is one transaction, so the select sees the flag as it was before the update
    // clears it, for the audit entry.
    const [priorRows, updatedRows] = await db.batch([
      db
        .select({ passwordResetRequired: users.passwordResetRequired })
        .from(users)
        .where(eq(users.id, claimed.userId)),
      db
        .update(users)
        .set({
          passwordHash: await hashPassword(input.password),
          status: sql<
            typeof users.$inferSelect.status
          >`case when ${users.passwordResetRequired} = 1 and ${users.status} = 'pending' then 'active' else ${users.status} end`,
          passwordResetRequired: false,
          // The link may be how a locked-out user recovers. A 2FA account keeps its count and its lock,
          // because the link covers the password and not the code.
          failedLoginAttempts: sql<number>`case when ${users.totpEnabled} = 1 then ${users.failedLoginAttempts} else 0 end`,
          lockedUntil: sql<Date | null>`case when ${users.totpEnabled} = 1 then ${users.lockedUntil} else null end`,
          // Receiving and clicking this link proves control of the address already on file --
          // same standard as clicking a dedicated verify-email link.
          emailVerified: true,
        })
        .where(eq(users.id, claimed.userId))
        .returning({
          id: users.id,
          email: users.email,
          status: users.status,
          totpEnabled: users.totpEnabled,
        }),
      invalidateRecoveryTokens(db, claimed.userId),
      // Password reset means every prior session is untrusted -- sign the whole account out in
      // the same transaction as the new password, whatever the account's status.
      deleteAllSessions(db, claimed.userId),
    ]);
    const updated = updatedRows[0];
    if (!updated)
      return c.json({ error: 'Invalid or expired reset link' }, 400);

    await auditInfo(db, 'Password reset completed', 'auth', {
      userId: updated.id,
      email: updated.email,
      forcedByAdmin: Boolean(priorRows[0]?.passwordResetRequired),
    });

    if (updated.status === 'suspended' || updated.status === 'banned') {
      // Password is updated, but a reset shouldn't be a way around suspension/ban -- no session either.
      return c.json(
        {
          error: 'Account suspended',
          details: [
            'Your password was updated, but this account is suspended.',
          ],
        },
        403
      );
    }
    // Same gate '/login' applies to a still-pending (non-forced) account -- a reset shouldn't grant
    // a session '/login' itself wouldn't.
    if (updated.status === 'pending') {
      return c.json(
        {
          error: 'Your account is pending activation',
          details: ['Contact support for help.'],
        },
        403
      );
    }

    // The emailed link proves only the inbox, so an account with 2FA signs in through /login for its code.
    if (updated.totpEnabled) {
      return c.json({
        data: { id: updated.id, email: updated.email, twoFactorRequired: true },
      });
    }
    await startSession(c, db, claimed.userId);
    return c.json({
      data: { id: updated.id, email: updated.email, twoFactorRequired: false },
    });
  }
);

const bootstrapAdminRateLimit = ipRateLimit({
  routeName: 'bootstrap-admin',
  limit: IP_RATE_LIMIT,
  windowMinutes: IP_RATE_WINDOW_MINUTES,
});

/**
 * One-time way to create the first prod admin without direct DB access -- self-disabling rather
 * than tracked by a "used" flag: it only succeeds while zero admins exist, so once the first admin
 * is claimed this permanently 409s for everyone, including whoever still has the secret. Log in
 * normally first (register + `/login`), then call this to promote *that* session's user -- never an
 * arbitrary email, so knowing the secret alone isn't enough to take over someone else's account.
 * Adding further admins after the first is a manual `UPDATE users SET role = 'admin' ...`. Note:
 * `requireAdmin` also demands TOTP enrollment, so a freshly-bootstrapped admin still can't reach
 * other admin routes until they enroll via `POST /api/me/2fa/enroll`.
 */
authRoutes.post(
  '/bootstrap-admin',
  bootstrapAdminRateLimit,
  requireAuth,
  async c => {
    const secret = c.env.ADMIN_BOOTSTRAP_SECRET;
    if (!secret) return c.json({ error: 'Bootstrap not configured' }, 501);

    const provided = c.req.header('x-bootstrap-secret') ?? '';
    if (!timingSafeEqual(provided, secret))
      return c.json({ error: 'Forbidden' }, 403);

    const db = createDb(c.env.DB);
    const existingAdmin = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.role, 'admin'))
      .get();
    if (existingAdmin) return c.json({ error: 'An admin already exists' }, 409);

    const userId = authedUserId(c);
    const updated = await db
      .update(users)
      .set({ role: 'admin' })
      .where(eq(users.id, userId))
      .returning({ id: users.id, email: users.email, role: users.role })
      .get();
    if (updated) {
      await auditInfo(db, 'Bootstrapped first admin', 'auth', {
        userId: updated.id,
        email: updated.email,
      });
    }
    return c.json({ data: updated });
  }
);
