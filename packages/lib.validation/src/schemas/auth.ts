import { z } from 'zod';
import { GenreNameListSchema, StoredProviderListSchema } from './shared';

/** Normalises then validates an email address. Shared by the API and the frontend forms. */
export const EmailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(254, 'Use at most 254 characters')
  .email('Enter a valid email address');

/** Matches the current Sequelize `User` model's validation exactly. */
export const UsernameSchema = z
  .string()
  .trim()
  .min(3, 'Use at least 3 characters')
  .max(30, 'Use at most 30 characters')
  .regex(/^[a-zA-Z0-9_-]+$/, 'Letters, numbers, underscores and hyphens only');

const PASSWORD_MAX = 128;
const PASSWORD_MAX_MESSAGE = `Use at most ${PASSWORD_MAX} characters`;

/** At least 8 chars with a lower-case letter, an upper-case letter, and a digit. */
export const StrongPasswordSchema = z
  .string()
  .min(8, 'Use at least 8 characters')
  .max(PASSWORD_MAX, PASSWORD_MAX_MESSAGE)
  .regex(/[a-z]/, 'Include a lower-case letter')
  .regex(/[A-Z]/, 'Include an upper-case letter')
  .regex(/[0-9]/, 'Include a number');

/** A password being checked rather than chosen. Its only upper limit is the one it was chosen under,
 * so no password that could be set is refused here. */
const existingPassword = (requiredMessage: string) =>
  z.string().min(1, requiredMessage).max(PASSWORD_MAX, PASSWORD_MAX_MESSAGE);

/** A 6-digit TOTP code or a 10-character backup code. */
const SECOND_FACTOR_CODE_MAX = 32;

/** Emailed tokens are 64 hex characters (the API's `randomToken`). */
const EmailedTokenSchema = z.string().min(1).max(128);

export const RegisterRequestSchema = z.object({
  username: UsernameSchema,
  email: EmailSchema,
  password: StrongPasswordSchema,
});
export type RegisterRequest = z.infer<typeof RegisterRequestSchema>;

export const LoginRequestSchema = z.object({
  email: EmailSchema,
  password: existingPassword('Enter your password'),
  totpCode: z.string().trim().max(SECOND_FACTOR_CODE_MAX).optional(),
});
export type LoginRequest = z.infer<typeof LoginRequestSchema>;

export const VerifyEmailRequestSchema = z.object({ token: EmailedTokenSchema });
export type VerifyEmailRequest = z.infer<typeof VerifyEmailRequestSchema>;

export const ForgotPasswordRequestSchema = z.object({ email: EmailSchema });
export type ForgotPasswordRequest = z.infer<typeof ForgotPasswordRequestSchema>;

export const ResendVerificationRequestSchema = z.object({ email: EmailSchema });
export type ResendVerificationRequest = z.infer<
  typeof ResendVerificationRequestSchema
>;

export const ResetPasswordRequestSchema = z.object({
  token: EmailedTokenSchema,
  password: StrongPasswordSchema,
});
export type ResetPasswordRequest = z.infer<typeof ResetPasswordRequestSchema>;

const TotpCodeSchema = z
  .string()
  .trim()
  .regex(/^\d{6}$/, 'Enter the 6-digit code');

export const TotpVerifyRequestSchema = z.object({ code: TotpCodeSchema });
export type TotpVerifyRequest = z.infer<typeof TotpVerifyRequestSchema>;

export const TotpEnrollRequestSchema = z.object({
  currentPassword: existingPassword('Enter your password'),
});
export type TotpEnrollRequest = z.infer<typeof TotpEnrollRequestSchema>;

export const TotpDisableRequestSchema = z.object({
  currentPassword: existingPassword('Enter your password'),
  code: z
    .string()
    .trim()
    .min(6, 'Enter a code or backup code')
    .max(SECOND_FACTOR_CODE_MAX, 'Enter a code or backup code'),
});
export type TotpDisableRequest = z.infer<typeof TotpDisableRequestSchema>;

export const UpdateUsernameRequestSchema = z.object({
  username: UsernameSchema,
});
export type UpdateUsernameRequest = z.infer<typeof UpdateUsernameRequestSchema>;

export const UpdateEmailRequestSchema = z.object({
  email: EmailSchema,
  password: existingPassword('Enter your password'),
});
export type UpdateEmailRequest = z.infer<typeof UpdateEmailRequestSchema>;

export const UpdatePasswordRequestSchema = z.object({
  currentPassword: existingPassword('Enter your current password'),
  newPassword: StrongPasswordSchema,
});
export type UpdatePasswordRequest = z.infer<typeof UpdatePasswordRequestSchema>;

const PreferencesPatchSchema = z.object({
  theme: z.enum(['light', 'dark']).optional(),
  viewStyle: z.enum(['list', 'grid']).optional(),
  emailNotifications: z.boolean().optional(),
  autoArchiveDays: z.number().int().min(0).max(365).optional(),
  favoriteGenres: GenreNameListSchema.optional(),
  selectedProviders: StoredProviderListSchema.optional(),
});

export const UpdatePreferencesRequestSchema = z.object({
  preferences: PreferencesPatchSchema,
});
export type UpdatePreferencesRequest = z.infer<
  typeof UpdatePreferencesRequestSchema
>;
