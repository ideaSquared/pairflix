# API reference

Every endpoint of the Pairflix API (`services/api`), from its route modules. The request schemas in
`packages/lib.validation/src/schemas/` are the source of truth for fields and limits. Update this file in the same PR as a
route.

- **Local address:** `http://localhost:8787`
- **Paths:** everything is under `/api`, except `/health`. There is no version in the path.
- **Dates:** ISO 8601 strings, in UTC.

## Calling the API

### Session

Logging in sets an HttpOnly `session` cookie that lasts 30 days. The browser sends it by itself, so there is no token to store
or attach. Requests from another origin need `credentials: 'include'`, and the origin must be in `ALLOWED_ORIGINS`.

### CSRF token

1. Call `GET /api/auth/csrf-token`. It returns `{ csrfToken }` and sets the same value in a `csrfToken` cookie.
2. Send that value in the `x-csrf-token` header on every `POST`, `PATCH` and `DELETE`.

A write with a `session` or `csrfToken` cookie and no matching header gets 403. `POST /api/auth/login` and
`POST /api/auth/reset-password` need the token even without cookies.

### Bodies

Request bodies are JSON with `Content-Type: application/json`; anything else gets 415. The Stripe webhook is JSON too.

### Errors

```json
{ "error": "Invalid input", "details": ["Use at least 3 characters"] }
```

`details` is optional. `error` is a sentence on some routes and a fixed code, such as `email_taken`, on others.

