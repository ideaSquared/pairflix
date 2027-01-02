import { z } from 'zod';

/** One streaming service, as a slug (`disney_plus`) or a TMDb `provider_name`. The longest names
 * TMDb uses are about 50 characters. */
export const PROVIDER_NAME_MAX = 100;

const PROVIDER_LIST_MAX = 50;
const GENRE_LIST_MAX = 30;

const PROVIDER_LIST_MESSAGE = `Use at most ${PROVIDER_LIST_MAX} providers`;

export const ProviderListSchema = z
  .array(z.string().trim().min(1).max(PROVIDER_NAME_MAX))
  .max(PROVIDER_LIST_MAX, PROVIDER_LIST_MESSAGE);

/** As `ProviderListSchema`, for `preferences.selectedProviders`, which stores what it is sent. */
export const StoredProviderListSchema = z
  .array(z.string().max(PROVIDER_NAME_MAX))
  .max(PROVIDER_LIST_MAX, PROVIDER_LIST_MESSAGE);

/** TMDb has 27 genre ids across its movie and TV lists. */
export const GenreIdListSchema = z
  .array(z.number().int().positive())
  .max(GENRE_LIST_MAX, `Use at most ${GENRE_LIST_MAX} genres`);

/** `preferences.favoriteGenres` holds genre names, not ids. */
export const GenreNameListSchema = z
  .array(z.string().max(50))
  .max(GENRE_LIST_MAX, `Use at most ${GENRE_LIST_MAX} genres`);
