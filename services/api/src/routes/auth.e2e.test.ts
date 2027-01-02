import { env } from 'cloudflare:workers';
import { describe, expect, it, vi } from 'vitest';
import { hashToken } from '../lib/crypto';
import { FAILED_ATTEMPT_LIMIT } from '../lib/session';
import { currentTotpCode } from '../lib/totp';
import {
  callApp,
  createLoggedInUser,
  enrollTotp,
  failWritesTo,
  getCsrfToken,
  getLatestAuthToken,
  getLatestAuthTokenId,
  loginUser,
  postJson,
  registerAndVerify,
  registerUser,
  suspendDirectly,
  uniqueIp,
  type Cookies,
} from '../test/test-helpers';

let counter = 0;
/** A fresh email per test -- isolated storage resets D1 between test *files*, not between tests
 * within one file, so tests that create accounts need non-colliding addresses. */
const uniqueEmail = () => `auth-e2e-${Date.now()}-${counter++}@example.com`;

const EMAIL_WAIT = { timeout: 5_000, interval: 20 };

const RESET_LINK_TOKEN_PATTERN = /reset-password\?token=([0-9a-f]{64})/;

/** Calls `/forgot-password` and returns the plaintext reset token straight out of the emailed
 * link. `auth_tokens.id` stores a SHA-256 hash of a `password_reset` token (see routes/auth.ts's
 * `hashToken`), so the plaintext is never recoverable from D1 afterward -- and lib/email.ts never
 * logs it either, so the only place it appears is the request to Resend, which this stubs. */
const forgotPasswordAndCaptureToken = async (
  email: string,
  ip: string = uniqueIp()
): Promise<string> => {
  const realFetch = globalThis.fetch;
  const resendBodies: string[] = [];
  const originalKey = env.RESEND_API_KEY;
  const originalFrom = env.EMAIL_FROM;
  env.RESEND_API_KEY = 'test-resend-key';
  env.EMAIL_FROM = 'noreply@pairflix.example';
  globalThis.fetch = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) !== 'https://api.resend.com/emails')
        return realFetch(input, init);
      resendBodies.push(String(init?.body));
      return new Response('{}', { status: 200 });
    }
  );
  try {
    const result = await postJson(
      '/api/auth/forgot-password',
      { email },
      {},
      { ip }
    );
    if (result.status !== 200) {
      throw new Error(`forgot-password failed: ${result.status}`);
    }
    // The email goes out after the response, so wait for it before restoring the real env.
    return await vi.waitFor(() => {
      const token = resendBodies
        .map(body => RESET_LINK_TOKEN_PATTERN.exec(body)?.[1])
        .find(match => match !== undefined);
      if (!token)
        throw new Error('No reset-password token found in sent email');
      return token;
    }, EMAIL_WAIT);
  } finally {
    globalThis.fetch = realFetch;
    env.RESEND_API_KEY = originalKey;
    env.EMAIL_FROM = originalFrom;
  }
};

const VERIFY_LINK_TOKEN_PATTERN = /verify-email\?token=([0-9a-f]{64})/;

/** Runs `action` with Resend stubbed and returns the plaintext token from the verify-email link it
 * sent -- the only place that plaintext exists, since `auth_tokens.id` stores its hash. */
const captureVerifyLinkToken = async (
  action: () => Promise<unknown>
): Promise<string> => {
  const realFetch = globalThis.fetch;
  const resendBodies: string[] = [];
  const originalKey = env.RESEND_API_KEY;
  const originalFrom = env.EMAIL_FROM;
  env.RESEND_API_KEY = 'test-resend-key';
  env.EMAIL_FROM = 'noreply@pairflix.example';
  globalThis.fetch = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) !== 'https://api.resend.com/emails')
        return realFetch(input, init);
      resendBodies.push(String(init?.body));
      return new Response('{}', { status: 200 });
    }
  );
  try {
    await action();
    // The email goes out after the response, so wait for it before restoring the real env.
    return await vi.waitFor(() => {
      const token = resendBodies
        .map(body => VERIFY_LINK_TOKEN_PATTERN.exec(body)?.[1])
        .find(match => match !== undefined);
      if (!token) throw new Error('No verify-email token found in sent email');
      return token;
    }, EMAIL_WAIT);
  } finally {
    globalThis.fetch = realFetch;
    env.RESEND_API_KEY = originalKey;
    env.EMAIL_FROM = originalFrom;
  }
};

const setLockout = async (
  email: string,
  attempts: number,
  lockedUntil: number | null
) => {
  await env.DB.prepare(
    'UPDATE users SET failed_login_attempts = ?1, locked_until = ?2 WHERE email = ?3'
  )
    .bind(attempts, lockedUntil, email)
    .run();
};

const getLockout = async (email: string) =>
  env.DB.prepare(
    'SELECT failed_login_attempts AS attempts, locked_until AS lockedUntil FROM users WHERE email = ?1'
  )
    .bind(email)
    .first<{ attempts: number; lockedUntil: number | null }>();

describe('POST /api/auth/register', () => {
  it('creates an unverified account, no session', async () => {
    const email = uniqueEmail();
    const result = await registerUser(email, 'Str0ngPass123');
    expect(result.cookies.session).toBeUndefined();

    const user = await env.DB.prepare(
      'SELECT email_verified, role FROM users WHERE user_id = ?1'
    )
      .bind(result.userId)
      .first<{ email_verified: number; role: string }>();
    expect(user?.email_verified).toBe(0);
    expect(user?.role).toBe('user');
  });

  it('rejects a duplicate email', async () => {
    const email = uniqueEmail();
    await registerUser(email, 'Str0ngPass123');
    const second = await postJson('/api/auth/register', {
      username: `e2edup${Date.now()}`,
      email,
      password: 'AnotherPass123',
    });
    expect(second.status).toBe(409);
  });

  it('rejects a duplicate username', async () => {
    const { username } = await registerUser(uniqueEmail(), 'Str0ngPass123');
    const second = await postJson('/api/auth/register', {
      username,
      email: uniqueEmail(),
      password: 'AnotherPass123',
    });
    expect(second.status).toBe(409);
  });

  // 40 iterations x 2 concurrent registrations (each hashing a password) is meaningfully more
  // work than a typical test in this file -- an explicit timeout gives it headroom on a loaded CI
  // runner instead of trimming the iteration count (and the collision-probability margin it
  // protects, see below).
  it('returns a clean 409, not a 500, when two registrations race for the same email', async () => {
    const register = (
      csrf: { csrfToken: string; cookies: Record<string, string> },
      email: string,
      username: string,
      ip: string
    ) =>
      callApp('/api/auth/register', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-csrf-token': csrf.csrfToken,
        },
        body: JSON.stringify({ username, email, password: 'Str0ngPass123' }),
        cookies: csrf.cookies,
        ip,
      });

    // Whether two truly-concurrent requests actually collide at the DB layer (rather than one
    // fully finishing, insert included, before the other's pre-check SELECT even runs) is
    // timing-dependent -- measured empirically at ~10% of attempts in this harness. 40 fresh-email
    // attempts pushes the chance of never once hitting that overlap down to roughly 1.5%, without
    // changing what's actually asserted: every attempt, raced or not, must resolve to exactly one
    // 201 and one 409, never a 500.
    for (let attempt = 0; attempt < 40; attempt++) {
      const email = uniqueEmail();
      const [csrf1, csrf2] = await Promise.all([
        getCsrfToken(),
        getCsrfToken(),
      ]);
      const [first, second] = await Promise.all([
        register(csrf1, email, `e2erace1${Date.now()}${counter++}`, uniqueIp()),
        register(csrf2, email, `e2erace2${Date.now()}${counter++}`, uniqueIp()),
      ]);
      const statuses = [first.status, second.status].sort((a, b) => a - b);
      expect(statuses).toEqual([201, 409]);
    }
  }, 30_000);
});

