import type { SessionTokens } from './harness-session';
import { tokenCount } from './token-count';

/** Preserve the native payload as well as the counters consumers aggregate. */
export function parseClaudeUsage(value: unknown): SessionTokens | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const usage = value as Record<string, unknown>;
  const tokens: SessionTokens = {
    input: tokenCount(usage.input_tokens) ?? 0,
    output: tokenCount(usage.output_tokens) ?? 0,
    providerUsage: usage,
  };
  const creation = usage.cache_creation as Record<string, unknown> | undefined;
  const output = usage.output_tokens_details as Record<string, unknown> | undefined;
  const optional = {
    cacheRead: tokenCount(usage.cache_read_input_tokens),
    cacheWrite: tokenCount(usage.cache_creation_input_tokens),
    cacheWrite5m: tokenCount(creation?.ephemeral_5m_input_tokens),
    cacheWrite1h: tokenCount(creation?.ephemeral_1h_input_tokens),
    thinking: tokenCount(output?.thinking_tokens),
  };
  for (const [key, value] of Object.entries(optional)) {
    if (value !== undefined) Object.assign(tokens, { [key]: value });
  }
  return tokens;
}