| Status | Meaning                                                                                           |
| ------ | ------------------------------------------------------------------------------------------------- |
| 400    | The input does not match the schema                                                               |
| 401    | Not logged in, or a wrong password or code                                                        |
| 402    | `pick_quota_exceeded`: the household has used its free picks for today                            |
| 403    | No permission: `not_a_household_member`, `owner_only`, a missing CSRF token, or a blocked account |
| 404    | Not found                                                                                         |
| 409    | Conflict, such as `email_taken` or `username_taken`                                               |
| 410    | `invite_invalid_or_expired`                                                                       |
| 415    | The body is not JSON                                                                              |
| 429    | Too many requests, or a locked account. See [Rate limits](#rate-limits) for `Retry-After`         |
| 501    | A feature that is not configured in this environment                                              |
| 502    | An outside service, such as TMDb, failed                                                          |

### Pages of results

Lists marked "paged" take `page` (from 1) and `limit` (default 20, at most 100) and return:

```json
{
  "data": [],
  "pagination": { "page": 1, "limit": 20, "total": 0, "totalPages": 0 }
}
```

### Rate limits

Routes marked "limited" allow 5 requests per IP address in 15 minutes, counted per route, unless the table says otherwise. The
demo pick allows 3 in 24 hours. All of `/api/admin` shares 300 requests per IP address in 5 minutes, and all of `/api/ops` shares 120. An IPv6 address counts with the rest of its /64.

A 429 from these limits, or from logging in to a locked account, has a `Retry-After` header: the seconds to wait. For a rate
limit it is always the full window, so a retry may work sooner. A 429 with the error `TMDb rate limit exceeded` has no
`Retry-After`. It means that TMDb is limiting the API, and can come from both pick routes and the taste-onboarding deck.

## Accounts (`/api/auth`)

| Endpoint                    | Body                             | Returns                                                                                               | Notes                                                                                 |
| --------------------------- | -------------------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `GET /csrf-token`           |                                  | `{ csrfToken }`                                                                                       | Also sets the cookie                                                                  |
| `POST /register`            | `username`, `email`, `password`  | 201 `{ data: { id, username, email } }`                                                               | Limited. Emails a verification link. Does not log in                                  |
| `POST /login`               | `email`, `password`, `totpCode?` | `{ data: { id, username, email } }`                                                                   | Limited. Sets the session cookie. See below                                           |
| `POST /logout`              |                                  | 204                                                                                                   |                                                                                       |
| `GET /me`                   |                                  | `{ data: { id, username, email, role, status, emailVerified, totpEnabled, preferences, createdAt } }` | Needs a session                                                                       |
| `POST /verify-email`        | `token`                          | `{ data: { verified: true } }`                                                                        | Limited to 10. Also confirms a change of email address                                |
| `POST /verify-email/resend` |                                  | `{ data: { sent: true } }` or `{ data: { alreadyVerified: true } }`                                   | Limited per user, not per IP address. Needs a session                                 |
| `POST /resend-verification` | `email`                          | `{ data: { sent: true } }`                                                                            | Limited. For someone who cannot log in yet                                            |
| `POST /forgot-password`     | `email`                          | `{ data: { sent: true } }`                                                                            | Limited                                                                               |
| `POST /reset-password`      | `token`, `password`              | `{ data: { id, email, twoFactorRequired } }`                                                          | Limited. Logs in, unless `twoFactorRequired` is true: then use `POST /login`          |
| `POST /bootstrap-admin`     |                                  | `{ data: { id, email, role } }`                                                                       | Limited. Needs a session and an `x-bootstrap-secret` header. 409 once an admin exists |

- `POST /register`, `POST /resend-verification` and `POST /forgot-password` send their email after the response, so a mail
  failure is logged and never changes the response.
- A password has 8 to 128 characters, with a lower-case letter, an upper-case letter and a number.
- Every route that takes a password refuses one over 128 characters with a 400. An email address has at most 254 characters,
  and the `token` from an emailed link at most 128.
- A username has 3 to 30 letters, numbers, underscores or hyphens.
- When an account has two-factor authentication, `POST /login` without `totpCode` returns 401 `TOTP code required`. Ask for the
  code and send the request again. A backup code works too, once. Either has at most 32 characters.
- `POST /login` with a wrong password of up to 128 characters always returns the same 401, whatever the state of the account.
  Its message starts `Invalid email or password` and says to wait 15 minutes after 5 failed attempts.
- With the right password, it returns 403 for an account that is suspended, banned, pending or unverified, or that must reset its
  password.
- Five failed attempts in a row, counting wrong two-factor codes, lock an account for 15 minutes. While it is
  locked, every password gets that same 401.
- `POST /reset-password` ends a lock, except on an account with two-factor authentication: that one stays locked until the 15
  minutes are over.

## Your own account (`/api/me`)

Every route needs a session.

| Endpoint                     | Body                                   | Returns                                                                     | Notes                                                                                      |
| ---------------------------- | -------------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `POST /2fa/enroll`           | `currentPassword`                      | `{ data: { secret, otpauthUrl } }`                                          | Limited. Starts set-up. 409 if two-factor authentication is on                             |
| `POST /2fa/verify`           | `code` (6 digits)                      | `{ data: { backupCodes } }`                                                 | Limited. Turns it on. The backup codes are shown only here                                 |
| `POST /2fa/disable`          | `currentPassword`, `code`              | 204                                                                         | Limited. `code` can be a backup code. Logs out other devices                               |
| `PATCH /username`            | `username`                             | `{ data: { id, username } }`                                                |                                                                                            |
| `POST /email`                | `email`, `password`                    | `{ data: { pending: true } }`                                               | Limited. The address changes once the emailed link is opened                               |
| `POST /password`             | `currentPassword`, `newPassword`       | 204                                                                         | Limited. Logs out other devices                                                            |
| `PATCH /preferences`         | `preferences`                          | `{ data: { preferences } }`                                                 | Changes only the preferences you send                                                      |
| `GET /taste-onboarding/deck` |                                        | `{ data: { cards: [{ tmdbId, mediaType, title, posterPath, genreIds }] } }` |                                                                                            |
| `POST /taste-onboarding`     | `likedGenreIds`, `swipes`, `providers` | `{ data: { ok: true } }`                                                    | A swipe is `{ tmdbId, mediaType, genreIds, verdict }`; `verdict` is `love` or `not_for_me` |

`preferences` can hold `theme` (`light`, `dark`), `viewStyle` (`list`, `grid`), `emailNotifications`, `autoArchiveDays`,
`favoriteGenres` and `selectedProviders`. `autoArchiveDays` is 0 to 365. `favoriteGenres` holds at most 30 names of 50 characters,
and `selectedProviders` at most 50 names of 100.

`POST /taste-onboarding` takes at most 30 `likedGenreIds`, 50 `swipes` with 30 `genreIds` each, and 50 `providers` of 100
characters.

## Households (`/api/households`)

Every route needs a session. Routes with `:id` need membership of that household; "owner" means its owner only.

| Endpoint                          | Input                                                         | Returns                                                                                                    | Notes                                                                                      |
| --------------------------------- | ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `GET /`                           |                                                               | `{ households: [{ id, name, role, joinedAt, memberCount }] }`                                              |                                                                                            |
| `POST /`                          | `name?`                                                       | 201 `{ household }`                                                                                        | 403 `household_limit_reached` after 3 owned households                                     |
| `POST /:id/invites`               | `email?`                                                      | 201 `{ invite: { id, token, invitedEmail, expiresAt, acceptedAt } }`                                       | Owner. Limited to 20 per user in 24 hours. Lasts 7 days. The token is shown only here      |
| `POST /invites/:token/accept`     |                                                               | `{ householdId }`                                                                                          | Limited to 10. Any logged-in user with the token                                           |
| `POST /:id/pick`                  | `mood`, `minutes`, `providers?`, `region?`, `excludeTmdbIds?` | `{ pick, alternates, rationale, score }`                                                                   | See below                                                                                  |
| `POST /:id/picks/:tmdbId/commit`  | `mediaType`, `mood?`, `minutes?`                              | 201 `{ recorded: true, id }`                                                                               | Adds the title to the household's history                                                  |
| `POST /:id/picks/:tmdbId/launch`  | `providerSlug`, `mediaType`, `region?`                        | `{ url, providerName, region }`                                                                            | 404 `provider_not_available`                                                               |
| `GET /:id/history`                | Query: `page`, `limit`, `region?`                             | Paged                                                                                                      |                                                                                            |
| `PATCH /:id/history/:watchedId`   | `enjoyed` (true, false or null)                               | `{ entry }`                                                                                                | A rating also updates the household's taste                                                |
| `POST /:id/pick-events`           | `tmdbId`, `mediaType`, `kind`, `mood?`, `minutesBudget?`      | 201 `{ recorded: true, id }`                                                                               | `kind` is `swapped` or `dismissed`; the API records the others itself                      |
| `GET /:id/pick-events/stats`      | Query: `windowDays` (1 to 365, default 30)                    | `{ windowDays, totals, firstPickAcceptanceRate, providerClicksBySlug }`                                    |                                                                                            |
| `GET /:id/entitlements`           |                                                               | `{ tier, dailyPickLimit, picksUsedToday, picksRemaining, canUseLlmRerank, canUseMultiRegion, regionLock }` |                                                                                            |
| `POST /:id/billing/checkout`      |                                                               | `{ checkoutUrl }`                                                                                          | Owner. A mock address until Stripe is configured                                           |
| `POST /:id/billing/portal`        |                                                               | `{ portalUrl }`                                                                                            | Owner. 501 `billing_not_configured`, or 400 `no_billing_account` before the first checkout |
| `POST /:id/billing/cancel`        |                                                               | 204                                                                                                        | Owner. Mock subscriptions only: 501 `use_billing_portal` once Stripe is configured         |
| `POST /:id/billing/mock-activate` |                                                               | `{ ok: true }`                                                                                             | Owner. 404 when the billing mock is off                                                    |

### Picking a title

```http
POST /api/households/household_1a2b/pick
{ "mood": "funny", "minutes": 120, "providers": ["netflix"] }
```

```json
{
  "pick": {
    "tmdbId": 603,
    "mediaType": "movie",
    "title": "Example title",
    "year": 1999,
    "runtime": 116,
    "overview": "What it is about.",
    "posterPath": "/poster.jpg",
    "providers": {}
  },
  "alternates": [],
  "rationale": "Why this title was picked.",
  "score": 0.82
}
```

- `mood` is `funny`, `dark`, `feelgood`, `tense`, `romantic`, `thoughtful` or `action`. `minutes` is 15 to 600. A commit's
  `minutes` and a pick event's `minutesBudget` are at most 600 too.
- `providers` has at most 50 names of 100 characters, and `excludeTmdbIds` at most 500 ids. A launch's `providerSlug` has at most
  100 characters.
- `region` is a 2-letter country code. A free household is always given its locked region (`regionLock`), here and in history and
  launch, whatever it sends.
- A free household has 3 picks a day, reset at midnight UTC. Over it, the answer is 402 `pick_quota_exceeded` with
  the `entitlements`. A pick that fails does not count.
- 404 means that no title fits.

## Demo (`/api/demo`)

| Endpoint     | Input                | Returns              | Notes                                                                                   |
| ------------ | -------------------- | -------------------- | --------------------------------------------------------------------------------------- |
| `POST /pick` | As for a normal pick | As for a normal pick | No account needed. The visitor's country, from Cloudflare, replaces `region` when known |

## Billing (`/api/billing`)

| Endpoint        | Returns                          | Notes                                                                     |
| --------------- | -------------------------------- | ------------------------------------------------------------------------- |
| `GET /status`   | `{ configured }`                 | Public. Whether Stripe is set up                                          |
| `POST /webhook` | `{ received: true, duplicate? }` | For Stripe only, checked by its signature. 501 when the secret is not set |

## Admin (`/api/admin`)

Every route needs a session, the `admin` role and two-factor authentication turned on. Without either, the answer is 403.

### Users

A user is `{ id, username, email, role, status, emailVerified, failedLoginAttempts, lockedUntil, lastLogin, createdAt }`.
`role` is `user` or `admin`. `status` is `active`, `inactive`, `pending`, `suspended` or `banned`.

| Endpoint                                    | Input                                                         | Returns                                                                             | Notes                                                                                            |
| ------------------------------------------- | ------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `GET /dashboard-stats`                      |                                                               | `{ totalUsers, activeUsers, totalHouseholds, premiumHouseholds, recentErrorCount }` |                                                                                                  |
| `GET /users`                                | Query: `search?`, `role?`, `status?`, `sortBy?`, `sortOrder?` | Paged                                                                               | `sortBy` is `createdAt`, `username`, `email` or `lastLogin`                                      |
| `GET /users/export`                         | Query: `role?`, `status?`                                     | CSV file                                                                            |                                                                                                  |
| `POST /users`                               | `username`, `email`, `password`, `role?`, `status?`           | 201, the user                                                                       |                                                                                                  |
| `GET /users/:userId`                        |                                                               | The user                                                                            |                                                                                                  |
| `PATCH /users/:userId`                      | `username?`, `email?`, `role?`, `status?`                     | The user                                                                            | To suspend or ban, use the status route, which also ends sessions                                |
| `DELETE /users/:userId`                     |                                                               | 204                                                                                 |                                                                                                  |
| `PATCH /users/:userId/status`               | `status`, `reason?`                                           | The user                                                                            | Suspending or banning ends all sessions. Emails the user when set to active, suspended or banned |
| `POST /users/:userId/reset-password`        | `sendEmail?` (default true)                                   | `{ ok: true }` or `{ newPassword }`                                                 | Returns the new password only when `sendEmail` is false                                          |
| `POST /users/:userId/force-password-reset`  |                                                               | `{ ok: true }`                                                                      | Emails a reset link. The old password stops working                                              |
| `POST /users/:userId/resend-verification`   |                                                               | `{ ok: true }`                                                                      | 400 `already_verified`                                                                           |
| `POST /users/:userId/unlock`                |                                                               | The user                                                                            | Ends a lock from failed logins                                                                   |
| `GET /locked-accounts`                      |                                                               | Paged                                                                               |                                                                                                  |
| `GET /users/:userId/sessions`               |                                                               | `{ sessions: [{ id, ipAddress, userAgent, deviceInfo, createdAt, expiresAt }] }`    |                                                                                                  |
| `DELETE /users/:userId/sessions/:sessionId` |                                                               | 204                                                                                 |                                                                                                  |
| `DELETE /users/:userId/sessions`            |                                                               | `{ terminated }`                                                                    | The number of sessions ended                                                                     |

`search`, here and for content, has at most 48 characters.

### Audit log

| Endpoint                    | Input                                 | Returns                                                    | Notes                                                |
| --------------------------- | ------------------------------------- | ---------------------------------------------------------- | ---------------------------------------------------- |
| `GET /audit-logs`           | Query: `page`, `limit`                | Paged `{ id, level, message, context, source, createdAt }` | `limit` defaults to 100, at most 500                 |
| `GET /audit-logs/:level`    | Query: `page`, `limit`                | As above                                                   | `level` is `info`, `warn`, `error` or `debug`        |
| `GET /audit-logs/sources`   |                                       | `{ sources }`                                              |                                                      |
| `GET /audit-logs/stats`     |                                       | `{ total, byLevel, oldestAt, newestAt }`                   |                                                      |
| `POST /audit-logs/rotation` | `retentionDays?`, 1 to 3650 per level | `{ deleted }`, a number per level                          | Deletes old entries now. A nightly job does the same |

### Settings

| Endpoint          | Input                  | Returns      | Notes                                        |
| ----------------- | ---------------------- | ------------ | -------------------------------------------- |
| `GET /settings`   |                        | All settings | A nested object                              |
| `PATCH /settings` | The settings to change | All settings | Send the same nested shape with only changes |

The settings are `general.siteName` (text, at most 100 characters, used in the admin app's page titles) and
`recommendation.llm_rerank` (true or false). `PATCH` refuses any other key, or a value of the wrong type, with a 400 and saves
nothing.

### Content and reports

Content is `{ id, title, type, status, reportedCount, removalReason, createdAt, updatedAt }`. `type` is `movie`, `show` or
`episode`. `status` is `active`, `pending`, `flagged` or `removed`.

| Endpoint                            | Input                                                         | Returns                                                                                  | Notes                                               |
| ----------------------------------- | ------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | --------------------------------------------------- |
| `GET /content`                      | Query: `search?`, `type?`, `status?`, `sortBy?`, `sortOrder?` | Paged                                                                                    | `sortBy` is `reportedCount`, `createdAt` or `title` |
| `PATCH /content/:contentId`         | `title?`, `status?`                                           | The content                                                                              |                                                     |
| `PATCH /content/:contentId/flag`    |                                                               | The content                                                                              |                                                     |
| `PATCH /content/:contentId/approve` |                                                               | The content                                                                              |                                                     |
| `PATCH /content/:contentId/remove`  | `reason?`                                                     | The content                                                                              |                                                     |
| `GET /content/:contentId/reports`   |                                                               | `{ reports: [{ id, reason, details, status, createdAt, updatedAt, reporterUsername }] }` |                                                     |
| `PATCH /reports/:reportId/dismiss`  |                                                               | `{ id, status }`                                                                         |                                                     |

## Health (`/health`)

| Endpoint     | Returns            | Notes                                                           |
| ------------ | ------------------ | --------------------------------------------------------------- |
| `GET /`      | `{ status: "ok" }` | Does not touch the database                                     |
| `GET /ready` | `{ status: "ok" }` | Checks the database. 503 `{ status: "degraded" }` when it fails |

## Developer tools (`/api/ops`)

Used by the `eng` CLI, not by the apps. It takes a GitHub token instead of a session, and only members of the `pairflix` team on
GitHub get in.