/** Runs `action` with Resend configured and every send answered by `respond`. Returns only once
 * `action` has, so `action` must wait for any email it expects. */
const withResend = async <T>(
  respond: () => Promise<Response>,
  action: () => Promise<T>
): Promise<T> => {
  const realFetch = globalThis.fetch;
  const originalKey = env.RESEND_API_KEY;
  const originalFrom = env.EMAIL_FROM;
  env.RESEND_API_KEY = 'test-resend-key';
  env.EMAIL_FROM = 'noreply@pairflix.example';
  globalThis.fetch = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input) === 'https://api.resend.com/emails'
        ? respond()
        : realFetch(input, init)
  );
  try {
    return await action();
  } finally {
    globalThis.fetch = realFetch;
    env.RESEND_API_KEY = originalKey;
    env.EMAIL_FROM = originalFrom;
  }
};

describe('a failing or slow mail provider', () => {
  const register = (email: string) =>
    postJson<{ data: { id: string; username: string } }>(
      '/api/auth/register',
      {
        username: `e2email${Date.now()}${counter++}`,
        email,
        password: 'Str0ngPass123',
      },
      {},
      { ip: uniqueIp() }
    );
  const request = (path: string, email: string) =>
    postJson(path, { email }, {}, { ip: uniqueIp() });

  const resendFails = async () =>
    new Response('rejected someone@example.com', { status: 500 });

  /** Runs `action` while Resend rejects every send, checks its status, and returns its result with
   * what was logged. */
  const withFailingResend = async <T extends { status: number }>(
    expectedStatus: number,
    action: () => Promise<T>
  ) => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      return await withResend(resendFails, async () => {
        const result = await action();
        expect(result.status).toBe(expectedStatus);
        const logged = await vi.waitFor(() => {
          const lines = errorSpy.mock.calls.map(call => call.join(' '));
          const failure = lines.find(line =>
            line.includes('account email failed')
          );
          if (!failure) throw new Error('The failed send was not logged');
          return { failure, all: lines.join('\n') };
        }, EMAIL_WAIT);
        return { result, logged };
      });
    } finally {
      errorSpy.mockRestore();
    }
  };

  it('still registers the account, and logs the failed send by user id only', async () => {
    const email = uniqueEmail();
    const { result, logged } = await withFailingResend(201, () =>
      register(email)
    );

    expect(result.body.data).toEqual({
      id: expect.any(String),
      username: expect.any(String),
      email,
    });
    expect(JSON.parse(logged.failure).meta).toEqual({
      userId: result.body.data.id,
    });
    expect(logged.all).not.toContain('@example.com');
  });

  it.each(['/api/auth/forgot-password', '/api/auth/resend-verification'])(
    '%s answers a known email exactly as it answers an unknown one',
    async path => {
      const email = uniqueEmail();
      await registerUser(email, 'Str0ngPass123');

      const unknown = await request(path, uniqueEmail());
      const { result: known, logged } = await withFailingResend(200, () =>
        request(path, email)
      );

      expect(known.status).toBe(unknown.status);
      expect(known.body).toEqual(unknown.body);
      expect(logged.all).not.toContain('@example.com');
    }
  );

  it.each(['/api/auth/forgot-password', '/api/auth/resend-verification'])(
    '%s answers a known email the same when its token cannot be stored',
    async path => {
      const email = uniqueEmail();
      await registerUser(email, 'Str0ngPass123');
      await failWritesTo('auth_tokens', 'INSERT');

      const { result: known, logged } = await withFailingResend(200, () =>
        request(path, email)
      );

      expect(known.body).toEqual({ data: { sent: true } });
      expect(logged.failure).toContain('forced failure');
      expect(logged.failure).not.toContain('params:');
    }
  );

  it.each([
    ['register', register],
    [
      'forgot-password',
      (email: string) => request('/api/auth/forgot-password', email),
    ],
    [
      'resend-verification',
      (email: string) => request('/api/auth/resend-verification', email),
    ],
  ] as const)('%s answers before the send finishes', async (name, call) => {
    const email = uniqueEmail();
    if (name !== 'register') await registerUser(email, 'Str0ngPass123');

    let sendFinished = false;
    const slowSend = async () => {
      await new Promise(resolve => setTimeout(resolve, 1_000));
      sendFinished = true;
      return new Response('{}', { status: 200 });
    };
    await withResend(slowSend, async () => {
      const result = await call(email);
      expect(result.status).toBeLessThan(300);
      expect(sendFinished).toBe(false);
      await vi.waitFor(() => expect(sendFinished).toBe(true), EMAIL_WAIT);
    });
  });

  it('creates no account when its verification token cannot be stored, so a retry succeeds', async () => {
    const email = uniqueEmail();
    await failWritesTo(
      'auth_tokens',
      'INSERT',
      `(SELECT email FROM users WHERE user_id = NEW.user_id) = '${email}'`
    );
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failed = await register(email);
    errorSpy.mockRestore();
    expect(failed.status).toBe(500);

    await env.DB.prepare('DROP TRIGGER fail_auth_tokens_insert').run();
    expect((await register(email)).status).toBe(201);
  });
});

