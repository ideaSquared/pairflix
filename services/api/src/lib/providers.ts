import {
  content,
  type ContentProviders,
  type Database,
  type ProviderRegion,
} from '@pairflix/db';
import { and, eq } from 'drizzle-orm';
import type { Bindings } from '../types';
import { toMovieGenreIds } from './genres';
import { newId } from './id';
import {
  getAllWatchProviders,
  getMovieFullDetails,
  getTVFullDetails,
} from './tmdb';
import { log } from './log';

/**
 * Read-through cache over the `content` table, ported from the current Express
 * `providers.service.ts`. One deliberate departure: it widens the cached shape to
 * flatrate/free/ads/rent/buy/link (Express's stored shape drops free/ads/link) so
 * `lib/providerLaunch.ts` can read from this same cache instead of hitting TMDb raw on every
 * launch click -- today three separate, disconnected paths all fetch watch-providers
 * independently (this cache, the pick recommender's own uncached `lib/tmdb.ts` call, and
 * Express's provider-launch, which fetched raw). Unifying providers/launch here is this
 * domain's job; leaving the recommender's hydration step as-is is a separate, lower-risk
 * follow-up not worth bundling into this change.
 *
 * Staleness is checked at the blob level (one `last_updated_at` covering every region a refresh
 * populated), matching Express -- not a correctness bug, just less precise than a per-region
 * timestamp would be, and simpler to reason about.
 */

const STALE_AFTER_MS = 24 * 60 * 60 * 1000;
const DEFAULT_REGION = 'GB';

const isStale = (providers: ContentProviders, maxAgeMs: number): boolean => {
  const updatedAt = providers.last_updated_at;
  if (!updatedAt) return true;
  const updatedAtMs = new Date(updatedAt).getTime();
  if (Number.isNaN(updatedAtMs)) return true;
  return Date.now() - updatedAtMs > maxAgeMs;
};

const readRegion = (
  providers: ContentProviders | undefined,
  region: string
): ProviderRegion | null => {
  const value = providers?.[region];
  return value && typeof value === 'object' ? value : null;
};

const titleFromMediaType = (mediaType: 'movie' | 'tv'): string =>
  mediaType === 'movie' ? 'Untitled movie' : 'Untitled show';

const refreshProviders = async (
  env: Bindings,
  db: Database,
  tmdbId: number,
  mediaType: 'movie' | 'tv'
): Promise<ContentProviders> => {
  const all = await getAllWatchProviders(env, tmdbId, mediaType);
  const providers: ContentProviders = {
    last_updated_at: new Date().toISOString(),
  };
  for (const [region, regional] of Object.entries(all)) {
    providers[region] = regional;
  }

  const now = new Date();
  await db
    .insert(content)
    .values({
      id: newId('content'),
      title: titleFromMediaType(mediaType),
      type: mediaType === 'movie' ? 'movie' : 'show',
      status: 'active',
      tmdbId,
      mediaType,
      providers,
      createdAt: now,
      updatedAt: now,
    })
    // Only providers/updatedAt change on a refresh -- title/type/status are whatever a
    // moderator or the initial cache-miss set them to, never silently overwritten (in
    // particular, this must never un-flag content a moderator already removed).
    .onConflictDoUpdate({
      target: [content.tmdbId, content.mediaType],
      set: { providers, updatedAt: now },
    });

  return providers;
};

const parseYear = (dateStr: string | undefined): number | null => {
  if (!dateStr) return null;
  const year = parseInt(dateStr.slice(0, 4), 10);
  return Number.isNaN(year) ? null : year;
};

