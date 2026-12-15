// ---------------------------------------------------------------------------
// Shared ACP v1 protocol and process helpers — used by both AcpSession (one
// session per process) and GeminiPrimedSessions (many ephemeral text-only
// decisions multiplexed over one warm `agy acp --stdio` process).
// ---------------------------------------------------------------------------

import type { PipedSubprocess } from './codex-session';
import type { SessionTokens } from './harness-session';
import { type JsonRpcConnection, JsonRpcError } from './json-rpc';

export const ACP_PROTOCOL_VERSION = 1;
export const CLIENT_INFO = { name: 'agent-session', title: 'agent-session', version: '1' } as const;
export const ANTIGRAVITY_AUTH_URL_PREFIX =
  'Open the following link to authenticate the ACP server: ';

const MISSING_SESSION_PATTERN =
  /session\s+(?:id\s+)?not\s+found|unknown\s+session|no\s+such\s+session|session\s+does\s+not\s+exist/i;
const MISSING_MODEL_PATTERN =
  /model\s+(?:id\s+)?['"`]?[\w.:/-]*['"`]?\s+(?:not\s+found|does\s+not\s+exist|is\s+not\s+(?:supported|available))|unknown\s+model|invalid\s+model|model_not_found|invalid\s+value.*(?:config\s+option\s+)?['"`]?model['"`]?/i;
const ANTIGRAVITY_NO_BROWSER_PREFIX = 'No browser is available here';
const AUTH_ERROR_PATTERN = /auth|sign[\s-]?in|log[\s-]?in|unauthenticated|credential/i;
const RATE_LIMIT_ERROR_PATTERN =
  /rate[\s_-]?limit|too\s+many\s+requests|resource_exhausted|quota\s+exceeded|\b429\b/i;

/**
 * Inherited env vars that would override Gemini CLI OAuth/Google login with a
 * metered API key, service account, or GCP project. Stripped by default in `geminiCliAcpLaunch`.
 */
export const GEMINI_CLI_COMPETING_ENV: readonly string[] = Object.freeze([
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_GENAI_USE_VERTEXAI',
  'GEMINI_CLI_AUTH_OVERRIDE',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_LOCATION',
  'GOOGLE_CLOUD_QUOTA_PROJECT',
  'GCLOUD_PROJECT',
  'CLOUDSDK_CORE_PROJECT',
]);

/**
 * Inherited env vars that would override Antigravity subscription auth with a
 * metered API key, service account, GCP project, Vertex AI, or auth override.
 * Stripped by default in `agyAcpLaunch`.
 */
export const AGY_COMPETING_ENV: readonly string[] = Object.freeze([
  ...GEMINI_CLI_COMPETING_ENV,
  'AGY_ACP_CCPA_PROJECT',
  'AGY_ACP_ENABLE_OAUTH',
  'AGY_ACP_FORCE_FILE_STORAGE',
]);

export type AcpMcpServer =
  | {
      readonly type?: undefined;
      readonly name: string;
      readonly command: string;
      readonly args: readonly string[];
      readonly env: readonly { readonly name: string; readonly value: string }[];
    }
  | {
      readonly type: 'http' | 'sse';
      readonly name: string;
      readonly url: string;
      readonly headers: readonly { readonly name: string; readonly value: string }[];
    };

export interface AcpServerCapabilities {
  readonly loadSession: boolean;
  readonly promptCapabilities: {
    readonly image: boolean;
    readonly audio: boolean;
    readonly embeddedContext: boolean;
  };
  readonly mcpCapabilities: {
    readonly http: boolean;
    readonly sse: boolean;
    readonly acp: boolean;
  };
  readonly sessionCapabilities: {
    readonly resume: boolean;
    readonly fork: boolean;
    readonly close: boolean;
    readonly list: boolean;
  };
  /** Agent supports `_meta.antigravity.systemPrompt.append` on session create/resume/load. */
  readonly systemPromptAppend: boolean;
  /** Agent supports mid-turn steering via concurrent `session/prompt` (e.g. `agy acp` >= 1.5.0). */
  readonly promptSteering: boolean;
  readonly agentInfo?: {
    readonly name: string;
    readonly title?: string;
    readonly version?: string;
  };
}

