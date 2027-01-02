import { isolatedServerEnv } from '../../helpers/isolated-server-env.cjs';
// Exercise the real stdio submission path with GitHub credentials cleared.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';

describe('Collection Submission Integration via MCP', () => {
  let client: Client;
  let transport: StdioClientTransport;
  let clientInitialized = false;
  let transportInitialized = false;
  let stderrStream: NodeJS.ReadableStream | null = null;
  let testDir: string;
  const elementTypes = [
    { type: 'personas', description: 'Test persona' },
    { type: 'skills', description: 'Test skill' },
    { type: 'templates', description: 'Test template' }
  ].map(entry => ({ ...entry, elementName: `test-${entry.type}` }));

  const personaName = 'garden-writer';
  // Keep the fixture small enough for portfolio discovery and above the submission limit.
  const submissionLimit = 64 * 1024;
  const oversizedName = 'forest-guide';
  const simultaneous = ['lantern', 'quartz', 'meadow'];
  const maliciousName = 'malicious-test';
  let originalTestPersonasDir: string | undefined;
  beforeAll(async () => {
    // Create temporary test directory
    testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-collection-test-'));
    // Populate the isolated home’s existing portfolio before the server chooses its layout.
    const portfolio = path.join(testDir, '.dollhouse', 'portfolio');
    for (const { type, description, elementName } of elementTypes) {
      await fs.mkdir(path.join(portfolio, type), { recursive: true });
      const elementContent = `---
name: ${elementName}
description: ${description} for integration testing
type: ${type}
version: 1.0.0
author: integration-test
---

# ${elementName}

This is test content for ${type} submission.

## Content Validation

This content should appear in the GitHub issue when submitted.`;

      const elementPath = path.join(portfolio, type, `${elementName}.md`);
      await fs.writeFile(elementPath, elementContent, 'utf-8');
    }
    const seedPersona = (name: string, content: string) =>
      fs.writeFile(path.join(portfolio, 'personas', `${name}.md`), content, 'utf-8');
    const personaContent = `---
name: ${personaName}
description: Integration test persona
author: test-user
version: 1.0.0
created: ${new Date().toISOString()}
age_rating: all
license: CC-BY-SA-4.0
---

# ${personaName}

This is an integration test persona created to validate the collection submission workflow.

## Purpose

This persona tests that:
- Full content is submitted (not just metadata)
- Frontmatter is preserved
- The complete markdown file is included in the GitHub issue

## Instructions

You are a test assistant for validating collection submissions.

### Key behaviors:
1. Validate submission content
2. Ensure frontmatter preservation
3. Verify complete file inclusion`;
    await seedPersona(personaName, personaContent);
    const largeContent = `---
name: ${oversizedName}
description: Oversized test file
---

${'x'.repeat(submissionLimit + 1)}`;
    await seedPersona(oversizedName, largeContent);
    for (const name of simultaneous) {
      await seedPersona(name, `---\nname: ${name}\ndescription: Concurrent submission\nversion: 1.0.0\n---\n\nTest content for ${name}`);
    }
    const maliciousContent = `---
name: ${maliciousName}
description: Test for security validation
---

<script>alert('XSS')</script>
<img src=x onerror="alert('XSS')">`;

    await seedPersona(maliciousName, maliciousContent);

    originalTestPersonasDir = process.env.TEST_PERSONAS_DIR;
    process.env.TEST_PERSONAS_DIR = testDir;

    // Filter out undefined values from process.env
    const filteredEnv = Object.keys(process.env).reduce((acc, key) => {
      if (process.env[key] !== undefined) {
        acc[key] = process.env[key] as string;
      }
      return acc;
    }, {} as Record<string, string>);

    // Start MCP server directly via stdio
    // IMPORTANT: Clear the canonical token and both legacy test-token aliases so
    // this test never makes real GitHub API calls. The server loads .env.local,
    // and CI still exports TEST_GITHUB_TOKEN, so every alias must be overridden.
    transport = new StdioClientTransport({
      command: 'node',
      args: ['dist/index.js'],
      env: isolatedServerEnv(testDir, {
        ...filteredEnv, // Use the filtered environment
        TEST_MODE: 'true',
        DOLLHOUSE_PORTFOLIO_DIR: portfolio,
        DOLLHOUSE_MAX_FILE_SIZE: String(submissionLimit),
        NODE_ENV: 'test',
        // Explicitly clear GitHub tokens to prevent real API calls
        GITHUB_TOKEN: '',
        GITHUB_TEST_TOKEN: '',
        TEST_GITHUB_TOKEN: '',
      })
    });

    stderrStream = transport.stderr;
    if (stderrStream) {
      stderrStream.on('data', data => {
        console.error(`Server stderr: ${data.toString()}`);
      });
    }

    // Create MCP client
    client = new Client({
      name: 'integration-test-client',
      version: '1.0.0'
    }, {
      capabilities: {}
    });

    // Start transport and connect client
    // client.connect() starts the transport before awaiting the MCP handshake.
    // Mark it owned before awaiting so a failed/timed-out handshake is still
    // closed by afterAll instead of leaking the child process.
    transportInitialized = true;
    await client.connect(transport);
    clientInitialized = true;

  }, 30000); // 30 second timeout for server startup

  afterAll(async () => {
    // Clean up stderr stream first to prevent further reads
    if (stderrStream) {
      stderrStream.removeAllListeners();
      if (typeof (stderrStream as { destroy?: () => void }).destroy === 'function') {
        (stderrStream as { destroy: () => void }).destroy();
      }
      stderrStream = null;
    }

    // Disconnect from server
    if (clientInitialized) {
      try {
        await client.close();
      } catch {
        // Ignore close errors
      }
      clientInitialized = false;
    }

    if (transportInitialized) {
      const transportRef = transport;
      const pid = transportRef.pid;

      // Close transport first
      try {
        await transportRef.close();
      } catch {
        // Ignore close errors
      }

      // Force kill the child process if it still exists
      if (pid) {
        try {
          // Send SIGTERM first
          process.kill(pid, 'SIGTERM');
          // Give it a moment to terminate gracefully
          await new Promise<void>((resolve) => setTimeout(resolve, 500));
          // Force kill if still running
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // Process already terminated
          }
        } catch (error) {
          // ESRCH means process doesn't exist (already terminated)
          if (!(error instanceof Error) || (error as NodeJS.ErrnoException).code !== 'ESRCH') {
            // Log but don't throw - we want cleanup to continue
            console.error('Error killing child process:', error);
          }
        }
      }

      transportInitialized = false;
    }

    // Small delay to allow OS to clean up file handles
    await new Promise<void>((resolve) => setTimeout(resolve, 100));

    // Clean up test directory
    if (testDir) {
      await fs.rm(testDir, { recursive: true, force: true });
    }
    if (originalTestPersonasDir !== undefined) {
      process.env.TEST_PERSONAS_DIR = originalTestPersonasDir;
    } else {
      delete process.env.TEST_PERSONAS_DIR;
    }
  });

  async function submit(content: string, expected: RegExp): Promise<void> {
    const result = await client.callTool({
      name: 'mcp_aql_create',
      arguments: { operation: 'submit_collection_content', params: { content } },
    });
    assertSubmissionOutcome(result.content, expected);
  }

  it('requires authentication for a full persona submission via MCP', async () => {
    await submit(personaName, /Not authenticated/i);
  }, 60000);

  it('should reject malicious content via MCP', async () => {
    await submit(maliciousName, /Content validation failed: .*script injection/i);
  }, 30000);

  it('should reject oversized files without truncation', async () => {
    await submit(oversizedName, /File size exceeds \d+MB limit/i);
  }, 30000);

  it.each(elementTypes)('requires authentication for $type submissions', async ({ elementName }) => {
    await submit(elementName, /Not authenticated/i);
  }, 30000);

  it('should handle multiple simultaneous submissions', async () => {
    await Promise.all(simultaneous.map(name => submit(name, /Not authenticated/i)));
  }, 60000);
});

function assertSubmissionOutcome(content: unknown, expected: RegExp): void {
  const [{ text }] = content as Array<{ text: string }>;
  expect(JSON.parse(text)).toMatchObject({
    success: true,
    data: { content: [{ type: 'text', text: expect.stringMatching(expected) }] },
  });
}
