/** Regression coverage for reactivating an original persona. */
import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import fs from 'fs/promises';
import * as path from 'path';
import { TestServer } from '../../helpers/test-server.js';
import { cleanDirectory } from '../../helpers/file-utils.js';

describe('Persona Copy-on-Write for Defaults', () => {
  let portfolioDir: string;
  let testServer: TestServer;
  let personasDir: string;
  let _defaultPersonasDir: string;
  let originalDollhouseUser: string | undefined;

  beforeEach(async () => {
    const testBaseDir = process.env.TEST_BASE_DIR;
    if (!testBaseDir) {
      throw new Error('TEST_BASE_DIR environment variable is not set');
    }

    // Save and clear DOLLHOUSE_USER to ensure unique anonymous IDs are generated
    // for each edit operation (prevents ID collisions within the same second)
    originalDollhouseUser = process.env.DOLLHOUSE_USER;
    delete process.env.DOLLHOUSE_USER;

    portfolioDir = path.join(testBaseDir, 'persona-cow-test');
    await fs.rm(portfolioDir, { recursive: true, force: true }).catch(() => {});
    await fs.mkdir(portfolioDir, { recursive: true });

    process.env.DOLLHOUSE_PORTFOLIO_DIR = portfolioDir;
    personasDir = path.join(portfolioDir, 'personas');
    await fs.mkdir(personasDir, { recursive: true });
    await cleanDirectory(personasDir);

    testServer = new TestServer({ portfolioDir });
    await testServer.initialize();
  });

  afterEach(async () => {
    await testServer.cleanup();
    if (personasDir) {
      await cleanDirectory(personasDir);
    }
    if (portfolioDir) {
      await fs.rm(portfolioDir, { recursive: true, force: true }).catch(() => {});
    }
    delete process.env.DOLLHOUSE_PORTFOLIO_DIR;

    // Restore original DOLLHOUSE_USER
    if (originalDollhouseUser !== undefined) {
      process.env.DOLLHOUSE_USER = originalDollhouseUser;
    }
  });

  /**
   * Helper: Create a default persona file
   */
  async function createDefaultPersona(filename: string, name: string, description: string) {
    const content = `---
name: ${name}
description: ${description}
category: professional
unique_id: ${filename.replace('.md', '')}
author: system
version: 1.0.0
triggers:
  - test
  - default
---

${description} content goes here.`;

    const filePath = path.join(personasDir, filename);
    await fs.writeFile(filePath, content);
    await testServer.personaManager.reload();
  }

  describe('Activation with Copy-on-Write', () => {

    it('should allow reactivation of original after deactivation', async () => {
      await createDefaultPersona('reactivate.md', 'Reactivate', 'Original');

      // Activate original
      await testServer.personaManager.activatePersona('reactivate.md');
      expect(testServer.personaManager.getActivePersona()?.filename).toBe('reactivate.md');

      // Deactivate - Issue #281: Now requires name parameter
      testServer.personaManager.deactivatePersona('reactivate.md');
      expect(testServer.personaManager.getActivePersona()).toBeNull();

      // Reactivate original
      await testServer.personaManager.activatePersona('reactivate.md');
      expect(testServer.personaManager.getActivePersona()?.filename).toBe('reactivate.md');
    });
  });

});
