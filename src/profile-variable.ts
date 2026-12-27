// The environment variable that points each CLI at a profile directory of its own.
export const PROFILE_VARIABLE = {
  codex: 'CODEX_HOME',
  claude: 'CLAUDE_CONFIG_DIR',
  grok: 'GROK_HOME',
} as const;
