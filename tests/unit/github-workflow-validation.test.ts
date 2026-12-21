/**
 * GitHub Workflow Validation Tests
 * 
 * These tests verify that our GitHub Actions workflows are properly
 * configured with the correct shell directives and environment variables.
 * This helps catch configuration issues before they cause CI failures.
 */

import { describe, expect, it, beforeAll } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';

interface WorkflowStep {
  name?: string;
  id?: string;
  if?: string;
  run?: string;
  shell?: string;
  uses?: string;
  with?: Record<string, any>;
  env?: Record<string, any>;
  'continue-on-error'?: boolean;
}

interface WorkflowService {
  image: string;
  env?: Record<string, any>;
  ports?: Array<string | number>;
  options?: string;
}

interface WorkflowJob {
  name?: string;
  'runs-on': string | string[];
  steps: WorkflowStep[];
  strategy?: {
    matrix?: {
      os?: string | string[];
      shard?: number[];
    };
    'fail-fast'?: boolean;
  };
  env?: Record<string, any>;
  permissions?: Record<string, string> | string;
  services?: Record<string, WorkflowService>;
  'timeout-minutes'?: number;
  if?: string;
  needs?: string | string[];
}

interface Workflow {
  name: string;
  on: any;
  jobs: Record<string, WorkflowJob>;
  env?: Record<string, any>;
  permissions?: Record<string, string> | string;
  concurrency?: {
    group?: string;
    'cancel-in-progress'?: boolean;
  };
}