/**
 * Fetches and upserts real title/year/runtime/poster for a title -- separate from
 * `refreshProviders` (which only ever writes a placeholder title) so this doesn't change the
 * providers-only refresh behavior `getCachedProviders`'s other caller (`lib/providerLaunch.ts`)
 * relies on. Only `lib/recommendation.ts`'s `commitPick` calls this, after (or alongside)
 * `getCachedProviders` -- the two upserts touch disjoint columns (providers/updatedAt here vs
 * title/year/runtime/posterPath/updatedAt there), so they're safe to run in either order or in
 * parallel; whichever runs first creates the row, the other just fills in its own columns via
 * `onConflictDoUpdate`.
 *
 * Best-effort, matching `getCachedProviders`: a TMDb failure or a failed upsert both leave any
 * existing row untouched (title stays whatever it already was -- a moderator's edit or a
 * `refreshProviders` placeholder) rather than throwing.
 */
export const cacheContentDetails = async (
  env: Bindings,
  db: Database,
  tmdbId: number,
  mediaType: 'movie' | 'tv'
): Promise<void> => {
  let title: string;
  let year: number | null;
  let runtime: number | null;
  let posterPath: string | null;
  let genreIds: number[] | null;
  try {
    if (mediaType === 'movie') {
      const full = await getMovieFullDetails(env, tmdbId);
      title = full.title;
      year = parseYear(full.release_date);
      runtime = full.runtime ?? null;
      posterPath = full.poster_path;
      genreIds = full.genres ? full.genres.map(g => g.id) : null;
    } else {
      const full = await getTVFullDetails(env, tmdbId);
      title = full.name;
      year = parseYear(full.first_air_date);
      runtime = full.episode_run_time?.[0] ?? null;
      posterPath = full.poster_path;
      // Normalized to the movie genre-id space (see toMovieGenreIds) so a rating on this title
      // nudges taste_profiles.weights.genres correctly -- recomputeTasteFromRating reads
      // genreIds straight from this column and skips any id GENRE_NAMES doesn't recognize,
      // which TV's raw Action & Adventure id (10759) never would.
      genreIds = full.genres
        ? toMovieGenreIds(full.genres.map(g => g.id))
        : null;
    }
  } catch (err) {
    log.warn('content details fetch failed', { tmdbId }, err);
    return;
  }
  // A malformed/empty response (e.g. an unmocked-shape 200 in a test, or TMDb omitting the
  // field) must not write a NULL into `content.title`'s NOT NULL column.
  if (!title) return;

  const now = new Date();
  try {
    await db
      .insert(content)
      .values({
        id: newId('content'),
        title,
        type: mediaType === 'movie' ? 'movie' : 'show',
        status: 'active',
        tmdbId,
        mediaType,
        year,
        runtime,
        posterPath,
        genreIds,
        providers: {},
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [content.tmdbId, content.mediaType],
        set: { title, year, runtime, posterPath, genreIds, updatedAt: now },
      });
  } catch (err) {
    log.warn('content details upsert failed', { tmdbId }, err);
  }
};

/** Best-effort: a TMDb failure degrades to whatever's already cached (even if stale), or an
 * empty result -- never throws, matching CLAUDE.md's "provider data is best-effort... degrade
 * gracefully" and the same pattern `lib/recommendation.ts`'s hydration step already uses. */
export const getCachedProviders = async (
  env: Bindings,
  db: Database,
  tmdbId: number,
  mediaType: 'movie' | 'tv',
  region: string = DEFAULT_REGION
): Promise<ProviderRegion> => {
  const existing = await db
    .select({ providers: content.providers })
    .from(content)
    .where(and(eq(content.tmdbId, tmdbId), eq(content.mediaType, mediaType)))
    .get();

  const cachedRegion = readRegion(existing?.providers, region);
  if (
    existing?.providers &&
    !isStale(existing.providers, STALE_AFTER_MS) &&
    cachedRegion
  ) {
    return cachedRegion;
  }

  try {
    const refreshed = await refreshProviders(env, db, tmdbId, mediaType);
    return readRegion(refreshed, region) ?? {};
  } catch (err) {
    log.warn('provider refresh failed, using cache', { tmdbId }, err);
    return cachedRegion ?? {};
  }
};
