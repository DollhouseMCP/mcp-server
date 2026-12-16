import { hookScriptCommand } from './hookScriptCommand.js';

/** Antigravity uses a named top-level entry, not Claude's `hooks` root. */
const ENTRY = 'dollhouse-gatekeeper';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** The command is shell-quoted because an installed home may contain spaces. */
export function antigravityHookCommand(scriptPath: string): string {
  return hookScriptCommand(scriptPath, 'direct');
}

export function hasAntigravityHook(parsed: unknown, command: string): boolean {
  if (!isRecord(parsed) || !isRecord(parsed[ENTRY]) || parsed[ENTRY].enabled === false) return false;
  const entries = parsed[ENTRY].PreToolUse;
  return Array.isArray(entries) && entries.some(entry => isRecord(entry)
    && entry.matcher === '*' && Array.isArray(entry.hooks)
    && entry.hooks.some(hook => isRecord(hook) && hook.type === 'command'
      && hook.command === command && hook.timeout === 10));
}

/** Refuse malformed configuration rather than replacing user-owned values. */
export function ensureAntigravityPreToolUseHook(parsed: Record<string, unknown>, command: string): boolean {
  if (!isRecord(parsed)) throw new Error('Antigravity hooks.json must contain an object.');
  const prior = parsed[ENTRY];
  if (prior !== undefined && !isRecord(prior)) {
    throw new Error('Antigravity dollhouse-gatekeeper entry must be an object.');
  }
  const entry = prior ?? {};
  if (entry.PreToolUse !== undefined && !Array.isArray(entry.PreToolUse)) {
    throw new Error('Antigravity PreToolUse must be an array.');
  }
  if (hasAntigravityHook(parsed, command)) return false;
  const entries: unknown[] = entry.PreToolUse ?? [];
  const managed = findManagedHook(entries, command);
  if (managed) {
    managed.timeout = 10;
    return true;
  }
  entries.push({ matcher: '*', hooks: [{ type: 'command', command, timeout: 10 }] });
  entry.PreToolUse = entries;
  parsed[ENTRY] = entry;
  return true;
}

function findManagedHook(entries: unknown[], command: string): Record<string, unknown> | undefined {
  for (const candidate of entries) {
    if (!isRecord(candidate) || candidate.matcher !== '*' || !Array.isArray(candidate.hooks)) continue;
    const managed = candidate.hooks.find(hook => isRecord(hook) && hook.type === 'command' && hook.command === command);
    if (isRecord(managed)) return managed;
  }
  return undefined;
}

/** Remove only this installation's exact command; retain other hooks/events. */
export function removeAntigravityHook(parsed: Record<string, unknown>, command: string): boolean {
  if (!isRecord(parsed) || !isRecord(parsed[ENTRY])) return false;
  const entry = parsed[ENTRY];
  if (!Array.isArray(entry.PreToolUse)) return false;
  let removed = false;
  const remaining = entry.PreToolUse.flatMap(candidate => {
    if (!isRecord(candidate) || !Array.isArray(candidate.hooks)) return [candidate];
    const hooks = candidate.hooks.filter(hook => !(isRecord(hook) && hook.type === 'command' && hook.command === command));
    if (hooks.length === candidate.hooks.length) return [candidate];
    removed = true;
    if (hooks.length === 0 && Object.keys(candidate).every(key => key === 'matcher' || key === 'hooks')) return [];
    return [{ ...candidate, hooks }];
  });
  entry.PreToolUse = remaining;
  if (removed && remaining.length === 0) delete entry.PreToolUse;
  if (removed && Object.keys(entry).length === 0) delete parsed[ENTRY];
  return removed;
}
