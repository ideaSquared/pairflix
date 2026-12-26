import { createDb } from '@pairflix/db';
import {
  CommitPickRequestSchema,
  CreateHouseholdRequestSchema,
  CreateInviteRequestSchema,
  HistoryPatchRequestSchema,
  HistoryQuerySchema,
  PickEventRequestSchema,
  PickEventStatsQuerySchema,
  PickRequestSchema,
  ProviderLaunchRequestSchema,
  TmdbIdParamSchema,
  type Mood,
  type PickRequest,
} from '@pairflix/lib.validation';
import { Hono } from 'hono';
import {
  cancelSubscription,
  isBillingMockEnabled,
  mockActivatePremium,
  startPortalSession,
  startRealOrMockCheckout,
} from '../lib/billing';
import { MAX_OWNED_HOUSEHOLDS, getEntitlements } from '../lib/entitlements';
import { listHistory, setEnjoyed } from '../lib/history';
import {
  acceptInvite,
  createForOwner,
  createInvite,
  listForUser,
} from '../lib/household';
import { recordPickEvent } from '../lib/pickEvents';
import { getPickEventStats } from '../lib/pickEventStats';
import { resolveProviderLaunch } from '../lib/providerLaunch';
import { commitPick, pickForHousehold } from '../lib/recommendation';
import { recomputeTasteFromRating } from '../lib/tasteRecompute';
import {
  enforcePickQuota,
  enforceRegionLock,
} from '../middleware/entitlements';
import { authedUserId, requireAuth } from '../middleware/auth';
import {
  requireHouseholdMember,
  requireHouseholdOwner,
} from '../middleware/household';
import { ipRateLimit, userRateLimit } from '../middleware/ip-rate-limit';
import { validate } from '../middleware/validate';
import type { AppEnv } from '../types';
import { log } from '../lib/log';

/**
 * Covers what the current Express `household.routes.ts` mounts under `/api/households` (CRUD,
 * invites, pick, commit, provider-launch, pick-events) plus `history.routes.ts`'s two routes and
 * `billing.routes.ts`'s household-scoped entitlements/checkout/cancel/mock-activate (the flat
 * `/api/billing/*` + body `household_id` shape in Express becomes `/:id/billing/*`, matching every
 * other household-scoped route here and reusing `requireHouseholdOwner` instead of Express's own
 * per-handler owner check). Also mounts accept-invite, which exists in Express
 * (`householdInvites.routes.ts`) but is never actually registered on the app router there --
 * without it, an invite can be created but never accepted.
 *
 * `/:id/history` and `/:id/picks/:tmdbId/launch` both run `enforceRegionLock` even though neither
 * is the pick endpoint -- they're the other two places a caller picks which region's provider data
 * to see, so the same free-tier GB-lock applies. The standalone `GET /api/providers/:tmdbId`
 * used to be a third, ungated place -- deleted rather than fixed, since it had no callers anywhere
 * in the codebase; see docs/roadmap.md.
 */
export const householdsRoutes = new Hono<AppEnv>();

householdsRoutes.use('*', requireAuth);

householdsRoutes.get('/', async c => {
  const userId = authedUserId(c);
  const db = createDb(c.env.DB);
  const households = await listForUser(db, userId);
  return c.json({ households });
});

householdsRoutes.post(
  '/',
  validate('json', CreateHouseholdRequestSchema),
  async c => {
    const userId = authedUserId(c);
    const input = c.req.valid('json');
    const db = createDb(c.env.DB);
    const household = await createForOwner(db, userId, input.name || null);
    if (!household) {
      return c.json(
        {
          error: 'household_limit_reached',
          details: [`You can own at most ${MAX_OWNED_HOUSEHOLDS} households`],
        },
        403
      );
    }
    return c.json({ household }, 201);
  }
);

/** Per user, not per household: an owner of several households still has one budget. */
const createInviteRateLimit = userRateLimit({
  routeName: 'invite-create',
  limit: 20,
  windowMinutes: 1440,
});

householdsRoutes.post(
  '/:id/invites',
  requireHouseholdOwner,
  createInviteRateLimit,
  validate('json', CreateInviteRequestSchema),
  async c => {
    const householdId = c.req.param('id');
    const userId = authedUserId(c);
    const input = c.req.valid('json');
    const db = createDb(c.env.DB);
    const invite = await createInvite(
      db,
      householdId,
      userId,
      input.email ?? null
    );
    return c.json({ invite }, 201);
  }
);

