import { createDb } from '@pairflix/db';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { secureHeaders } from 'hono/secure-headers';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { rotateAuditLogsOnSchedule } from './lib/adminAuditLogs';
import { HttpError } from './lib/errors';
import { pruneExpiredData } from './lib/retention';
import { TMDbError } from './lib/tmdb';
import { sessionMiddlewareExceptOps } from './middleware/auth';
import { csrfMiddleware, requireJsonBody } from './middleware/csrf';
import { OPS_BASE_PATH } from './ops/paths';
import { adminRoutes } from './routes/admin';
import { authRoutes } from './routes/auth';
import { billingRoutes } from './routes/billing';
import { demoRoutes } from './routes/demo';
import { healthRoutes } from './routes/health';
import { householdsRoutes } from './routes/households';
import { meRoutes } from './routes/me';
import { opsRoutes } from './routes/ops';
import type { AppEnv, Bindings } from './types';
import { log } from './lib/log';

const app = new Hono<AppEnv>();

app.use(
  '*',
  cors({
    origin: (origin, c) => {
      const allowed = String(c.env.ALLOWED_ORIGINS ?? '')
        .split(',')
        .map(value => value.trim())
        .filter(Boolean);
      // Fail closed: an empty allowlist must grant no origin, not reflect whatever Origin the
      // caller sent (that combined with credentials: true is a reflected-origin CORS
      // anti-pattern). Returning undefined tells hono/cors to omit
      // Access-Control-Allow-Origin entirely. Local dev is unaffected -- the Vite proxy makes
      // client requests same-origin, so the browser never consults this header for them (see
      // .dev.vars.example's ALLOWED_ORIGINS comment).
      if (allowed.length === 0) return undefined;
      return allowed.includes(origin) ? origin : (allowed[0] ?? '');
    },
    credentials: true,
  })
);
// Registered after cors() so CORS preflight (OPTIONS) responses -- which cors() returns
// directly without calling next() -- skip these headers entirely; real requests still pass
// through both. crossOriginResourcePolicy is relaxed from Hono's 'same-origin' default because
// this API is deliberately called cross-origin (with credentials) by apps/client and apps/admin.
// No Content-Security-Policy is set: this Worker only ever returns JSON, so there's no HTML
// surface for a CSP to protect.
app.use('*', secureHeaders({ crossOriginResourcePolicy: 'cross-origin' }));
app.use('*', sessionMiddlewareExceptOps);
app.use('/api/*', csrfMiddleware);
app.use('/api/*', requireJsonBody);

app.route('/health', healthRoutes);
app.route('/api/auth', authRoutes);
app.route('/api/me', meRoutes);
app.route('/api/households', householdsRoutes);
app.route('/api/admin', adminRoutes);
app.route('/api/billing', billingRoutes);
app.route('/api/demo', demoRoutes);
app.route(OPS_BASE_PATH, opsRoutes);

app.notFound(c => c.json({ error: 'Not found' }, 404));
const isStatusError = (error: unknown): error is HttpError =>
  error instanceof HttpError &&
  error.statusCode >= 400 &&
  error.statusCode <= 599;

app.onError((error, c) => {
  if (!isStatusError(error)) {
    log.error('request failed', {}, error);
    return c.json({ error: 'Internal server error' }, 500);
  }
  // Hono's status union has no runtime guard; the type guard above validated the 400-599 range.
  const status = error.statusCode as ContentfulStatusCode;
  // A 4xx describes the caller's own request: expected, so warn rather than error, and its fixed
  // message is safe to return. A 5xx describes our side (a missing API key, an upstream outage)
  // and must not leak that detail. A 4xx from TMDb (its rate limit) is our quota running out, not
  // the caller's mistake, so it still logs at error.
  if (status < 500) {
    if (error instanceof TMDbError) {
      log.error('request failed', { status }, error);
    } else {
      log.warn('request rejected', { status }, error);
    }
    return c.json({ error: error.message }, status);
  }
  log.error('request failed', { status }, error);
  return c.json(
    {
      error:
        status === 502
          ? 'Upstream service unavailable'
          : 'Internal server error',
    },
    status
  );
});

export default {
  fetch: app.fetch,
  async scheduled(_controller, env, ctx) {
    const db = createDb(env.DB);
    ctx.waitUntil(
      rotateAuditLogsOnSchedule(db).catch(err => {
        log.error('audit log rotation failed', {}, err);
      })
    );
    // pruneExpiredData isolates each table's own sweep failure already -- this catch is only
    // for the (unexpected) case of the function itself rejecting.
    ctx.waitUntil(
      pruneExpiredData(db).catch(err => {
        log.error('expired data prune failed', {}, err);
      })
    );
  },
} satisfies ExportedHandler<Bindings>;
