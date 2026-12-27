import { expect, test } from 'bun:test';
import { toolCallOf } from '../src';

const call = (toolName: string, toolInput: Record<string, unknown> = {}) =>
  toolCallOf({ kind: 'tool_use', toolName, toolInput });

// Names and inputs as the real CLIs sent them (claude 2.1.358, codex 0.179.0, agy 1.6.4; 2026-12-24).
test('one command, one read and one write read the same from every agent', () => {
  const command = { kind: 'command' as const, command: 'cat note.txt' };
  expect(call('Bash', { command: 'cat note.txt' })).toEqual(command);
  expect(call('shell', { command: 'cat note.txt' })).toEqual(command);
  expect(call('run_command', { CommandLine: 'cat note.txt' })).toEqual(command);

  const read = { kind: 'read' as const, paths: ['/work/note.txt'] };
  expect(call('Read', { file_path: '/work/note.txt' })).toEqual(read);
  expect(call('read_file', { Path: '/work/note.txt' })).toEqual(read);

  const write = { kind: 'write' as const, files: [{ path: '/work/out.txt', text: 'heron\n' }] };
  expect(call('Write', { file_path: '/work/out.txt', content: 'heron\n' })).toEqual(write);
  expect(
    call('write_file', { Path: '/work/out.txt', Content: 'heron\n', Overwrite: true }),
  ).toEqual(write);
  expect(
    call('apply_patch', { changes: [{ path: '/work/out.txt', kind: 'add', diff: 'heron\n' }] }),
  ).toEqual(write);
});

test('a Gemini edit shows everything it writes, one change or several', () => {
  const Path = '/work/a.ts';
  const wrote = (text: string) => ({ kind: 'write' as const, files: [{ path: Path, text }] });
  const edit = (Replacement: string) => ({ Target: 'x', Replacement });
  expect(call('edit_file', { Path, ...edit('one') })).toEqual(wrote('one'));
  expect(call('edit_file', { Path, Edits: [], ...edit('one') })).toEqual(wrote('one'));
  expect(call('edit_file', { Path, Edits: [edit('one'), edit('')] })).toEqual(wrote('one\n'));
  expect(call('edit_file', { Path, Edits: [edit('one'), edit('two')] })).toEqual(wrote('one\ntwo'));
});

test('a Gemini edit with a change nobody can read is unknown', () => {
  const edit = { Target: 'x', Replacement: 'one' };
  for (const Edits of [[edit, { Target: 'y' }], [edit, 'two'], '[{}]', []])
    expect(call('edit_file', { Path: '/work/a.ts', Edits })).toEqual({ kind: 'unknown' });
  expect(call('edit_file', { Edits: [edit] })).toEqual({ kind: 'unknown' });
});

test("each agent's web search, and Claude's page fetch, are the web", () => {
  for (const name of ['WebSearch', 'WebFetch', 'web_search', 'search_web'])
    expect(call(name)).toEqual({ kind: 'web' });
});

test('a question reads the same from Claude and Gemini', () => {
  const input = { questions: [{ question: 'Red or blue?', options: ['Red', 'Blue'] }] };
  const ask = { kind: 'ask' as const, questions: ['Red or blue?'] };
  expect(call('AskUserQuestion', input)).toEqual(ask);
  expect(call('ask_question', input)).toEqual(ask);
});

test('what is typed into an open shell is a command', () => {
  expect(call('write_stdin', { stdin: 'cat answer.txt\n' })).toEqual({
    kind: 'command',
    command: 'cat answer.txt\n',
  });
});

test('only the typing into a running Gemini task is a command', () => {
  const input = { TaskId: 't', Input: 'cat answer.txt\n' };
  expect(call('manage_task', { Action: 'send_input', ...input })).toEqual({
    kind: 'command',
    command: 'cat answer.txt\n',
  });
  expect(call('manage_task', { Action: 'status', TaskId: 't' })).toEqual({ kind: 'internal' });
  expect(call('manage_task', { Action: 'something-new' })).toEqual({ kind: 'unknown' });
});

test('a renamed file is written in both places, and a diff left out says so', () => {
  const changes = [{ path: 'a.ts', kind: 'update', movePath: 'b.ts', diffOmitted: true }];
  expect(call('apply_patch', { changes })).toEqual({
    kind: 'write',
    files: [{ path: 'a.ts' }, { path: 'b.ts' }],
  });
});

test('a call that does not say what it does is unknown, never an empty one', () => {
  for (const name of ['Bash', 'shell', 'run_command', 'Read', 'read_file', 'Grep', 'Write'])
    expect(call(name)).toEqual({ kind: 'unknown' });
  expect(call('apply_patch', { changes: [] })).toEqual({ kind: 'unknown' });
  expect(call('AskUserQuestion', { questions: [] })).toEqual({ kind: 'unknown' });
});

test('an MCP call names its server; a tool nobody described is unknown, never guessed at', () => {
  expect(
    toolCallOf({
      kind: 'tool_use',
      toolName: 'mcp__linear__issues',
      toolServer: 'linear',
      toolMethod: 'issues',
    }),
  ).toEqual({ kind: 'mcp', server: 'linear', method: 'issues' });
  // Claude puts both in the name alone.
  expect(call('mcp__linear__issues')).toEqual({ kind: 'mcp', server: 'linear', method: 'issues' });
  expect(call('RemoteTrigger')).toEqual({ kind: 'unknown' });
  expect(call('constructor')).toEqual({ kind: 'unknown' });
  expect(toolCallOf({ kind: 'text' })).toBeUndefined();
});