export interface AcpConfigOption {
  readonly id: string;
  readonly name: string;
  readonly category?: string;
  readonly type: 'select' | 'boolean';
  readonly currentValue: string | boolean;
  readonly options?: readonly { readonly value: string; readonly name: string }[];
}

export interface AcpPermissionOption {
  readonly optionId: string;
  readonly name: string;
  readonly kind: string;
}

export const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

export const str = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined;

export const nonNegInt = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

export function buildStrippedEnv(
  override: Record<string, string | undefined> | undefined,
  stripEnv: readonly (string | RegExp)[],
): Record<string, string | undefined> {
  const merged: Record<string, string | undefined> = { ...process.env, ...override };
  const env: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(merged)) {
    if (value === undefined) continue;
    let stripped = false;
    for (const rule of stripEnv) {
      if (typeof rule === 'string' ? rule === key : rule.test(key)) {
        stripped = true;
        break;
      }
    }
    if (!stripped) env[key] = value;
  }
  return env;
}

export function defaultAcpSpawn(
  cmd: readonly string[],
  opts: { cwd: string; env: Record<string, string | undefined> },
): PipedSubprocess {
  return Bun.spawn([...cmd], {
    cwd: opts.cwd,
    env: opts.env,
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  });
}

/** Call `session/set_config_option` and return parsed `configOptions` when the reply carries them. */
export async function setAcpConfigOption(
  rpc: JsonRpcConnection,
  sessionId: string,
  configId: string,
  value: string,
  timeoutMs: number,
): Promise<AcpConfigOption[] | undefined> {
  const updated = object(
    await rpc.request('session/set_config_option', { sessionId, configId, value }, timeoutMs),
  );
  return Array.isArray(updated?.configOptions)
    ? parseConfigOptions(updated.configOptions)
    : undefined;
}

export function resolveAcpToolName(
  update: Record<string, unknown> | undefined,
  prevName: string | undefined,
): string {
  const rawInput = object(update?.rawInput);
  const serverName = str(rawInput?.ServerName);
  const mcpToolName = str(rawInput?.ToolName);
  const explicitName = str(update?.name);
  if (serverName && mcpToolName && (!explicitName || explicitName === 'call_mcp_tool'))
    return `mcp__${serverName}__${mcpToolName}`;
  // Subsequent tool_call_update frames may repeat `name: "call_mcp_tool"` without rawInput; keep the resolved MCP name.
  if (explicitName === 'call_mcp_tool' && prevName?.startsWith('mcp__')) return prevName;
  return explicitName ?? prevName ?? str(update?.title) ?? str(update?.kind) ?? 'tool';
}

const PROMPT_STEERING_MIN_VERSION = [1, 5, 0] as const;

function isAntigravityPromptSteering(
  antigravityMeta: Record<string, unknown> | undefined,
  agentName: string | undefined,
  agentVersion: string | undefined,
): boolean {
  const isAntigravity =
    antigravityMeta !== undefined || agentName?.toLowerCase().includes('antigravity') === true;
  if (!isAntigravity || !agentVersion) return false;
  const match = /^v?(\d+)\.(\d+)\.(\d+)/i.exec(agentVersion.trim());
  if (!match) return false;
  const parsed = [Number(match[1]), Number(match[2]), Number(match[3])];
  for (let i = 0; i < 3; i++) {
    const left = parsed[i] ?? 0;
    const right = PROMPT_STEERING_MIN_VERSION[i] ?? 0;
    if (left !== right) return left > right;
  }
  return true;
}

