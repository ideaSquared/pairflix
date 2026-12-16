import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createPortalSession,
  isStripeConfigured,
  STRIPE_API_VERSION,
  verifyWebhookSignature,
} from './stripe';

const REAL_FETCH = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = REAL_FETCH;
});

const WEBHOOK_SECRET = 'whsec_test_secret';
const encoder = new TextEncoder();

/** Independent of `verifyWebhookSignature`'s own implementation -- signs the same way Stripe
 * itself does (stripe.com/docs/webhooks#verify-manually), not by reusing the code under test. */
const sign = async (
  payload: string,
  secret: string,
  timestamp: number
): Promise<string> => {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const digest = await crypto.subtle.sign(
    'HMAC',
    key,
    encoder.encode(`${timestamp}.${payload}`)
  );
  const hex = [...new Uint8Array(digest)]
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
  return `t=${timestamp},v1=${hex}`;
};

describe('verifyWebhookSignature', () => {
  const payload = '{"type":"checkout.session.completed"}';
  const now = 1_700_000_000_000;

  it('accepts a validly signed payload', async () => {
    const header = await sign(payload, WEBHOOK_SECRET, Math.floor(now / 1000));
    expect(
      await verifyWebhookSignature(payload, header, WEBHOOK_SECRET, 300, now)
    ).toBe(true);
  });

  it('rejects a tampered payload', async () => {
    const header = await sign(payload, WEBHOOK_SECRET, Math.floor(now / 1000));
    expect(
      await verifyWebhookSignature(
        '{"type":"tampered"}',
        header,
        WEBHOOK_SECRET,
        300,
        now
      )
    ).toBe(false);
  });

  it('rejects a signature made with the wrong secret', async () => {
    const header = await sign(payload, 'whsec_wrong', Math.floor(now / 1000));
    expect(
      await verifyWebhookSignature(payload, header, WEBHOOK_SECRET, 300, now)
    ).toBe(false);
  });

  it('rejects a timestamp outside the tolerance window', async () => {
    const staleSeconds = Math.floor(now / 1000) - 301;
    const header = await sign(payload, WEBHOOK_SECRET, staleSeconds);
    expect(
      await verifyWebhookSignature(payload, header, WEBHOOK_SECRET, 300, now)
    ).toBe(false);
  });

  it('accepts a valid signature among multiple v1 values, as sent during secret rotation', async () => {
    const timestamp = Math.floor(now / 1000);
    const validSignature = (
      await sign(payload, WEBHOOK_SECRET, timestamp)
    ).split('v1=')[1];
    const header = `t=${timestamp},v1=not-the-real-signature,v1=${validSignature}`;
    expect(
      await verifyWebhookSignature(payload, header, WEBHOOK_SECRET, 300, now)
    ).toBe(true);
  });

  it('rejects when none of several v1 values verify', async () => {
    const timestamp = Math.floor(now / 1000);
    const header = `t=${timestamp},v1=bogus-one,v1=bogus-two`;
    expect(
      await verifyWebhookSignature(payload, header, WEBHOOK_SECRET, 300, now)
    ).toBe(false);
  });

  it('rejects a malformed or missing header', async () => {
    expect(
      await verifyWebhookSignature(payload, null, WEBHOOK_SECRET, 300, now)
    ).toBe(false);
    expect(
      await verifyWebhookSignature(
        payload,
        'not-a-real-header',
        WEBHOOK_SECRET,
        300,
        now
      )
    ).toBe(false);
    expect(
      await verifyWebhookSignature(payload, 't=123', WEBHOOK_SECRET, 300, now)
    ).toBe(false);
  });
});

describe('isStripeConfigured', () => {
  it('requires both the secret key and the price id', () => {
    expect(
      isStripeConfigured({
        STRIPE_SECRET_KEY: 'sk_test',
        STRIPE_PRICE_PREMIUM: 'price_1',
      })
    ).toBe(true);
    expect(isStripeConfigured({ STRIPE_SECRET_KEY: 'sk_test' })).toBe(false);
    expect(isStripeConfigured({ STRIPE_PRICE_PREMIUM: 'price_1' })).toBe(false);
    expect(isStripeConfigured({})).toBe(false);
  });
});

describe('Stripe API requests', () => {
  const portalParams = {
    secretKey: 'sk_test',
    customerId: 'cus_1',
    returnUrl: 'https://example.test/profile',
  };

  it('pins the API version, sends an idempotency key and sets a timeout', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ url: 'https://stripe.test/p' }))
      );
    globalThis.fetch = fetchMock;

    await createPortalSession(portalParams);

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = new Headers(init.headers);
    expect(headers.get('Stripe-Version')).toBe(STRIPE_API_VERSION);
    expect(headers.get('Idempotency-Key')).toMatch(/.+/);
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('uses a fresh idempotency key per call', async () => {
    const fetchMock = vi
      .fn()
      .mockImplementation(
        async () =>
          new Response(JSON.stringify({ url: 'https://stripe.test/p' }))
      );
    globalThis.fetch = fetchMock;

    await createPortalSession(portalParams);
    await createPortalSession(portalParams);

    const keys = fetchMock.mock.calls.map(([, init]) =>
      new Headers((init as RequestInit).headers).get('Idempotency-Key')
    );
    expect(keys[0]).not.toBe(keys[1]);
  });

  it('keeps the Stripe response body out of the thrown error', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          error: { message: 'No such customer: owner@example.com' },
        }),
        { status: 400 }
      )
    );

    const error = await createPortalSession(portalParams).catch(
      (caught: unknown) => caught
    );
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain('400');
    expect(String(error)).not.toContain('owner@example.com');
  });
});
