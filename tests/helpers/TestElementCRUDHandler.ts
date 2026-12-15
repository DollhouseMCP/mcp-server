import {ElementCRUDHandler} from '../../src/handlers/ElementCRUDHandler.js';
import type {ElementManagerLookup} from '../../src/elements/ElementManagerLookup.js';

type OptionalLast<T extends unknown[]> = T extends [...infer P, infer L] ? [...P, (Omit<L, 'managerLookup'> & Partial<Pick<L, Extract<keyof L, 'managerLookup'>>>)?] : never;
/** Standalone fixtures explicitly bind the same managers they pass to the handler. */
export class TestElementCRUDHandler extends ElementCRUDHandler {
  constructor(...args: OptionalLast<ConstructorParameters<typeof ElementCRUDHandler>>) {
    const managers = {skills: args[0], templates: args[1], agents: args[3], memories: args[4], ensembles: args[5], personas: args[6]};
    const lookup: ElementManagerLookup = {managerFor: type => {
      const manager = managers[type];
      if (!manager) throw new Error(`Missing fixture manager for ${type}`);
      return manager;
    }};
    const options = {...args[14], managerLookup: args[14]?.managerLookup ?? lookup};
    super(...[...args.slice(0, 14), options] as ConstructorParameters<typeof ElementCRUDHandler>);
  }
}

export {ElementCRUDHandler};
