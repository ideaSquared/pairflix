import { createLogger } from '@ideasquared/log';

export const log = createLogger({
  service: 'pairflix-api',
  fields: [
    'householdId',
    'userId',
    'tmdbId',
    'label',
    'status',
    'inputCount',
    'outputCount',
    'cacheReadCount',
    'cacheCreateCount',
    'command',
    'mode',
    'outcome',
    'durationMs',
  ],
});
