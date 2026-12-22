import { jest } from '@jest/globals';
import type { MemoryManager } from '../../src/elements/memories/MemoryManager.js';

/** Allow all previews, then refuse the matching definition only inside persistence. */
export function refuseMemoryPublication(manager: MemoryManager, error: Error, matches: (text: string, reference: string) => boolean) {
  const write = jest.spyOn(manager as unknown as {saveMemoryKnown(): Promise<void>}, 'saveMemoryKnown');
  const loader = manager['_loader'];
  const original = loader.assertDefinitionReadable.bind(loader);
  let rejected: string | undefined;
  const trial = jest.spyOn(loader, 'assertDefinitionReadable').mockImplementation((text, reference) => {
    if (write.mock.calls.length && rejected === undefined && matches(text, reference)) {
      rejected = text;
      return Promise.reject(error);
    }
    return original(text, reference);
  });
  return {
    rejected: () => rejected,
    mockRestore() { trial.mockRestore(); write.mockRestore(); },
  };
}
