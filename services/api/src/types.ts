import type { Entitlements } from './lib/entitlements';

/** Set by `vars` in every wrangler.jsonc environment, so always present at runtime. */
type AlwaysSetVar = 'ENVIRONMENT';

type OptionalBindingName = Exclude<
  { [K in keyof Env]: Env[K] extends string ? K : never }[keyof Env],
  AlwaysSetVar
>;

/** Worker bindings, vars and secrets, derived from the `Env` that `wrangler types` generates into
 * worker-configuration.d.ts from wrangler.jsonc plus the secret names in .dev.vars.example
 * (`pnpm --filter @pairflix/api cf-typegen`). Every other string value is optional: a secret may be
 * unset on any deploy, and each consumer degrades on its own ("unconfigured is a valid state"). */
export type Bindings = Omit<Env, OptionalBindingName> &
  Partial<Pick<Env, OptionalBindingName>>;

/** Request-scoped values set by middleware. */
export type Variables = {
  userId: string | null;
  /** Set by `middleware/entitlements.ts`'s `enforceRegionLock` so `enforcePickQuota` (and the
   * pick route handler, for the region-lock value itself) don't each recompute it. */
  entitlements?: Entitlements;
};

export type AppEnv = { Bindings: Bindings; Variables: Variables };
