import {
  AdminResetPasswordRequestSchema,
  HistoryQuerySchema,
  LoginRequestSchema,
  TmdbIdParamSchema,
} from '@pairflix/lib.validation';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import type { AppEnv } from '../types';
import { validate } from './validate';

const app = new Hono<AppEnv>();
app.post('/login', validate('json', LoginRequestSchema), c =>
  c.json({ email: c.req.valid('json').email })
);
app.post(
  '/quiet-login',
  validate('json', LoginRequestSchema, { omitDetails: true }),
  c => c.json({ ok: true })
);
app.post(
  '/reset',
  validate('json', AdminResetPasswordRequestSchema, { defaultBody: {} }),
  c => c.json(c.req.valid('json'))
);
app.get('/history', validate('query', HistoryQuerySchema), c =>
  c.json(c.req.valid('query'))
);
app.get('/titles/:tmdbId', validate('param', TmdbIdParamSchema), c =>
  c.json({ tmdbId: c.req.valid('param').tmdbId })
);

const postJson = (path: string, body: string) =>
  app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  });

describe('validate', () => {
  it('hands the parsed body to the handler', async () => {
    const res = await postJson(
      '/login',
      JSON.stringify({ email: 'a@example.com', password: 'secret' })
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ email: 'a@example.com' });
  });

  it('400s with the schema messages when the body does not match', async () => {
    const res = await postJson('/login', JSON.stringify({ email: 'nope' }));
    expect(res.status).toBe(400);
    const body = await res.json<{ error: string; details: string[] }>();
    expect(body.error).toBe('Invalid input');
    expect(body.details.length).toBeGreaterThan(0);
  });

  it('treats a malformed JSON body as invalid input, not a server error', async () => {
    const res = await postJson('/login', '{not json');
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'Invalid input' });
  });

  it('leaves the details out when asked to', async () => {
    const res = await postJson('/quiet-login', '{}');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid input' });
  });

  it('lets an all-optional schema accept a missing body when given a default', async () => {
    const res = await app.request('/reset', { method: 'POST' });
    expect(res.status).toBe(200);
  });

  it('coerces and defaults query values', async () => {
    const res = await app.request('/history?page=2');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ page: 2 });
  });

  it('rejects a bad query value', async () => {
    const res = await app.request('/history?page=zero');
    expect(res.status).toBe(400);
  });

  it('parses a numeric path param', async () => {
    const res = await app.request('/titles/603');
    expect(await res.json()).toEqual({ tmdbId: 603 });
  });

  it('rejects a path param that is not a positive integer', async () => {
    for (const bad of ['abc', '0', '-5', '12abc']) {
      const res = await app.request(`/titles/${bad}`);
      expect(res.status).toBe(400);
    }
  });
});