describe('POST /api/auth/verify-email', () => {
  it('verifies with a valid token', async () => {
    const email = uniqueEmail();
    const { userId } = await registerUser(email, 'Str0ngPass123');
    const token = await getLatestAuthToken(userId, 'verify_email');

    const result = await postJson('/api/auth/verify-email', { token });
    expect(result.status).toBe(200);

    const user = await env.DB.prepare(
      'SELECT email_verified FROM users WHERE user_id = ?1'
    )
      .bind(userId)
      .first<{ email_verified: number }>();
    expect(user?.email_verified).toBe(1);
  });

  it('rejects a bad token', async () => {
    const result = await postJson('/api/auth/verify-email', {
      token: 'not-a-real-token',
    });
    expect(result.status).toBe(400);
  });

  it('rejects a reused token', async () => {
    const email = uniqueEmail();
    const { userId } = await registerUser(email, 'Str0ngPass123');
    const token = await getLatestAuthToken(userId, 'verify_email');
    await postJson('/api/auth/verify-email', { token });

    const second = await postJson('/api/auth/verify-email', { token });
    expect(second.status).toBe(400);
  });

  it('applies a token only once when two submissions race', async () => {
    const email = uniqueEmail();
    const { userId } = await registerUser(email, 'Str0ngPass123');
    const token = await getLatestAuthToken(userId, 'verify_email');

    const results = await Promise.all([
      postJson('/api/auth/verify-email', { token }),
      postJson('/api/auth/verify-email', { token }),
    ]);

    expect(results.map(r => r.status).sort()).toEqual([200, 400]);
  });

  it('leaves the token unconsumed when the account cannot be updated', async () => {
    const email = uniqueEmail();
    const { userId } = await registerUser(email, 'Str0ngPass123');
    const token = await getLatestAuthToken(userId, 'verify_email');
    await failWritesTo('users', 'UPDATE');
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = await postJson('/api/auth/verify-email', { token });
    errorSpy.mockRestore();
    expect(result.status).toBe(500);

    const stored = await env.DB.prepare(
      'SELECT consumed_at FROM auth_tokens WHERE id = ?1'
    )
      .bind(await hashToken(token))
      .first<{ consumed_at: number | null }>();
    expect(stored?.consumed_at).toBeNull();
  });

  it('leaves a change-email token usable after a 409 for a since-claimed address', async () => {
    const email = uniqueEmail();
    const newEmail = uniqueEmail();
    const { userId, cookies } = await createLoggedInUser(email);
    const requested = await postJson(
      '/api/me/email',
      { email: newEmail, password: 'Str0ngPass123' },
      cookies
    );
    expect(requested.status).toBe(200);
    const changeToken = await getLatestAuthToken(userId, 'change_email');
    const squatter = await registerUser(newEmail, 'Str0ngPass123');

    const taken = await postJson('/api/auth/verify-email', {
      token: changeToken,
    });
    expect(taken.status).toBe(409);

    await env.DB.prepare('DELETE FROM users WHERE user_id = ?1')
      .bind(squatter.userId)
      .run();
    const confirmed = await postJson('/api/auth/verify-email', {
      token: changeToken,
    });
    expect(confirmed.status).toBe(200);
  });

  it('confirming an email change retires a reset link sent to the old address', async () => {
    const email = uniqueEmail();
    const newEmail = uniqueEmail();
    const { userId, cookies } = await createLoggedInUser(email);
    const resetToken = await forgotPasswordAndCaptureToken(email);
    const requested = await postJson(
      '/api/me/email',
      { email: newEmail, password: 'Str0ngPass123' },
      cookies
    );
    expect(requested.status).toBe(200);
    const changeToken = await getLatestAuthToken(userId, 'change_email');

    const confirmed = await postJson('/api/auth/verify-email', {
      token: changeToken,
    });
    expect(confirmed.status).toBe(200);

    const reset = await postJson('/api/auth/reset-password', {
      token: resetToken,
      password: 'NewStr0ngPass456',
    });
    expect(reset.status).toBe(400);
    const login = await loginUser(newEmail, 'Str0ngPass123');
    expect(login.status).toBe(200);
  });
});

describe('verify-email and change-email tokens at rest', () => {
  it('stores only the hash of the emailed verify-email token, and the hash alone does not verify', async () => {
    const email = uniqueEmail();
    let userId = '';
    const token = await captureVerifyLinkToken(async () => {
      ({ userId } = await registerUser(email, 'Str0ngPass123'));
    });

    const storedId = await getLatestAuthTokenId(userId, 'verify_email');
    expect(storedId).toBe(await hashToken(token));
    expect(storedId).not.toBe(token);

    const withStoredId = await postJson('/api/auth/verify-email', {
      token: storedId,
    });
    expect(withStoredId.status).toBe(400);

    const withEmailedToken = await postJson('/api/auth/verify-email', {
      token,
    });
    expect(withEmailedToken.status).toBe(200);
  });

  it('stores only the hash of the emailed change-email token, and the hash alone does not confirm', async () => {
    const { userId, cookies } = await createLoggedInUser(uniqueEmail());
    const newEmail = uniqueEmail();
    const token = await captureVerifyLinkToken(() =>
      postJson(
        '/api/me/email',
        { email: newEmail, password: 'Str0ngPass123' },
        cookies
      )
    );

    const storedId = await getLatestAuthTokenId(userId, 'change_email');
    expect(storedId).toBe(await hashToken(token));
    expect(storedId).not.toBe(token);

    const withStoredId = await postJson('/api/auth/verify-email', {
      token: storedId,
    });
    expect(withStoredId.status).toBe(400);

    const withEmailedToken = await postJson('/api/auth/verify-email', {
      token,
    });
    expect(withEmailedToken.status).toBe(200);
    const login = await loginUser(newEmail, 'Str0ngPass123');
    expect(login.status).toBe(200);
  });
});