/** Per IP, so guessing tokens from several accounts shares one budget. */
const acceptInviteRateLimit = ipRateLimit({
  routeName: 'invite-accept',
  limit: 10,
  windowMinutes: 15,
});

householdsRoutes.post(
  '/invites/:token/accept',
  acceptInviteRateLimit,
  async c => {
    const userId = authedUserId(c);
    const token = c.req.param('token');
    const db = createDb(c.env.DB);
    const result = await acceptInvite(db, token, userId);
    return c.json(result);
  }
);

householdsRoutes.post(
  '/:id/pick',
  requireHouseholdMember,
  enforceRegionLock,
  enforcePickQuota,
  validate('json', PickRequestSchema),
  async c => {
    const householdId = c.req.param('id');
    const userId = authedUserId(c);
    const input = c.req.valid('json');

    // Free-tier households get their region silently overridden -- see enforceRegionLock.
    const entitlements = c.get('entitlements');
    const request: PickRequest = {
      ...input,
      ...(entitlements?.regionLock ? { region: entitlements.regionLock } : {}),
    };

    const db = createDb(c.env.DB);
    const result = await pickForHousehold(c.env, db, householdId, request);
    c.executionCtx.waitUntil(
      recordPickEvent(db, {
        householdId,
        userId,
        tmdbId: result.pick.tmdbId,
        mediaType: result.pick.mediaType,
        kind: 'proposed',
        mood: request.mood,
        minutesBudget: request.minutes,
        region: request.region ?? null,
      }).catch(err => {
        log.warn('proposed pick event record failed', { householdId }, err);
      })
    );
    return c.json(result);
  }
);

householdsRoutes.post(
  '/:id/picks/:tmdbId/commit',
  requireHouseholdMember,
  validate('param', TmdbIdParamSchema),
  validate('json', CommitPickRequestSchema),
  async c => {
    const householdId = c.req.param('id');
    const userId = authedUserId(c);
    const { tmdbId } = c.req.valid('param');
    const input = c.req.valid('json');

    const db = createDb(c.env.DB);
    const result = await commitPick(
      c.env,
      db,
      householdId,
      userId,
      tmdbId,
      input
    );
    return c.json({ recorded: true, id: result.id }, 201);
  }
);

householdsRoutes.get(
  '/:id/history',
  requireHouseholdMember,
  enforceRegionLock,
  validate('query', HistoryQuerySchema),
  async c => {
    const householdId = c.req.param('id');
    const input = c.req.valid('query');

    const entitlements = c.get('entitlements');
    const region = entitlements?.regionLock ?? input.region ?? 'GB';

    const db = createDb(c.env.DB);
    const result = await listHistory(
      db,
      householdId,
      input.page,
      input.limit,
      region
    );
    return c.json(result);
  }
);

householdsRoutes.patch(
  '/:id/history/:watchedId',
  requireHouseholdMember,
  enforceRegionLock,
  validate('json', HistoryPatchRequestSchema),
  async c => {
    const householdId = c.req.param('id');
    const watchedId = c.req.param('watchedId');
    const input = c.req.valid('json');

    const entitlements = c.get('entitlements');
    const region = entitlements?.regionLock ?? 'GB';

    const db = createDb(c.env.DB);
    const entry = await setEnjoyed(
      db,
      householdId,
      watchedId,
      input.enjoyed,
      region
    );
    if (!entry) return c.json({ error: 'Not found' }, 404);

    if (input.enjoyed !== null) {
      c.executionCtx.waitUntil(
        recomputeTasteFromRating(
          c.env,
          db,
          householdId,
          entry.tmdbId,
          entry.mediaType,
          input.enjoyed,
          // entry.moodAtPick only ever comes from a validated MoodSchema value written at
          // commit time (CommitPickRequestSchema.mood) -- the column itself is unconstrained
          // text so the type here is widened, but every writer already narrowed it.
          entry.moodAtPick as Mood | null
        ).catch(err => {
          log.warn('taste profile recompute failed', {}, err);
        })
      );
    }
    return c.json({ entry });
  }
);

