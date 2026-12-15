import { createElementManagerLookup } from '../../src/elements/ElementManagerLookup.js';
import { visitSequentially } from '../../src/utils/visitSequentially.js';
import { createRealManagerSuite } from './di-mocks.js';

/** Real type owners sharing the caller's isolated portfolio directory. */
export function createTestElementManagerLookup(directory: string) {
  const suite = createRealManagerSuite(directory);
  const providers = {
    personas: () => suite.personaManager,
    skills: () => suite.skillManager,
    templates: () => suite.templateManager,
    agents: () => suite.agentManager,
    memories: () => suite.memoryManager,
    ensembles: () => suite.ensembleManager,
  };
  return {
    lookup: createElementManagerLookup(providers),
    dispose: async () => {
      await visitSequentially(Object.values(providers).values(), provider => provider().dispose());
    },
  };
}