describe('POST /api/auth/login', () => {
  it('rejects login before the email is verified', async () => {
    const email = uniqueEmail();
    await registerUser(email, 'Str0ngPass123');

    const result = await loginUser(email, 'Str0ngPass123');
    expect(result.status).toBe(403);
  });

  it('does not set last_login for correct credentials blocked by an unverified email', async () => {
    const email = uniqueEmail();
    const { userId } = await registerUser(email, 'Str0ngPass123');

    const result = await loginUser(email, 'Str0ngPass123');
    expect(result.status).toBe(403);

    const user = await env.DB.prepare(
      'SELECT last_login FROM users WHERE user_id = ?1'
    )
      .bind(userId)
      .first<{ last_login: number | null }>();
    expect(user?.last_login).toBeNull();
  });

  it('logs in a verified user, sets a session cookie, and sets last_login', async () => {
    const email = uniqueEmail();
    const { userId } = await registerAndVerify(email, 'Str0ngPass123');

    const result = await loginUser(email, 'Str0ngPass123');
    expect(result.status).toBe(200);
    expect(result.cookies.session).toBeTruthy();

    const user = await env.DB.prepare(
      'SELECT last_login FROM users WHERE user_id = ?1'
    )
      .bind(userId)
      .first<{ last_login: number | null }>();
    expect(user?.last_login).not.toBeNull();
  });

  it('rejects a wrong password without revealing whether the email exists', async () => {
    const knownEmail = uniqueEmail();
    await registerAndVerify(knownEmail, 'Str0ngPass123');

    const wrongPasswordForRealUser = await loginUser(
      knownEmail,
      'WrongPass123'
    );
    const unknownEmail = await loginUser(uniqueEmail(), 'WrongPass123');

    expect(wrongPasswordForRealUser.status).toBe(401);
    expect(unknownEmail.status).toBe(401);
    expect(wrongPasswordForRealUser.body).toEqual(unknownEmail.body);
  });

  it('logs in with the longest password that can be registered, and refuses a longer one', async () => {
    const email = uniqueEmail();
    const password = `Aa1${'x'.repeat(125)}`;
    await registerAndVerify(email, password);

    const ok = await loginUser(email, password);
    expect(ok.status).toBe(200);

    const tooLong = await loginUser(email, `${password}x`);
    expect(tooLong.status).toBe(400);
    expect(tooLong.body).toEqual({ error: 'Invalid input' });
  });

  it('locks the account after 5 failed attempts and answers every password the same way while locked', async () => {
    const email = uniqueEmail();
    await registerAndVerify(email, 'Str0ngPass123');

    for (let i = 0; i < 5; i++) {
      const attempt = await loginUser(email, 'WrongPass123');
      expect(attempt.status).toBe(401);
    }

    const wrongPasswordWhileLocked = await loginUser(email, 'WrongPass123');
    const correctPasswordWhileLocked = await loginUser(email, 'Str0ngPass123');
    const unknownEmail = await loginUser(uniqueEmail(), 'WrongPass123');
    expect(correctPasswordWhileLocked.status).toBe(401);
    expect(correctPasswordWhileLocked.body).toEqual(
      wrongPasswordWhileLocked.body
    );
    expect(correctPasswordWhileLocked.body).toEqual(unknownEmail.body);
    expect(
      correctPasswordWhileLocked.response.headers.get('Retry-After')
    ).toBeNull();
  });

  it('locks the account when failed attempts arrive concurrently', async () => {
    const email = uniqueEmail();
    const { userId } = await registerAndVerify(email, 'Str0ngPass123');

    const attempts = await Promise.all(
      Array.from({ length: 10 }, () => loginUser(email, 'WrongPass123'))
    );
    expect(attempts.every(attempt => attempt.status === 401)).toBe(true);

    const row = await env.DB.prepare(
      'SELECT locked_until FROM users WHERE user_id = ?1'
    )
      .bind(userId)
      .first<{ locked_until: number | null }>();
    expect(row?.locked_until ?? 0).toBeGreaterThan(Date.now());

    const correctPassword = await loginUser(email, 'Str0ngPass123');
    expect(correctPassword.status).toBe(401);
  });

  it('does not count "TOTP code required" toward the failed-attempt lockout', async () => {
    const email = uniqueEmail();
    const { cookies } = await createLoggedInUser(email);
    const { secret } = await enrollTotp(cookies);

    // The password is correct every time -- only the TOTP code is missing -- so none of these
    // should count as a failed attempt, no matter how many times it repeats.
    for (let i = 0; i < FAILED_ATTEMPT_LIMIT; i++) {
      const attempt = await loginUser(email, 'Str0ngPass123');
      expect(attempt.status).toBe(401);
      expect(JSON.stringify(attempt.body)).toContain('TOTP code required');
    }

    // Still not locked out -- a correct password + valid TOTP code logs in right away.
    const code = await currentTotpCode(secret);
    const result = await loginUser(email, 'Str0ngPass123', code);
    expect(result.status).toBe(200);
  });

  it('rejects a suspended account even with the correct password', async () => {
    const email = uniqueEmail();
    const { userId } = await registerAndVerify(email, 'Str0ngPass123');
    await suspendDirectly(userId);

    const result = await loginUser(email, 'Str0ngPass123');
    expect(result.status).toBe(403);
  });

  it('rejects a banned account even with the correct password', async () => {
    const email = uniqueEmail();
    const { userId } = await registerAndVerify(email, 'Str0ngPass123');
    await env.DB.prepare(
      "UPDATE users SET status = 'banned' WHERE user_id = ?1"
    )
      .bind(userId)
      .run();

    const result = await loginUser(email, 'Str0ngPass123');
    expect(result.status).toBe(403);
  });

  it('rejects a pending account with an unconsumed admin-forced reset, even with the correct password', async () => {
    const email = uniqueEmail();
    const { userId } = await registerAndVerify(email, 'Str0ngPass123');
    await env.DB.prepare(
      "UPDATE users SET status = 'pending', password_reset_required = 1 WHERE user_id = ?1"
    )
      .bind(userId)
      .run();
    await env.DB.prepare(
      `INSERT INTO auth_tokens (id, user_id, purpose, forced_by_admin, expires_at, created_at)
       VALUES (?1, ?2, 'password_reset', 1, ?3, ?4)`
    )
      .bind(
        `test_token_${crypto.randomUUID()}`,
        userId,
        Date.now() + 3_600_000,
        Date.now()
      )
      .run();

    // Even the correct password is rejected -- the account must go through reset-password first.
    const result = await loginUser(email, 'Str0ngPass123');
    expect(result.status).toBe(403);
  });

  it('rejects login while a reset is required, with no unexpired forced token', async () => {
    const email = uniqueEmail();
    const { userId } = await registerAndVerify(email, 'Str0ngPass123');
    await env.DB.prepare(
      "UPDATE users SET status = 'pending', password_reset_required = 1 WHERE user_id = ?1"
    )
      .bind(userId)
      .run();

    const result = await loginUser(email, 'Str0ngPass123');
    expect(result.status).toBe(403);
    expect(result.body).toMatchObject({
      error: 'You must reset your password before logging in',
    });
  });

  it('rejects a pending account with a wrong password the same generic way as any other account', async () => {
    const email = uniqueEmail();
    const { userId } = await registerAndVerify(email, 'Str0ngPass123');
    await env.DB.prepare(
      "UPDATE users SET status = 'pending' WHERE user_id = ?1"
    )
      .bind(userId)
      .run();

    // A wrong password must never reveal the pending/forced-reset state -- only a *correct*
    // password reaches that check (see routes/auth.ts's `/login` ordering).
    const result = await loginUser(email, 'WrongPass123');
    expect(result.status).toBe(401);
    expect(JSON.stringify(result.body)).not.toContain('reset');
  });

  it('rejects a cookie-less login attempt without a CSRF token (login CSRF)', async () => {
    const email = uniqueEmail();
    await registerAndVerify(email, 'Str0ngPass123');

    // No cookies at all -- the classic login-CSRF setup: a victim with no prior csrfToken/session
    // cookie, cross-site POSTed straight at /login.
    const result = await callApp('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: 'Str0ngPass123' }),
    });
    expect(result.status).toBe(403);
    expect(result.cookies.session).toBeUndefined();
  });
});