export function parseCapabilities(raw: unknown): AcpServerCapabilities {
  const res = object(raw);
  const caps = object(res?.agentCapabilities);
  const prompt = object(caps?.promptCapabilities);
  const mcp = object(caps?.mcpCapabilities);
  const session = object(caps?.sessionCapabilities);
  const antigravityMeta = object(object(caps?._meta)?.antigravity);
  const systemPromptMeta = object(antigravityMeta?.systemPrompt);
  const info = object(res?.agentInfo);
  const name = str(info?.name);
  const version = str(info?.version);
  return Object.freeze({
    loadSession: caps?.loadSession === true,
    promptCapabilities: Object.freeze({
      image: prompt?.image === true,
      audio: prompt?.audio === true,
      embeddedContext: prompt?.embeddedContext === true,
    }),
    mcpCapabilities: Object.freeze({
      http: mcp?.http === true,
      sse: mcp?.sse === true,
      acp: mcp?.acp === true,
    }),
    sessionCapabilities: Object.freeze({
      resume: session?.resume !== undefined && session.resume !== null && session.resume !== false,
      fork: session?.fork !== undefined && session.fork !== null && session.fork !== false,
      close: session?.close !== undefined && session.close !== null && session.close !== false,
      list: session?.list !== undefined && session.list !== null && session.list !== false,
    }),
    systemPromptAppend: systemPromptMeta?.append === true,
    promptSteering: isAntigravityPromptSteering(antigravityMeta, name, version),
    ...(name
      ? {
          agentInfo: Object.freeze({
            name,
            ...(str(info?.title) ? { title: str(info?.title) } : {}),
            ...(version ? { version } : {}),
          }),
        }
      : {}),
  });
}

export function filterMcpServers(
  servers: readonly AcpMcpServer[],
  capabilities: AcpServerCapabilities['mcpCapabilities'],
): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const server of servers) {
    if ('type' in server && server.type !== undefined) {
      if (server.type === 'http' && !capabilities.http) continue;
      if (server.type === 'sse' && !capabilities.sse) continue;
      out.push({
        type: server.type,
        name: server.name,
        url: server.url,
        headers: server.headers.map((h) => ({ name: h.name, value: h.value })),
      });
    } else {
      out.push({
        name: server.name,
        command: server.command,
        args: [...server.args],
        env: server.env.map((e) => ({ name: e.name, value: e.value })),
      });
    }
  }
  return out;
}

export function parseConfigOptions(raw: readonly unknown[]): AcpConfigOption[] {
  const parsed: AcpConfigOption[] = [];
  for (const item of raw) {
    const opt = object(item);
    const id = str(opt?.id);
    const name = str(opt?.name);
    if (!opt || !id || !name) continue;
    const type = opt.type === 'boolean' ? 'boolean' : 'select';
    if (type === 'boolean' && typeof opt.currentValue === 'boolean') {
      parsed.push({
        id,
        name,
        ...(str(opt.category) ? { category: str(opt.category) } : {}),
        type: 'boolean',
        currentValue: opt.currentValue,
      });
      continue;
    }
    if (typeof opt.currentValue !== 'string') continue;
    const choices: Array<{ value: string; name: string }> = [];
    if (Array.isArray(opt.options)) {
      for (const entry of opt.options) {
        const obj = object(entry);
        if (!obj) continue;
        if (Array.isArray(obj.options)) {
          for (const nested of obj.options) {
            const sub = object(nested);
            const subValue = str(sub?.value);
            const subName = str(sub?.name);
            if (subValue && subName) choices.push({ value: subValue, name: subName });
          }
        } else {
          const optValue = str(obj.value);
          const optName = str(obj.name);
          if (optValue && optName) choices.push({ value: optValue, name: optName });
        }
      }
    }
    parsed.push({
      id,
      name,
      ...(str(opt.category) ? { category: str(opt.category) } : {}),
      type: 'select',
      currentValue: opt.currentValue,
      ...(choices.length ? { options: choices } : {}),
    });
  }
  return parsed;
}

export function findModelOption(options: readonly AcpConfigOption[]): AcpConfigOption | undefined {
  return options.find((opt) => opt.category === 'model' || opt.id === 'model');
}

export function findEffortOption(options: readonly AcpConfigOption[]): AcpConfigOption | undefined {
  return options.find(
    (opt) =>
      opt.type === 'select' &&
      (opt.category === 'thought_level' ||
        opt.category === 'thinking' ||
        opt.id === 'effort' ||
        opt.id === 'thought_level' ||
        opt.id === 'reasoning_effort'),
  );
}

export function parsePermissionOptions(raw: unknown): AcpPermissionOption[] {
  if (!Array.isArray(raw)) return [];
  const out: AcpPermissionOption[] = [];
  for (const item of raw) {
    const opt = object(item);
    const optionId = str(opt?.optionId);
    const kind = str(opt?.kind);
    if (!optionId || !kind) continue;
    out.push({ optionId, name: str(opt?.name) ?? optionId, kind });
  }
  return out;
}

