import { normalizeElementType, toSingularLabel } from '../../src/utils/elementTypeNormalization.js';
import type { EnsembleElement } from '../../src/elements/ensembles/types.js';

/** Callback fixture for scheduler tests. Receipt orchestration is tested through real managers separately. */
export function scheduleWithManagers(managers: Record<string, any>): (member: EnsembleElement) => Promise<void> {
  return async member => {
    const type = normalizeElementType(member.element_type);
    if (!type) throw new Error(`Unknown type ${member.element_type}`);
    const label = toSingularLabel(type);
    const manager = managers[`${label}Manager`];
    if (!manager) throw new Error(`No manager available for ${label}`);
    // List-only test doubles adapt to the real manager interface; resolution itself is production code.
    const owner = manager.findByName ? manager : {...manager,
      findByName: async (name: string) => (await manager.list()).find((item: any) => item.metadata.name === name)};
    owner.resolveForEnsemble ??= (owner.findPersonaAsync ?? owner.findByName).bind(owner);
    const element = await owner.resolveForEnsemble(member.element_name);
    if (!element) throw new Error(`${label} '${member.element_name}' not found`);
    const activate = manager[`activate${label[0].toUpperCase()}${label.slice(1)}`];
    if (activate) {
      const result = await activate.call(manager, member.element_name);
      if (result?.success === false) throw new Error(result.message);
    } else await element.activate?.();
  };
}

/** Deterministic lifecycle ordering without elapsed-time races. */
export function ensembleBarrier() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return {promise, release};
}