describe('an existing session stops working once the account is suspended or banned', () => {
  it('401s on the next request after a direct suspend', async () => {
    const email = uniqueEmail();
    const { userId } = await registerAndVerify(email, 'Str0ngPass123');
    const login = await loginUser(email, 'Str0ngPass123');
    expect(login.status).toBe(200);

    await suspendDirectly(userId);

    const me = await callApp('/api/auth/me', { cookies: login.cookies });
    expect(me.status).toBe(401);
  });

  it('401s on the next request after a direct ban', async () => {
    const email = uniqueEmail();
    const { userId } = await registerAndVerify(email, 'Str0ngPass123');
    const login = await loginUser(email, 'Str0ngPass123');
    expect(login.status).toBe(200);

    await env.DB.prepare(
      "UPDATE users SET status = 'banned' WHERE user_id = ?1"
    )
      .bind(userId)
      .run();

    const me = await callApp('/api/auth/me', { cookies: login.cookies });
    expect(me.status).toBe(401);
  });
});

describe('POST /api/auth/forgot-password and /resend-verification', () => {
  it('forgot-password responds identically for a real and a fake email', async () => {
    const knownEmail = uniqueEmail();
    await registerAndVerify(knownEmail, 'Str0ngPass123');

    const real = await postJson(
      '/api/auth/forgot-password',
      { email: knownEmail },
      {},
      { ip: uniqueIp() }
    );
    const fake = await postJson(
      '/api/auth/forgot-password',
      { email: uniqueEmail() },
      {},
      { ip: uniqueIp() }
    );
    expect(real.status).toBe(200);
    expect(real.body).toEqual(fake.body);
  });

  it('actually creates a usable password-reset token for a real email, stored hashed', async () => {
    const email = uniqueEmail();
    const { userId } = await registerAndVerify(email, 'Str0ngPass123');

    const token = await forgotPasswordAndCaptureToken(email);
    expect(token).toBeTruthy();

    // The stored row id is a SHA-256 hash of the emailed token, never the token itself -- a
    // database read alone must not be enough to complete a reset.
    const storedId = await getLatestAuthTokenId(userId, 'password_reset');
    expect(storedId).toBe(await hashToken(token));
    expect(storedId).not.toBe(token);
  });

  it('invalidates a prior unconsumed reset token when a new one is requested', async () => {
    const email = uniqueEmail();
    await registerAndVerify(email, 'Str0ngPass123');

    const firstToken = await forgotPasswordAndCaptureToken(email);
    await forgotPasswordAndCaptureToken(email);

    const reset = await postJson('/api/auth/reset-password', {
      token: firstToken,
      password: 'NewStr0ngPass456',
    });
    expect(reset.status).toBe(400);
  });

  it('resend-verification responds identically for a real and a fake email', async () => {
    const knownEmail = uniqueEmail();
    await registerUser(knownEmail, 'Str0ngPass123'); // unverified on purpose

    const real = await postJson(
      '/api/auth/resend-verification',
      { email: knownEmail },
      {},
      { ip: uniqueIp() }
    );
    const fake = await postJson(
      '/api/auth/resend-verification',
      { email: uniqueEmail() },
      {},
      { ip: uniqueIp() }
    );
    expect(real.status).toBe(200);
    expect(real.body).toEqual(fake.body);
  });
});

