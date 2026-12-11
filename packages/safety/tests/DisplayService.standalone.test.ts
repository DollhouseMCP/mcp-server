import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { expect, it } from '@jest/globals';
import ts from 'typescript';

it('settles an awaited verification dialog in a standalone Node process', () => {
  const source = readFileSync(new URL('../src/DisplayService.ts', import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 },
  });
  const moduleUrl = 'data:text/javascript;base64,' + Buffer.from(outputText).toString('base64');

  // Replace only the GUI launch. A real child consumes stdin and exits after a delay.
  const script = `
    import childProcess from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    import os from 'node:os';

    const { spawn } = childProcess;
    os.platform = () => 'darwin';
    childProcess.spawn = (_file, _args, options) => spawn(process.execPath, ['-e', \`
      process.stdin.resume();
      process.stdin.on('end', () => setTimeout(() => {}, 100));
    \`], options);
    syncBuiltinESMExports();

    const { showVerificationDialogAsync } = await import(${JSON.stringify(moduleUrl)});
    const result = await showVerificationDialogAsync('TEST123', 'Test verification', {
      buttons: ['Proceed', 'Cancel'],
    });
    console.log(JSON.stringify(result));
  `;
  const standalone = spawnSync(process.execPath, ['--input-type=module', '-'], {
    input: script,
    encoding: 'utf8',
    timeout: 5_000,
    env: { ...process.env, DOLLHOUSE_SUPPRESS_VERIFICATION_DIALOG: 'false', NODE_OPTIONS: '' },
  });

  expect(standalone.error).toBeUndefined();
  expect(standalone.status).toBe(0);
  expect(JSON.parse(standalone.stdout)).toEqual({ success: true, buttonClicked: 'Proceed' });
});
