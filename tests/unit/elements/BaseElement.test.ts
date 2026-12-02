/**
 * Tests for BaseElement abstract class
 */

import { BaseElement, normalizeVersion } from '../../../src/elements/BaseElement.js';
import { ElementType } from '../../../src/portfolio/types.js';
import { ElementStatus } from '../../../src/types/elements/index.js';
import { MetadataService } from '../../../src/services/MetadataService.js';

// Create a shared MetadataService instance for all tests
const metadataService = new MetadataService();

// Create a concrete implementation for testing
class TestElement extends BaseElement {
  constructor(metadata: any = {}) {
    super(ElementType.PERSONA, metadata, metadataService);
  }
}

describe('normalizeVersion', () => {
  it('should normalize short versions to full semver', () => {
    expect(normalizeVersion('1')).toBe('1.0.0');
    expect(normalizeVersion('2')).toBe('2.0.0');
    expect(normalizeVersion('1.0')).toBe('1.0.0');
    expect(normalizeVersion('1.1')).toBe('1.1.0');
    expect(normalizeVersion('2.5')).toBe('2.5.0');
  });
  
  it('should preserve full semver versions', () => {
    expect(normalizeVersion('1.0.0')).toBe('1.0.0');
    expect(normalizeVersion('2.1.3')).toBe('2.1.3');
    expect(normalizeVersion('10.20.30')).toBe('10.20.30');
  });
  
  it('should preserve prerelease and build metadata', () => {
    expect(normalizeVersion('1.0-beta')).toBe('1.0.0-beta');
    expect(normalizeVersion('1-alpha')).toBe('1.0.0-alpha');
    expect(normalizeVersion('1.0.0-rc.1')).toBe('1.0.0-rc.1');
    expect(normalizeVersion('1.0.0+build123')).toBe('1.0.0+build123');
    expect(normalizeVersion('1.0.0-beta+build')).toBe('1.0.0-beta+build');
  });
  
  it('should return invalid versions unchanged', () => {
    expect(normalizeVersion('invalid')).toBe('invalid');
    expect(normalizeVersion('v1.0.0')).toBe('v1.0.0');
    expect(normalizeVersion('')).toBe('');
    expect(normalizeVersion('abc')).toBe('abc');
  });
  
  it('should strip leading zeros from version numbers', () => {
    expect(normalizeVersion('01')).toBe('1.0.0');
    expect(normalizeVersion('01.02')).toBe('1.2.0');
    expect(normalizeVersion('01.02.03')).toBe('1.2.3');
    expect(normalizeVersion('001.002.003')).toBe('1.2.3');
    expect(normalizeVersion('0.0.1')).toBe('0.0.1');  // "0" is valid
    expect(normalizeVersion('00.00.01')).toBe('0.0.1');
    expect(normalizeVersion('1.01.0')).toBe('1.1.0');
    expect(normalizeVersion('1.0.01')).toBe('1.0.1');
    expect(normalizeVersion('01.02-beta')).toBe('1.2.0-beta');
    expect(normalizeVersion('01.02.03+build')).toBe('1.2.3+build');
  });
});

