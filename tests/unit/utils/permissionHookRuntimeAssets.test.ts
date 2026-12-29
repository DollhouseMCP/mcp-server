import { afterEach, describe, expect, it } from '@jest/globals';
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

// This checks the actual transitive JS import graph against both runtime COPY
// lists, then imports only that shipped subset in a disposable directory.
describe('hook modules in distroless runtime assets', () => {
  let root: string | undefined;
  afterEach(async () => { if (root) await rm(root, { recursive: true, force: true }); });
  it.each(['Dockerfile', 'Dockerfile.prebuilt'])('%s ships a complete profile module graph', async dockerfile => {
    const source = await readFile(join(process.cwd(), 'docker', dockerfile), 'utf8');
    const assets = [...source.matchAll(/^COPY (scripts\/[^\n]+) \.\/scripts\/$/gmu)]
      .flatMap(match => match[1].split(' '));
    const pending = ['scripts/permission-hook-profile.mjs', 'scripts/permission-hook-peer.mjs'];
    const closure = new Set<string>();
    while (pending.length) {
      const file = pending.pop()!;
      if (closure.has(file)) continue;
      closure.add(file);
      expect(assets).toContain(file);
      const module = await readFile(join(process.cwd(), file), 'utf8');
      for (const dependency of module.matchAll(/from '\.\/([a-z-]+\.mjs)'/gu)) pending.push('scripts/' + dependency[1]);
    }
    root = await mkdtemp(join(tmpdir(), 'hook-runtime-assets-'));
    for (const file of closure) await copyFile(join(process.cwd(), file), join(root, basename(file)));
    const url = pathToFileURL(join(root, 'permission-hook-peer.mjs')).href;
    expect(execFileSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(url)});`],
      { encoding: 'utf8', timeout: 5000 })).toBe('');
  });
});
