import type { SessionTokens } from './harness-session';
import { tokenCount } from './token-count';

export function codexTokenCounts(
  last: Record<string, unknown> | undefined,
): SessionTokens | undefined {
  const input = tokenCount(last?.inputTokens);
  const output = tokenCount(last?.outputTokens);
  if (input === undefined || output === undefined) return undefined;
  const cached = tokenCount(last?.cachedInputTokens);
  const cacheRead = cached === undefined ? undefined : Math.min(cached, input);
  const thinking = tokenCount(last?.reasoningOutputTokens);
  return {
    input: input - (cacheRead ?? 0),
    output,
    ...(cacheRead !== undefined ? { cacheRead } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
  };
}

export function codexTokens(last: Record<string, unknown> | undefined): SessionTokens | undefined {
  const counts = codexTokenCounts(last);
  return counts && { ...counts, providerUsage: { ...last } };
}
