import { expect, test } from 'bun:test';
import { codexTokens } from '../src';
import { codexTokenCounts } from '../src/codex-usage';

test('cached input cannot exceed total Codex input, including a zero total', () => {
  for (const inputTokens of [0, 4]) {
    const last = { inputTokens, outputTokens: 2, cachedInputTokens: 9, tag: 'native' };
    const expected = { input: 0, output: 2, cacheRead: inputTokens };
    expect(codexTokenCounts(last)).toEqual(expected);
    expect(codexTokens(last)).toEqual({ ...expected, providerUsage: last });
  }
});

test('invalid required counts reject a snapshot and invalid optional counts stay absent', () => {
  for (const invalid of [
    -1,
    0.5,
    NaN,
    Infinity,
    Number.MAX_SAFE_INTEGER + 1,
    '4',
    null,
    undefined,
  ]) {
    expect(codexTokens({ inputTokens: invalid, outputTokens: 1 })).toBeUndefined();
    expect(codexTokens({ inputTokens: 1, outputTokens: invalid })).toBeUndefined();
    const last = {
      inputTokens: 4,
      outputTokens: 0,
      cachedInputTokens: invalid,
      reasoningOutputTokens: invalid,
    };
    expect(codexTokenCounts(last)).toEqual({ input: 4, output: 0 });
  }
});
