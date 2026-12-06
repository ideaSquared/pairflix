import type { D1Migration } from 'cloudflare:test';
import type { Bindings } from '../types';

declare global {
	// `cloudflare:workers`'s `env` export is typed against this ambient `Cloudflare.Env` interface
	// (from @cloudflare/workers-types) -- extend it with our real Bindings plus the test-only binding
	// vitest.config.ts injects. `declare global` because the imports above make this file a module.
	namespace Cloudflare {
		interface Env extends Bindings {
			TEST_MIGRATIONS: D1Migration[];
		}
		// Types `exports.default` from `cloudflare:workers` as the Worker's own default export, the
		// same declaration `wrangler types` writes into worker-configuration.d.ts.
		interface GlobalProps {
			mainModule: typeof import('../index');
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
