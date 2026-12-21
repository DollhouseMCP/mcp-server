import { resolveHookPlatformAlias } from '../../scripts/permission-hook-profile.mjs';

/** Exact client-name aliases shared by local presence and hosted setup. */
export const HOOK_PLATFORM_LABELS = {
  claude_code: 'Claude Code',
  codex: 'Codex CLI',
  cursor: 'Grok Build (Cursor)',
  vscode: 'VS Code',
  windsurf: 'Windsurf',
  gemini: 'Gemini CLI',
  antigravity: 'Antigravity',
  custom: 'Custom (Standard PreToolUse)',
} as const;

export type HookPlatform = keyof typeof HOOK_PLATFORM_LABELS;
export const HIGH_RISK_HOOK_PLATFORMS = new Set<HookPlatform>(['claude_code', 'vscode']);

const aliases = new Map<string, HookPlatform>([
  ['claude-code', 'claude_code'], ['codex-cli', 'codex'], ['codex-mcp-client', 'codex'],
  ['visual-studio-code', 'vscode'], ['visual studio code', 'vscode'],
  ['visual studio code - insiders', 'vscode'], ['code - oss', 'vscode'], ['copilot', 'vscode'],
  ['antigravity-client', 'antigravity'], ['antigravity-cli', 'antigravity'],
  ['gemini-cli', 'gemini'], ['gemini-cli-mcp-client', 'gemini'],
  ['devin', 'windsurf'], ['devin-desktop', 'windsurf'],
]);

export function normalizeHookPlatform(value: unknown): HookPlatform | null {
  if (typeof value !== 'string' || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) return null;
  const name = resolveHookPlatformAlias(value.normalize('NFC').trim().toLowerCase());
  return Object.hasOwn(HOOK_PLATFORM_LABELS, name) ? name as HookPlatform : aliases.get(name) ?? null;
}
