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

type CodexUsage = Record<string, unknown>;

const each = (left: CodexUsage, right: CodexUsage, of: (a: number, b: number) => number) =>
  Object.fromEntries(
    Object.keys(left).map((key) => [
      key,
      of(tokenCount(left[key]) ?? 0, tokenCount(right[key]) ?? 0),
    ]),
  );

/**
 * What a turn has used so far. Codex reports its last request and the thread's total, so a turn is
 * the total's growth since `before`, the total when the turn began. On a thread not seen before,
 * that is the first total less its own request.
 */
export function codexTurnUsage(total: CodexUsage, last: CodexUsage, before?: CodexUsage) {
  const began = before ?? each(total, last, (all, one) => all - one);
  return { began, tokens: codexTokenCounts(each(total, began, (now, then) => now - then)) };
}

export function codexTokens(last: Record<string, unknown> | undefined): SessionTokens | undefined {
  const counts = codexTokenCounts(last);
  return counts && { ...counts, providerUsage: { ...last } };
}
