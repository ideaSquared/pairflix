# Pairflix documentation

> **Pairflix is the household "what should WE watch tonight" decision layer.** Pre-launch alpha.
> The platform runs on Cloudflare (ADR 0001). Docs that predate the pivot are marked
> **historical** below — don't build from them.

## Start here

- [**ADR 0001 — Cloudflare stack**](./adr/0001-cloudflare-stack.md) — the stack decision and why
- [**ADR 0002 — Session-cookie auth**](./adr/0002-session-cookie-auth.md) — the auth model on Workers
- [**Architecture**](./architecture.md) — target topology, the pick path, auth, tenancy
- [**Product Requirements**](./prd.md) — what Pairflix is (household decision layer) and is not
- [**Roadmap**](./roadmap.md) — real code state, the re-platform phases, path to alpha
- [**Database schema**](./db-schema.md) — the D1 / Drizzle schema
- [**API reference**](./api-docs.md) — every endpoint, its input and what it returns
- [**Development setup**](./dev-setup.md) — pnpm + wrangler + local D1
- [**Decision log**](./decision-log.md) — decision history (recent decisions live as ADRs)

## Decision records

ADRs live in [`docs/adr/`](./adr/). Add one for any decision that reframes how the system is built.

## Repository layout

```
apps/client · apps/admin        # Vite + React SPAs on Workers static assets
services/api                     # Hono Worker (routes / middleware / lib)
packages/db                      # Drizzle schema + client + migrations
packages/lib.components          # shared UI components
packages/lib.validation          # shared request schemas
e2e/                             # Playwright end-to-end tests
docs/                            # this directory
```

## Historical (pre-pivot — retained for context, not current)

These describe the retired two-user watchlist product and the old npm/Docker stack:

- `testing-strategy.md`, `admin-auth-improvements.md`, `account-creation.md`
- `component-deduplication-summary.md`, `datatable-migration-guide.md`
- `phase-3-completion-summary.md`, `phase3-implementation-plan.md`, `phase3/`

They can be pruned once their still-useful content is folded into the docs above.

## Contributing to docs

1. Keep docs current — update them in the same PR as the code change.
2. Record significant decisions as an ADR in `docs/adr/`.
3. One schema change = one Drizzle migration + a `db-schema.md` update, same PR.
4. Update this index when you add or retire a doc.
