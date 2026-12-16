import { stripeEvents, subscriptions, type Database } from '@pairflix/db';
import { eq } from 'drizzle-orm';
import { auditInfo } from './audit';
import { newId } from './id';

/** Shape documented at stripe.com/docs/api/events/object. */
export type StripeEvent = {
  id: string;
  type: string;
  data: { object: unknown };
};

type StripeCheckoutSessionObject = {
  customer?: string;
  subscription?: string;
  metadata?: Record<string, string>;
};

/** `current_period_end` sits on the subscription itself up to API version 2025-02-24 and on each
 * subscription item from 2025-03-31 on. Webhook payloads follow the endpoint's configured API
 * version, so both shapes have to be read. */
type StripeSubscriptionObject = {
  id: string;
  customer?: string;
  current_period_end?: number;
  items?: { data?: { current_period_end?: number }[] };
  status?: string;
  metadata?: Record<string, string>;
};

type StripeInvoiceObject = {
  customer?: string;
};

type LocalSubscriptionStatus = 'active' | 'past_due' | 'canceled';

/** Maps Stripe's subscription statuses onto this product's 3-value local enum. `active`/
 * `trialing` grant premium (a trial should unlock it same as a paid period); `past_due`/`unpaid`
 * map to local `past_due`, which `lib/entitlements.ts`'s `isEffectivelyPremium` already treats as
 * not-premium without deleting the row (payment can still recover); everything else
 * (`incomplete`, `incomplete_expired`, `paused`, `canceled`, and any future/unknown status) maps
 * to `canceled` -- fails closed to no-premium rather than granting access for a status this
 * mapping doesn't recognize. */
const mapStripeStatus = (
  stripeStatus: string | undefined
): LocalSubscriptionStatus => {
  if (stripeStatus === 'active' || stripeStatus === 'trialing') return 'active';
  if (stripeStatus === 'past_due' || stripeStatus === 'unpaid')
    return 'past_due';
  return 'canceled';
};

/** The latest item period end (current API versions), else the legacy top-level field. */
const readPeriodEnd = (subscription: StripeSubscriptionObject): Date | null => {
  const itemEnds = (subscription.items?.data ?? [])
    .map(item => item.current_period_end)
    .filter((end): end is number => typeof end === 'number');
  const seconds =
    itemEnds.length > 0
      ? Math.max(...itemEnds)
      : subscription.current_period_end;
  return seconds ? new Date(seconds * 1000) : null;
};

/** Upserts a household's subscription row to premium. Shared by the checkout and subscription
 * handlers since either can be the first to see a given household -- `checkout.session.completed`
 * only ever carries the customer/subscription ids (Stripe's Session object has no period-end),
 * `customer.subscription.created`/`.updated` carry the period end this product's
 * `isEffectivelyPremium` check requires but arrive keyed by customer id, which may not be on the
 * row yet the very first time. `status` defaults to 'active' for the checkout-completed caller,
 * which has no Stripe subscription status to read yet -- payment having just succeeded is the
 * best available signal until the subscription object's own event arrives. */
const upsertPremiumSubscription = async (
  db: Database,
  householdId: string,
  fields: {
    stripeCustomerId: string;
    stripeSubscriptionId?: string;
    currentPeriodEnd?: Date;
    status?: LocalSubscriptionStatus;
  }
): Promise<void> => {
  const now = new Date();
  const { status = 'active', ...rest } = fields;
  await db
    .insert(subscriptions)
    .values({
      id: newId('sub'),
      householdId,
      tier: 'premium',
      status,
      ...rest,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: subscriptions.householdId,
      set: { tier: 'premium', status, ...rest, updatedAt: now },
    });
};

const handleCheckoutCompleted = async (
  db: Database,
  session: StripeCheckoutSessionObject
): Promise<void> => {
  const householdId = session.metadata?.householdId;
  if (!householdId || !session.customer) return;
  await upsertPremiumSubscription(db, householdId, {
    stripeCustomerId: session.customer,
    stripeSubscriptionId: session.subscription,
  });
  await auditInfo(db, 'Stripe checkout completed', 'stripe-webhook', {
    householdId,
  });
};

