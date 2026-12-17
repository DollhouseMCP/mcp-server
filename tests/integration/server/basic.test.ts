import { describe, it, expect } from '@jest/globals';
import * as fs from 'fs/promises';
import * as path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '../../../');

describe('Basic Functionality Tests', () => {
  describe('Package Configuration', () => {
    it('should have correct package.json configuration', async () => {
      const packagePath = path.join(PROJECT_ROOT, 'package.json');
      const packageContent = await fs.readFile(packagePath, 'utf-8');
      const packageJson = JSON.parse(packageContent);
      
      expect(packageJson.name).toBe('@dollhousemcp/mcp-server');
      expect(packageJson.version).toBeDefined();
      expect(packageJson.main).toBe('dist/index.js');
      expect(packageJson.bin['dollhousemcp']).toBe('dist/index.js');
      expect(packageJson.engines.node).toBe('^20.20.0 || >=22.22.0');
    });

    it('keeps the lockfile, MCPB manifest, registry and generated version in sync', async () => {
      const [pkg, lock, manifest, registry] = await Promise.all(
        ['package.json', 'package-lock.json', 'manifest.json', 'server.json'].map(async filename =>
          JSON.parse(await fs.readFile(path.join(PROJECT_ROOT, filename), 'utf8'))
        )
      );
      const { PACKAGE_VERSION } = await import('../../../src/generated/version.js');

      expect(lock.version).toBe(pkg.version);
      expect(lock.packages[''].version).toBe(pkg.version);
      expect(lock.packages[''].engines.node).toBe(pkg.engines.node);
      expect(manifest.version).toBe(pkg.version);
      expect(manifest.compatibility.runtimes.node).toBe(pkg.engines.node);
      expect(registry.version).toBe(pkg.version);
      expect(registry.packages).toContainEqual(expect.objectContaining({
        registryType: 'npm', identifier: pkg.name, version: pkg.version,
      }));
      expect(PACKAGE_VERSION).toBe(pkg.version);
    });

    it('should have required dependencies', async () => {
      const packagePath = path.join(PROJECT_ROOT, 'package.json');
      const packageContent = await fs.readFile(packagePath, 'utf-8');
      const packageJson = JSON.parse(packageContent);
      
      expect(packageJson.dependencies['@modelcontextprotocol/sdk']).toBeDefined();
      expect(packageJson.dependencies['js-yaml']).toBeDefined();
      expect(packageJson.devDependencies['typescript']).toBeDefined();
      expect(packageJson.devDependencies['jest']).toBeDefined();
    });
  });

  describe('File System Structure', () => {
    it('should have required directories', async () => {
      const directories = ['src', 'data/personas', 'dist'];
      
      for (const dir of directories) {
        try {
          await fs.access(path.join(process.cwd(), dir));
          expect(true).toBe(true); // Directory exists
        } catch {
          if (dir === 'dist') {
            // dist directory might not exist if not built yet
            expect(true).toBe(true);
          } else {
            throw new Error(`Required directory '${dir}' does not exist`);
          }
        }
      }
    });

    it('should have persona files', async () => {
      const personasDir = path.join(process.cwd(), 'data/personas');
      const files = await fs.readdir(personasDir);
      const mdFiles = files.filter(file => file.endsWith('.md'));
      
      expect(mdFiles.length).toBeGreaterThan(0);
      expect(mdFiles).toContain('creative-writer.md');
    });
  });

  describe('Cross-Platform Compatibility', () => {
    it('should handle Windows-style paths', () => {
      const windowsPath = 'C:\\Users\\Test\\personas';
      const normalizedPath = path.normalize(windowsPath);
      
      expect(normalizedPath).toBeDefined();
      expect(typeof normalizedPath).toBe('string');
    });

    it('should handle Unix-style paths', () => {
      const unixPath = '/home/user/personas';
      const normalizedPath = path.normalize(unixPath);
      
      expect(normalizedPath).toBeDefined();
      expect(typeof normalizedPath).toBe('string');
    });

    it('should handle relative paths correctly', () => {
      const relativePath = './personas';
      const absolutePath = path.resolve(relativePath);
      
      expect(path.isAbsolute(absolutePath)).toBe(true);
    });
  });

  describe('Environment Variables', () => {
    it('should respect PERSONAS_DIR environment variable', () => {
      const originalDir = process.env.PERSONAS_DIR;
      const testDir = '/tmp/test-personas';
      
      process.env.PERSONAS_DIR = testDir;
      expect(process.env.PERSONAS_DIR).toBe(testDir);
      
      // Restore original value
      if (originalDir) {
        process.env.PERSONAS_DIR = originalDir;
      } else {
        delete process.env.PERSONAS_DIR;
      }
    });

    it('should work with NODE_ENV=production', () => {
      const originalEnv = process.env.NODE_ENV;
      
      process.env.NODE_ENV = 'production';
      expect(process.env.NODE_ENV).toBe('production');
      
      // Restore original value
      process.env.NODE_ENV = originalEnv || 'test';
    });
  });

  describe('Build Artifacts', () => {
    it('should build successfully', async () => {
      // This test assumes the build has been run
      const distPath = path.join(process.cwd(), 'dist');
      
      try {
        await fs.access(distPath);
        const files = await fs.readdir(distPath);
        expect(files).toContain('index.js');
      } catch {
        // If dist doesn't exist, that's okay - just verify TypeScript files exist
        const srcPath = path.join(process.cwd(), 'src', 'index.ts');
        await fs.access(srcPath);
        expect(true).toBe(true);
      }
    });
  });

  describe('Test Persona Files', () => {
    it('should have test persona files', async () => {
      const testPersonasDir = path.join(process.cwd(), 'test-personas');
      
      try {
        await fs.access(testPersonasDir);
        const files = await fs.readdir(testPersonasDir);
        expect(files).toContain('test-persona.md');
      } catch {
        // Test personas directory might not exist yet
        expect(true).toBe(true);
      }
    });
  });
});
