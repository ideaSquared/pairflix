# Security

Security measures actually implemented in `services/api`, the Hono Worker. For the broader system
design see `docs/architecture.md` (repo root); for the `users`/`sessions`/`audit_logs` columns these
rely on, see `docs/db-schema.md`.

## Authentication

- **Session cookie, not JWT.** `POST /api/auth/login` creates a D1 `sessions` row and sets its id as
  an HttpOnly, `SameSite=Lax` `session` cookie (`Secure` when `ENVIRONMENT=production`) —
  `middleware/auth.ts`'s `sessionMiddleware` resolves the caller from it on every request.
- **Passwords**: PBKDF2 via Web Crypto (`lib/crypto.ts`) — Workers has no native bcrypt.
- **Account lockout**: `FAILED_ATTEMPT_LIMIT` (5) consecutive bad logins locks the account for
  `LOCKOUT_MS` (15 minutes) — see `lib/session.ts`.
- **Double-submit CSRF**: `middleware/csrf.ts` requires state-changing `/api/*` requests to echo the
  readable `csrfToken` cookie back as an `x-csrf-token` header, compared with `timingSafeEqual`.
  Fetch it from `GET /api/auth/csrf-token`.
- **TOTP 2FA** (`lib/totp.ts`, `lib/two-factor.ts`): optional for regular accounts, required for
  admins — `requireAdmin` (`middleware/auth.ts`) 403s every `/api/admin/*` request until
  `POST /api/me/2fa/verify` has completed once. Secrets are AES-256-GCM encrypted at rest
  (`lib/crypto.ts`), keyed off the `SESSION_SECRET` Worker secret.
- Sensitive changes (password reset, 2FA disable) revoke the caller's other sessions.

## Rate limiting

`middleware/ip-rate-limit.ts` is D1-backed (counts recent `rate_limit_hits` rows per key in a rolling
window) rather than in-memory, since a Worker isolate doesn't persist state between requests. Past
the limit a route answers 429 with `Retry-After`. An allowed request costs one D1 insert, a blocked
one none.

| Route                                        | Limit | Window | Counted per |
| -------------------------------------------- | ----- | ------ | ----------- |
| `POST /api/auth/register`                    | 5     | 15 min | IP          |
| `POST /api/auth/login`                       | 5     | 15 min | IP          |
| `POST /api/auth/forgot-password`             | 5     | 15 min | IP          |
| `POST /api/auth/reset-password`              | 5     | 15 min | IP          |
| `POST /api/auth/resend-verification`         | 5     | 15 min | IP          |
| `POST /api/auth/verify-email`                | 10    | 15 min | IP          |
| `POST /api/auth/verify-email/resend`         | 5     | 15 min | User        |
| `POST /api/auth/bootstrap-admin`             | 5     | 15 min | IP          |
| `POST /api/me/email`                         | 5     | 15 min | IP          |
| `POST /api/me/password`                      | 5     | 15 min | IP          |
| `POST /api/me/2fa/enroll`                    | 5     | 15 min | IP          |
| `POST /api/me/2fa/verify`                    | 5     | 15 min | IP          |
| `POST /api/me/2fa/disable`                   | 5     | 15 min | IP          |
| `POST /api/households/:id/invites`           | 20    | 24 h   | User        |
| `POST /api/households/invites/:token/accept` | 10    | 15 min | IP          |
| `POST /api/demo/pick`                        | 3     | 24 h   | IP          |
| `/api/admin/*` (one budget for all of it)    | 300   | 5 min  | IP          |
| `/api/ops/*` (one budget for all of it)      | 120   | 5 min  | IP          |

- **Per IP** (`ipRateLimit`) uses `cf-connecting-ip`, which Cloudflare's edge always sets; a request
  without it (a test calling the Worker directly) skips the check. IPv4 counts per address, IPv6 per
  /64 (`lib/ipBucket.ts`), because one customer can use every address in a /64.
- **Per user** (`userRateLimit`) runs after `requireAuth`. It is for actions one account could
  repeat from many IPs.
- A limiter runs before the check of the password, code, secret or token it protects, so failed
  attempts count. `/api/admin/*` and `/api/ops/*` count requests that authentication then rejects.
- `middleware/csrf.ts` runs first: a request it rejects reaches no handler and is not counted.

## Transport & headers

`src/index.ts` applies `hono/secure-headers` (relaxed `crossOriginResourcePolicy: 'cross-origin'`,
since apps/client and apps/admin call this API cross-origin with credentials by design; no CSP, since
this Worker only ever returns JSON) and `hono/cors`, restricted to the origins listed in the
`ALLOWED_ORIGINS` Worker var.

## Audit logging

`lib/audit.ts` writes structured rows (`level`, `message`, `source`, JSON `context`) to the
`audit_logs` D1 table for auth and admin actions. `GET /api/admin/audit-logs` (paginated) and
`POST /api/admin/audit-logs/rotation` (manual retention sweep, source `admin`) expose it to admins;
`rotateAuditLogsOnSchedule` (`lib/adminAuditLogs.ts`, source `cron`) runs the same sweep
automatically via a daily Cloudflare Cron Trigger (`wrangler.jsonc`'s `triggers.crons`) — see
`docs/roadmap.md`'s P3 billing/admin notes for the history.

## Known gaps

Documented rather than silently left out — see `docs/roadmap.md` for the phase each was deferred in:

- No cron-driven provider-cache refresh (lazy/on-demand only) -- unlike audit-log retention, its
  scope (what to refresh, on what interval, at what TMDb-quota cost) isn't decided yet.
- Real Stripe billing is deferred; the current billing routes are an explicit mock.
