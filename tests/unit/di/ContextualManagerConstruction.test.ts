import { describe, expect, it } from '@jest/globals';
import { createIntegrationContainer } from '../../helpers/integration-container.js';
import { PerUserPathResolver } from '../../../src/paths/PerUserPathResolver.js';
import type { ContextTracker } from '../../../src/security/encryption/ContextTracker.js';

describe('Contextual manager construction', () => {
  it.each(['PersonaManager', 'SkillManager', 'TemplateManager', 'AgentManager', 'EnsembleManager'])('constructs %s with a call-time backup provider', async name => {
      const env = await createIntegrationContainer();
      try {
        env.container.register('UserPathResolver', () => new PerUserPathResolver(env.portfolioDir));
        const tracker = env.container.resolve<ContextTracker>('ContextTracker');
        const session = { userId: 'alice', sessionId: 'cold-context', tenantId: null, transport: 'http' as const, createdAt: Date.now() };
        await tracker.runAsync(tracker.createSessionContext('llm-request', session), async () => {
          expect(env.container.resolve(name)).toBeDefined();
        });
      } finally { await env.dispose(); }
    });
});
