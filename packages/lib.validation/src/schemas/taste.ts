import { z } from 'zod';
import { GenreIdListSchema, ProviderListSchema } from './shared';

export const TasteOnboardingSwipeSchema = z.object({
  tmdbId: z.number().int().positive(),
  mediaType: z.enum(['movie', 'tv']),
  genreIds: GenreIdListSchema,
  verdict: z.enum(['love', 'not_for_me']),
});
export type TasteOnboardingSwipe = z.infer<typeof TasteOnboardingSwipeSchema>;

export const TasteOnboardingRequestSchema = z.object({
  likedGenreIds: GenreIdListSchema,
  /** The deck has 16 cards (`DECK_SIZE` in the API's `lib/tasteOnboarding.ts`). */
  swipes: z.array(TasteOnboardingSwipeSchema).max(50, 'Use at most 50 swipes'),
  providers: ProviderListSchema,
});
export type TasteOnboardingRequest = z.infer<
  typeof TasteOnboardingRequestSchema
>;
