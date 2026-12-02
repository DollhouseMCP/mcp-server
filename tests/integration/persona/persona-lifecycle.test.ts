/**
 * Integration test for complete persona lifecycle
 */

import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import fs from 'fs/promises';
import { TestServer } from '../../helpers/test-server.js';
import {
  createTestPersonaFile,
  cleanDirectory,
  fileExists,
  readPersonaFile
} from '../../helpers/file-utils.js';
import { TEST_PERSONAS, createTestPersona } from '../../helpers/test-fixtures.js';
import * as path from 'path';

describe('Persona Lifecycle Integration', () => {
  let portfolioDir: string;
  let testServer: TestServer;
  let personasDir: string;
  const originalFilterSetting = process.env.DISABLE_ELEMENT_FILTERING;

  beforeEach(async () => {
    // Disable element filtering so test elements are not filtered out
    process.env.DISABLE_ELEMENT_FILTERING = 'true';

    const testBaseDir = process.env.TEST_BASE_DIR;
    if (!testBaseDir) {
      throw new Error('TEST_BASE_DIR environment variable is not set');
    }

    portfolioDir = path.join(testBaseDir, 'persona-lifecycle');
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

    // Restore original filter setting
    if (originalFilterSetting === undefined) {
      delete process.env.DISABLE_ELEMENT_FILTERING;
    } else {
      process.env.DISABLE_ELEMENT_FILTERING = originalFilterSetting;
    }
  });
  
  describe('Persona Loading', () => {
    it('should load personas from file system on initialization', async () => {
      // Create test personas
      await createTestPersonaFile(personasDir, TEST_PERSONAS.creative);
      await createTestPersonaFile(personasDir, TEST_PERSONAS.technical);
      
      // Reinitialize to load personas
      await testServer.personaManager.reload();
      
      // Verify personas are loaded
      const personas = await testServer.personaManager.getAllPersonas();
      expect(personas.size).toBe(2);
      
      // Check persona details
      const creative = testServer.personaManager.findPersona('Creative Writer');
      expect(creative).toBeDefined();
      expect(creative?.metadata.name).toBe('Creative Writer');
      expect(creative?.metadata.category).toBe('creative');
    });
    
    it('should handle empty personas directory', async () => {
      const personas = await testServer.personaManager.getAllPersonas();
      expect(personas.size).toBe(0);
    });
    
    it('should generate unique IDs for legacy personas', async () => {
      // Create a persona file without unique_id
      const legacyPersona = createTestPersona({
        metadata: {
          ...TEST_PERSONAS.creative.metadata,
          unique_id: undefined
        }
      });
      
      await createTestPersonaFile(personasDir, legacyPersona);
      await testServer.personaManager.reload();
      
      const loaded = testServer.personaManager.findPersona('Creative Writer');
      expect(loaded?.unique_id).toBeDefined();
      expect(loaded?.unique_id).toMatch(/^creative-writer_\d{8}-\d{9}-[a-z0-9]{4}_/);
    });
  });
  
  describe('Persona Creation', () => {
    it('should create a new persona and save to file system', async () => {
      // v2: create() returns persona directly
      const persona = await testServer.personaManager.create({
        name: 'Test Assistant',
        description: 'A helpful test assistant',
        instructions: 'You are a helpful assistant for testing various features and functionality. Your responses should be clear, concise, and focused on testing scenarios.',
        category: 'professional'
      });

      expect(persona).toBeDefined();
      expect(persona.filename).toBe('test-assistant.md');

      // Verify file was created
      const filePath = path.join(personasDir, 'test-assistant.md');
      expect(await fileExists(filePath)).toBe(true);

      // Verify file content
      const fileContent = await readPersonaFile(filePath);
      expect(fileContent.metadata.name).toBe('Test Assistant');
      expect(fileContent.metadata.description).toBe('A helpful test assistant');
      // v2.0 dual-field format: instructions go to YAML frontmatter, body is reference content
      expect(fileContent.metadata.instructions).toContain('You are a helpful assistant for testing various features and functionality. Your responses should be clear, concise, and focused on testing scenarios.');

      // Verify persona is in memory
      const foundPersona = testServer.personaManager.findPersona('Test Assistant');
      expect(foundPersona).toBeDefined();
    });

    it('should prevent duplicate persona creation', async () => {
      // Create first persona
      await testServer.personaManager.create({
        name: 'Duplicate Test',
        description: 'First version of the persona',
        instructions: 'This is the first version of the duplicate test persona. It contains enough content to pass the minimum character validation requirements.',
        category: 'creative'
      });

      // Try to create duplicate - v2: throws instead of returning {success: false}
      await expect(
        testServer.personaManager.create({
          name: 'Duplicate Test',
          description: 'Second version of the persona',
          instructions: 'This is the second version of the duplicate test persona. It also contains enough content to pass the minimum character validation requirements.',
          category: 'creative'
        })
      ).rejects.toThrow(/already exists/);
    });
  });
  
  describe('Persona Activation', () => {
    beforeEach(async () => {
      await createTestPersonaFile(personasDir, TEST_PERSONAS.creative);
      await createTestPersonaFile(personasDir, TEST_PERSONAS.technical);
      await testServer.personaManager.reload();
    });
    
    it('should activate and deactivate personas', async () => {
      // Initially no persona active
      expect(testServer.personaManager.getActivePersona()).toBeNull();
      
      // Activate creative persona
      const activateResult = await testServer.personaManager.activatePersona('Creative Writer');
      expect(activateResult.success).toBe(true);
      expect(activateResult.persona?.metadata.name).toBe('Creative Writer');
      
      // Verify active persona
      const active = testServer.personaManager.getActivePersona();
      expect(active?.metadata.name).toBe('Creative Writer');
      
      // Get persona indicator
      const indicator = testServer.personaManager.getPersonaIndicator();
      expect(indicator).toContain('Creative Writer');
      
      // Deactivate - Issue #281: Now requires identifier parameter
      // Note: Internal API uses 'identifier' param; MCP-AQL uses 'element_name' (Issue #323)
      const deactivateResult = testServer.personaManager.deactivatePersona('Creative Writer');
      expect(deactivateResult.success).toBe(true);
      expect(testServer.personaManager.getActivePersona()).toBeNull();
    });

    it('should switch between personas', async () => {
      // Activate first persona
      await testServer.personaManager.activatePersona('Creative Writer');
      expect(testServer.personaManager.getActivePersona()?.metadata.name)
        .toBe('Creative Writer');

      // Switch to second persona - deactivates previous automatically
      testServer.personaManager.deactivatePersona('Creative Writer');
      await testServer.personaManager.activatePersona('Technical Assistant');
      expect(testServer.personaManager.getActivePersona()?.metadata.name)
        .toBe('Technical Assistant');
    });
  });
  
  describe('Error Handling', () => {
    
    it('should recover from corrupted persona files', async () => {
      // Create a corrupted file with invalid YAML that will cause parsing errors
      const { promises: fs } = await import('node:fs');
      const corruptedPath = path.join(personasDir, 'corrupted.md');
      
      // This will cause gray-matter to fail parsing due to invalid YAML syntax
      const corruptedContent = `---
name: Corrupted Persona
description: This has invalid YAML
category: [unclosed array
version: 1.0
---

This persona has corrupted frontmatter that should cause parsing errors.`;
      
      await fs.writeFile(corruptedPath, corruptedContent);
      
      await expect(testServer.personaManager.reload()).rejects.toThrow('could not be read completely');
      const report = await testServer.personaManager.listReport();
      expect(report.complete).toBe(false);
      expect(report.failures.map(failure => failure.reference)).toContain('corrupted.md');

      // Verify file still exists (not deleted)
      const fileStillExists = await fileExists(corruptedPath);
      expect(fileStillExists).toBe(true);
      // Repair the unreadable record before authoritative name/duplicate checks.
      await fs.writeFile(corruptedPath, '---\nname: Repaired Persona\ndescription: Repaired definition\n---\nDetailed repaired persona instructions.');
      testServer.personaManager.clearCache();
      
      // Other personas should still work
      // v2: create() returns persona directly
      const workingPersona = await testServer.personaManager.create({
        name: 'Working Persona',
        description: 'This persona should work despite corrupted files',
        instructions: 'This is a working persona that demonstrates the system can continue functioning even when some persona files are corrupted or invalid.',
        category: 'professional'
      });

      expect(workingPersona).toBeDefined();
      const foundPersona = testServer.personaManager.findPersona('Working Persona');
      expect(foundPersona).toBeDefined();
      
      // System should continue functioning with at least the working personas
      expect((await testServer.personaManager.listReport()).complete).toBe(true);
    });
  });
});
