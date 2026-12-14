import { expect, test } from 'bun:test';
import { decodeGateway, gatewayEvents } from '../src/gateway';

const candidate = {
  modelVersion: 'm',
  candidates: [
    {
      content: {
        parts: [
          { thoughtSignature: 'metadata' },
          { thought: true, text: 'hidden' },
          { text: 'false' },
        ],
      },
      finishReason: 'STOP',
    },
  ],
};
const usage = {
  usageMetadata: {
    promptTokenCount: 31,
    cachedContentTokenCount: 8,
    thoughtsTokenCount: 2,
    candidatesTokenCount: 8,
  },
};
const answer = {
  type: 'message',
  role: 'assistant',
  status: 'completed',
  content: [{ type: 'output_text', text: 'ok' }],
};
const completed = {
  type: 'response.completed',
  response: { status: 'completed', model: 'm', output: [answer] },
};
test('Gemini separates visible text from metadata and accounts for the usage trailer', () => {
  expect(decodeGateway('gemini', 'm', [candidate, usage])).toEqual({
    content: 'false',
    tokens: { input: 23, output: 10, cacheRead: 8 },
  });
  expect(decodeGateway('gemini', 'm', [candidate]).content).toBe('false');
  for (const frames of [
    [candidate, candidate],
    [candidate, usage, usage],
    [usage],
    [{ ...candidate, modelVersion: 'other' }],
  ]) {
    expect(() => decodeGateway('gemini', 'm', frames)).toThrow();
  }
});
test('only one completed assistant answer is accepted', () => {
  expect(decodeGateway('codex', 'm', [completed]).content).toBe('ok');
  for (const frames of [
    [completed, completed],
    [{ ...completed, response: { ...completed.response, output: [answer, answer] } }],
    [
      {
        ...completed,
        response: { ...completed.response, output: [{ ...answer, status: 'incomplete' }] },
      },
    ],
  ]) {
    expect(() => decodeGateway('codex', 'm', frames)).toThrow();
  }
});
test('incomplete event frames are not valid completions', () => {
  const bytes = new TextEncoder().encode('data: ' + JSON.stringify(completed));
  expect(() => gatewayEvents(bytes)).toThrow();
});

test('Gemini running token counts do not replace the final usage report', () => {
  const partial = {
    usageMetadata: { promptTokenCount: 31, candidatesTokenCount: 1 },
    candidates: [{ content: { parts: [{ text: 'a' }] } }],
  };
  expect(decodeGateway('gemini', 'm', [partial, candidate, usage]).tokens?.output).toBe(10);
  expect(decodeGateway('gemini', 'm', [partial, candidate]).tokens).toBeUndefined();
});
