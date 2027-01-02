import { describe, expect, it } from 'vitest';
import { AdminSettingsPatchRequestSchema } from './admin';

describe('AdminSettingsPatchRequestSchema', () => {
  it.each([
    {},
    { recommendation: { llm_rerank: true } },
    { recommendation: { llm_rerank: false } },
    { general: { siteName: 'Pairflix' } },
    { general: { siteName: '' } },
    { general: { siteName: 'n'.repeat(100) } },
    { general: { siteName: 'Pairflix' }, recommendation: { llm_rerank: true } },
  ])('accepts %j', patch => {
    expect(AdminSettingsPatchRequestSchema.parse(patch)).toEqual(patch);
  });

  it.each([
    null,
    [],
    { unknown: true },
    { 'recommendation.llm_rerank': true },
    { recommendation: true },
    { recommendation: { llm_rerank: 'true' } },
    { recommendation: { llm_rerank: 1 } },
    { recommendation: { llm_rerank: null } },
    { recommendation: { llm_rerank: { enabled: true } } },
    { recommendation: { llm_rerank: true, other: true } },
    { general: { siteName: 5 } },
    { general: { siteName: 'n'.repeat(101) } },
    { general: { other: 'x' } },
  ])('refuses %j', patch => {
    expect(AdminSettingsPatchRequestSchema.safeParse(patch).success).toBe(
      false
    );
  });
});