describe('BaseElement', () => {
  describe('constructor', () => {
    it.each(['skills_stored_123', 'a'.repeat(256), '550e8400-e29b-41d4-a716-446655440000'])(
      'restores the supplied persisted identity %s', unique_id => {
        expect(new TestElement({ name: 'Stored', unique_id }).id).toBe(unique_id);
      });

    it.each([undefined, null, '', 42, {}, '../escape', 'with space', 'line\nbreak', 'a'.repeat(257)])(
      'generates an identity for absent or malformed stored identity %j', unique_id => {
        expect(new TestElement({ name: 'Stored', unique_id }).id).toMatch(/^personas_stored_\d+$/);
      });

    it('should initialize with default values', () => {
      const element = new TestElement();

      expect(element.type).toBe(ElementType.PERSONA);
      expect(element.id).toBeDefined();
      expect(element.version).toBe('1.0.0');
      expect(element.metadata.name).toBe('Untitled Persona');  // MetadataService sets type-specific default
      expect(element.metadata.description).toBe('');
      expect(element.metadata.created).toBeDefined();
      expect(element.metadata.modified).toBeDefined();
      expect(element.metadata.tags).toEqual([]);
      expect(element.references).toEqual([]);
      expect(element.extensions).toEqual({});
      expect(element.ratings).toBeDefined();
      expect(element.ratings?.aiRating).toBe(0);
      expect(element.ratings?.trend).toBe('stable');
    });
    
    it('should use provided metadata', () => {
      const metadata = {
        name: 'Test Element',
        description: 'A test element',
        author: 'testuser',
        version: '2.0.0',
        tags: ['test', 'example']
      };
      
      const element = new TestElement(metadata);
      
      expect(element.metadata.name).toBe('Test Element');
      expect(element.metadata.description).toBe('A test element');
      expect(element.metadata.author).toBe('testuser');
      expect(element.version).toBe('2.0.0');
      expect(element.metadata.version).toBe('2.0.0');
      expect(element.metadata.tags).toEqual(['test', 'example']);
    });
    
    it('should generate ID based on name', () => {
      const element = new TestElement({ name: 'My Cool Element' });
      
      expect(element.id).toMatch(/^personas_my-cool-element_\d+$/);
    });
  });
  
  describe('validate', () => {
    it('should pass validation for valid element', () => {
      const element = new TestElement({
        name: 'Valid Element',
        description: 'A valid test element'
      });
      
      const result = element.validate();
      
      expect(result.valid).toBe(true);
      expect(result.errors).toBeUndefined();
    });
    
    it('should fail validation for missing name', () => {
      const element = new TestElement({ name: '   ' }); // Only whitespace
      
      const result = element.validate();
      
      expect(result.valid).toBe(false);
      expect(result.errors).toBeDefined();
      expect(result.errors?.some(e => e.field === 'metadata.name')).toBe(true);
    });
    
    it('should warn about missing description', () => {
      const element = new TestElement({
        name: 'No Description',
        description: ''
      });
      
      const result = element.validate();
      
      expect(result.valid).toBe(true);
      expect(result.warnings).toBeDefined();
      expect(result.warnings?.some(w => w.field === 'metadata.description')).toBe(true);
    });
    
    it('should validate version format', () => {
      const element = new TestElement({ name: 'Test' });
      
      // Test invalid versions
      const invalidVersions = [
        'invalid-version',
        'v1.0.0',  // 'v' prefix not allowed
        '1.0.0.0', // Too many parts
        'abc',     // Non-numeric
        '',        // Empty
        '1.a',     // Letter in numeric part
        'beta'     // No numeric major version
      ];
      
      invalidVersions.forEach(version => {
        element.version = version;
        const result = element.validate();
        expect(result.valid).toBe(false);
        expect(result.errors?.some(e => e.field === 'version')).toBe(true);
      });
      
      // Test valid versions (new flexible formats)
      const validVersions = [
        '1',           // Major only
        '1.0',         // Major.minor
        '1.1',         // Common LLM format
        '2.0',         // Another common format
        '1.0.0',       // Full semver
        '2.1.3',       // Full semver
        '1.0.0-beta',  // With prerelease
        '1.0.0-alpha.1', // With prerelease and number
        '1.0-rc.1',    // Prerelease on major.minor
        '1.0.0+build123' // With build metadata
      ];
      
      validVersions.forEach(version => {
        element.version = version;
        const result = element.validate();
        if (!result.valid) {
          console.log(`Unexpected validation failure for version: ${version}`, result.errors);
        }
        expect(result.valid).toBe(true);
      });
    });
    
    it('should validate references', () => {
      const element = new TestElement({ name: 'Test' });
      element.references = [
        { type: 'external' as any, uri: '', title: 'Empty URI' }
      ];
      
      const result = element.validate();
      
      expect(result.valid).toBe(false);
      expect(result.errors?.some(e => e.field.includes('references'))).toBe(true);
    });
    
    it('should validate ratings range', () => {
      const element = new TestElement({ name: 'Test' });
      element.ratings!.aiRating = 6;
      
      const result = element.validate();
      
      expect(result.valid).toBe(false);
      expect(result.errors?.some(e => e.field === 'ratings.aiRating')).toBe(true);
    });
    
    it('should provide suggestions', () => {
      const element = new TestElement({ name: 'Basic Element' });

      const result = element.validate();

      expect(result.suggestions).toBeDefined();
      expect(result.suggestions?.some(s => s.includes('tags'))).toBe(true);
      // Author is now set by MetadataService, so no suggestion needed
    });
  });
  
  describe('serialize/deserialize', () => {
    it('should serialize to markdown with YAML frontmatter', () => {
      const element = new TestElement({
        name: 'Test Element',
        description: 'For serialization'
      });
      
      const markdown = element.serialize();
      
      // Check it's markdown format with frontmatter
      expect(markdown).toContain('---');
      expect(markdown).toContain('name: Test Element');
      expect(markdown).toContain('description: For serialization');
      expect(markdown).toContain('type: personas');
      expect(markdown).toContain('# Test Element');
    });
    
    it('should deserialize from JSON', () => {
      const original = new TestElement({
        name: 'Original',
        description: 'Original description'
      });
      
      // Create JSON format for deserialization (still supports JSON input)
      const json = JSON.stringify({
        id: original.id,
        type: original.type,
        version: original.version,
        metadata: original.metadata,
        references: original.references,
        extensions: original.extensions,
        ratings: original.ratings
      });
      
      const element = new TestElement();
      element.deserialize(json);
      
      expect(element.id).toBe(original.id);
      expect(element.metadata.name).toBe('Original');
      expect(element.metadata.description).toBe('Original description');
    });

    it('should coerce numeric versions during deserialization', () => {
      const original = new TestElement({
        name: 'Original',
        description: 'Original description'
      });

      const json = JSON.stringify({
        id: original.id,
        type: original.type,
        version: 1.1,
        metadata: original.metadata,
        references: original.references,
        extensions: original.extensions,
        ratings: original.ratings
      });

      const element = new TestElement();
      element.deserialize(json);

      expect(element.version).toBe('1.1.0');
    });
    
    it('should throw on invalid JSON', () => {
      const element = new TestElement();
      
      expect(() => element.deserialize('invalid json')).toThrow();
    });
    
    it('should throw on missing required fields', () => {
      const element = new TestElement();
      const invalidData = JSON.stringify({ type: 'test' });
      
      expect(() => element.deserialize(invalidData)).toThrow('missing required fields');
    });
  });
  
  describe('receiveFeedback', () => {
    it('should process positive feedback', () => {
      const element = new TestElement({ name: 'Test' });
      
      element.receiveFeedback('This is excellent! Really helpful.');
      
      expect(element.ratings?.feedbackHistory).toHaveLength(1);
      expect(element.ratings?.feedbackHistory?.[0].sentiment).toBe('positive');
      expect(element.ratings?.feedbackHistory?.[0].inferredRating).toBeGreaterThanOrEqual(4);
    });
    
    it('should process negative feedback', () => {
      const element = new TestElement({ name: 'Test' });
      
      element.receiveFeedback('This is terrible and completely useless.');
      
      expect(element.ratings?.feedbackHistory).toHaveLength(1);
      expect(element.ratings?.feedbackHistory?.[0].sentiment).toBe('negative');
      expect(element.ratings?.feedbackHistory?.[0].inferredRating).toBeLessThanOrEqual(2);
    });
    
    it('should process neutral feedback', () => {
      const element = new TestElement({ name: 'Test' });
      
      element.receiveFeedback('It\'s okay, nothing special.');
      
      expect(element.ratings?.feedbackHistory).toHaveLength(1);
      expect(element.ratings?.feedbackHistory?.[0].sentiment).toBe('neutral');
      expect(element.ratings?.feedbackHistory?.[0].inferredRating).toBe(3);
    });
    
    it('should extract explicit ratings', () => {
      const element = new TestElement({ name: 'Test' });
      
      element.receiveFeedback('I would rate this 4 out of 5 stars.');
      
      expect(element.ratings?.feedbackHistory?.[0].inferredRating).toBe(4);
      expect(element.ratings?.userRating).toBe(4);
    });
    
    it('reads the whole digit run of an explicit rating, with any spacing before the unit, as beta does', () => {
      const spaced = new TestElement({ name: 'Test' });
      spaced.receiveFeedback(`4${' '.repeat(12)}stars`);
      expect(spaced.ratings?.feedbackHistory?.[0].inferredRating).toBe(4);
      // An out-of-range number is no explicit rating ('1000' is never read as its tail '000' or '005').
      for (const text of ['1000 stars', '1005 stars']) {
        const outOfRange = new TestElement({ name: 'Test' });
        outOfRange.receiveFeedback(text);
        const sentiment = new TestElement({ name: 'Test' });
        sentiment.receiveFeedback('stars');
        expect(outOfRange.ratings?.feedbackHistory?.[0].inferredRating).toBe(sentiment.ratings?.feedbackHistory?.[0].inferredRating);
      }
    });

    it('should update user rating average', () => {
      const element = new TestElement({ name: 'Test' });
      
      element.receiveFeedback('5 stars!');
      element.receiveFeedback('3 stars');
      element.receiveFeedback('4 stars');
      
      expect(element.ratings?.userRating).toBe(4); // (5+3+4)/3
      expect(element.ratings?.ratingCount).toBe(3);
    });
    
    it('should track rating trend', () => {
      const element = new TestElement({ name: 'Test' });
      
      // Add mostly positive feedback
      element.receiveFeedback('Great!');
      element.receiveFeedback('Excellent work');
      element.receiveFeedback('Very good');
      element.receiveFeedback('Nice');
      element.receiveFeedback('Okay');
      
      expect(element.ratings?.trend).toBe('improving');
    });
    
    it('should mark element as dirty after feedback', () => {
      const element = new TestElement({ name: 'Test' });
      
      expect(element.isDirty()).toBe(false);
      element.receiveFeedback('Some feedback');
      expect(element.isDirty()).toBe(true);
    });
  });
  
  describe('lifecycle methods', () => {
    it('should handle activation lifecycle', async () => {
      const element = new TestElement({ name: 'Test' });
      
      expect(element.getStatus()).toBe(ElementStatus.INACTIVE);
      
      await element.beforeActivate();
      expect(element.getStatus()).toBe(ElementStatus.ACTIVATING);
      
      await element.activate();
      expect(element.getStatus()).toBe(ElementStatus.ACTIVE);
      
      await element.afterActivate();
      expect(element.getStatus()).toBe(ElementStatus.ACTIVE);
    });
    
    it('should handle deactivation', async () => {
      const element = new TestElement({ name: 'Test' });
      await element.activate();
      
      expect(element.getStatus()).toBe(ElementStatus.ACTIVE);
      
      await element.deactivate();
      expect(element.getStatus()).toBe(ElementStatus.INACTIVE);
    });
  });
  
  describe('dirty state management', () => {
    it('should track dirty state', () => {
      const element = new TestElement({ name: 'Test' });
      
      expect(element.isDirty()).toBe(false);
      
      // Access protected method through type assertion
      (element as any).markDirty();
      expect(element.isDirty()).toBe(true);
      
      element.markClean();
      expect(element.isDirty()).toBe(false);
    });
    
    it('should update modified timestamp when marked dirty', async () => {
      const element = new TestElement({ name: 'Test' });
      const originalModified = element.metadata.modified;
      
      // Sleep briefly to ensure timestamp difference
      const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
      await sleep(10);
      
      (element as any).markDirty();
      expect(element.metadata.modified).not.toBe(originalModified);
    });
  });
});