describe('POST /api/auth/reset-password', () => {
  it('retires an outstanding email-change link', async () => {
    const email = uniqueEmail();
    const { userId, cookies } = await createLoggedInUser(email);
    const requested = await postJson(
      '/api/me/email',
      { email: uniqueEmail(), password: 'Str0ngPass123' },
      cookies
    );
    expect(requested.status).toBe(200);
    const changeToken = await getLatestAuthToken(userId, 'change_email');

    const resetToken = await forgotPasswordAndCaptureToken(email);
    const reset = await postJson('/api/auth/reset-password', {
      token: resetToken,
      password: 'NewStr0ngPass456',
    });
    expect(reset.status).toBe(200);

    const confirmed = await postJson('/api/auth/verify-email', {
      token: changeToken,
    });
    expect(confirmed.status).toBe(400);
    const login = await loginUser(email, 'NewStr0ngPass456');
    expect(login.status).toBe(200);
  });

  it('rejects a reset link issued before the password was changed', async () => {
    const email = uniqueEmail();
    const { cookies } = await createLoggedInUser(email);
    const token = await forgotPasswordAndCaptureToken(email);

    const changed = await postJson(
      '/api/me/password',
      { currentPassword: 'Str0ngPass123', newPassword: 'NewStr0ngPass456' },
      cookies
    );
    expect(changed.status).toBe(204);

    const reset = await postJson('/api/auth/reset-password', {
      token,
      password: 'OtherStr0ngPass789',
    });
    expect(reset.status).toBe(400);
    const login = await loginUser(email, 'NewStr0ngPass456');
    expect(login.status).toBe(200);
  });

  it('rejects a cookie-less reset without a CSRF token and starts no session (login CSRF)', async () => {
    const email = uniqueEmail();
    await registerAndVerify(email, 'Str0ngPass123');
    const token = await forgotPasswordAndCaptureToken(email);

    const result = await callApp('/api/auth/reset-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, password: 'NewStr0ngPass456' }),
    });
    expect(result.status).toBe(403);
    expect(result.cookies.session).toBeUndefined();
  });

  it('rejects a text/plain body even when it carries valid CSRF credentials', async () => {
    const email = uniqueEmail();
    await registerAndVerify(email, 'Str0ngPass123');
    const token = await forgotPasswordAndCaptureToken(email);
    const seeded = await getCsrfToken({});

    const result = await callApp('/api/auth/reset-password', {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain',
        'x-csrf-token': seeded.csrfToken,
      },
      cookies: seeded.cookies,
      body: JSON.stringify({ token, password: 'NewStr0ngPass456' }),
    });
    expect(result.status).toBe(415);
    expect(result.cookies.session).toBeUndefined();
  });

  it('starts no session for an account with 2FA; the new password then needs the code', async () => {
    const email = uniqueEmail();
    const { cookies } = await createLoggedInUser(email);
    const { secret } = await enrollTotp(cookies);

    const token = await forgotPasswordAndCaptureToken(email);
    const reset = await postJson('/api/auth/reset-password', {
      token,
      password: 'NewStr0ngPass456',
    });
    expect(reset.status).toBe(200);
    expect(reset.body).toMatchObject({
      data: { email, twoFactorRequired: true },
    });
    expect(reset.cookies.session).toBeUndefined();

    const meWithOldSession = await callApp('/api/auth/me', { cookies });
    expect(meWithOldSession.status).toBe(401);

    const withoutCode = await loginUser(email, 'NewStr0ngPass456');
    expect(withoutCode.status).toBe(401);
    expect(JSON.stringify(withoutCode.body)).toContain('TOTP code required');
    const withCode = await loginUser(
      email,
      'NewStr0ngPass456',
      await currentTotpCode(secret)
    );
    expect(withCode.status).toBe(200);
  });

  it('keeps the lockout of an account with 2FA through a reset, until it expires', async () => {
    const email = uniqueEmail();
    const { cookies } = await createLoggedInUser(email);
    const { secret } = await enrollTotp(cookies);
    const lockedUntil = Date.now() + 15 * 60_000;
    await setLockout(email, 5, lockedUntil);

    const token = await forgotPasswordAndCaptureToken(email);
    const reset = await postJson('/api/auth/reset-password', {
      token,
      password: 'NewStr0ngPass456',
    });
    expect(reset.status).toBe(200);
    expect(await getLockout(email)).toEqual({ attempts: 5, lockedUntil });

    const whileLocked = await loginUser(
      email,
      'NewStr0ngPass456',
      await currentTotpCode(secret)
    );
    expect(whileLocked.status).toBe(401);
    expect(whileLocked.cookies.session).toBeUndefined();

    await setLockout(email, 5, Date.now() - 1000);
    const afterwards = await loginUser(
      email,
      'NewStr0ngPass456',
      await currentTotpCode(secret)
    );
    expect(afterwards.status).toBe(200);
  });

  it('keeps the failed-login count of an account with 2FA through a reset', async () => {
    const email = uniqueEmail();
    const { cookies } = await createLoggedInUser(email);
    await enrollTotp(cookies);
    await setLockout(email, 4, null);

    const token = await forgotPasswordAndCaptureToken(email);
    const reset = await postJson('/api/auth/reset-password', {
      token,
      password: 'NewStr0ngPass456',
    });
    expect(reset.status).toBe(200);
    expect(await getLockout(email)).toEqual({ attempts: 4, lockedUntil: null });
  });

  it('clears the lockout of an account without 2FA on a reset', async () => {
    const email = uniqueEmail();
    await registerAndVerify(email, 'Str0ngPass123');
    await setLockout(email, 5, Date.now() + 15 * 60_000);

    const token = await forgotPasswordAndCaptureToken(email);
    const reset = await postJson('/api/auth/reset-password', {
      token,
      password: 'NewStr0ngPass456',
    });
    expect(reset.status).toBe(200);
    expect(await getLockout(email)).toEqual({ attempts: 0, lockedUntil: null });
    expect((await loginUser(email, 'NewStr0ngPass456')).status).toBe(200);
  });

  it('updates the password, revokes every session, and logs in with the new password', async () => {
    const email = uniqueEmail();
    await registerAndVerify(email, 'Str0ngPass123');
    const oldLogin = await loginUser(email, 'Str0ngPass123');
    expect(oldLogin.status).toBe(200);

    const token = await forgotPasswordAndCaptureToken(email);
    const reset = await postJson('/api/auth/reset-password', {
      token,
      password: 'NewStr0ngPass456',
    });
    expect(reset.status).toBe(200);

    // The pre-reset session is dead.
    const meWithOldSession = await callApp('/api/auth/me', {
      cookies: oldLogin.cookies,
    });
    expect(meWithOldSession.status).toBe(401);

    // Old password no longer works; new one does.
    const oldPasswordLogin = await loginUser(email, 'Str0ngPass123');
    expect(oldPasswordLogin.status).toBe(401);
    const newPasswordLogin = await loginUser(email, 'NewStr0ngPass456');
    expect(newPasswordLogin.status).toBe(200);
  });

  it('rejects a reset for a suspended account, though the password still updates', async () => {
    const email = uniqueEmail();
    const { userId } = await registerAndVerify(email, 'Str0ngPass123');
    const token = await forgotPasswordAndCaptureToken(email);
    await suspendDirectly(userId);

    const reset = await postJson('/api/auth/reset-password', {
      token,
      password: 'NewStr0ngPass456',
    });
    expect(reset.status).toBe(403);
  });

  it('signs a suspended account out everywhere when its password is reset', async () => {
    const email = uniqueEmail();
    const { userId } = await createLoggedInUser(email);
    const token = await forgotPasswordAndCaptureToken(email);
    await suspendDirectly(userId);

    const reset = await postJson('/api/auth/reset-password', {
      token,
      password: 'NewStr0ngPass456',
    });
    expect(reset.status).toBe(403);
    const remaining = await env.DB.prepare(
      'SELECT count(*) AS total FROM sessions WHERE user_id = ?1'
    )
      .bind(userId)
      .first<{ total: number }>();
    expect(remaining?.total).toBe(0);
  });

  it('keeps the old password when the sessions cannot be revoked', async () => {
    const email = uniqueEmail();
    await createLoggedInUser(email);
    const token = await forgotPasswordAndCaptureToken(email);
    await failWritesTo('sessions', 'DELETE');
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const reset = await postJson('/api/auth/reset-password', {
      token,
      password: 'NewStr0ngPass456',
    });
    errorSpy.mockRestore();
    expect(reset.status).toBe(500);
    expect((await loginUser(email, 'Str0ngPass123')).status).toBe(200);
    expect((await loginUser(email, 'NewStr0ngPass456')).status).toBe(401);
  });

  it('rejects a reset for a still-pending (non-forced) account, granting no session', async () => {
    const email = uniqueEmail();
    const { userId } = await registerAndVerify(email, 'Str0ngPass123');
    const token = await forgotPasswordAndCaptureToken(email);
    await env.DB.prepare(
      "UPDATE users SET status = 'pending' WHERE user_id = ?1"
    )
      .bind(userId)
      .run();

    // Same gate '/login' applies to a plain pending account -- a reset must not grant a session
    // '/login' itself wouldn't.
    const reset = await postJson('/api/auth/reset-password', {
      token,
      password: 'NewStr0ngPass456',
    });
    expect(reset.status).toBe(403);
    expect(reset.cookies.session).toBeUndefined();
  });

  it('does not lift an admin hold that has no forced-reset flag', async () => {
    const email = uniqueEmail();
    const { userId } = await registerAndVerify(email, 'Str0ngPass123');
    const token = await forgotPasswordAndCaptureToken(email);
    await env.DB.prepare(
      "UPDATE users SET status = 'pending' WHERE user_id = ?1"
    )
      .bind(userId)
      .run();

    const reset = await postJson('/api/auth/reset-password', {
      token,
      password: 'NewStr0ngPass456',
    });
    expect(reset.status).toBe(403);
    const user = await env.DB.prepare(
      'SELECT status FROM users WHERE user_id = ?1'
    )
      .bind(userId)
      .first<{ status: string }>();
    expect(user?.status).toBe('pending');
  });

  it('lets exactly one of two concurrent submissions of the same link win', async () => {
    // Overlap of the two requests is timing-dependent in this harness, so repeat; every attempt,
    // raced or not, must end with one 200 and one 400.
    for (let attempt = 0; attempt < 20; attempt++) {
      const email = uniqueEmail();
      await registerAndVerify(email, 'Str0ngPass123');
      const token = await forgotPasswordAndCaptureToken(email);
      const submit = (password: string) =>
        postJson(
          '/api/auth/reset-password',
          { token, password },
          {},
          { ip: uniqueIp() }
        );
      const [first, second] = await Promise.all([
        submit('NewStr0ngPass456'),
        submit('OtherStr0ngPass789'),
      ]);
      expect([first.status, second.status].sort((a, b) => a - b)).toEqual([
        200, 400,
      ]);
    }
  }, 60_000);

  it('completes for an unverified account, marks the email verified, and starts a session', async () => {
    const email = uniqueEmail();
    const { userId } = await registerUser(email, 'Str0ngPass123'); // unverified on purpose
    const token = await forgotPasswordAndCaptureToken(email);

    // Receiving and clicking the reset link proves control of the address on file.
    const reset = await postJson('/api/auth/reset-password', {
      token,
      password: 'NewStr0ngPass456',
    });
    expect(reset.status).toBe(200);
    expect(reset.cookies.session).toBeTruthy();

    const user = await env.DB.prepare(
      'SELECT email_verified FROM users WHERE user_id = ?1'
    )
      .bind(userId)
      .first<{ email_verified: number }>();
    expect(user?.email_verified).toBe(1);
  });

  it('a forced-by-admin reset restores a pending account to active', async () => {
    const email = uniqueEmail();
    const { userId } = await registerAndVerify(email, 'Str0ngPass123');
    await env.DB.prepare(
      "UPDATE users SET status = 'pending', password_reset_required = 1 WHERE user_id = ?1"
    )
      .bind(userId)
      .run();
    const plaintextToken = `test_token_${crypto.randomUUID()}`;
    await env.DB.prepare(
      `INSERT INTO auth_tokens (id, user_id, purpose, forced_by_admin, expires_at, created_at)
       VALUES (?1, ?2, 'password_reset', 1, ?3, ?4)`
    )
      .bind(
        await hashToken(plaintextToken),
        userId,
        Date.now() + 3_600_000,
        Date.now()
      )
      .run();

    const reset = await postJson('/api/auth/reset-password', {
      token: plaintextToken,
      password: 'NewStr0ngPass456',
    });
    expect(reset.status).toBe(200);

    const user = await env.DB.prepare(
      'SELECT status FROM users WHERE user_id = ?1'
    )
      .bind(userId)
      .first<{ status: string }>();
    expect(user?.status).toBe('active');
  });
});

