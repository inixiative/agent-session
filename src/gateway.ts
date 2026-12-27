import { z } from 'zod';

export class GatewayError extends Error {
  constructor(
    readonly reason: 'incomplete' | 'unexpected-model' | 'invalid-stream' | 'output-limit',
  ) {
    super(reason);
  }
}

export function gatewayEvents(bytes: Uint8Array): unknown[] {
  const frames = new TextDecoder('utf-8', { fatal: true }).decode(bytes).split(/\r?\n\r?\n/);
  if (frames.pop()?.trim()) throw new GatewayError('incomplete');
  return frames
    .map((frame) =>
      frame
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n'),
    )
    .filter((data) => data && data !== '[DONE]')
    .map((data) => JSON.parse(data) as unknown);
}

const count = z.number().int().nonnegative();
const responseEvent = z.object({
  type: z.string(),
  response: z
    .object({
      model: z.string(),
      status: z.string(),
      output: z.array(z.unknown()).optional(),
      usage: z
        .object({
          input_tokens: count,
          output_tokens: count,
          input_tokens_details: z.object({ cached_tokens: count }).optional(),
        })
        .nullish(),
    })
    .optional(),
});
const messageOutput = z.object({
  type: z.literal('message'),
  role: z.literal('assistant'),
  status: z.literal('completed'),
  content: z.array(z.object({ type: z.literal('output_text'), text: z.string() })).min(1),
});

const geminiChunk = z.object({
  modelVersion: z.string().optional(),
  candidates: z
    .array(
      z.object({
        content: z
          .object({
            parts: z
              .array(
                z.union([
                  z.object({ text: z.string(), thought: z.boolean().optional() }),
                  z
                    .strictObject({ thoughtSignature: z.string() })
                    .transform(() => ({ text: '', thought: true })),
                ]),
              )
              .default([]),
          })
          .optional(),
        finishReason: z.string().optional(),
      }),
    )
    .max(1)
    .optional(),
  usageMetadata: z
    .object({
      promptTokenCount: count,
      candidatesTokenCount: count.optional(),
      thoughtsTokenCount: count.optional(),
      cachedContentTokenCount: count.optional(),
    })
    .optional(),
  error: z.never().optional(),
});

export function decodeGateway(
  runtime: 'codex' | 'grok' | 'gemini',
  model: string,
  frames: unknown[],
) {
  let content = '',
    verified = false,
    finished = false;
  let tokens: { input: number; output: number; cacheRead: number } | undefined;
  for (const raw of frames) {
    if (runtime === 'codex' || runtime === 'grok') {
      const { type, response } = responseEvent.parse(raw);
      if (finished || type === 'error' || type === 'response.failed')
        throw new GatewayError('invalid-stream');
      if (response && response.model !== model) throw new GatewayError('unexpected-model');
      if (type === 'response.incomplete') throw new GatewayError('incomplete');
      if (type !== 'response.completed') continue;
      if (response?.status !== 'completed' || !response.output)
        throw new GatewayError('incomplete');
      const outputs = response.output.filter(
        (o) => z.object({ type: z.string() }).parse(o).type !== 'reasoning',
      );
      const [answer] = z.tuple([messageOutput]).parse(outputs);
      content = answer.content.map((c) => c.text).join('');
      verified = finished = true;
      if (response.usage) {
        const { input_tokens, output_tokens, input_tokens_details } = response.usage;
        const cacheRead = input_tokens_details?.cached_tokens ?? 0;
        tokens = { input: input_tokens - cacheRead, output: output_tokens, cacheRead };
      }
      continue;
    }
    const { modelVersion, candidates, usageMetadata } = geminiChunk.parse(raw);
    if (finished && (tokens || candidates?.length || !usageMetadata))
      throw new GatewayError('invalid-stream');
    if (modelVersion !== undefined && modelVersion !== model)
      throw new GatewayError('unexpected-model');
    verified ||= modelVersion === model;
    const candidate = candidates?.[0];
    for (const part of candidate?.content?.parts ?? []) if (!part.thought) content += part.text;
    if (candidate?.finishReason === 'MAX_TOKENS') throw new GatewayError('output-limit');
    if (candidate?.finishReason && candidate.finishReason !== 'FINISH_REASON_UNSPECIFIED') {
      if (candidate.finishReason !== 'STOP') throw new GatewayError('incomplete');
      finished = true;
    }
    if (finished && usageMetadata) {
      const cacheRead = usageMetadata.cachedContentTokenCount ?? 0;
      tokens = {
        input: usageMetadata.promptTokenCount - cacheRead,
        output: (usageMetadata.candidatesTokenCount ?? 0) + (usageMetadata.thoughtsTokenCount ?? 0),
        cacheRead,
      };
    }
  }
  if (!finished || !verified) throw new GatewayError('incomplete');
  if (tokens && tokens.input < 0) throw new GatewayError('invalid-stream');
  return { content, tokens };
}