householdsRoutes.post(
  '/:id/picks/:tmdbId/launch',
  requireHouseholdMember,
  enforceRegionLock,
  validate('param', TmdbIdParamSchema),
  validate('json', ProviderLaunchRequestSchema),
  async c => {
    const householdId = c.req.param('id');
    const userId = authedUserId(c);
    const { tmdbId } = c.req.valid('param');
    const input = c.req.valid('json');

    const entitlements = c.get('entitlements');
    const region = entitlements?.regionLock ?? input.region ?? 'GB';

    const db = createDb(c.env.DB);
    const resolved = await resolveProviderLaunch(
      c.env,
      db,
      tmdbId,
      input.mediaType,
      input.providerSlug,
      region
    );
    c.executionCtx.waitUntil(
      recordPickEvent(db, {
        householdId,
        userId,
        tmdbId,
        mediaType: input.mediaType,
        kind: 'provider_launched',
        providerSlug: input.providerSlug,
        region,
      }).catch(err => {
        log.warn('provider launch event record failed', { householdId }, err);
      })
    );
    return c.json(resolved);
  }
);

householdsRoutes.post(
  '/:id/pick-events',
  requireHouseholdMember,
  validate('json', PickEventRequestSchema),
  async c => {
    const householdId = c.req.param('id');
    const userId = authedUserId(c);
    const input = c.req.valid('json');

    const db = createDb(c.env.DB);
    const result = await recordPickEvent(db, {
      householdId,
      userId,
      tmdbId: input.tmdbId,
      mediaType: input.mediaType,
      kind: input.kind,
      mood: input.mood,
      minutesBudget: input.minutesBudget,
    });
    return c.json({ recorded: true, id: result.id }, 201);
  }
);

householdsRoutes.get(
  '/:id/pick-events/stats',
  requireHouseholdMember,
  validate('query', PickEventStatsQuerySchema),
  async c => {
    const householdId = c.req.param('id');
    const input = c.req.valid('query');

    const db = createDb(c.env.DB);
    const stats = await getPickEventStats(db, householdId, input.windowDays);
    return c.json(stats);
  }
);

householdsRoutes.get('/:id/entitlements', requireHouseholdMember, async c => {
  const householdId = c.req.param('id');
  const db = createDb(c.env.DB);
  const entitlements = await getEntitlements(db, householdId);
  return c.json(entitlements);
});

householdsRoutes.post(
  '/:id/billing/checkout',
  requireHouseholdOwner,
  async c => {
    const householdId = c.req.param('id');
    const userId = authedUserId(c);
    const db = createDb(c.env.DB);
    const session = await startRealOrMockCheckout(
      c.env,
      db,
      householdId,
      userId
    );
    return c.json(session);
  }
);

/**
 * Stripe's self-service Billing Portal -- where a real subscription actually gets changed or
 * canceled once Stripe is configured. 501s (not configured) or 400s (no checkout yet) rather
 * than 404ing like `mock-activate` below, since this route is meant to be discoverable/callable
 * regardless of Stripe's configuration state -- the frontend can show a clear reason instead of
 * a generic missing-route error.
 */
householdsRoutes.post('/:id/billing/portal', requireHouseholdOwner, async c => {
  const householdId = c.req.param('id');
  const db = createDb(c.env.DB);
  const result = await startPortalSession(c.env, db, householdId);
  if (!result.ok) {
    return result.reason === 'not_configured'
      ? c.json({ error: 'billing_not_configured' }, 501)
      : c.json({ error: 'no_billing_account' }, 400);
  }
  return c.json({ portalUrl: result.portalUrl });
});

/**
 * Only ever cancels the mock subscription -- once Stripe is configured, this product's local row
 * is not the source of truth for cancellation, so a real subscriber is redirected to Stripe's
 * self-service Billing Portal (`/:id/billing/portal`) instead of this route silently flipping a
 * local flag that a subsequent webhook would just overwrite back to active.
 */
householdsRoutes.post('/:id/billing/cancel', requireHouseholdOwner, async c => {
  const householdId = c.req.param('id');
  const db = createDb(c.env.DB);
  const result = await cancelSubscription(c.env, db, householdId);
  if (!result.ok && result.reason === 'use_billing_portal') {
    return c.json({ error: 'use_billing_portal' }, 501);
  }
  return c.body(null, 204);
});

/**
 * Pretends not to exist (404) when the mock is disabled, matching Express's
 * `isBillingMockEnabled()` gate -- there's no real Stripe integration behind this route, so it
 * shouldn't be discoverable outside dev/demo use.
 */
householdsRoutes.post(
  '/:id/billing/mock-activate',
  requireHouseholdOwner,
  async c => {
    if (!isBillingMockEnabled(c.env))
      return c.json({ error: 'not_found' }, 404);
    const householdId = c.req.param('id');
    const db = createDb(c.env.DB);
    await mockActivatePremium(db, householdId);
    return c.json({ ok: true });
  }
);
