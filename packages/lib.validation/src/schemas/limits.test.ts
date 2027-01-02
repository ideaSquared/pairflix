import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import {
  AdminAuditLogRotationRequestSchema,
  AdminContentListQuerySchema,
  AdminUserListQuerySchema,
  CommitPickRequestSchema,
  EmailSchema,
  LoginRequestSchema,
  PickEventRequestSchema,
  PickRequestSchema,
  ProviderLaunchRequestSchema,
  ResetPasswordRequestSchema,
  StrongPasswordSchema,
  TasteOnboardingRequestSchema,
  TotpDisableRequestSchema,
  TotpEnrollRequestSchema,
  UpdateEmailRequestSchema,
  UpdatePasswordRequestSchema,
  UpdatePreferencesRequestSchema,
  VerifyEmailRequestSchema,
} from '../index';

const email = 'viewer@example.com';
const strongPassword = (length: number) => `Aa1${'x'.repeat(length - 3)}`;
const ids = (count: number) => Array.from({ length: count }, (_, i) => i + 1);
const names = (count: number) => ids(count).map(i => `provider_${i}`);
const pick = { mood: 'funny', minutes: 120 };
const taste = { likedGenreIds: [], swipes: [], providers: [] };
const swipe = {
  tmdbId: 1,
  mediaType: 'movie',
  genreIds: [18],
  verdict: 'love',
};
const swipes = (count: number) => ids(count).map(() => swipe);
const event = { tmdbId: 1, mediaType: 'movie', kind: 'swapped' };
const preferences = (patch: object) => ({ preferences: patch });

type Case = {
  name: string;
  schema: z.ZodType;
  /** The largest input accepted. */
  largest: unknown;
  /** One step over it. */
  over: unknown;
};

