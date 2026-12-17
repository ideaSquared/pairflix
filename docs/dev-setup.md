# Development setup

> **Cloudflare/pnpm workflow (ADR 0001).** This is how the repo builds and runs today — `docs/roadmap.md`
> tracks how it got here.

## Prerequisites

- **Node 24** (`>=24 <25`; `.nvmrc` pins the exact version CI uses, currently 24.24.0)
- **pnpm 12** (`corepack enable`; `packageManager` in `package.json` pins the exact version)
- **Wrangler** — installed per-workspace as a dev dependency; run via `pnpm exec wrangler` or the
  package scripts. No global install needed.
- A **TMDb API key**, and (for the premium re-rank) an **Anthropic API key**
- A **Cloudflare account** only for `--remote` / deploy; **local dev needs none** (Miniflare emulates
  D1 and R2)
- **No Docker** — retired from the app path (ADR 0001, P5).

## First run

```bash
git clone <repository-url> && cd pairflix
pnpm install                     # installs every workspace
cp services/api/.dev.vars.example services/api/.dev.vars   # local Worker vars (see below)
pnpm --filter @pairflix/api db:migrate:local                # create + migrate the local D1
pnpm dev                         # turbo: Worker + both SPA Workers in parallel
```

- API (Worker): `http://localhost:8787`
- Client app: `http://localhost:5173`
- Admin app: `http://localhost:5174`

## Layout

```
pairflix/
├── apps/client/        # user SPA (Vite + React), Workers static assets, wrangler.jsonc
├── apps/admin/         # admin SPA (Vite + React), Workers static assets, wrangler.jsonc
├── services/api/       # Hono Worker, wrangler.jsonc  (routes, middleware, lib)
├── packages/db/        # Drizzle schema + client + SQL migrations
├── packages/lib.components/   # shared UI
├── packages/lib.*/     # shared types / api client / utils / validation
└── docs/
```

Workspaces are declared in `pnpm-workspace.yaml` (`apps/*`, `services/*`, `packages/*`). Turborepo
(`turbo.json`) orchestrates `dev` / `build` / `test` / `lint` with caching. Internal deps use
`workspace:*`.

## Common commands (from the repo root)

```bash
pnpm dev                         # everything, in parallel (turbo)
pnpm --filter @pairflix/api dev  # just the Worker (wrangler dev)
pnpm --filter @pairflix/client dev

pnpm build                       # turbo build across workspaces
pnpm test                        # turbo test (vitest; api uses @cloudflare/vitest-plugin)
pnpm lint                        # oxlint across workspaces
pnpm format                      # prettier
pnpm -r type-check               # tsc --noEmit per workspace
```

## Local database (D1 via Miniflare)

```bash
pnpm --filter @pairflix/db db:generate         # drizzle-kit generate after editing schema.ts
pnpm --filter @pairflix/api db:migrate:local   # wrangler d1 migrations apply pairflix-db --local

# inspect the local DB
pnpm exec wrangler d1 execute pairflix-db --local --command "select * from households"
```

The local D1 lives under `.wrangler/` and is disposable — delete it and re-migrate to reset.

### Dev seed data

```bash
pnpm --filter @pairflix/api db:seed:local             # flat DevLogin fixture users (see below)
pnpm --filter @pairflix/api db:seed:households:local   # paired-up households, free + premium
```

Both are `--local`-only and idempotent (safe to rerun). `db:seed:local` seeds the account-status
fixtures `apps/client/src/components/dev/DevLogin.tsx`'s dev-only quick-login panel expects
(active/banned/suspended/admin), with no households attached. `db:seed:households:local` seeds five
households (two free-tier, three premium/active — i.e. unlimited daily picks, no region lock) so a
household-scoped flow (pick/commit, quota, provider filters) can be exercised without first
hand-creating a household through the UI/API; it prints each household's name, tier, and owner
login email on completion. All seeded users share the password `password123`.

### Signing up without email

With `RESEND_API_KEY` unset, `wrangler dev` skips every email and logs only that it skipped it, never
the link (links carry one-time tokens). Login refuses an unverified account, so a user you register
locally cannot log in until you mark them verified:

```bash
pnpm --filter @pairflix/api exec wrangler d1 execute pairflix-db --local \
  --command "update users set email_verified = 1 where email = 'you@example.com'"
```

To just log in, the seeded users above are already verified. Password reset and email change need
the emailed link for every account, seeded or not, so test those only with `RESEND_API_KEY` and
`EMAIL_FROM` set.

## Environment & secrets

- **Local Worker vars** go in `services/api/.dev.vars` (gitignored): `TMDB_API_KEY`,
  `ANTHROPIC_API_KEY`, `ALLOWED_ORIGINS`, etc. Missing optional keys degrade gracefully (the LLM
  re-rank and provider fetch log-and-skip rather than fail), matching creatorgrid's
  "unconfigured is a valid state" pattern.
- **Production secrets** are set with `wrangler secret put <NAME>` per Worker — never committed.
- **Frontend env** uses `VITE_*` in each app's `.env` (e.g. `VITE_API_URL`).

## Deploy

`services/api/wrangler.jsonc` defines named `staging`/`production` environments now (separate
`vars`/`d1_databases` each). For a real deploy, use those, not the plain per-workspace `deploy`
script (which targets the top-level, no-`--env` config -- fine for local dry-runs, not a real target):

```bash
pnpm --filter @pairflix/api exec wrangler d1 migrations apply pairflix-db-staging --env staging --remote
pnpm --filter @pairflix/api exec wrangler deploy --env staging
pnpm --filter @pairflix/client exec wrangler deploy --env staging   # after `pnpm --filter @pairflix/client build`
pnpm --filter @pairflix/admin exec wrangler deploy --env staging    # after `pnpm --filter @pairflix/admin build`
```

Real deploys go through shipper: `ship.yaml` describes the components, and
`.github/workflows/deploy.yml` calls `ideaSquared/shipper`'s reusable workflow via `workflow_dispatch`
(`ship deploy pairflix <staging|production>`).

**Not done yet:** no D1 database has been provisioned in a real Cloudflare account (the
`database_id`s in `wrangler.jsonc`'s `env.staging`/`env.production` blocks are still placeholders),
and no domain/cookie topology has been decided — **read `docs/runbook.md` before running a real
deploy**: it has the full first-deploy procedure, the complete secrets/vars list, rollback, D1 backup
(Time Travel), and — most importantly — the cross-site cookie constraint (session/CSRF cookies are
`SameSite=Lax`, so the client and API need a shared registrable domain or a proxy in front of the SPA Worker, or every
authenticated request 401s/403s after a deploy that otherwise looks successful).

## Troubleshooting

- **`wrangler dev` can't find the DB** — run `db:migrate:local` first; the binding name is `DB`, the
  database name is `pairflix-db` (see `services/api/wrangler.jsonc`).
- **A `packages/*` change isn't picked up** — Turborepo caches builds; `pnpm build` the changed
  package, or run `pnpm dev` which watches. Shared-package edits affect both apps — type-check both.
- **Auth/CSRF failures in local dev** — the client must fetch `GET /api/auth/csrf-token` and echo the
  `csrfToken` cookie back as `x-csrf-token` on writes; check `ALLOWED_ORIGINS` includes your dev
  origin.
