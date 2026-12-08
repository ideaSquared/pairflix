import type { D1Migration } from 'cloudflare:test';

declare global {
	// worker-configuration.d.ts (`wrangler types`) declares `Cloudflare.Env` and `GlobalProps`; this
	// adds only the test-only binding vitest.config.ts injects. `declare global` because the import
	// above makes this file a module.
	namespace Cloudflare {
		interface Env {
			TEST_MIGRATIONS: D1Migration[];
		}
	}

	// Vite's `import.meta.glob`, as used by session-routes-csrf.test.ts. `vite/client` would declare
	// it, but vite is only a transitive dependency (via vitest) and isn't resolvable from here.
	interface ImportMeta {
		glob<T>(
			pattern: string,
			options: { query?: string; import?: string; eager: true }
		): Record<string, T>;
	}
}