const cases: Case[] = [
  {
    name: 'email',
    schema: EmailSchema,
    largest: `a@${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(60)}.${'e'.repeat(60)}.${'f'.repeat(4)}.com`,
    over: `a@${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(60)}.${'e'.repeat(60)}.${'f'.repeat(5)}.com`,
  },
  {
    name: 'login password',
    schema: LoginRequestSchema,
    largest: { email, password: strongPassword(128) },
    over: { email, password: strongPassword(129) },
  },
  {
    name: 'login totpCode',
    schema: LoginRequestSchema,
    largest: { email, password: 'p', totpCode: '1'.repeat(32) },
    over: { email, password: 'p', totpCode: '1'.repeat(33) },
  },
  {
    name: '2FA enroll currentPassword',
    schema: TotpEnrollRequestSchema,
    largest: { currentPassword: strongPassword(128) },
    over: { currentPassword: strongPassword(129) },
  },
  {
    name: '2FA disable currentPassword',
    schema: TotpDisableRequestSchema,
    largest: { currentPassword: strongPassword(128), code: '123456' },
    over: { currentPassword: strongPassword(129), code: '123456' },
  },
  {
    name: '2FA disable code',
    schema: TotpDisableRequestSchema,
    largest: { currentPassword: 'p', code: '1'.repeat(32) },
    over: { currentPassword: 'p', code: '1'.repeat(33) },
  },
  {
    name: 'change-email password',
    schema: UpdateEmailRequestSchema,
    largest: { email, password: strongPassword(128) },
    over: { email, password: strongPassword(129) },
  },
  {
    name: 'change-password currentPassword',
    schema: UpdatePasswordRequestSchema,
    largest: {
      currentPassword: strongPassword(128),
      newPassword: strongPassword(8),
    },
    over: {
      currentPassword: strongPassword(129),
      newPassword: strongPassword(8),
    },
  },
  {
    name: 'verify-email token',
    schema: VerifyEmailRequestSchema,
    largest: { token: 'a'.repeat(128) },
    over: { token: 'a'.repeat(129) },
  },
  {
    name: 'reset-password token',
    schema: ResetPasswordRequestSchema,
    largest: { token: 'a'.repeat(128), password: strongPassword(8) },
    over: { token: 'a'.repeat(129), password: strongPassword(8) },
  },
  {
    name: 'preferences autoArchiveDays',
    schema: UpdatePreferencesRequestSchema,
    largest: preferences({ autoArchiveDays: 365 }),
    over: preferences({ autoArchiveDays: 366 }),
  },
  {
    name: 'preferences favoriteGenres length',
    schema: UpdatePreferencesRequestSchema,
    largest: preferences({ favoriteGenres: names(30) }),
    over: preferences({ favoriteGenres: names(31) }),
  },
  {
    name: 'preferences favoriteGenres entry',
    schema: UpdatePreferencesRequestSchema,
    largest: preferences({ favoriteGenres: ['g'.repeat(50)] }),
    over: preferences({ favoriteGenres: ['g'.repeat(51)] }),
  },
  {
    name: 'preferences selectedProviders length',
    schema: UpdatePreferencesRequestSchema,
    largest: preferences({ selectedProviders: names(50) }),
    over: preferences({ selectedProviders: names(51) }),
  },
  {
    name: 'preferences selectedProviders entry',
    schema: UpdatePreferencesRequestSchema,
    largest: preferences({ selectedProviders: ['p'.repeat(100)] }),
    over: preferences({ selectedProviders: ['p'.repeat(101)] }),
  },
  {
    name: 'pick providers length',
    schema: PickRequestSchema,
    largest: { ...pick, providers: names(50) },
    over: { ...pick, providers: names(51) },
  },
  {
    name: 'pick providers entry',
    schema: PickRequestSchema,
    largest: { ...pick, providers: ['p'.repeat(100)] },
    over: { ...pick, providers: ['p'.repeat(101)] },
  },
  {
    name: 'pick excludeTmdbIds',
    schema: PickRequestSchema,
    largest: { ...pick, excludeTmdbIds: ids(500) },
    over: { ...pick, excludeTmdbIds: ids(501) },
  },
  {
    name: 'commit minutes',
    schema: CommitPickRequestSchema,
    largest: { mediaType: 'movie', minutes: 600 },
    over: { mediaType: 'movie', minutes: 601 },
  },
  {
    name: 'pick-event minutesBudget',
    schema: PickEventRequestSchema,
    largest: { ...event, minutesBudget: 600 },
    over: { ...event, minutesBudget: 601 },
  },
  {
    name: 'launch providerSlug',
    schema: ProviderLaunchRequestSchema,
    largest: { providerSlug: 'p'.repeat(100), mediaType: 'movie' },
    over: { providerSlug: 'p'.repeat(101), mediaType: 'movie' },
  },
  {
    name: 'onboarding likedGenreIds',
    schema: TasteOnboardingRequestSchema,
    largest: { ...taste, likedGenreIds: ids(30) },
    over: { ...taste, likedGenreIds: ids(31) },
  },
  {
    name: 'onboarding swipes',
    schema: TasteOnboardingRequestSchema,
    largest: { ...taste, swipes: swipes(50) },
    over: { ...taste, swipes: swipes(51) },
  },
  {
    name: 'onboarding swipe genreIds',
    schema: TasteOnboardingRequestSchema,
    largest: { ...taste, swipes: [{ ...swipe, genreIds: ids(30) }] },
    over: { ...taste, swipes: [{ ...swipe, genreIds: ids(31) }] },
  },
  {
    name: 'onboarding providers length',
    schema: TasteOnboardingRequestSchema,
    largest: { ...taste, providers: names(50) },
    over: { ...taste, providers: names(51) },
  },
  {
    name: 'onboarding providers entry',
    schema: TasteOnboardingRequestSchema,
    largest: { ...taste, providers: ['p'.repeat(100)] },
    over: { ...taste, providers: ['p'.repeat(101)] },
  },
  {
    name: 'admin user search',
    schema: AdminUserListQuerySchema,
    largest: { search: 's'.repeat(48) },
    over: { search: 's'.repeat(49) },
  },
  {
    name: 'admin content search',
    schema: AdminContentListQuerySchema,
    largest: { search: 's'.repeat(48) },
    over: { search: 's'.repeat(49) },
  },
  ...['info', 'warn', 'error', 'debug'].map(level => ({
    name: `audit-log retentionDays.${level}`,
    schema: AdminAuditLogRotationRequestSchema,
    largest: { retentionDays: { [level]: 3650 } },
    over: { retentionDays: { [level]: 3651 } },
  })),
];

describe('request limits', () => {
  it.each(cases)('$name: accepts the limit', ({ schema, largest }) => {
    expect(schema.safeParse(largest).error).toBeUndefined();
  });

  it.each(cases)('$name: refuses one over the limit', ({ schema, over }) => {
    expect(schema.safeParse(over).success).toBe(false);
  });
});

describe('inputs real callers send', () => {
  it('accepts at login every password length that can be chosen', () => {
    for (const length of [8, 72, 128]) {
      const password = strongPassword(length);
      expect(StrongPasswordSchema.safeParse(password).success).toBe(true);
      expect(LoginRequestSchema.safeParse({ email, password }).success).toBe(
        true
      );
    }
  });

  it('accepts at login a password that the strength rules would refuse', () => {
    const result = LoginRequestSchema.safeParse({
      email,
      password: 'password123',
    });
    expect(result.success).toBe(true);
  });

  it.each(['123456', '0a1b2c3d4e', ' 0a1b2c3d4e '])(
    'accepts %j as a TOTP or backup code',
    code => {
      const login = LoginRequestSchema.safeParse({
        email,
        password: 'p',
        totpCode: code,
      });
      const disable = TotpDisableRequestSchema.safeParse({
        currentPassword: 'p',
        code,
      });
      expect(login.data?.totpCode).toBe(code.trim());
      expect(disable.data?.code).toBe(code.trim());
    }
  );

  it('accepts a full onboarding deck with every genre liked', () => {
    const result = TasteOnboardingRequestSchema.safeParse({
      likedGenreIds: ids(18),
      swipes: swipes(16),
      providers: ['netflix', 'prime', 'disney_plus'],
    });
    expect(result.success).toBe(true);
  });
});
