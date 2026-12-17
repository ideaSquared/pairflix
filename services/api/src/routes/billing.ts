import { createDb } from '@pairflix/db';
import { Hono } from 'hono';
import { isStripeConfigured, verifyWebhookSignature } from '../lib/stripe';
import { processStripeEvent, type StripeEvent } from '../lib/stripeWebhook';
import type { AppEnv } from '../types';

/**
 * Global Stripe surface -- unlike the household-scoped checkout/portal actions
 * (routes/households.ts, gated by requireHouseholdOwner), `/status` and `/webhook` must stay
 * public and unscoped to any one household: the frontend checks `/status` before showing a real
 * "subscribe" button, and Stripe calls `/webhook` with no household context in the URL at all
 * (the household is resolved from the event payload's metadata, see lib/stripeWebhook.ts).
 * Mounted at `/api/billing`.
 */
export const billingRoutes = new Hono<AppEnv>();

billingRoutes.get('/status', c => {
  return c.json({ configured: isStripeConfigured(c.env) });
});

billingRoutes.post('/webhook', async c => {
  const webhookSecret = c.env.STRIPE_WEBHOOK_SECRET;
  if (!webhookSecret) return c.json({ error: 'not_configured' }, 501);

  const payload = await c.req.text();
  const valid = await verifyWebhookSignature(
    payload,
    c.req.header('stripe-signature') ?? null,
    webhookSecret
  );
  if (!valid) return c.json({ error: 'invalid_signature' }, 400);

  // Trusted Stripe API response body -- shape documented at stripe.com/docs/api/events/object.
  const event = JSON.parse(payload) as StripeEvent;
  const { duplicate } = await processStripeEvent(createDb(c.env.DB), event);
  return c.json(duplicate ? { received: true, duplicate } : { received: true });
});
