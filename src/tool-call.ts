import type { SessionEvent } from './harness-session';
import { mcpToolParts } from './tool-gate';

/** What a tool call does, whichever agent made it. The native name and input stay on the event. */
export type ToolCall =
  /** `cwd` is where it ran, when the agent said so. Codex does. */
  | { readonly kind: 'command'; readonly command: string; readonly cwd?: string }
  | { readonly kind: 'read'; readonly paths: readonly string[] }
  | { readonly kind: 'search'; readonly pattern: string; readonly paths: readonly string[] }
  | {
      readonly kind: 'write';
      /** `text` is absent where the agent's own program left it out, as Codex does for a long diff. */
      readonly files: readonly { readonly path: string; readonly text?: string }[];
    }
  /** The provider's own web access: a search, or a page it fetched. */
  | { readonly kind: 'web' }
  /** It asked the person something. */
  | { readonly kind: 'ask'; readonly questions: readonly string[] }
  | { readonly kind: 'mcp'; readonly server: string; readonly method: string }
  /** Its own bookkeeping: a to-do list, a wait, a helper agent whose calls have events of their own. */
  | { readonly kind: 'internal' }
  /**
   * A tool this package does not know, or a call that did not say what it does. A check that must
   * see everything refuses the run.
   */
  | { readonly kind: 'unknown' };

type Input = Readonly<Record<string, unknown>>;
type Reader = (input: Input) => ToolCall;

const texts = (...values: unknown[]) =>
  values.filter((value): value is string => typeof value === 'string' && value !== '');
const text = (value: unknown) => (typeof value === 'string' ? value : '');
const records = (value: unknown): Input[] =>
  Array.isArray(value)
    ? value.filter((entry): entry is Input => entry !== null && typeof entry === 'object')
    : [];

const unknown: ToolCall = { kind: 'unknown' };

const command =
  (field: string): Reader =>
  (input) =>
    text(input[field])
      ? {
          kind: 'command',
          command: text(input[field]),
          ...(text(input.cwd) ? { cwd: text(input.cwd) } : {}),
        }
      : unknown;
const read =
  (field: string): Reader =>
  (input) =>
    text(input[field]) ? { kind: 'read', paths: [text(input[field])] } : unknown;
const write =
  (path: string, field: string): Reader =>
  (input) =>
    text(input[path]) && typeof input[field] === 'string'
      ? { kind: 'write', files: [{ path: text(input[path]), text: input[field] }] }
      : unknown;
const search: Reader = (input) =>
  text(input.pattern)
    ? { kind: 'search', pattern: text(input.pattern), paths: texts(input.path) }
    : unknown;
const ask: Reader = (input) => {
  const questions = texts(...records(input.questions).map(({ question }) => question));
  return questions.length ? { kind: 'ask', questions } : unknown;
};
const web: Reader = () => ({ kind: 'web' });
const internal: Reader = () => ({ kind: 'internal' });

const claude: Record<string, Reader> = {
  Bash: command('command'),
  Monitor: command('command'),
  Read: read('file_path'),
  Glob: search,
  Grep: search,
  Write: write('file_path', 'content'),
  Edit: write('file_path', 'new_string'),
  NotebookEdit: write('notebook_path', 'new_source'),
  WebFetch: web,
  WebSearch: web,
  AskUserQuestion: ask,
  // why: a skill can run commands that no call shows, unless the session's settings forbid it, as
  // `agentLaunch` does. What it loads is instructions.
  Skill: internal,
  ...Object.fromEntries(
    [
      'Agent',
      'BashOutput',
      'EnterPlanMode',
      'ExitPlanMode',
      'KillShell',
      'ListAgents',
      'SendMessage',
      'Task',
      'TaskCreate',
      'TaskGet',
      'TaskList',
      'TaskOutput',
      'TaskStop',
      'TaskUpdate',
      'TodoWrite',
      'ToolSearch',
    ].map((name) => [name, internal]),
  ),
};

const codex: Record<string, Reader> = {
  shell: command('command'),
  view_image: read('path'),
  image_generation: internal,
  web_search: web,
  sleep: internal,
  // What the agent types into a program it left running. An empty one only waits for output.
  write_stdin: command('stdin'),
  apply_patch: (input) => {
    const files = records(input.changes).flatMap(({ path, movePath, diff }) =>
      texts(path, movePath).map((name) => ({
        path: name,
        ...(typeof diff === 'string' ? { text: diff } : {}),
      })),
    );
    return files.length ? { kind: 'write', files } : unknown;
  },
};

const gemini: Record<string, Reader> = {
  run_command: command('CommandLine'),
  read_file: read('Path'),
  write_file: write('Path', 'Content'),
  // One change is a `Target` and its `Replacement`; several in one file are a list of those.
  edit_file: (input) => {
    const edits = Array.isArray(input.Edits) && input.Edits.length ? input.Edits : [input];
    const written = records(edits).flatMap(({ Replacement: it }) =>
      typeof it === 'string' ? [it] : [],
    );
    return text(input.Path) && written.length === edits.length
      ? { kind: 'write', files: [{ path: text(input.Path), text: written.join('\n') }] }
      : unknown;
  },
  search_web: web,
  ask_question: ask,
  // Watches a program left running, stops it, or types into it.
  manage_task: (input) =>
    input.Action === 'send_input'
      ? command('Input')(input)
      : ['list', 'status', 'kill'].includes(String(input.Action))
        ? { kind: 'internal' }
        : unknown,
  update_steps: internal,
};

// why: Claude, Codex and Gemini share no tool name, so the name alone says whose it is. Muse's and
// Grok's are not here (unrecorded tools read as `unknown`).
const readers = new Map(Object.entries({ ...claude, ...codex, ...gemini }));

/** The call a `tool_use` event carries; undefined for any other event. */
export function toolCallOf(
  event: Pick<SessionEvent, 'kind' | 'toolName' | 'toolInput' | 'toolServer' | 'toolMethod'>,
): ToolCall | undefined {
  if (event.kind !== 'tool_use') return undefined;
  const name = event.toolName ?? '';
  const named = mcpToolParts(name);
  const toolServer = event.toolServer ?? named.toolServer;
  const toolMethod = event.toolMethod ?? named.toolMethod;
  if (toolServer && toolMethod) return { kind: 'mcp', server: toolServer, method: toolMethod };
  return readers.get(name)?.(event.toolInput ?? {}) ?? unknown;
}
