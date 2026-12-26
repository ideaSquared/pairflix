import { createDb } from '@pairflix/db';
import { sql } from 'drizzle-orm';
import type { Context } from 'hono';
import { createMiddleware } from 'hono/factory';
import { newId } from '../lib/id';
import { ipBucket } from '../lib/ipBucket';
import type { AppEnv } from '../types';
import { authedUserId } from './auth';

type RateLimitOptions = {
  /** Distinguishes this route's budget from others sharing the same caller -- part of the storage key. */
  routeName: string;
  /** Requests allowed per caller within `windowMinutes` before a 429. */
  limit: number;
  /** At most 1440: the nightly retention sweep (`lib/retention.ts`) deletes older rows. */
  windowMinutes: number;
};

/**
 * Counts `rateLimitHits` rows sharing this route+caller key rather than a separate counter binding.
 * An allowed request costs one insert and a blocked one none. Old rows are pruned by the nightly
 * retention sweep (`lib/retention.ts`), so the table does not grow without bound.
 *
 * `callerOf` names who the budget belongs to; null skips the limit.
 */
const rateLimit = (
  { routeName, limit, windowMinutes }: RateLimitOptions,
  callerOf: (c: Context<AppEnv>) => string | null
) =>
  createMiddleware<AppEnv>(async (c, next) => {
    const caller = callerOf(c);
    if (caller === null) return next();
    const key = `${routeName}:${caller}`;
    const db = createDb(c.env.DB);

    // One guarded INSERT: the count and the write run as a single D1 statement, so concurrent
    // requests can't all read the same pre-write count and all pass (see `reserveDailyPick`).
    const windowStart = Date.now() - windowMinutes * 60_000;
    const result = await db.run(sql`
			insert into rate_limit_hits (id, key, created_at)
			select ${newId('ratelimit')}, ${key}, ${Date.now()}
			where (
				select count(*) from rate_limit_hits
				where key = ${key} and created_at >= ${windowStart}
			) < ${limit}
		`);

    if (result.meta.changes === 0) {
      c.header('Retry-After', String(windowMinutes * 60));
      return c.json(
        {
          error: 'Too many requests',
          details: [
            `Limit is ${limit} per ${windowMinutes} minutes -- try again shortly`,
          ],
        },
        429
      );
    }

    return next();
  });

/**
 * Per-IP limiter (per /64 for IPv6, see `ipBucket`): for routes that run before any session exists,
 * and for guessing attacks, where the number of accounts one source uses should not matter. Mount
 * it before whatever checks the credential, so failed guesses count.
 *
 * Cloudflare's edge always sets `cf-connecting-ip`. Without it the request never passed through
 * Cloudflare (a test calling the Worker directly), and the limit is skipped.
 */
export const ipRateLimit = (options: RateLimitOptions) =>
  rateLimit(options, c => {
    const ip = c.req.header('cf-connecting-ip');
    return ip ? ipBucket(ip) : null;
  });

/**
 * Per-user limiter: for actions a signed-in account could repeat from many IPs, and where people
 * sharing one IP should not use up each other's budget. Must run after `requireAuth`.
 */
export const userRateLimit = (options: RateLimitOptions) =>
  rateLimit(options, c => `user:${authedUserId(c)}`);