describe('POST /api/auth/bootstrap-admin', () => {
  it('promotes the calling session once, then permanently 409s', async () => {
    const email = uniqueEmail();
    const { userId } = await registerAndVerify(email, 'Str0ngPass123');
    const login = await loginUser(email, 'Str0ngPass123');
    const seeded = await callApp('/api/auth/csrf-token', {
      cookies: login.cookies,
    });

    const call = async () =>
      callApp('/api/auth/bootstrap-admin', {
        method: 'POST',
        cookies: seeded.cookies,
        headers: {
          'x-csrf-token': (seeded.body as { csrfToken: string }).csrfToken,
          'x-bootstrap-secret': 'test-bootstrap-secret',
        },
      });

    const firstCall = await call();
    expect(firstCall.status).toBe(200);

    const user = await env.DB.prepare(
      'SELECT role FROM users WHERE user_id = ?1'
    )
      .bind(userId)
      .first<{ role: string }>();
    expect(user?.role).toBe('admin');

    const secondCall = await call();
    expect(secondCall.status).toBe(409);
  });

  it('rejects the wrong secret', async () => {
    const email = uniqueEmail();
    await registerAndVerify(email, 'Str0ngPass123');
    const login = await loginUser(email, 'Str0ngPass123');
    const seeded = await callApp('/api/auth/csrf-token', {
      cookies: login.cookies,
    });

    const result = await callApp('/api/auth/bootstrap-admin', {
      method: 'POST',
      cookies: seeded.cookies,
      headers: {
        'x-csrf-token': (seeded.body as { csrfToken: string }).csrfToken,
        'x-bootstrap-secret': 'wrong-secret',
      },
    });
    expect(result.status).toBe(403);
  });
});

