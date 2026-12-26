import { checkTeamMembership, createOpsHandler } from '@ideasquared/ops';
import { Hono } from 'hono';
import { log } from '../lib/log';
import { createOpsCommands } from '../ops/commands';
import { OPS_BASE_PATH } from '../ops/paths';
import { ipRateLimit } from '../middleware/ip-rate-limit';
import type { AppEnv } from '../types';

/**
 * The `eng` CLI's ops endpoint (`@ideasquared/ops`, contract v1): `GET /catalog` and `POST /invoke`.
 *
 * Deliberately outside `requireAuth`/`requireAdmin`: the caller is a developer in the
 * `ideaSquared/pairflix` GitHub team (checked with their own token on every request), not a
 * browser session with TOTP. For the same reason it is exempt from CSRF (`middleware/csrf.ts`): it
 * never reads cookies, so there is no ambient credential to forge a request with. There is no KV
 * binding, so the access check is not cached and GitHub is asked each time.
 *
 * The handler is built per request because the commands close over this request's bindings.
 */
const OPS_TEAM = { org: 'ideaSquared', team: 'pairflix' };

export const opsRoutes = new Hono<AppEnv>();

/** One `eng ops` command is two requests (catalog, then invoke), so this is 60 commands. It runs
 * before the token check, so rejected tokens count and cannot be used to flood GitHub. */
const opsRateLimit = ipRateLimit({
  routeName: 'ops',
  limit: 120,
  windowMinutes: 5,
});

opsRoutes.use('*', opsRateLimit);

opsRoutes.all('/*', c =>
  createOpsHandler({
    product: 'pairflix',
    authorize: (token, { fetch }) =>
      checkTeamMembership(token, OPS_TEAM, fetch),
    environment: c.env.ENVIRONMENT,
    commands: createOpsCommands({ env: c.env }),
    logger: log,
  })(c.req.raw, OPS_BASE_PATH)
);
