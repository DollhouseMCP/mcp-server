/**
 * Unit tests for TemplateManager class
 * Note: These are simplified tests without mocks due to Jest configuration issues
 */

import { TemplateManager } from '../../../../src/elements/templates/TemplateManager.js';
import { Template } from '../../../../src/elements/templates/Template.js';
import { PortfolioManager } from '../../../../src/portfolio/PortfolioManager.js';
import { DollhouseContainer } from '../../../../src/di/Container.js';
import { promises as fs } from 'fs';
import * as path from 'path';
import * as os from 'os';
import { createTestMetadataService } from '../../../helpers/di-mocks.js';
import { FileLockManager } from '../../../../src/security/fileLockManager.js';
import { FileOperationsService } from '../../../../src/services/FileOperationsService.js';
import { SerializationService } from '../../../../src/services/SerializationService.js';
import { ValidationRegistry } from '../../../../src/services/validation/ValidationRegistry.js';
import { TriggerValidationService } from '../../../../src/services/validation/TriggerValidationService.js';
import { ValidationService } from '../../../../src/services/validation/ValidationService.js';
import { ElementEventDispatcher } from '../../../../src/events/ElementEventDispatcher.js';
import { createTestStorageFactory } from '../../../helpers/createTestStorageFactory.js';
import { SECURITY_LIMITS } from '../../../../src/security/constants.js';

// Create a shared MetadataService instance for all tests
const metadataService = createTestMetadataService();