describe('GitHub Workflow Validation', () => {
  const workflowDir = path.join(process.cwd(), '.github', 'workflows');
  const workflowFiles = fs.existsSync(workflowDir) 
    ? fs.readdirSync(workflowDir).filter(f => f.endsWith('.yml') || f.endsWith('.yaml'))
    : [];

  describe('Workflow Files', () => {
    it('should have workflow files', () => {
      expect(workflowFiles.length).toBeGreaterThan(0);
    });

    workflowFiles.forEach(file => {
      describe(`Workflow: ${file}`, () => {
        let workflow: Workflow;
        
        beforeAll(() => {
          const content = fs.readFileSync(path.join(workflowDir, file), 'utf8');
          workflow = yaml.load(content) as Workflow;
        });

        it('should have valid YAML structure', () => {
          expect(workflow).toBeDefined();
          expect(workflow.name).toBeDefined();
          expect(workflow.jobs).toBeDefined();
        });

        it('should have bash shell for cross-platform shell commands', () => {
          Object.entries(workflow.jobs).forEach(([_jobName, job]) => {
            job.steps.forEach((step, _index) => {
              // Check if step has shell commands that need bash
              if (step.run && needsBashShell(step.run)) {
                expect(step.shell).toBe('bash');
              }
            });
          });
        });

        it('should set TEST_PERSONAS_DIR for test jobs', () => {
          Object.entries(workflow.jobs).forEach(([jobName, job]) => {
            if (jobName.includes('test') || jobName.includes('Test')) {
              // Check if the job or its steps set TEST_PERSONAS_DIR
              // Also check workflow-level env
              const hasEnvVar = checkForTestPersonasDir(job) || !!workflow.env?.TEST_PERSONAS_DIR;
              
              // Only enforce for specific workflows that run tests
              if (file.includes('core-build-test') || file.includes('docker-testing')) {
                expect(hasEnvVar).toBe(true);
              }
            }
          });
        });

        it('should avoid write-all permissions and report missing explicit permissions', () => {
          const parsedJobs = (workflow as Partial<Workflow>).jobs;
          expect(parsedJobs).toBeDefined();

          Object.entries(parsedJobs ?? {}).forEach(([jobName, job]) => {
            const effectivePermissions = job.permissions ?? workflow.permissions;
            expect(effectivePermissions).not.toBe('write-all');
            if (!effectivePermissions) {
              console.warn(`Job ${jobName} in ${file} has no explicit permissions`);
            }
          });
        });
      });
    });
  });

  describe('Beta CI policy', () => {
    const hostedBranch = 'codex/hosted-http-integration';
    const requiredPushWorkflows = [
      'build-artifacts.yml',
      'codeql.yml',
      'core-build-test.yml',
      'docker-testing.yml',
    ];
    const requiredPullRequestWorkflows = [
      'build-artifacts.yml',
      'codeql.yml',
      'core-build-test.yml',
      'docker-testing.yml',
    ];
    it.each(requiredPushWorkflows)(
      'should not retain the retired hosted branch push trigger in %s',
      (file) => {
        const content = fs.readFileSync(path.join(workflowDir, file), 'utf8');
        const workflow = yaml.load(content) as Workflow;

        expect(workflow.on?.push?.branches).not.toContain(hostedBranch);
      }
    );

    it.each(requiredPullRequestWorkflows)(
      'should not retain the retired hosted branch pull-request trigger in %s',
      (file) => {
        const content = fs.readFileSync(path.join(workflowDir, file), 'utf8');
        const workflow = yaml.load(content) as Workflow;

        expect(workflow.on?.pull_request?.branches).not.toContain(hostedBranch);
      }
    );

    it('should enforce unit tests and report performance tests on every core platform', () => {
      const content = fs.readFileSync(
        path.join(workflowDir, 'core-build-test.yml'),
        'utf8'
      );
      const workflow = yaml.load(content) as Workflow;
      const steps = workflow.jobs['hosted-test'].steps;
      const operatingSystems = workflow.jobs['hosted-test'].strategy?.matrix?.os;
      const unitTestGate = steps.find(
        (step) => step.name === 'Enforce unit test result'
      );
      const performanceTests = steps.find(
        (step) => step.id === 'performance_tests'
      );
      const performanceTestGate = steps.find(
        (step) => step.name === 'Enforce performance test result'
      );

      expect(unitTestGate?.if).toBe('always()');
      expect(unitTestGate?.env?.TEST_OUTCOME).toBe(
        '${{ steps.original_tests.outcome }}'
      );
      expect(unitTestGate?.run).toContain('exit 1');
      expect(performanceTests?.if).toBeUndefined();
      expect(performanceTests?.['continue-on-error']).toBe(true);
      expect(performanceTestGate).toBeUndefined();
      expect(operatingSystems).toEqual([
        'ubuntu-latest',
        'windows-latest',
        'macos-latest',
      ]);
      expect(steps).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ if: false })])
      );
    });

    it('pins every external action in the primary hosted matrix', () => {
      const workflow = yaml.load(
        fs.readFileSync(path.join(workflowDir, 'core-build-test.yml'), 'utf8')
      ) as Workflow;
      const externalActions = workflow.jobs['hosted-test'].steps
        .map((step) => step.uses)
        .filter((uses): uses is string => Boolean(uses));

      expect(externalActions).not.toHaveLength(0);
      for (const action of externalActions) {
        expect(action).toMatch(/^[^@]+@[a-f0-9]{40}$/);
      }
    });

    it('builds package artifacts from a clean dist tree', () => {
      const workflow = yaml.load(
        fs.readFileSync(path.join(workflowDir, 'build-artifacts.yml'), 'utf8')
      ) as Workflow;
      const steps = workflow.jobs['build-artifacts'].steps;
      const buildCache = steps.find((step) => step.name === 'Cache TypeScript build');
      const build = steps.find((step) => step.name === 'Build project');

      expect(buildCache).toBeUndefined();
      expect(build?.run).toBe('npm run rebuild');
    });

    it('should enforce complete PostgreSQL shards against a pinned service', () => {
      const workflow = yaml.load(
        fs.readFileSync(path.join(workflowDir, 'core-build-test.yml'), 'utf8')
      ) as Workflow;
      const job = workflow.jobs['postgres-shards'];
      const postgres = job?.services?.postgres;
      const integrationStep = job?.steps.find(
        (step) => step.name === 'Run required PostgreSQL integration shard'
      );
      const buildStepIndex = job?.steps.findIndex(
        (step) => step.name === 'Build project'
      ) ?? -1;
      const integrationStepIndex = job?.steps.findIndex(
        (step) => step.name === 'Run required PostgreSQL integration shard'
      ) ?? -1;

      expect(job?.name).toBe('PostgreSQL shard ${{ matrix.shard }}/2');
      expect(job?.strategy?.matrix?.shard).toEqual([1, 2]);
      expect(job?.strategy?.['fail-fast']).toBe(false);
      expect(job?.['runs-on']).toBe('ubuntu-latest');
      expect(job?.['timeout-minutes']).toBe(30);
      expect(job?.permissions).toEqual({ contents: 'read' });
      expect(job?.env?.DOLLHOUSE_REQUIRE_TEST_DATABASE).toBe('1');
      expect(job?.env?.DOLLHOUSE_REQUIRE_PG_AUTH_TESTS).toBe('1');
      expect(job?.env?.DOLLHOUSE_TEST_DATABASE_URL).toBe(
        'postgres://dollhouse_app@localhost:5432/dollhousemcp_test'
      );
      expect(job?.env?.DOLLHOUSE_TEST_DATABASE_ADMIN_URL).toBe(
        'postgres://dollhouse@localhost:5432/dollhousemcp_test'
      );
      expect(job?.env?.TEST_PERSONAS_DIR).toBe('${{ github.workspace }}/test-personas');
      expect(buildStepIndex).toBeGreaterThan(-1);
      expect(job?.steps[buildStepIndex]?.run).toBe('npm run build');
      expect(buildStepIndex).toBeLessThan(integrationStepIndex);
      expect(postgres?.image).toBe(
        'postgres:17-alpine@sha256:18cfe3ef5e6815560c98237d6216d1e5119702fb0f3894c8785dd58b8bbe5d73'
      );
      expect(postgres?.env).toEqual({
        POSTGRES_USER: 'dollhouse',
        POSTGRES_HOST_AUTH_METHOD: 'trust',
        POSTGRES_DB: 'postgres',
      });
      expect(postgres?.ports).toEqual(['5432:5432']);
      expect(integrationStep?.run).toBe(
        "node scripts/ci/postgres-shards.mjs run '${{ matrix.shard }}' '${{ runner.temp }}/pg-evidence-${{ matrix.shard }}'"
      );
      expect(integrationStep?.env?.PG_CONTAINER_ID).toBe('${{ job.services.postgres.id }}');
      const cleanup = job?.steps.find(step => step.name === 'Remove and verify owned PostgreSQL service');
      const upload = job?.steps.find(step => step.name === 'Upload sanitized shard evidence');
      expect(cleanup?.if).toBe('always()');
      expect(cleanup?.run).toContain("node scripts/ci/postgres-shards.mjs stop");
      expect(cleanup?.run).toContain('${{ job.services.postgres.id }}');
      expect(upload?.if).toBe('always()');
      expect(upload?.with?.name).toBe('pg-integration-${{ github.run_id }}-${{ github.run_attempt }}-shard-${{ matrix.shard }}');
      expect(upload?.with?.['if-no-files-found']).toBe('error');

      const externalActions = job?.steps
        .map((step) => step.uses)
        .filter((uses): uses is string => Boolean(uses));
      expect(externalActions).toEqual([
        'actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683',
        'actions/setup-node@39370e3970a6d050c480ffad4ff0ed4d3fdee5af',
        'actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02',
      ]);
    });

    it('should fail closed unless both current PostgreSQL shards qualify', () => {
      const workflow = yaml.load(
        fs.readFileSync(path.join(workflowDir, 'core-build-test.yml'), 'utf8')
      ) as Workflow;
      const job = workflow.jobs['postgres-integration'];
      const guard = job.steps.find(step => step.name === 'Require both successful shard jobs');
      const download = job.steps.find(step => step.name === 'Download both current-attempt shard artifacts');
      const validation = job.steps.find(step => step.name === 'Validate complete inventory, final results and cleanup');

      expect(job.name).toBe('PostgreSQL Integration');
      expect(job.needs).toBe('postgres-shards');
      expect(job.if).toBe('always()');
      expect(job.services).toBeUndefined();
      expect(job.env?.PG_SHARDS_RESULT).toBe('${{ needs.postgres-shards.result }}');
      expect(guard?.run).toBe('test "$PG_SHARDS_RESULT" = success');
      expect(download?.uses).toBe('actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093');
      expect(download?.with?.pattern).toBe('pg-integration-${{ github.run_id }}-${{ github.run_attempt }}-shard-*');
      expect(download?.with?.['merge-multiple']).toBe(false);
      expect(validation?.run).toContain('node --test scripts/ci/postgres-shards.test.mjs');
      expect(validation?.run).toContain("node scripts/ci/postgres-shards.mjs aggregate '${{ runner.temp }}/pg-shard-artifacts'");
      expect(job.steps).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ 'continue-on-error': true })])
      );
    });

    it('should hard-fail integration setup when PostgreSQL is required', () => {
      const setup = fs.readFileSync(path.join(process.cwd(), 'tests', 'setup.ts'), 'utf8');

      expect(setup).toContain("process.env.DOLLHOUSE_REQUIRE_TEST_DATABASE === '1'");
      expect(setup).toContain('throw new Error(`Required PostgreSQL integration setup failed: ${msg}`');
    });

    it('should give core and extended compatibility checks distinct names', () => {
      const core = yaml.load(
        fs.readFileSync(path.join(workflowDir, 'core-build-test.yml'), 'utf8')
      ) as Workflow;
      const extended = yaml.load(
        fs.readFileSync(path.join(workflowDir, 'extended-node-compatibility.yml'), 'utf8')
      ) as Workflow;

      expect(core.jobs['hosted-test'].name).toContain('Test (');
      expect(extended.jobs['extended-compatibility'].name).toContain('Extended (');
      expect(core.jobs['hosted-test'].name).not.toBe(
        extended.jobs['extended-compatibility'].name
      );
    });

    it('should require successful MCP payloads from every Docker gate', () => {
      const content = fs.readFileSync(
        path.join(workflowDir, 'docker-testing.yml'),
        'utf8'
      );
      const failureMessages = [
        'MCP initialize response is missing expected serverInfo',
        'tools/list response does not contain a non-empty result.tools array',
        'Docker Compose initialize response is missing expected serverInfo',
      ];

      for (const message of failureMessages) {
        const marker = content.indexOf(message);

        expect(marker).toBeGreaterThanOrEqual(0);
        expect(content.slice(marker, marker + 200)).toContain('exit 1');
      }

      expect(content).toContain('notifications/initialized');
      expect(content).toContain(".result.tools | type == \"array\" and length > 0");
    });

    it.each([
      ['Test MCP server initialization', 'test_exit_code', 'if echo "$docker_output" | grep -q'],
      ['Test MCP server with tools/list', 'tools_exit_code', 'if [ -n "$tools_response" ]'],
      ['Test Docker Compose startup', 'exit_code', 'if echo "$docker_output" | grep -q'],
    ])('requires a clean exit before accepting a reply in %s', (name, status, check) => {
      const workflow = yaml.load(fs.readFileSync(path.join(workflowDir, 'docker-testing.yml'), 'utf8')) as Workflow;
      const steps = Object.values(workflow.jobs).flatMap(job => job.steps);
      const script = steps.find(step => step.name?.includes(name))?.run ?? '';
      const command = script.indexOf('docker_output=$(timeout');
      const capture = script.indexOf(`${status}=$?`);
      const gate = script.indexOf(`if [ "$${status}" -ne 0 ]; then`);
      const validation = script.indexOf(check);
      expect(command).toBeGreaterThanOrEqual(0);
      expect(capture).toBeGreaterThan(command);
      expect(script.slice(command, capture)).not.toContain('|| true');
      expect(gate).toBeGreaterThan(capture);
      expect(validation).toBeGreaterThan(gate);
      const failure = script.slice(gate, validation);
      expect(failure).toContain(`"$${status}" -eq 124`);
      expect(failure).toContain('exit 1');
    });
  });

  describe('Shell Command Patterns', () => {
    const problematicPatterns = [
      { pattern: /\$\(pwd\)/, description: 'command substitution without shell directive' },
      { pattern: /2>\/dev\/null/, description: 'stderr redirection without shell directive' },
      { pattern: /\[\[.*\]\]/, description: 'bash conditionals without shell directive' },
      { pattern: /if \[.*\]; then/, description: 'bash if statements without shell directive' }
    ];

    workflowFiles.forEach(file => {
      it(`should not have problematic patterns without bash shell in ${file}`, () => {
        const content = fs.readFileSync(path.join(workflowDir, file), 'utf8');
        const workflow = yaml.load(content) as Workflow;
        
        Object.entries(workflow.jobs).forEach(([_jobName, job]) => {
          job.steps.forEach((step, _index) => {
            const { run } = step;
            if (run && !step.shell) {
              problematicPatterns.forEach(({ pattern, description: _description }) => {
                if (pattern.test(run)) {
                  // This should fail - we need shell: bash for these patterns
                  expect(step.shell).toBe('bash');
                }
              });
            }
          });
        });
      });
    });
  });

  describe('Environment Variable Validation', () => {
    it('should use consistent environment variable patterns', () => {
      workflowFiles.forEach(file => {
        const content = fs.readFileSync(path.join(workflowDir, file), 'utf8');
        const workflow = yaml.load(content) as Workflow;

        if (workflow.env?.TEST_PERSONAS_DIR) {
          expect(workflow.env.TEST_PERSONAS_DIR).toBe('${{ github.workspace }}/test-personas');
        }
        
        Object.entries(workflow.jobs).forEach(([_jobName, job]) => {
          if (job.env?.TEST_PERSONAS_DIR) {
            expect(job.env.TEST_PERSONAS_DIR).toBe('${{ github.workspace }}/test-personas');
          }
          
          job.steps.forEach(step => {
            if (step.env?.TEST_PERSONAS_DIR) {
              expect(step.env.TEST_PERSONAS_DIR).toBe('${{ github.workspace }}/test-personas');
            }
          });
        });
      });
    });

    it('clears every GitHub token alias from spawned test servers', () => {
      const spawnedServerTests = [
        'tests/integration/mcp-protocol-compliance.test.ts',
        'tests/integration/console-lifecycle.test.ts',
        'tests/integration/startup/startup-readiness.test.ts',
        'tests/integration/web-console-e2e/setup/provision.ts',
        'tests/integration/web-console-e2e/setup/globalSetup.ts',
        'tests/integration/database/mcp-database-e2e.test.ts',
        'tests/integration/database/http-database-e2e.test.ts',
        'tests/integration/database/auth-identity-e2e.test.ts',
        'tests/integration/mcp-aql/addentry-transport.test.ts',
        'tests/unit/scripts/qa-mcp-mode-contract.test.ts',
        'tests/todd/mcp-protocol-smoke.test.ts',
      ];

      for (const relativePath of spawnedServerTests) {
        const content = fs.readFileSync(path.join(process.cwd(), relativePath), 'utf8');
        expect(content).toContain("GITHUB_TOKEN: ''");
        expect(content).toContain("GITHUB_TEST_TOKEN: ''");
        expect(content).toContain("TEST_GITHUB_TOKEN: ''");
      }
    });
  });

  describe('Publish to MCP Registry Workflow', () => {
    let workflow: Workflow;
    let workflowContent: string;

    beforeAll(() => {
      const workflowPath = path.join(workflowDir, 'publish-mcp-registry.yml');
      workflowContent = fs.readFileSync(workflowPath, 'utf8');
      workflow = yaml.load(workflowContent) as Workflow;
    });

    it('should allow workflow_dispatch reruns against an explicit release ref', () => {
      const dispatchInputs = workflow.on?.workflow_dispatch?.inputs;

      expect(dispatchInputs?.release_ref).toBeDefined();
      expect(dispatchInputs?.release_ref.type).toBe('string');
      expect(dispatchInputs?.dry_run).toBeDefined();
    });

    it('should validate and normalize release refs before checkout', () => {
      const publishJob = workflow.jobs.publish;
      const resolveStep = publishJob.steps.find(step => step.name === 'Resolve and validate source ref');
      const checkoutStep = publishJob.steps.find(step => step.name === 'Checkout code');

      expect(resolveStep?.run).toContain("Unsupported release ref");
      expect(resolveStep?.run).toContain("refs/tags/");
      expect(resolveStep?.run).toContain("refs/heads/");
      expect(checkoutStep?.with?.ref).toBe('${{ steps.source-ref.outputs.ref }}');
    });

    it('should wait for npm before login and publish immediately after login', () => {
      const steps = workflow.jobs.publish.steps;
      const waitIndex = steps.findIndex(step => step.name === 'Wait for npm package propagation');

      expect(waitIndex).toBeGreaterThanOrEqual(0);
      expect(steps.slice(waitIndex, waitIndex + 3).map(step => step.name)).toEqual([
        'Wait for npm package propagation',
        'Login to MCP Registry (OIDC)',
        'Publish to MCP Registry',
      ]);
    });

    it('should verify publisher downloads with pinned Sigstore bundle checks', () => {
      const publishJob = workflow.jobs.publish;
      const cosignStep = publishJob.steps.find(step => step.name === 'Install cosign');
      const downloadStep = publishJob.steps.find(step => step.name === 'Download mcp-publisher CLI');

      expect(cosignStep?.uses).toMatch(/^sigstore\/cosign-installer@[a-f0-9]{40}$/);
      expect(cosignStep?.with?.['cosign-release']).toBe('v3.0.6');
      expect(workflowContent).toContain('Pinned to cosign-installer v4.1.2');
      expect(workflowContent).toContain('https://github.com/sigstore/cosign-installer/issues/202');
      expect(downloadStep?.run).toContain('set -euo pipefail');
      expect(downloadStep?.run).toContain('VERSION="v1.7.9"');
      expect(downloadStep?.run).toContain('EXPECTED_SHA256="ab128162b0616090b47cf245afe0a23f3ef08936fdce19074f5ba0a4469281ac"');
      expect(downloadStep?.run).toContain('.sigstore.json');
      expect(downloadStep?.run).toContain('SHA256 verification failed');
      expect(downloadStep?.run).toContain('cosign verify-blob');
      expect(downloadStep?.run).toContain('--bundle "$BUNDLE_FILE"');
      expect(downloadStep?.run).toContain('--certificate-identity "$EXPECTED_IDENTITY"');
      expect(downloadStep?.run).toContain('--certificate-oidc-issuer "$EXPECTED_ISSUER"');
      expect(downloadStep?.run).toContain('EXPECTED_ISSUER');
      expect(downloadStep?.run).toContain('https://token.actions.githubusercontent.com');
    });
  });

  describe('Beta prerelease workflow channels', () => {
    it('should route exact beta and numbered beta versions to the beta npm dist-tag', () => {
      const npmWorkflow = fs.readFileSync(path.join(workflowDir, 'publish-npm.yml'), 'utf8');
      const packagesWorkflow = fs.readFileSync(path.join(workflowDir, 'publish-github-packages.yml'), 'utf8');

      expect(npmWorkflow).toContain('*-beta|*-beta.*)');
      expect(packagesWorkflow).toContain('*-beta|*-beta.*)');
    });

    it('should allow exact beta and numbered beta versions in beta CD workflows', () => {
      const betaPublishWorkflow = fs.readFileSync(path.join(workflowDir, 'publish-beta-release.yml'), 'utf8');
      const betaDeployWorkflow = fs.readFileSync(path.join(workflowDir, 'deploy-beta-alpha-vps.yml'), 'utf8');

      expect(betaPublishWorkflow).toContain('if ! valid_beta_version "${package_version}"');
      expect(betaDeployWorkflow).toContain('! valid_beta_tag "${INPUT_GIT_REF}"');
    });

    it('should dispatch and await every beta artifact publisher at the release tag', () => {
      const betaPublishWorkflow = fs.readFileSync(path.join(workflowDir, 'publish-beta-release.yml'), 'utf8');

      expect(betaPublishWorkflow).toContain('actions: write');
      expect(betaPublishWorkflow).toContain('dispatch_and_capture publish-npm.yml');
      expect(betaPublishWorkflow).toContain('dispatch_and_capture publish-github-packages.yml');
      expect(betaPublishWorkflow).toContain('dispatch_and_capture publish-mcpb.yml');
      expect(betaPublishWorkflow).toContain('gh api --method POST');
      expect(betaPublishWorkflow).toContain('X-GitHub-Api-Version: 2026-03-10');
      expect(betaPublishWorkflow).toContain('--raw-field "ref=${TAG_NAME}"');
      expect(betaPublishWorkflow).toContain('--raw-field "inputs[tag_name]=${TAG_NAME}"');
      expect(betaPublishWorkflow).toContain('.workflow_run_id // empty');
      expect(betaPublishWorkflow).not.toContain('gh run list');
      const npmWatch = betaPublishWorkflow.indexOf('gh run watch "${npm_run_id}" --exit-status');
      const packagesDispatch = betaPublishWorkflow.indexOf('packages_run_id=$(dispatch_and_capture');
      const packagesWatch = betaPublishWorkflow.indexOf('gh run watch "${packages_run_id}" --exit-status');
      const bundleDispatch = betaPublishWorkflow.indexOf('mcpb_run_id=$(dispatch_and_capture');
      expect(npmWatch).toBeGreaterThan(0);
      expect(packagesDispatch).toBeGreaterThan(npmWatch);
      expect(packagesWatch).toBeGreaterThan(packagesDispatch);
      expect(bundleDispatch).toBeGreaterThan(packagesWatch);
      expect(betaPublishWorkflow.indexOf('gh run watch "${mcpb_run_id}" --exit-status')).toBeGreaterThan(bundleDispatch);
    });

    it('should reuse only a matching published prerelease and safely retry publishers', () => {
      const betaPublishWorkflow = fs.readFileSync(path.join(workflowDir, 'publish-beta-release.yml'), 'utf8');

      expect(betaPublishWorkflow).toContain('refs/tags/${tag_name}^{}');
      expect(betaPublishWorkflow).toContain('[[ "${remote_tag_target}" != "${GITHUB_SHA}" ]]');
      expect(betaPublishWorkflow).toContain('echo "tag_exists=${tag_exists}"');
      expect(betaPublishWorkflow).toContain('repos/${GITHUB_REPOSITORY}/releases/tags/${tag_name}');
      expect(betaPublishWorkflow).toContain('"${release_status}" != "404"');
      expect(betaPublishWorkflow).toContain('[[ "${release_prerelease}" != "true" || "${release_draft}" != "false" ]]');
      expect(betaPublishWorkflow).toContain('[[ "${release_target}" != "${GITHUB_SHA}" ]]');
      expect(betaPublishWorkflow).toContain('::warning::Release ${tag_name} records a different targetCommitish');
      expect(betaPublishWorkflow).not.toContain('::error::Release ${tag_name} targets');
      expect(betaPublishWorkflow).toContain('echo "release_exists=${release_exists}"');
      expect(betaPublishWorkflow).toContain('echo "npm_publish_complete=${npm_publish_complete}"');
      expect(betaPublishWorkflow).toContain('beta_is_newer()');
      expect(betaPublishWorkflow).not.toContain('import semver from');
      expect(betaPublishWorkflow).toContain('} >> "$GITHUB_OUTPUT"');
      expect(betaPublishWorkflow).toContain('TAG_EXISTS: ${{ steps.release.outputs.tag_exists }}');
      expect(betaPublishWorkflow).toContain('RELEASE_EXISTS: ${{ steps.release.outputs.release_exists }}');
      expect(betaPublishWorkflow).toContain('if [[ "${TAG_EXISTS}" != "true" ]]');
      expect(betaPublishWorkflow).toContain('if [[ "${RELEASE_EXISTS}" != "true" ]]');
      expect(betaPublishWorkflow).toContain('gh release create "${TAG_NAME}"');
      expect(betaPublishWorkflow).toContain('NPM_PUBLISH_COMPLETE: ${{ steps.release.outputs.npm_publish_complete }}');
      expect(betaPublishWorkflow).toContain('if [[ "${NPM_PUBLISH_COMPLETE}" != "true" ]]');
      expect(betaPublishWorkflow).toContain('gh run watch "${packages_run_id}" --exit-status');
    });
  });

  describe('Claude review head integrity', () => {
    let workflow: Workflow;

    beforeAll(() => {
      const workflowPath = path.join(workflowDir, 'claude-code-review.yml');
      workflow = yaml.load(fs.readFileSync(workflowPath, 'utf8')) as Workflow;
    });

    it('does not advertise an unusable manual dispatch route', () => {
      expect(workflow.on?.workflow_dispatch).toBeUndefined();
    });

    it('cancels superseded reviews for the same pull request', () => {
      expect(workflow.concurrency?.group).toContain('github.event.pull_request.number');
      expect(workflow.concurrency?.['cancel-in-progress']).toBe(true);
    });

    it('checks out and verifies the exact pull-request head', () => {
      const steps = workflow.jobs['claude-review'].steps;
      const checkout = steps.find(step => step.name === 'Checkout repository');
      const verifyCheckout = steps.find(step => step.name === 'Verify checked out PR head');

      expect(checkout?.uses).toMatch(/^actions\/checkout@[a-f0-9]{40}$/);
      expect(checkout?.with?.ref).toBe('${{ github.event.pull_request.head.sha }}');
      expect(checkout?.with?.['fetch-depth']).toBe(0);
      expect(checkout?.with?.['persist-credentials']).toBe(false);
      expect(workflow.jobs['claude-review'].permissions ?? {}).not.toHaveProperty('id-token');
      expect(verifyCheckout?.run).toContain('git rev-parse HEAD');
      expect(verifyCheckout?.run).toContain("--jq '.head.sha'");
      expect(verifyCheckout?.run).toContain('EXPECTED_HEAD_SHA');
    });

    it('binds the review prompt and completion check to the same head', () => {
      const steps = workflow.jobs['claude-review'].steps;
      const review = steps.find(step => step.name === 'Run Claude Code Review');
      const verifyCurrent = steps.find(step => step.name === 'Verify PR head remained current');
      const prompt = String(review?.with?.direct_prompt ?? '');

      expect(prompt).toContain('github.event.pull_request.head.sha');
      expect(prompt).toContain('**Reviewed commit:**');
      expect(verifyCurrent?.run).toContain("--jq '.head.sha'");
      expect(verifyCurrent?.run).toContain('PR head moved');
    });
  });

  describe('Publish to npm Workflow', () => {
    let workflow: Workflow;

    beforeAll(() => {
      const workflowPath = path.join(workflowDir, 'publish-npm.yml');
      workflow = yaml.load(fs.readFileSync(workflowPath, 'utf8')) as Workflow;
    });

    it('should publish the safety package before the server package', () => {
      const safetyJob = workflow.jobs['publish-safety'];
      const serverJob = workflow.jobs['publish-npm'];

      expect(safetyJob).toBeDefined();
      expect(serverJob.needs).toBe('publish-safety');
    });

    it('should scope OIDC write permission to each publishing job', () => {
      const expectedPermissions = { 'id-token': 'write', contents: 'read' };

      expect(workflow.permissions).toBeUndefined();
      expect(workflow.jobs['publish-safety'].permissions).toEqual(expectedPermissions);
      expect(workflow.jobs['publish-npm'].permissions).toEqual(expectedPermissions);
      expect(workflow.jobs['publish-hooks'].permissions).toEqual(expectedPermissions);
    });

    it('should fail closed when the safety dependency floor is mismatched', () => {
      const safetyJob = workflow.jobs['publish-safety'];
      const versionStep = safetyJob.steps.find(step => step.name === 'Check safety package version');

      expect(versionStep?.run).toContain("dependencies['@dollhousemcp/safety']");
      expect(versionStep?.run).toContain('EXPECTED_RANGE="^$VERSION"');
      expect(versionStep?.run).toContain('does not match the server dependency floor');
      expect(versionStep?.run).toMatch(/if \[ "\$REQUIRED_RANGE" != "\$EXPECTED_RANGE" \]; then[\s\S]*exit 1/);
    });

    it('should publish safety only after a verified registry absence', () => {
      const safetyJob = workflow.jobs['publish-safety'];
      const versionStep = safetyJob.steps.find(step => step.name === 'Check safety package version');
      const publishStep = safetyJob.steps.find(step => step.name === 'Publish safety package (with provenance)');

      expect(versionStep?.run).toContain('@dollhousemcp/safety@$VERSION');
      expect(versionStep?.run).toContain('for ATTEMPT in 1 2 3');
      expect(versionStep?.run).toContain('E404');
      expect(versionStep?.run).toContain('No match found for version');
      expect(versionStep?.run).toContain('sleep $((ATTEMPT * 2))');
      expect(versionStep?.run).toContain('after 3 attempts');
      expect(versionStep?.run).toContain('needs_publish=false');
      expect(versionStep?.run).toContain('needs_publish=true');
      expect(publishStep?.run).toBe('npm publish --provenance --access public --loglevel verbose');
      expect(publishStep?.env?.NPM_CONFIG_PROVENANCE).toBe('true');
    });

    it('should retain a safety-package dry run path', () => {
      const safetyJob = workflow.jobs['publish-safety'];
      const dryRunStep = safetyJob.steps.find(step => step.name === 'Dry run safety package');

      expect(dryRunStep?.shell).toBe('bash');
      expect(dryRunStep?.run).toContain('version=0.0.0-dry-run.${GITHUB_RUN_ID}');
      expect(dryRunStep?.run).toContain('npm publish --dry-run --tag dry-run');
    });

    it('should avoid published-version conflicts in both dry-run paths', () => {
      const safetyDryRun = workflow.jobs['publish-safety'].steps.find(
        step => step.name === 'Dry run safety package'
      );
      const serverDryRun = workflow.jobs['publish-npm'].steps.find(
        step => step.name === 'Dry run (skip publish)'
      );

      expect(safetyDryRun?.run).toContain('npm pkg set "version=0.0.0-dry-run.${GITHUB_RUN_ID}"');
      expect(safetyDryRun?.run).toContain('npm publish --dry-run --tag dry-run');
      expect(serverDryRun?.env?.DIST_TAG).toBe('${{ steps.npm_dist_tag.outputs.dist_tag }}');
      expect(serverDryRun?.run).toContain('npm pkg set "version=${dry_run_version}"');
      expect(serverDryRun?.run).toContain('npm publish --dry-run --tag "${DIST_TAG}"');
    });

    it('should isolate a hooks-only dispatch and allow hooks on stable releases', () => {
      expect(workflow.on).toEqual(expect.objectContaining({ release: { types: ['published'] } }));
      expect(Object.keys(workflow.on).sort()).toEqual(['release', 'workflow_dispatch']);
      const dispatchInputs = workflow.on.workflow_dispatch.inputs;
      expect(dispatchInputs.hooks_only).toMatchObject({ type: 'boolean', default: false });
      expect(dispatchInputs.hooks_source_sha).toMatchObject({ type: 'string' });
      expect(dispatchInputs.dry_run).toMatchObject({ type: 'boolean', default: true });
      expect(workflow.jobs['publish-safety'].if).toContain('inputs.hooks_only != true');
      expect(workflow.jobs['publish-npm'].if).toContain('inputs.safety_only != true && inputs.hooks_only != true');

      const hooksJob = workflow.jobs['publish-hooks'];
      expect(hooksJob.needs).toBeUndefined();
      expect(hooksJob.if).toContain("github.repository == 'DollhouseMCP/mcp-server'");
      expect(hooksJob.if).toContain("github.event_name == 'release' && github.event.action == 'published'");
      expect(hooksJob.if).toContain('github.event.release.prerelease == false && github.event.release.draft == false');
      expect(hooksJob.if).toContain("github.event_name == 'workflow_dispatch' && inputs.hooks_only == true");
    });

    it('should verify the hooks source before installing dependencies', () => {
      const { steps } = workflow.jobs['publish-hooks'];
      const [checkout, guard, setupNode] = steps;
      expect(checkout.with).toMatchObject({ ref: '${{ github.sha }}', 'fetch-depth': 0, 'persist-credentials': false });
      expect(guard.env?.EXPECTED_SHA).toBe('${{ inputs.hooks_source_sha }}');
      expect(guard.run).toContain('"$SAFETY_ONLY" == "true" || "$SOURCE_REF" != "refs/heads/main"');
      expect(guard.run).toContain('! "$EXPECTED_SHA" =~ ^[0-9a-f]{40}$ || "$EXPECTED_SHA" != "$SOURCE_SHA"');
      expect(guard.run).toContain('"$(git rev-parse HEAD)" != "$EXPECTED_SHA"');
      expect(guard.run).toContain('"$(git rev-parse refs/remotes/origin/main)" != "$EXPECTED_SHA"');
      expect(guard.run).toContain('git merge-base --is-ancestor "$SOURCE_SHA" refs/remotes/origin/main');
      expect(guard.run).toContain('Refusing to publish hooks from a prerelease server version');
      expect(setupNode).toMatchObject({
        uses: 'actions/setup-node@v4',
        with: { 'node-version': '24.x', 'registry-url': 'https://registry.npmjs.org' },
        env: { NODE_AUTH_TOKEN: '' },
      });
    });

    it('should use the verified hooks tarball for dry runs and publish only after confirmed registry absence', () => {
      const { steps } = workflow.jobs['publish-hooks'];
      const lookup = steps.find(step => step.id === 'hooks_version');
      const pack = steps.find(step => step.id === 'hooks_pack');
      const publishSteps = steps.filter(step => /\bnpm publish\b/.test(step.run ?? ''));
      expect(publishSteps).toHaveLength(2);
      const [dryRun, publish] = publishSteps;
      expect(lookup?.run).toContain('npm view "@dollhousemcp/hooks@$VERSION" version --json');
      expect(lookup?.run).toContain('.error.code == "E404"');
      expect(lookup?.run).toContain('needs_publish=true');
      expect(lookup?.run).toContain('needs_publish=false');
      expect(lookup?.run).toMatch(/after 3 attempts\."\s+exit 1/);
      expect(pack?.if).toBe("steps.hooks_version.outputs.needs_publish == 'true' || inputs.dry_run == true");
      expect(pack?.run).toContain('npm pack');
      expect(pack?.run).toContain('cmp ../../LICENSE "$PACKAGE/LICENSE"');
      expect(pack?.run).toContain('cmp ../../LICENSE-ADDITIONAL-TERMS.md "$PACKAGE/LICENSE-ADDITIONAL-TERMS.md"');
      expect(pack?.run).toContain('npm exec --yes --package="$TARBALL" -- dollhouse-hooks --help');
      expect(pack?.run).toContain('npm exec --yes --package="$TARBALL" -- dollhouse-hooks status');
      expect(pack?.run).toContain('npm exec --yes --package="$TARBALL" -- dollhouse-hooks --version');
      const dryRunCondition =
        "github.event_name == 'workflow_dispatch' && inputs.dry_run == true && steps.hooks_pack.outcome == 'success'";
      expect(dryRun.if).toBe(`${dryRunCondition} && steps.hooks_version.outputs.needs_publish == 'true'`);
      expect(dryRun.env).toEqual({
        NODE_AUTH_TOKEN: '',
        TARBALL: '${{ steps.hooks_pack.outputs.tarball }}',
      });
      expect(dryRun.run).toBe(
        'npm publish "$TARBALL" --dry-run --access public --tag latest --registry=https://registry.npmjs.org'
      );
      expect(steps.indexOf(dryRun)).toBeGreaterThan(steps.findIndex(step => step.id === 'hooks_pack'));

      const skipDryRun = steps.find(step => step.name === 'Report skipped hooks publish dry run');
      expect(skipDryRun?.if).toBe(`${dryRunCondition} && steps.hooks_version.outputs.needs_publish == 'false'`);
      expect(skipDryRun?.env).toEqual({ VERSION: '${{ steps.hooks_version.outputs.version }}' });
      expect(skipDryRun?.run).toContain(
        'Skipping the hooks publish dry run because @dollhousemcp/hooks@$VERSION is already published.'
      );

      expect(publish.if).toContain("steps.hooks_version.outputs.needs_publish == 'true'");
      expect(publish.if).toContain("steps.hooks_pack.outcome == 'success'");
      expect(publish.if).toContain("github.event_name == 'release' || github.event.inputs.dry_run == 'false'");
      expect(publish.env).toEqual({
        NODE_AUTH_TOKEN: '',
        NPM_CONFIG_PROVENANCE: 'true',
        TARBALL: '${{ steps.hooks_pack.outputs.tarball }}',
      });
      expect(publish.run).toContain('npm publish "$TARBALL" --provenance --access public --tag latest');
      expect(steps.indexOf(publish)).toBeGreaterThan(steps.findIndex(step => step.id === 'hooks_pack'));
    });
  });
});

// Helper functions

function needsBashShell(command: string): boolean {
  const bashPatterns = [
    /\$\(.*\)/,          // Command substitution
    /2>\/dev\/null/,     // Stderr redirection
    /\[\[.*\]\]/,        // Bash conditionals
    /if \[.*\]; then/,   // Bash if statements
    /\|\|/,              // OR operator (when used with conditionals)
    /&&/,                // AND operator (when used with conditionals)
  ];
  
  return bashPatterns.some(pattern => pattern.test(command));
}

function checkForTestPersonasDir(job: WorkflowJob): boolean {
  // Check job-level env
  if (job.env?.TEST_PERSONAS_DIR) {
    return true;
  }
  
  // Check step-level env
  return job.steps.some(step => {
    if (step.env?.TEST_PERSONAS_DIR) {
      return true;
    }
    
    // Check if it's set in a run command
    if (step.run?.includes('TEST_PERSONAS_DIR')) {
      return true;
    }
    
    return false;
  });
}
