DROP INDEX `idx_rate_limit_hits_key`;--> statement-breakpoint
CREATE INDEX `idx_rate_limit_hits_key_created` ON `rate_limit_hits` (`key`,`created_at`);