const handleSubscriptionChanged = async (
  db: Database,
  subscription: StripeSubscriptionObject
): Promise<void> => {
  const stripeCustomerId = subscription.customer;
  const currentPeriodEnd = readPeriodEnd(subscription);
  if (!stripeCustomerId || !currentPeriodEnd) return;
  const status = mapStripeStatus(subscription.status);

  const existing = await db
    .select({
      status: subscriptions.status,
      stripeSubscriptionId: subscriptions.stripeSubscriptionId,
      currentPeriodEnd: subscriptions.currentPeriodEnd,
    })
    .from(subscriptions)
    .where(eq(subscriptions.stripeCustomerId, stripeCustomerId))
    .get();
  // A subscription already marked canceled for this same Stripe subscription id never
  // re-activates from a delayed/out-of-order `updated` event -- a real resubscribe gets a new
  // Stripe subscription id, which isn't blocked by this check. Also guards against a delayed
  // event whose period-end predates what's already stored, since Stripe's own period end only
  // moves forward as a subscription renews.
  const existingPeriodEnd = existing?.currentPeriodEnd ?? null;
  const isStaleUpdate =
    (existing?.status === 'canceled' &&
      existing.stripeSubscriptionId === subscription.id) ||
    (existingPeriodEnd !== null &&
      currentPeriodEnd.getTime() < existingPeriodEnd.getTime());
  if (isStaleUpdate) {
    await auditInfo(
      db,
      'Stripe subscription update ignored as stale',
      'stripe-webhook',
      { stripeCustomerId, status }
    );
    return;
  }

  const updated = await db
    .update(subscriptions)
    .set({
      tier: 'premium',
      status,
      stripeSubscriptionId: subscription.id,
      currentPeriodEnd,
      updatedAt: new Date(),
    })
    .where(eq(subscriptions.stripeCustomerId, stripeCustomerId))
    .returning({ householdId: subscriptions.householdId });
  // This event beat checkout.session.completed to stamping stripeCustomerId onto the row --
  // subscription_data.metadata (lib/stripe.ts's createCheckoutSession) carries the same
  // householdId, so it's resolvable here too.
  const householdId = subscription.metadata?.householdId;
  if (updated.length === 0 && householdId) {
    await upsertPremiumSubscription(db, householdId, {
      stripeCustomerId,
      stripeSubscriptionId: subscription.id,
      currentPeriodEnd,
      status,
    });
  }
  await auditInfo(db, 'Stripe subscription updated', 'stripe-webhook', {
    stripeCustomerId,
    status,
  });
};

const handleSubscriptionDeleted = async (
  db: Database,
  subscription: StripeSubscriptionObject
): Promise<void> => {
  if (!subscription.customer) return;
  // currentPeriodEnd is left untouched, matching lib/billing.ts's mock cancelSubscription.
  await db
    .update(subscriptions)
    .set({ status: 'canceled', updatedAt: new Date() })
    .where(eq(subscriptions.stripeCustomerId, subscription.customer));
  await auditInfo(db, 'Stripe subscription canceled', 'stripe-webhook', {
    stripeCustomerId: subscription.customer,
  });
};

const handleInvoicePaymentFailed = async (
  db: Database,
  invoice: StripeInvoiceObject
): Promise<void> => {
  if (!invoice.customer) return;
  await db
    .update(subscriptions)
    .set({ status: 'past_due', updatedAt: new Date() })
    .where(eq(subscriptions.stripeCustomerId, invoice.customer));
  await auditInfo(db, 'Stripe invoice payment failed', 'stripe-webhook', {
    stripeCustomerId: invoice.customer,
  });
};

// The `as` casts below narrow a signature-verified Stripe payload to the documented object for
// its event type (stripe.com/docs/api/events/types).
const handleStripeEvent = async (
  db: Database,
  event: StripeEvent
): Promise<void> => {
  switch (event.type) {
    case 'checkout.session.completed':
      return handleCheckoutCompleted(
        db,
        event.data.object as StripeCheckoutSessionObject
      );
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
      return handleSubscriptionChanged(
        db,
        event.data.object as StripeSubscriptionObject
      );
    case 'customer.subscription.deleted':
      return handleSubscriptionDeleted(
        db,
        event.data.object as StripeSubscriptionObject
      );
    case 'invoice.payment_failed':
      return handleInvoicePaymentFailed(
        db,
        event.data.object as StripeInvoiceObject
      );
    default:
      return;
  }
};

/** Applies a verified Stripe event once. Stripe retries a webhook delivery on anything but a
 * 2xx, so the same event id can arrive more than once; the insert's primary key conflict is the
 * atomicity guarantee -- two concurrent deliveries of the same event can't both claim it. */
export const processStripeEvent = async (
  db: Database,
  event: StripeEvent
): Promise<{ duplicate: boolean }> => {
  const recorded = await db
    .insert(stripeEvents)
    .values({ id: event.id, type: event.type, processedAt: new Date() })
    .onConflictDoNothing()
    .returning({ id: stripeEvents.id });
  if (recorded.length === 0) return { duplicate: true };

  try {
    await handleStripeEvent(db, event);
  } catch (error) {
    // Release the idempotency claim. Stripe retries on any non-2xx, and without this the retry
    // would match the row inserted above and be answered as a duplicate, losing the event.
    await db.delete(stripeEvents).where(eq(stripeEvents.id, event.id));
    throw error;
  }
  return { duplicate: false };
};
