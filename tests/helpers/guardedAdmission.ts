import { expect, jest } from '@jest/globals';
import type { MemoryManager } from '../../src/elements/memories/MemoryManager.js';
import { SecurityMonitor } from '../../src/security/securityMonitor.js';
import { refusedElementContent } from '../../src/services/validation/ElementRequestValidationError.js';

/** Distinguish preparation from publication by the dispatch boundary, independent of preview count. */
export function rejectGuardedDefinition(manager: MemoryManager, phase: string, reason: 'definition_invalid' | 'definition_unreadable' = 'definition_unreadable') {
  const dispatch = jest.spyOn(manager, 'saveForGuardedOperation');
  const audit = jest.spyOn(SecurityMonitor, 'logSecurityEvent');
  const refusal = refusedElementContent({reason, path: 'content', message: 'Cannot reconstruct memory'});
  const original = manager.assertDefinitionReadable.bind(manager);
  const previews: string[] = [];
  const check = jest.spyOn(manager, 'assertDefinitionReadable').mockImplementation(async (content, reference, attempt) => {
    if (!dispatch.mock.calls.length) {
      previews.push(content);
      if (phase === 'preview') throw refusal;
    } else if (phase === 'final') throw refusal;
    await original(content, reference, attempt);
  });
  return {
    verify() {
      expect(previews.length).toBeGreaterThan(0);
      expect(check.mock.calls.at(-1)?.[2]).toMatchObject({refusedBeforeWrite: true});
      if (phase === 'final') expect(check.mock.calls[0][2]).not.toBe(check.mock.calls.at(-1)?.[2]);
      const failures = audit.mock.calls.filter(([event]) => event.type === 'MEMORY_SAVE_FAILED');
      if (phase === 'preview') {
        expect(dispatch).not.toHaveBeenCalled();
        expect(failures).toHaveLength(0);
      } else {
        expect(dispatch).toHaveBeenCalledTimes(1);
        const candidate = dispatch.mock.calls[0][0];
        const pending = manager.getPendingHeadUpdate(candidate);
        expect(pending?.status).toBe('refused');
        expect(pending?.candidate?.content).toBe(check.mock.calls.at(-1)?.[0]);
        expect(previews.at(-1)).toBe(pending?.candidate?.content);
        expect(failures).toHaveLength(1);
      }
      return previews;
    },
    restore() { check.mockRestore(); dispatch.mockRestore(); audit.mockRestore(); },
  };
}
