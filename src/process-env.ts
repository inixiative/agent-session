// Internal subprocess environment helpers — never re-exported from the package root.

/**
 * Snapshot `process.env` as plain strings so child-process env objects remain safe when a host
 * augments `NodeJS.ProcessEnv` with parsed non-string properties.
 */
export function inheritedProcessEnv(
  source: Record<string, unknown> = process.env,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && value !== null) {
      out[key] = typeof value === 'string' ? value : String(value);
    }
  }
  return out;
}

/**
 * Merge optional inherited process env with caller overrides and transport-forced entries,
 * dropping `undefined` entries and any competing env keys matched by `stripEnv`.
 */
export function buildStrippedEnv(
  override: Record<string, string | undefined> | undefined,
  stripEnv: readonly (string | RegExp)[],
  forced?: Record<string, string | undefined>,
  inheritEnv = true,
): Record<string, string> {
  const merged: Record<string, string | undefined> = {
    ...(inheritEnv ? inheritedProcessEnv() : {}),
    ...override,
    ...forced,
  };
  const env: Record<string, string> = {};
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
