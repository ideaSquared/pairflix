import type { Context, MiddlewareHandler } from 'hono';
import type { AppEnv } from '../types';

type SafeParseResult<T> =
  | { success: true; data: T }
  | { success: false; error: { issues: ReadonlyArray<{ message: string }> } };

/** The slice of a Zod schema this middleware uses, so `services/api` needs no direct zod
 * dependency: every schema comes from `@pairflix/lib.validation`. */
type Schema<T> = { safeParse(input: unknown): SafeParseResult<T> };

type Target = 'json' | 'query' | 'param';

type ValidateOptions = {
  /** What a missing or malformed JSON body parses as. `null` (the default) fails every object
   * schema; `{}` lets a schema whose fields are all optional accept an empty body. */
  defaultBody?: null | Record<string, never>;
  /** Leave the schema's messages out of the 400 (login: no hint about which field was wrong). */
  omitDetails?: boolean;
};

const readTarget = async (
  c: Context<AppEnv>,
  target: Target,
  defaultBody: ValidateOptions['defaultBody']
): Promise<unknown> => {
  if (target === 'query') return c.req.query();
  if (target === 'param') return c.req.param();
  return c.req.json().catch(() => defaultBody);
};

/**
 * Validates the request body, query string or path params against a `@pairflix/lib.validation`
 * schema before the handler runs, and 400s with the API's `{ error, details }` shape when it does
 * not match. The handler reads the parsed value with `c.req.valid(target)`.
 *
 * Not `hono/validator` itself: its `json` target throws an `HTTPException` on a malformed body
 * (which `onError` would turn into a 500) and reads repeated query keys as arrays, where every
 * route here has always treated both as plain invalid input.
 */
export const validate = <T extends Target, Out extends object>(
  target: T,
  schema: Schema<Out>,
  { defaultBody = null, omitDetails = false }: ValidateOptions = {}
): MiddlewareHandler<AppEnv, string, { out: { [K in T]: Out } }> => {
  return async (c, next) => {
    const parsed = schema.safeParse(await readTarget(c, target, defaultBody));
    if (!parsed.success) {
      return c.json(
        omitDetails
          ? { error: 'Invalid input' }
          : {
              error: 'Invalid input',
              details: parsed.error.issues.map(i => i.message),
            },
        400
      );
    }
    c.req.addValidatedData(target, parsed.data);
    return next();
  };
};