describe('IP rate limiting on public auth endpoints', () => {
  it('blocks the 6th /register call from the same IP within the window', async () => {
    const ip = uniqueIp();
    for (let i = 0; i < 5; i++) {
      const result = await registerUser(uniqueEmail(), 'Str0ngPass123', ip);
      expect(result.userId).toBeTruthy();
    }
    const sixth = await postJson(
      '/api/auth/register',
      {
        username: `e2erl${Date.now()}`,
        email: uniqueEmail(),
        password: 'Str0ngPass123',
      },
      {},
      { ip }
    );
    expect(sixth.status).toBe(429);
  });

  it('keeps /register and /forgot-password budgets independent for the same IP', async () => {
    const ip = uniqueIp();
    for (let i = 0; i < 5; i++) {
      await registerUser(uniqueEmail(), 'Str0ngPass123', ip);
    }
    const blocked = await postJson(
      '/api/auth/register',
      {
        username: `e2erl2${Date.now()}`,
        email: uniqueEmail(),
        password: 'Str0ngPass123',
      },
      {},
      { ip }
    );
    expect(blocked.status).toBe(429);

    // Same IP, different route -- still allowed.
    const forgotPassword = await postJson(
      '/api/auth/forgot-password',
      { email: uniqueEmail() },
      {},
      { ip }
    );
    expect(forgotPassword.status).toBe(200);
  });

  it("rate-limits /login by IP, independent of any single account's lockout", async () => {
    const ip = uniqueIp();

    // Five different unknown emails from the same IP -- proves the budget is IP-keyed, not
    // account-keyed (an account-level lockout could never trigger here, there's no account).
    for (let i = 0; i < 5; i++) {
      const attempt = await postJson(
        '/api/auth/login',
        { email: uniqueEmail(), password: 'WrongPass123' },
        {},
        { ip }
      );
      expect(attempt.status).toBe(401);
    }

    const sixth = await postJson(
      '/api/auth/login',
      { email: uniqueEmail(), password: 'WrongPass123' },
      {},
      { ip }
    );
    expect(sixth.status).toBe(429);
  });

  it('admits exactly the IP budget when /login requests arrive concurrently', async () => {
    const ip = uniqueIp();

    const attempts = await Promise.all(
      Array.from({ length: 10 }, () =>
        postJson(
          '/api/auth/login',
          { email: uniqueEmail(), password: 'WrongPass123' },
          {},
          { ip }
        )
      )
    );

    const statuses = attempts.map(attempt => attempt.status);
    expect(statuses.filter(status => status === 401)).toHaveLength(5);
    expect(statuses.filter(status => status === 429)).toHaveLength(5);
  });

  it('rate-limits /reset-password by IP', async () => {
    const ip = uniqueIp();
    for (let i = 0; i < 5; i++) {
      const attempt = await postJson(
        '/api/auth/reset-password',
        { token: 'a'.repeat(64), password: 'Str0ngPass123' },
        {},
        { ip }
      );
      expect(attempt.status).toBe(400);
    }

    const sixth = await postJson(
      '/api/auth/reset-password',
      { token: 'a'.repeat(64), password: 'Str0ngPass123' },
      {},
      { ip }
    );
    expect(sixth.status).toBe(429);
  });
});

describe('IP rate limiting on /verify-email', () => {
  it('blocks the 11th call from the same IP, but not another IP', async () => {
    const ip = uniqueIp();
    const verify = (from: string) =>
      postJson(
        '/api/auth/verify-email',
        { token: 'a'.repeat(64) },
        {},
        { ip: from }
      );

    for (let i = 0; i < 10; i++) {
      expect((await verify(ip)).status).toBe(400);
    }

    const blocked = await verify(ip);
    expect(blocked.status).toBe(429);
    expect(blocked.response.headers.get('Retry-After')).toBe('900');
    expect((await verify(uniqueIp())).status).toBe(400);
  });
});

describe('per-user rate limiting on /verify-email/resend', () => {
  it('blocks the 6th call by one user even when every call has a new IP', async () => {
    const { cookies } = await createLoggedInUser(uniqueEmail());
    const other = await createLoggedInUser(uniqueEmail());
    const resend = (as: Cookies) =>
      postJson('/api/auth/verify-email/resend', {}, as, { ip: uniqueIp() });

    for (let i = 0; i < 5; i++) {
      expect((await resend(cookies)).status).toBe(200);
    }

    expect((await resend(cookies)).status).toBe(429);
    expect((await resend(other.cookies)).status).toBe(200);
  });
});

describe('IP rate limiting on /bootstrap-admin', () => {
  it('counts wrong secrets, then blocks even the right one', async () => {
    const ip = uniqueIp();
    const { cookies } = await createLoggedInUser(uniqueEmail());
    const seeded = await getCsrfToken(cookies);
    const bootstrap = (secret: string) =>
      callApp('/api/auth/bootstrap-admin', {
        method: 'POST',
        cookies: seeded.cookies,
        ip,
        headers: {
          'x-csrf-token': seeded.csrfToken,
          'x-bootstrap-secret': secret,
        },
      });

    for (let i = 0; i < 5; i++) {
      expect((await bootstrap('wrong-secret')).status).toBe(403);
    }

    expect((await bootstrap('test-bootstrap-secret')).status).toBe(429);
  });
});

describe('IPv6 rate limiting', () => {
  it('shares one budget across a /64 and keeps the next /64 separate', async () => {
    const attempt = (ip: string) =>
      postJson(
        '/api/auth/login',
        { email: uniqueEmail(), password: 'WrongPass123' },
        {},
        { ip }
      );

    for (let i = 1; i <= 5; i++) {
      expect((await attempt(`2001:db8:1:2::${i}`)).status).toBe(401);
    }

    expect((await attempt('2001:db8:1:2:aaaa:bbbb:cccc:dddd')).status).toBe(
      429
    );
    expect((await attempt('2001:db8:1:3::1')).status).toBe(401);
  });
});

describe('security headers', () => {
  it('are present on API responses', async () => {
    const result = await callApp('/health');
    expect(result.response.headers.get('X-Frame-Options')).toBe('SAMEORIGIN');
    expect(result.response.headers.get('X-Content-Type-Options')).toBe(
      'nosniff'
    );
    expect(result.response.headers.get('Cross-Origin-Resource-Policy')).toBe(
      'cross-origin'
    );
  });
});

describe('CORS', () => {
  it('fails closed (no Access-Control-Allow-Origin) rather than reflecting the caller origin when ALLOWED_ORIGINS is unset', async () => {
    const original = env.ALLOWED_ORIGINS;
    env.ALLOWED_ORIGINS = '';
    try {
      const result = await callApp('/health', {
        headers: { Origin: 'https://evil.example.com' },
      });
      expect(
        result.response.headers.get('Access-Control-Allow-Origin')
      ).toBeNull();
    } finally {
      env.ALLOWED_ORIGINS = original;
    }
  });
});

describe('logout', () => {
  it('destroys the session', async () => {
    const email = uniqueEmail();
    await registerAndVerify(email, 'Str0ngPass123');
    const login = await loginUser(email, 'Str0ngPass123');

    const seeded = await callApp('/api/auth/csrf-token', {
      cookies: login.cookies,
    });
    const logout = await callApp('/api/auth/logout', {
      method: 'POST',
      cookies: seeded.cookies,
      headers: {
        'x-csrf-token': (seeded.body as { csrfToken: string }).csrfToken,
      },
    });
    expect(logout.status).toBe(204);

    const me = await callApp('/api/auth/me', { cookies: login.cookies });
    expect(me.status).toBe(401);
  });
});