describe('TemplateManager', () => {
  let container: InstanceType<typeof DollhouseContainer>;
  let manager: InstanceType<typeof TemplateManager>;
  let portfolioManager: InstanceType<typeof PortfolioManager>;
  let testDir: string;

  beforeEach(async () => {
    // Create temporary test directory
    testDir = path.join(os.tmpdir(), `template-manager-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    process.env.DOLLHOUSE_PORTFOLIO_DIR = testDir;

    // Create DI container and register services
    container = new DollhouseContainer();

    // Register all required services for TemplateManager
    container.replace('FileLockManager', () => new FileLockManager());
    container.replace('FileOperationsService', () => new FileOperationsService(container.resolve('FileLockManager')));
    container.replace('PortfolioManager', () => new PortfolioManager(container.resolve('FileOperationsService'), { baseDir: testDir }));
    container.replace('SerializationService', () => new SerializationService());
    container.replace('MetadataService', () => metadataService);
    container.replace('ValidationRegistry', () => new ValidationRegistry(
      new ValidationService(),
      new TriggerValidationService(),
      metadataService
    ));
    container.replace('TemplateManager', () => new TemplateManager({
      portfolioManager: container.resolve('PortfolioManager'),
      fileLockManager: container.resolve('FileLockManager'),
      fileOperationsService: container.resolve('FileOperationsService'),
      validationRegistry: container.resolve('ValidationRegistry'),
      serializationService: container.resolve('SerializationService'),
      metadataService: container.resolve('MetadataService'),
      eventDispatcher: new ElementEventDispatcher(),
    storageLayerFactory: createTestStorageFactory(),
    }));

    portfolioManager = container.resolve('PortfolioManager');
    await portfolioManager.initialize();

    manager = container.resolve('TemplateManager');
  });

  afterEach(async () => {
    // Dispose DI container
    await container.dispose();

    // Clean up test directory
    await fs.rm(testDir, { recursive: true, force: true });
    delete process.env.DOLLHOUSE_PORTFOLIO_DIR;
  });

  it('keeps ordinary path validation when passed a memory allocation marker', async () => {
    const blocker = path.join(testDir, 'templates', 'blocked');
    await fs.writeFile(blocker, 'occupied');
    const template = new Template({name: 'Valid', description: 'A template'}, 'Content', metadataService);
    const marker = {failed: false};
    // A child of a regular file can look absent to lstat. Only then does
    // ordinary path validation reach the native directory creation failure.
    const inspection = await fs.lstat(path.join(blocker, 'valid.md')).then(
      () => undefined, (error: NodeJS.ErrnoException) => error.code);
    const save = manager.save(template, 'blocked/valid.md', {generatedMemoryAllocation: marker});
    if (inspection === 'ENOENT') {
      const failure = await save.catch((error: Error) => error);
      expect(failure).toMatchObject({syscall: 'mkdir', path: blocker});
      await expect(fs.mkdir(blocker, {recursive: true})).rejects.toMatchObject({ ...failure, message: (failure as Error).message });
    } else {
      expect(inspection).toBe('ENOTDIR');
      await expect(save).rejects.toMatchObject({name: 'ElementUnreadableError'});
    }
    expect(marker.failed).toBe(false);
    expect(await fs.readFile(blocker, 'utf8')).toBe('occupied');
  });

  describe('importElement', () => {
    it('should import from JSON format', async () => {
      const jsonData = JSON.stringify({
        metadata: {
          name: 'Imported Template',
          description: 'Test import',
          variables: [{ name: 'test', type: 'string' }]
        },
        content: 'Imported content {{test}}'
      });

      const template = await manager.importElement(jsonData, 'json');
      
      expect(template).toBeInstanceOf(Template);
      expect(template.metadata.name).toBe('Imported Template');
      expect(template.content).toBe('Imported content {{test}}');
    });

    it('should import from markdown format', async () => {
      const markdownData = `---
name: Markdown Template
description: Test import from markdown
category: creative
---

# Markdown Content

Hello {{name}}!`;

      const template = await manager.importElement(markdownData, 'markdown');

      expect(template).toBeInstanceOf(Template);
      expect(template.metadata.name).toBe('Markdown Template');
      expect(template.metadata.description).toBe('Test import from markdown');
      expect(template.metadata.category).toBe('creative');
      expect(template.content.trim()).toBe('# Markdown Content\n\nHello {{name}}!');
    });

    it('should validate imported templates', async () => {
      const invalidData = JSON.stringify({
        metadata: { name: 'Invalid' },
        content: '' // Empty content should fail validation
      });

      await expect(manager.importElement(invalidData, 'json')).rejects.toThrow('Invalid template');
    });

    it('should reject unsupported formats', async () => {
      await expect(manager.importElement('data', 'xml' as any)).rejects.toThrow('Unsupported import format: xml');
    });
  });

  describe('exportElement', () => {
    let testTemplate: Template;

    beforeEach(() => {
      testTemplate = new Template({
        name: 'Export Test',
        description: 'Test export',
        category: 'test',
        variables: [{ name: 'var1', type: 'string' }],
        tags: ['export', 'test']
      }, 'Content {{var1}}', metadataService);
      testTemplate.id = 'test-id';
      testTemplate.version = '1.0.0';
    });

    it('should export to JSON format', async () => {
      const exported = await manager.exportElement(testTemplate, 'json');
      const parsed = JSON.parse(exported);
      
      expect(parsed.metadata.name).toBe('Export Test');
      expect(parsed.metadata.description).toBe('Test export');
      expect(parsed.content).toBe('Content {{var1}}');
      expect(parsed.id).toBe('test-id');
      expect(parsed.version).toBe('1.0.0');
    });

    it('should export to YAML format', async () => {
      const exported = await manager.exportElement(testTemplate, 'yaml');
      
      expect(exported).toContain('name: Export Test');
      expect(exported).toContain('description: Test export');
      expect(exported).toContain('content: Content {{var1}}');
      expect(exported).toContain('id: test-id');
      expect(exported).toContain('version: 1.0.0');
      // Should use safe YAML (no type tags)
      expect(exported).not.toContain('!!');
    });

    it('should export to markdown format', async () => {
      const exported = await manager.exportElement(testTemplate, 'markdown');
      
      expect(exported).toMatch(/^---\n/);
      expect(exported).toContain('name: Export Test');
      expect(exported).toContain('description: Test export');
      expect(exported).toContain('category: test');
      expect(exported).toContain('---\n\nContent {{var1}}');
    });

    it('should reject unsupported export formats', async () => {
      await expect(manager.exportElement(testTemplate, 'xml' as any)).rejects.toThrow('Unsupported export format: xml');
    });
  });

  describe('validation methods', () => {
    it('should handle complex metadata during import', async () => {
      const complexData = JSON.stringify({
        metadata: {
          name: 'Complex Template',
          description: 'A complex template with many features',
          category: 'advanced',
          output_format: 'html',
          tags: ['complex', 'advanced', 'features'],
          variables: [
            {
              name: 'username',
              type: 'string',
              description: 'User name',
              required: true,
              validation: '^[a-zA-Z0-9_]+$'
            },
            {
              name: 'count',
              type: 'number',
              description: 'Item count',
              default: 10,
              min: 1,
              max: 100
            }
          ],
          examples: [
            {
              title: 'Basic Example',
              description: 'Shows basic usage',
              variables: { username: 'john_doe', count: 5 },
              output: 'Hello john_doe, you have 5 items!'
            }
          ]
        },
        content: 'Hello {{username}}, you have {{count}} items!'
      });

      const template = await manager.importElement(complexData, 'json');
      
      expect(template.metadata.variables).toHaveLength(2);
      expect(template.metadata.variables![0].name).toBe('username');
      // The sanitization removes backslashes, so they won't be in the validation pattern
      expect(template.metadata.variables![0].validation).toBe('^[a-zA-Z0-9_]+');
      expect(template.metadata.variables![1].default).toBe(10);
      expect(template.metadata.examples).toHaveLength(1);
      expect(template.metadata.tags).toEqual(['complex', 'advanced', 'features']);
    });

    it('should preserve example descriptions beyond the generic metadata field limit when importing', async () => {
      const longDescription = 'Detailed example documentation '.repeat(40).trim();
      const importData = JSON.stringify({
        metadata: {
          name: 'Long Example Description',
          description: 'Template with detailed example docs',
          examples: [
            {
              title: 'Detailed Example',
              description: longDescription,
              variables: { topic: 'documentation' },
              output: 'Generated output'
            }
          ]
        },
        content: 'Write about {{topic}}.'
      });

      const template = await manager.importElement(importData, 'json');

      expect(longDescription.length).toBeGreaterThan(SECURITY_LIMITS.MAX_METADATA_FIELD_LENGTH);
      expect(template.metadata.examples?.[0].description).toBe(longDescription);
    });

    it('should preserve top-level descriptions up to the 2.1 YAML/frontmatter limit when importing', async () => {
      const longDescription = 'Detailed imported template purpose and usage guidance '.repeat(25).trim();
      const importData = JSON.stringify({
        metadata: {
          name: 'Long Imported Template Description',
          description: longDescription
        },
        content: 'Write about {{topic}}.'
      });

      const template = await manager.importElement(importData, 'json');

      expect(longDescription.length).toBeGreaterThan(500);
      expect(longDescription.length).toBeLessThan(SECURITY_LIMITS.MAX_DESCRIPTION_LENGTH);
      expect(template.metadata.description).toBe(longDescription);
    });

    it('should sanitize metadata fields', async () => {
      const unsafeData = JSON.stringify({
        metadata: {
          name: '<script>alert("xss")</script>Template',
          description: 'Description with <img src=x onerror=alert(1)>',
          category: 'test<script>category</script>',
          tags: ['<b>tag1</b>', 'normal-tag']
        },
        content: 'Safe content'
      });

      const template = await manager.importElement(unsafeData, 'json');

      // Check that XSS attempts are sanitized (removes angle brackets and quotes)
      expect(template.metadata.name).toBe('scriptalertxss/scriptTemplate');
      expect(template.metadata.description).toBe('Description with img src=x onerror=alert1');
      // ValidationService rejects invalid categories and defaults to 'general'
      // This is the correct secure behavior - invalid categories should not be allowed
      expect(template.metadata.category).toBe('general');
      expect(template.metadata.tags).toContain('btag1/b');
      expect(template.metadata.tags).toContain('normal-tag');
    });
  });

  describe('error handling', () => {
    it('should handle JSON parse errors gracefully', async () => {
      const invalidJson = '{ invalid json }';
      
      await expect(manager.importElement(invalidJson, 'json')).rejects.toThrow();
    });

    it('should handle empty metadata', async () => {
      const emptyData = JSON.stringify({
        metadata: {},
        content: 'Content without metadata'
      });

      const template = await manager.importElement(emptyData, 'json');
      
      // Should have default values
      expect(template.metadata.category).toBe('general');
      expect(template.metadata.output_format).toBe('markdown');
      expect(template.content).toBe('Content without metadata');
    });

    it('should handle missing content', async () => {
      const noContent = JSON.stringify({
        metadata: { name: 'No Content' }
        // content is missing
      });

      // Should fail validation due to empty content
      await expect(manager.importElement(noContent, 'json')).rejects.toThrow('Invalid template');
    });
  });

  describe('auto-derive variables from content (#1896)', () => {
    it('populates variables on create when variables is empty', async () => {
      const template = await manager.create({
        name: 'auto-derive-basic',
        description: 'Test auto-derivation',
        content: 'Hello {{name}}, your score is {{score}}.',
      });
      const names = template.metadata.variables?.map(v => v.name) ?? [];
      expect(names).toContain('name');
      expect(names).toContain('score');
    });

    it('derived variables default to type string and required false', async () => {
      const template = await manager.create({
        name: 'auto-derive-defaults',
        description: 'Test defaults',
        content: 'Value: {{foo}}',
      });
      const fooVar = template.metadata.variables?.find(v => v.name === 'foo');
      expect(fooVar).toBeDefined();
      expect(fooVar!.type).toBe('string');
      expect(fooVar!.required).toBe(false);
    });

    it('preserves explicitly provided variable metadata', async () => {
      const variableDescription = 'Detailed variable documentation '.repeat(10).trim();
      const template = await manager.create({
        name: 'auto-derive-preserve',
        description: 'Test preservation',
        content: 'Hello {{name}}!',
        metadata: {
          variables: [{ name: 'name', type: 'string', required: true, description: variableDescription }]
        },
      });
      const nameVar = template.metadata.variables?.find(v => v.name === 'name');
      expect(nameVar!.required).toBe(true);
      expect(variableDescription.length).toBeGreaterThan(200);
      expect(nameVar!.description).toBe(variableDescription);
    });

    it('adds missing placeholders without removing declared ones', async () => {
      const template = await manager.create({
        name: 'auto-derive-additive',
        description: 'Test additive merge',
        content: '{{declared}} and {{new_one}}',
        metadata: {
          variables: [{ name: 'declared', type: 'number', required: true }]
        },
      });
      const declared = template.metadata.variables?.find(v => v.name === 'declared');
      const newOne = template.metadata.variables?.find(v => v.name === 'new_one');
      expect(declared!.type).toBe('number');  // original preserved
      expect(newOne).toBeDefined();           // new one added
      expect(newOne!.required).toBe(false);
    });

    it('auto-derives on subsequent save (edit path)', async () => {
      const template = await manager.create({
        name: 'auto-derive-edit',
        description: 'Test edit re-derive',
        content: 'Static content with {{original}}.',
      });
      expect(template.metadata.variables?.map(v => v.name)).toContain('original');

      // Simulate an edit: update content to add a new placeholder.
      // save() expects a relative filename, same as what create() uses internally.
      template.content = 'Static content with {{original}} and {{added}}.';
      await manager.save(template, 'auto-derive-edit.md');

      const names = template.metadata.variables?.map(v => v.name) ?? [];
      expect(names).toContain('original');
      expect(names).toContain('added');
    });
  });
});
