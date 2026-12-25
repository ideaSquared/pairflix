---
name: new-backend-feature
description: Use when adding a new domain or resource to the Pairflix API (services/api, a Hono Worker on D1) that needs its own table, validation, business logic, routes and tests. Covers where each part goes, how it is registered, and how to check it.
---

# Adding a new backend feature

A request goes **route → middleware → lib → Drizzle → D1**. Work in the order below, with a `notes` domain as the example.
Skip a step the feature does not need. `routes/households.ts` and `lib/history.ts` are good real examples.

## 1. Table and migration (`packages/db`)

1. Add the table to `packages/db/src/schema.ts`, with an index on every column you filter or join on. Column types follow
   the "Drizzle & D1" section of `.claude/CLAUDE.md`.
2. Export the table and its row type from `packages/db/src/index.ts`.
3. Run `pnpm --filter @pairflix/db db:generate` and read the SQL it writes to `packages/db/migrations/`. Never edit a
   migration that has shipped; add another.
4. Document the table in `docs/db-schema.md` in the same PR.

The API tests apply the migrations themselves. For `wrangler dev`, run `pnpm --filter @pairflix/api db:migrate:local`.

## 2. Validation (`packages/lib.validation`)

Add the request schemas to `src/schemas/<domain>.ts`, and export a new file from `src/index.ts`. The API has no zod
dependency of its own, and the frontends share these types.

```ts
export const CreateNoteRequestSchema = z.object({
  text: z
    .string()
    .trim()
    .min(1, 'Enter a note')
    .max(500, 'Use at most 500 characters'),
});
export type CreateNoteRequest = z.infer<typeof CreateNoteRequestSchema>;
```

## 3. Business logic (`services/api/src/lib/<domain>.ts`)

- Take `db: Database` as the first argument. Never create a client here or keep one at module level.
- Throw a class from `lib/errors.ts` for an expected failure; `onError` in `src/index.ts` turns it into the response. A 4xx
  message goes to the caller, so make it a fixed code (`note_not_found`), never text built from user data.
- Create ids with `newId('<prefix>')`.
- D1 has no interactive transactions. Put writes that must succeed together in one `db.batch([...])`.
- Scope every query to the household or user. Knowing an id is not permission to read the row.

```ts
export const getNote = async (
  db: Database,
  householdId: string,
  noteId: string
): Promise<NoteRow> => {
  const note = await db
    .select()
    .from(notes)
    .where(and(eq(notes.id, noteId), eq(notes.householdId, householdId)))
    .get();
  if (!note) throw new NotFoundError('note_not_found');
  return note;
};
```

## 4. Routes (`services/api/src/routes/`)

Routes read the input, call `lib` and return. They hold no business logic and do not catch errors to remap them.

```ts
// In routes/households.ts, whose router already runs requireAuth
householdsRoutes.post(
  '/:id/notes',
  requireHouseholdMember,
  validate('json', CreateNoteRequestSchema),
  async c => {
    const db = createDb(c.env.DB);
    const note = await createNote(
      db,
      c.req.param('id'),
      authedUserId(c),
      c.req.valid('json')
    );
    return c.json({ data: note }, 201);
  }
);
```

- A household-scoped resource goes in `routes/households.ts`. Any other domain gets its own `routes/<domain>.ts`: export a
  `new Hono<AppEnv>()`, call `.use('*', requireAuth)` on it, and mount it in `src/index.ts` with
  `app.route('/api/<plural>', <domain>Routes)`.
- `requireAuth` only proves who is calling. Add `requireHouseholdMember` or `requireHouseholdOwner` (they read the `:id`
  param), or `requireAdmin`, to match who may do it.
- Session lookup, CSRF and the JSON body check already run for everything under `/api`. Do not add them again.
- Rate-limit a route that sends email, checks a password or code, or can be called signed out, with `ipRateLimit`.
- Return `{ data }`, or `{ data, pagination }` for a page of results. Errors are `{ error, details? }`.

## 5. Logging

Load the `logging` skill first. A new log field has to be declared in `src/lib/log.ts`.

## 6. Tests

Tests run in the real Workers runtime against a local D1, so do not mock the database.

- `src/lib/<domain>.test.ts`: at least one success and one failure.
- `src/routes/<domain>.e2e.test.ts`: call the app through the helpers in `src/test/test-helpers.ts` (`createLoggedInUser`,
  `postJson`, `callApp`). Cover the success, a signed-out caller (401), invalid input (400), and a user from another
  household (403).

```bash
pnpm --filter @pairflix/api test src/lib/<domain>.test.ts   # one file
pnpm type-check && pnpm lint && pnpm test                    # before you call it done
```