export function extractToolOutput(update: Record<string, unknown>): string | undefined {
  if (Array.isArray(update.content)) {
    const parts: string[] = [];
    for (const entry of update.content) {
      const item = object(entry);
      if (!item) continue;
      if (item.type === 'content') {
        const inner = object(item.content);
        if (inner?.type === 'text' && typeof inner.text === 'string') parts.push(inner.text);
      } else if (item.type === 'diff' && typeof item.path === 'string') {
        parts.push(`diff:${item.path}`);
      } else if (item.type === 'terminal' && typeof item.terminalId === 'string') {
        parts.push(`terminal:${item.terminalId}`);
      }
    }
    if (parts.length) return parts.join('\n');
  }
  const rawOutput = update.rawOutput;
  if (typeof rawOutput === 'string') return rawOutput;
  const rawObj = object(rawOutput);
  if (rawObj) {
    if (typeof rawObj.output === 'string') return rawObj.output;
    if (typeof rawObj.text === 'string') return rawObj.text;
    if (typeof rawObj.combinedOutput === 'string') return rawObj.combinedOutput;
    if (typeof rawObj.combined_output === 'string') return rawObj.combined_output;
    return JSON.stringify(rawObj);
  }
  return undefined;
}

export function acpTokens(value: unknown): SessionTokens | undefined {
  const usage = object(value);
  if (!usage) return undefined;
  const inputTokens = nonNegInt(usage.inputTokens);
  const outputTokens = nonNegInt(usage.outputTokens);
  if (inputTokens === undefined || outputTokens === undefined) return undefined;
  const cacheRead = nonNegInt(usage.cachedReadTokens) ?? nonNegInt(usage.cacheReadTokens);
  const cacheWrite = nonNegInt(usage.cachedWriteTokens) ?? nonNegInt(usage.cacheWriteTokens);
  const thinking = nonNegInt(usage.thoughtTokens) ?? nonNegInt(usage.thinkingTokens);
  const totalTokens = nonNegInt(usage.totalTokens);

  // If cached counts are included inside inputTokens (e.g. totalTokens == inputTokens + outputTokens [+ thinking]),
  // subtract them so `input` excludes cached reads/writes per SessionTokens contract.
  const cachedSum = (cacheRead ?? 0) + (cacheWrite ?? 0);
  const inclusiveInput =
    cachedSum > 0 &&
    totalTokens !== undefined &&
    (inputTokens + outputTokens === totalTokens ||
      inputTokens + outputTokens + (thinking ?? 0) === totalTokens);
  const input = inclusiveInput ? Math.max(0, inputTokens - cachedSum) : inputTokens;

  return {
    input,
    output: outputTokens,
    ...(cacheRead !== undefined ? { cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWrite } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    providerUsage: usage,
  };
}

export function isStartupSignInError(error: unknown): boolean {
  if (!(error instanceof JsonRpcError)) return false;
  if (error.code === -32000 && AUTH_ERROR_PATTERN.test(error.message)) return true;
  return error.code === -32603 && error.message.startsWith(ANTIGRAVITY_NO_BROWSER_PREFIX);
}

export function isMissingSessionError(error: unknown): boolean {
  if (!(error instanceof JsonRpcError)) return false;
  if (error.code === -32002) return true;
  return MISSING_SESSION_PATTERN.test(error.message);
}

export function isMissingModelError(error: unknown, isModelSetCall = false): boolean {
  if (!(error instanceof JsonRpcError)) return false;
  if (isModelSetCall && error.code === -32602) return true;
  return MISSING_MODEL_PATTERN.test(error.message);
}

export function isRateLimitError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (error instanceof JsonRpcError && error.code === 429) return true;
  return RATE_LIMIT_ERROR_PATTERN.test(message);
}

export function forceKill(proc: PipedSubprocess): void {
  try {
    (proc as { kill(signal?: number | NodeJS.Signals): void }).kill('SIGKILL');
  } catch {
    /* already dead */
  }
}
