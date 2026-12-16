import { standaloneWebRunOverride } from '../config/standaloneWebPaths.js';

function shellWord(value: string): string {
  return "'" + value.replaceAll("'", String.raw`'\''`) + "'";
}

/** An independently launched client does not inherit the standalone console's environment. */
export function hookScriptCommand(scriptPath: string, mode: 'bash' | 'quoted-bash' | 'direct'): string {
  const runDir = standaloneWebRunOverride();
  // Keep existing registrations byte-identical when the client uses the default runtime.
  if (!runDir && mode === 'bash') return `bash ${scriptPath}`;
  const command = mode === 'direct' ? shellWord(scriptPath) : `bash ${shellWord(scriptPath)}`;
  return runDir ? `DOLLHOUSE_RUN_DIR=${shellWord(runDir)} ${command}` : command;
}
