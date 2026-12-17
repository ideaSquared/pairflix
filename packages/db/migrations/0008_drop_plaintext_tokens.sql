-- Verify-email and change-email tokens (`auth_tokens.id`) and household invite tokens
-- (`household_invites.token`) are now stored as sha256(token). Existing rows hold plaintext tokens
-- and can no longer match any link, so drop them (pre-launch, no production data); users request
-- a new link or invite. Password-reset rows were already hashed and are kept.
DELETE FROM `auth_tokens` WHERE `purpose` IN ('verify_email', 'change_email');--> statement-breakpoint
DELETE FROM `household_invites`;
