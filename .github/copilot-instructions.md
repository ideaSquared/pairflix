# PairFlix Development Guidelines

This is the main instruction file for GitHub Copilot. It contains references to specialized instruction files for different aspects of development.

## Prime Directive

Follow project standards. Focus on one file at a time to prevent corruption. Explain your reasoning. **Document ALL significant decisions in the decision log.**

## Project Overview

PairFlix is a monorepo with:

- TypeScript backend (Hono on Cloudflare Workers, Drizzle ORM on Cloudflare D1)
- React frontend (TypeScript, vanilla-extract) across two Pages apps (`apps/client`, `apps/admin`)
- Deployed via `wrangler` (Worker + two Pages projects) -- no Docker or nginx in the app path

This is pre-launch alpha: there is no production data and no exercised production deploy yet (a real
Cloudflare account, D1 database, and domain still need to be provisioned). See the root `CLAUDE.md`
and `docs/architecture.md` for the full picture.

## Core Requirements

1. **MANDATORY Decision Logging**: Every significant technical decision MUST be documented in the decision log (`decision-log.md`) using the specified tabular format. This is non-negotiable.

2. **Code Quality**: Follow the defined code standards for TypeScript, React, and PostgreSQL development.

3. **Documentation**: Provide comprehensive documentation for all code and architecture decisions.

## Detailed Guidelines

The full conventions (TypeScript, testing, backend layering, frontend patterns, logging, workflow) live in
`.claude/CLAUDE.md`. Architecture and schema are in `docs/architecture.md` and `docs/db-schema.md`.

## Decision Logging Reminder

Before completing any task that involved significant technical choices:

1. Document your decisions in the decision log
2. Follow the tabular format already used in `docs/decision-log.md`
3. Include today's date, context, options considered, reasoning, and implementation details
4. State clearly that you have documented your decisions
