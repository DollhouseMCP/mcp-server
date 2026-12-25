import { ElementIndeterminateError } from '../base/ElementReadError.js';
import { readdir, stat } from 'node:fs/promises';
import { legacyFilenameStem } from '../../storage/ElementNameKeys.js';
import { AGENT_STATE_FILE_EXTENSION, separateStateStem } from '../../storage/FileAgentStateStore.js';

// A manager can change tenants. Reuse a listing only for the same path and
// directory generation, including changes made by other writers.
class DirectorySnapshot<T> {
  private cached?: { generation: string; value: T };

  constructor(private readonly index: (files: string[]) => T) {}

  async read(directory: string): Promise<T> {
    try {
      const info = await stat(directory, { bigint: true });
      const generation = [directory, info.dev, info.ino, info.ctimeNs, info.mtimeNs].join(':');
      if (this.cached?.generation === generation) return this.cached.value;
      const value = this.index(await readdir(directory));
      this.cached = { generation, value };
      return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      this.cached = undefined;
      return this.index([]);
    }
  }
}

function owners(files: string[]): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  for (const file of files) {
    if (!file.endsWith('.md')) continue;
    const stem = legacyFilenameStem(file.slice(0, -3));
    const group = groups.get(stem) ?? [];
    group.push(file);
    groups.set(stem, group);
  }
  return groups;
}

export class AgentStateFiles {
  private readonly definitions = new DirectorySnapshot(owners);
  private readonly states = new DirectorySnapshot(files => new Set(files));

  async requiresSeparateState(directory: string, stateDir: string, reference: string): Promise<boolean> {
    const name = reference.endsWith('.md') ? reference.slice(0, -3) : reference;
    const stem = legacyFilenameStem(name);
    const groups = await this.definitions.read(directory);
    const siblings = groups.get(stem)?.filter(file => file !== reference) ?? [];
    const states = await this.states.read(stateDir);
    if (siblings.length && states.has(stem + AGENT_STATE_FILE_EXTENSION)) {
      throw new ElementIndeterminateError('Ambiguous agent state ownership. Rename one of these files', {
        failures: [reference, ...siblings].map(file => ({ reference: file, reason: 'shared legacy state' })),
      });
    }
    // Retain a previously separated sidecar after a sibling is deleted.
    return siblings.length > 0 || states.has(separateStateStem(name) + AGENT_STATE_FILE_EXTENSION);
  }
}
