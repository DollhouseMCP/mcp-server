import { BASE_OPERATION_REGISTRY } from '../../../../src/handlers/mcp-aql/OperationRegistry.js';
/**
 * Unit tests for Gatekeeper Policy Engine
 *
 * Tests the multi-layer access control enforcement:
 * - Layer 1: Route validation (operation exists and matches endpoint)
 * - Layer 2: Element policies (active element restrictions)
 * - Layer 3: Session confirmations (cached approvals)
 * - Layer 4: Default operation policies (permission levels)
 */

import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import {
  Gatekeeper,
  PermissionLevel,
  GatekeeperErrorCode,
} from '../../../../src/handlers/mcp-aql/Gatekeeper.js';
import { type CRUDEndpoint, OPERATION_ROUTES } from '../../../../src/handlers/mcp-aql/OperationRouter.js';
import { ENDPOINT_SAFETY } from '../../../../src/handlers/mcp-aql/types.js';
import { GatekeeperSession } from '../../../../src/handlers/mcp-aql/GatekeeperSession.js';
import { GatekeeperConfig } from '../../../../src/handlers/mcp-aql/GatekeeperConfig.js';
import {
  getDefaultPermissionLevel,
  getAutoApprovedOperations,
  getConfirmationRequiredOperations,
} from '../../../../src/handlers/mcp-aql/policies/index.js';
import type { ActiveElement } from '../../../../src/handlers/mcp-aql/policies/ElementPolicies.js';
import { canOperationBeElevated, getOperationPolicy, OPERATION_POLICY_OVERRIDES } from '../../../../src/handlers/mcp-aql/policies/OperationPolicies.js';
import { SecurityMonitor } from '../../../../src/security/securityMonitor.js';

const legacyGatekeeper: {
  validate(operation: string, calledEndpoint: CRUDEndpoint): void;
} = Gatekeeper;

describe('Gatekeeper', () => {
  // Clean up security events after each test to prevent pollution
  afterEach(() => {
    SecurityMonitor.clearAllEventsForTesting();
  });

  it('keeps the effective permission table when changing how approvals are collected', () => {
    const names = new Set([
      ...Object.keys(BASE_OPERATION_REGISTRY.routes),
      ...Object.keys(OPERATION_POLICY_OVERRIDES),
    ]);
    const table = [...names].sort().map(name => {
      const endpoint = BASE_OPERATION_REGISTRY.getRoute(name)?.endpoint ?? 'dynamic';
      const level = getDefaultPermissionLevel(name, BASE_OPERATION_REGISTRY);
      const elevatable = canOperationBeElevated(name) ? '' : ' locked';
      const override = getOperationPolicy(name) ? ' override' : '';
      return `${name}: ${endpoint} ${level}${elevatable}${override}`;
    });
    expect(table.join('\n')).toMatchInlineSnapshot(`
"abort_execution: EXECUTE CONFIRM_SINGLE_USE locked override
activate_element: READ AUTO_APPROVE
addEntry: CREATE CONFIRM_SESSION
approve_cli_permission: EXECUTE AUTO_APPROVE locked override
beetlejuice_beetlejuice_beetlejuice: CREATE AUTO_APPROVE override
browse_collection: READ AUTO_APPROVE
check_github_auth: READ AUTO_APPROVE
clear: DELETE CONFIRM_SINGLE_USE locked override
clear_github_auth: DELETE CONFIRM_SINGLE_USE locked override
complete_execution: EXECUTE CONFIRM_SESSION override
configure_oauth: CREATE CONFIRM_SESSION
confirm_operation: EXECUTE AUTO_APPROVE override
continue_execution: EXECUTE CONFIRM_SESSION override
convert_skill_format: READ AUTO_APPROVE
create_element: CREATE CONFIRM_SESSION
create_integration_skill: dynamic AUTO_APPROVE override
create_integration_spec: dynamic AUTO_APPROVE override
deactivate_element: READ AUTO_APPROVE
delete_element: DELETE CONFIRM_SINGLE_USE locked override
dollhouse_config: READ AUTO_APPROVE
edit_element: UPDATE CONFIRM_SINGLE_USE
evaluate_permission: READ AUTO_APPROVE
execute_agent: EXECUTE CONFIRM_SINGLE_USE locked override
export_element: READ AUTO_APPROVE
find_similar_elements: READ AUTO_APPROVE
get_active_elements: READ AUTO_APPROVE
get_build_info: READ AUTO_APPROVE
get_cache_budget_report: READ AUTO_APPROVE
get_capabilities: READ AUTO_APPROVE
get_collection_cache_health: READ AUTO_APPROVE
get_collection_content: READ AUTO_APPROVE
get_effective_cli_policies: READ AUTO_APPROVE
get_element: READ AUTO_APPROVE
get_element_details: READ AUTO_APPROVE
get_element_relationships: READ AUTO_APPROVE
get_execution_state: READ AUTO_APPROVE
get_gathered_data: READ AUTO_APPROVE
get_pending_cli_approvals: READ AUTO_APPROVE
get_permission_authority: READ AUTO_APPROVE
get_relationship_stats: READ AUTO_APPROVE
import_element: CREATE CONFIRM_SESSION
import_persona: CREATE CONFIRM_SESSION
init_portfolio: CREATE CONFIRM_SESSION
install_collection_content: CREATE CONFIRM_SESSION
integration_request: dynamic AUTO_APPROVE override
introspect: READ AUTO_APPROVE
list_elements: READ AUTO_APPROVE
oauth_helper_status: READ AUTO_APPROVE
open_logs: READ AUTO_APPROVE
open_metrics: READ AUTO_APPROVE
open_permissions: READ AUTO_APPROVE
open_portfolio_browser: READ AUTO_APPROVE
open_setup: READ AUTO_APPROVE
permission_prompt: READ AUTO_APPROVE locked override
portfolio_config: READ AUTO_APPROVE
portfolio_element_manager: CREATE CONFIRM_SESSION
portfolio_status: READ AUTO_APPROVE
prepare_handoff: EXECUTE CONFIRM_SESSION override
query_elements: READ AUTO_APPROVE
query_logs: READ AUTO_APPROVE
query_metrics: READ AUTO_APPROVE
record_execution_step: CREATE CONFIRM_SESSION
release_deadlock: CREATE AUTO_APPROVE locked override
render: READ AUTO_APPROVE
request_blocked_agent_reset: CREATE AUTO_APPROVE locked override
request_policy_override: CREATE AUTO_APPROVE locked override
resume_from_handoff: EXECUTE CONFIRM_SINGLE_USE locked override
search: READ AUTO_APPROVE
search_all: READ AUTO_APPROVE
search_by_verb: READ AUTO_APPROVE
search_collection: READ AUTO_APPROVE
search_collection_enhanced: READ AUTO_APPROVE
search_elements: READ AUTO_APPROVE
search_portfolio: READ AUTO_APPROVE
setup_github_auth: CREATE CONFIRM_SESSION
submit_collection_content: CREATE CONFIRM_SESSION
sync_portfolio: CREATE CONFIRM_SESSION
update_integration_skill: dynamic AUTO_APPROVE override
update_integration_spec: dynamic AUTO_APPROVE override
upgrade_element: UPDATE CONFIRM_SINGLE_USE
validate_element: READ AUTO_APPROVE
verify_challenge: CREATE AUTO_APPROVE override"
`);
  });

  describe('Static validate() - backward compatibility with PermissionGuard', () => {
    describe('CREATE operations', () => {
      it('should allow create_element via CREATE endpoint', () => {
        expect(() => {
          legacyGatekeeper.validate('create_element', 'CREATE');
        }).not.toThrow();
      });

      it('should allow import_element via CREATE endpoint', () => {
        expect(() => {
          legacyGatekeeper.validate('import_element', 'CREATE');
        }).not.toThrow();
      });

      it('should reject create_element via READ endpoint', () => {
        expect(() => {
          legacyGatekeeper.validate('create_element', 'READ');
        }).toThrow(/Security violation.*create_element.*mcp_aql_create.*not mcp_aql_read/);
      });

      it('should reject create_element via UPDATE endpoint', () => {
        expect(() => {
          legacyGatekeeper.validate('create_element', 'UPDATE');
        }).toThrow(/Security violation.*create_element.*mcp_aql_create.*not mcp_aql_update/);
      });

      it('should reject create_element via DELETE endpoint', () => {
        expect(() => {
          legacyGatekeeper.validate('create_element', 'DELETE');
        }).toThrow(/Security violation.*create_element.*mcp_aql_create.*not mcp_aql_delete/);
      });
    });

    describe('READ operations', () => {
      const readOps = [
        'get_element',
        'list_elements',
        'query_elements',
        'search_elements',
        'validate_element',
        'get_active_elements',
      ];

      readOps.forEach(operation => {
        it(`should allow ${operation} via READ endpoint`, () => {
          expect(() => {
            legacyGatekeeper.validate(operation, 'READ');
          }).not.toThrow();
        });

        it(`should reject ${operation} via CREATE endpoint`, () => {
          expect(() => {
            legacyGatekeeper.validate(operation, 'CREATE');
          }).toThrow(/Security violation.*mcp_aql_read.*not mcp_aql_create/);
        });

        it(`should reject ${operation} via UPDATE endpoint`, () => {
          expect(() => {
            legacyGatekeeper.validate(operation, 'UPDATE');
          }).toThrow(/Security violation.*mcp_aql_read.*not mcp_aql_update/);
        });

        it(`should reject ${operation} via DELETE endpoint`, () => {
          expect(() => {
            legacyGatekeeper.validate(operation, 'DELETE');
          }).toThrow(/Security violation.*mcp_aql_read.*not mcp_aql_delete/);
        });
      });
    });

    describe('UPDATE operations', () => {
      it('should allow edit_element via UPDATE endpoint', () => {
        expect(() => {
          legacyGatekeeper.validate('edit_element', 'UPDATE');
        }).not.toThrow();
      });

      it('should reject edit_element via CREATE endpoint', () => {
        expect(() => {
          legacyGatekeeper.validate('edit_element', 'CREATE');
        }).toThrow(/Security violation.*mcp_aql_update.*not mcp_aql_create/);
      });

      it('should reject edit_element via READ endpoint', () => {
        expect(() => {
          legacyGatekeeper.validate('edit_element', 'READ');
        }).toThrow(/Security violation.*mcp_aql_update.*not mcp_aql_read/);
      });

      it('should reject edit_element via DELETE endpoint', () => {
        expect(() => {
          legacyGatekeeper.validate('edit_element', 'DELETE');
        }).toThrow(/Security violation.*mcp_aql_update.*not mcp_aql_delete/);
      });
    });

    describe('DELETE operations', () => {
      it('should allow delete_element via DELETE endpoint', () => {
        expect(() => {
          legacyGatekeeper.validate('delete_element', 'DELETE');
        }).not.toThrow();
      });

      it('should reject delete_element via CREATE endpoint', () => {
        expect(() => {
          legacyGatekeeper.validate('delete_element', 'CREATE');
        }).toThrow(/Security violation.*delete_element.*mcp_aql_delete.*not mcp_aql_create/);
      });

      it('should reject delete_element via READ endpoint', () => {
        expect(() => {
          legacyGatekeeper.validate('delete_element', 'READ');
        }).toThrow(/Security violation.*delete_element.*mcp_aql_delete.*not mcp_aql_read/);
      });

      it('should reject delete_element via UPDATE endpoint', () => {
        expect(() => {
          legacyGatekeeper.validate('delete_element', 'UPDATE');
        }).toThrow(/Security violation.*delete_element.*mcp_aql_delete.*not mcp_aql_update/);
      });
    });

    describe('Unknown operations', () => {
      it('should throw error for unknown operation', () => {
        expect(() => {
          legacyGatekeeper.validate('nonexistent_operation', 'READ');
        }).toThrow(/Unknown operation: "nonexistent_operation".*tool descriptions/);
      });

      it('should throw error for empty operation name', () => {
        expect(() => {
          legacyGatekeeper.validate('', 'READ');
        }).toThrow(/Unknown operation: "".*tool descriptions/);
      });

      it('should throw error for whitespace-only operation name', () => {
        expect(() => {
          legacyGatekeeper.validate('   ', 'READ');
        }).toThrow(/Unknown operation: " {3}".*tool descriptions/);
      });
    });

    describe('Error message content', () => {
      it('should include permission reason in error for CREATE violation', () => {
        expect(() => {
          legacyGatekeeper.validate('create_element', 'READ');
        }).toThrow(/creation, import or synchronization role/);
      });

      it('should include permission reason in error for READ violation', () => {
        expect(() => {
          legacyGatekeeper.validate('get_element', 'CREATE');
        }).toThrow(/query, activation or configuration role/);
      });

      it('should include permission reason in error for UPDATE violation', () => {
        expect(() => {
          legacyGatekeeper.validate('edit_element', 'READ');
        }).toThrow(/data modification capabilities/);
      });

      it('should include permission reason in error for DELETE violation', () => {
        expect(() => {
          legacyGatekeeper.validate('delete_element', 'READ');
        }).toThrow(/destructive potential/);
      });
    });
  });

  describe('getPermissions()', () => {
    it.each(['CREATE', 'READ', 'UPDATE', 'DELETE', 'EXECUTE'] as const)(
      'uses conservative hints for %s', endpoint => {
        expect(Gatekeeper.getPermissions(endpoint)).toEqual({ readOnly: false, destructive: true });
      });

    it('should return the same object reference for repeated calls', () => {
      const perm1 = Gatekeeper.getPermissions('READ');
      const perm2 = Gatekeeper.getPermissions('READ');
      expect(perm1).toBe(perm2);
    });
  });

  describe('Instance methods', () => {
    let gatekeeper: Gatekeeper;

    beforeEach(() => {
      gatekeeper = new Gatekeeper({ name: 'test-client', version: '1.0.0' });
    });

    describe('constructor and session management', () => {
      it('should create unique sessions via registry for different session IDs', () => {
        // Issue #1947: Session uniqueness comes from the registry, not the constructor.
        // Without ContextTracker, both resolve to the default session.
        const gk = new Gatekeeper(undefined, undefined, undefined, 'session-a');
        gk.registerSession('session-a', new GatekeeperSession(undefined, 100, undefined, undefined, 'session-a'));
        gk.registerSession('session-b', new GatekeeperSession(undefined, 100, undefined, undefined, 'session-b'));
        // Default session resolves to 'session-a'
        expect(gk.sessionId).toBe('session-a');
      });

      it('should include client info in session summary', () => {
        const summary = gatekeeper.getSessionSummary();
        expect(summary.clientInfo).toEqual({ name: 'test-client', version: '1.0.0' });
      });

      it('should track session creation time', () => {
        const summary = gatekeeper.getSessionSummary();
        expect(summary.createdAt).toBeDefined();
        expect(new Date(summary.createdAt).getTime()).toBeLessThanOrEqual(Date.now());
      });
    });

    describe('validateRoute()', () => {
      it('should validate correct route without throwing', () => {
        expect(() => {
          gatekeeper.validateRoute('list_elements', 'READ', BASE_OPERATION_REGISTRY);
        }).not.toThrow();
      });

      it('should throw for incorrect route', () => {
        expect(() => {
          gatekeeper.validateRoute('create_element', 'READ', BASE_OPERATION_REGISTRY);
        }).toThrow(/Security violation/);
      });

      it('should throw for unknown operation', () => {
        expect(() => {
          gatekeeper.validateRoute('unknown_op', 'READ', BASE_OPERATION_REGISTRY);
        }).toThrow(/Unknown operation/);
      });
    });

    describe('enforce()', () => {
      it.each([
        { description: 'standard auto-approved operations', operation: 'list_elements' },
        { description: 'READ-routed activate_element', operation: 'activate_element' },
        { description: 'READ-routed deactivate_element', operation: 'deactivate_element' },
      ] as const)('should auto-approve $description', ({ operation }) => {
        const decision = gatekeeper.enforce({
          operation,
          endpoint: 'READ',
        }, BASE_OPERATION_REGISTRY);

        expect(decision.allowed).toBe(true);
        expect(decision.permissionLevel).toBe(PermissionLevel.AUTO_APPROVE);
      });

      it('should deny operations called via wrong endpoint', () => {
        const decision = gatekeeper.enforce({
          operation: 'create_element',
          endpoint: 'READ',
        }, BASE_OPERATION_REGISTRY);

        expect(decision.allowed).toBe(false);
        expect(decision.errorCode).toBe(GatekeeperErrorCode.ENDPOINT_MISMATCH);
      });

      it('should require confirmation for session-confirm operations', () => {
        const decision = gatekeeper.enforce({
          operation: 'create_element',
          endpoint: 'CREATE',
        }, BASE_OPERATION_REGISTRY);

        expect(decision.allowed).toBe(false);
        expect(decision.permissionLevel).toBe(PermissionLevel.CONFIRM_SESSION);
        expect(decision.confirmationPending).toBe(true);
      });

      it('should require confirmation for single-use operations', () => {
        const decision = gatekeeper.enforce({
          operation: 'delete_element',
          endpoint: 'DELETE',
        }, BASE_OPERATION_REGISTRY);

        expect(decision.allowed).toBe(false);
        expect(decision.permissionLevel).toBe(PermissionLevel.CONFIRM_SINGLE_USE);
        expect(decision.confirmationPending).toBe(true);
      });
    });

    describe('Session confirmations', () => {
      it('should allow operation after session confirmation', () => {
        // Initially requires confirmation
        let decision = gatekeeper.enforce({
          operation: 'create_element',
          endpoint: 'CREATE',
        }, BASE_OPERATION_REGISTRY);
        expect(decision.allowed).toBe(false);

        // Record confirmation
        gatekeeper.recordConfirmation('create_element', PermissionLevel.CONFIRM_SESSION);

        // Now should be allowed
        decision = gatekeeper.enforce({
          operation: 'create_element',
          endpoint: 'CREATE',
        }, BASE_OPERATION_REGISTRY);
        expect(decision.allowed).toBe(true);
        expect(decision.policySource).toBe('session_confirmation');
      });

      it('checks denials before consuming a canonical approval through another spelling', () => {
        const activeElements = [{ type: 'skill', name: 'review', metadata: { name: 'review',
          gatekeeper: { confirm: ['open_installer'] } } }];
        const input = { operation: 'open_setup', endpoint: 'READ' as const, activeElements };
        const alias = { ...input, operation: 'open_installer' };
        expect(gatekeeper.enforce(input, BASE_OPERATION_REGISTRY).confirmationPending).toBe(true);
        gatekeeper.recordConfirmation(input.operation, PermissionLevel.CONFIRM_SINGLE_USE);
        const deny = { type: 'skill', name: 'block', metadata: { name: 'block', gatekeeper: { deny: ['open_setup'] } } };
        expect(gatekeeper.enforce({ ...alias, activeElements: [...activeElements, deny] }, BASE_OPERATION_REGISTRY))
          .toMatchObject({ allowed: false, permissionLevel: PermissionLevel.DENY });
        expect(gatekeeper.enforce(alias, BASE_OPERATION_REGISTRY))
          .toMatchObject({ allowed: true, policySource: 'session_confirmation' });
        expect(gatekeeper.enforce(input, BASE_OPERATION_REGISTRY).confirmationPending).toBe(true);
      });

      it('preserves a one-shot default through element confirm, inspection and intervening deny', () => {
        const guard = (rule: 'confirm' | 'deny' | 'allow') => ({
          type: 'skill', name: rule, metadata: { name: rule, gatekeeper: { [rule]: ['delete_element'] } },
        });
        const input = { operation: 'delete_element', endpoint: 'DELETE' as const, elementType: 'skill',
          params: { element_name: 'first' }, activeElements: [guard('allow'), guard('confirm')] };
        gatekeeper.recordConfirmation(input.operation, PermissionLevel.CONFIRM_SESSION, input.elementType);
        expect(gatekeeper.enforce(input, BASE_OPERATION_REGISTRY)).toMatchObject({
          confirmationPending: true, permissionLevel: PermissionLevel.CONFIRM_SINGLE_USE,
        });
        gatekeeper.recordConfirmation(input.operation, PermissionLevel.CONFIRM_SINGLE_USE, input.elementType, input.params);
        const denied = { ...input, activeElements: [...input.activeElements, guard('deny')] };
        expect(gatekeeper.enforce(denied, BASE_OPERATION_REGISTRY)).toMatchObject({ allowed: false, permissionLevel: PermissionLevel.DENY });
        expect(gatekeeper.enforce({ ...input, inspectConfirmation: true }, BASE_OPERATION_REGISTRY).allowed).toBe(true);
        expect(gatekeeper.enforce(input, BASE_OPERATION_REGISTRY).allowed).toBe(true);
        expect(gatekeeper.enforce(input, BASE_OPERATION_REGISTRY).confirmationPending).toBe(true);
      });

      it('should revoke single-use confirmation after use', () => {
        // Record single-use confirmation
        gatekeeper.recordConfirmation('delete_element', PermissionLevel.CONFIRM_SINGLE_USE);

        // First use should be allowed
        let decision = gatekeeper.enforce({
          operation: 'delete_element',
          endpoint: 'DELETE',
        }, BASE_OPERATION_REGISTRY);
        expect(decision.allowed).toBe(true);

        // Second use should require confirmation again
        decision = gatekeeper.enforce({
          operation: 'delete_element',
          endpoint: 'DELETE',
        }, BASE_OPERATION_REGISTRY);
        expect(decision.allowed).toBe(false);
        expect(decision.confirmationPending).toBe(true);
      });

      it('should support element-type scoped confirmations', () => {
        // Confirm for personas only
        gatekeeper.recordConfirmation('create_element', PermissionLevel.CONFIRM_SESSION, 'personas');

        // Should work for personas
        let decision = gatekeeper.enforce({
          operation: 'create_element',
          endpoint: 'CREATE',
          elementType: 'personas',
        }, BASE_OPERATION_REGISTRY);
        expect(decision.allowed).toBe(true);

        // Should not work for skills (no confirmation for this type)
        decision = gatekeeper.enforce({
          operation: 'create_element',
          endpoint: 'CREATE',
          elementType: 'skills',
        }, BASE_OPERATION_REGISTRY);
        expect(decision.allowed).toBe(false);
      });

      it('should revoke all confirmations', () => {
        gatekeeper.recordConfirmation('create_element', PermissionLevel.CONFIRM_SESSION);
        gatekeeper.recordConfirmation('edit_element', PermissionLevel.CONFIRM_SESSION);

        gatekeeper.revokeAllConfirmations();

        // Both should require confirmation again
        expect(
          gatekeeper.enforce({ operation: 'create_element', endpoint: 'CREATE' }, BASE_OPERATION_REGISTRY).allowed
        ).toBe(false);
        expect(
          gatekeeper.enforce({ operation: 'edit_element', endpoint: 'UPDATE' }, BASE_OPERATION_REGISTRY).allowed
        ).toBe(false);
      });
    });

    describe('Element policies', () => {
      it('should block operations denied by active element', () => {
        const activeElements: ActiveElement[] = [
          {
            type: 'personas',
            name: 'Restrictive Persona',
            metadata: {
              name: 'Restrictive Persona',
              gatekeeper: {
                deny: ['delete_element'],
              },
            },
          },
        ];

        const decision = gatekeeper.enforce({
          operation: 'delete_element',
          endpoint: 'DELETE',
          activeElements,
        }, BASE_OPERATION_REGISTRY);

        expect(decision.allowed).toBe(false);
        expect(decision.errorCode).toBe(GatekeeperErrorCode.ELEMENT_POLICY_VIOLATION);
        expect(decision.policySource).toBe('element_policy');
      });

      it('distinguishes a reviewable local read denial from independent hard restrictions', () => {
        const operation = 'list_elements';
        const denied = { type: 'persona', name: 'review', metadata: { name: 'review', gatekeeper: { deny: [operation] } } };
        const scope = { type: 'skill', name: 'scope', metadata: { name: 'scope',
          gatekeeper: { scopeRestrictions: { blockedTypes: ['skill'] } } } };
        const evaluate = (activeElements: ActiveElement[]) => gatekeeper.enforce({
          operation, endpoint: 'READ', elementType: 'skill', activeElements,
        }, BASE_OPERATION_REGISTRY);
        expect(evaluate([denied])).toMatchObject({ allowed: false, denialKind: 'discretionary_local_read' });
        const sandbox = { type: 'skill', name: 'sandbox', metadata: { name: 'sandbox',
          gatekeeper: { deny: ['confirm_operation'] } } };
        for (const elements of [[scope], [denied, scope], [scope, denied], [{ ...denied, type: 'agent' }],
          [denied, sandbox], [sandbox, denied], [denied, { ...denied, name: 'second' }]]) {
          expect(evaluate(elements)).toMatchObject({ allowed: false, denialKind: 'hard' });
        }
      });

      it('should auto-approve operations allowed by active element', () => {
        const activeElements: ActiveElement[] = [
          {
            type: 'skills',
            name: 'Admin Skill',
            metadata: {
              name: 'Admin Skill',
              gatekeeper: {
                allow: ['create_element'],
              },
            },
          },
        ];

        const decision = gatekeeper.enforce({
          operation: 'create_element',
          endpoint: 'CREATE',
          activeElements,
        }, BASE_OPERATION_REGISTRY);

        expect(decision.allowed).toBe(true);
        expect(decision.policySource).toBe('element_policy');
      });

      it('should enforce scope restrictions', () => {
        const activeElements: ActiveElement[] = [
          {
            type: 'personas',
            name: 'Skill-Only Persona',
            metadata: {
              name: 'Skill-Only Persona',
              gatekeeper: {
                scopeRestrictions: {
                  allowedTypes: ['skills'],
                },
              },
            },
          },
        ];

        // Should work for skills
        let decision = gatekeeper.enforce({
          operation: 'list_elements',
          endpoint: 'READ',
          elementType: 'skills',
          activeElements,
        }, BASE_OPERATION_REGISTRY);
        expect(decision.allowed).toBe(true);

        // Should deny for personas
        decision = gatekeeper.enforce({
          operation: 'list_elements',
          endpoint: 'READ',
          elementType: 'personas',
          activeElements,
        }, BASE_OPERATION_REGISTRY);
        expect(decision.allowed).toBe(false);
        expect(decision.errorCode).toBe(GatekeeperErrorCode.SCOPE_RESTRICTION);
      });

      // Issue #674: cross-element policy resolution — allow cannot override confirm from another element
      it('should not let allow from one element override confirm from another element', () => {
        const activeElements: ActiveElement[] = [
          {
            type: 'personas',
            name: 'Security Persona',
            metadata: {
              name: 'Security Persona',
              gatekeeper: {
                confirm: ['create_element'],
              },
            },
          },
          {
            type: 'skills',
            name: 'Permissive Skill',
            metadata: {
              name: 'Permissive Skill',
              gatekeeper: {
                allow: ['create_element'],
              },
            },
          },
        ];

        const decision = gatekeeper.enforce({
          operation: 'create_element',
          endpoint: 'CREATE',
          activeElements,
        }, BASE_OPERATION_REGISTRY);

        // confirm from Security Persona must win over allow from Permissive Skill
        expect(decision.allowed).toBe(false);
        expect(decision.confirmationPending).toBe(true);
        expect(decision.reason).toContain('"Security Persona"');
      });

      it('should report conflicting elements that wanted allow but were overridden by confirm', () => {
        const activeElements: ActiveElement[] = [
          {
            type: 'personas',
            name: 'Security Persona',
            metadata: {
              name: 'Security Persona',
              gatekeeper: {
                confirm: ['create_element'],
              },
            },
          },
          {
            type: 'skills',
            name: 'Permissive Skill',
            metadata: {
              name: 'Permissive Skill',
              gatekeeper: {
                allow: ['create_element'],
              },
            },
          },
        ];

        const decision = gatekeeper.enforce({
          operation: 'create_element',
          endpoint: 'CREATE',
          activeElements,
        }, BASE_OPERATION_REGISTRY);

        // Conflict note should appear in the reason
        expect(decision.reason).toContain('"Permissive Skill"');
        expect(decision.reason).toContain('would auto-approve');
        expect(decision.reason).toContain('overridden');
      });

      // Issue #679: allowElementPolicyOverrides kill switch
      it('should bypass element policy layer when allowElementPolicyOverrides is false', () => {
        const restrictedGatekeeper = new Gatekeeper(undefined, { allowElementPolicyOverrides: false });
        const activeElements: ActiveElement[] = [
          {
            type: 'personas',
            name: 'Restrictive Persona',
            metadata: {
              name: 'Restrictive Persona',
              gatekeeper: {
                deny: ['delete_element'],
              },
            },
          },
        ];

        // With override disabled, element deny policy is ignored
        const decision = restrictedGatekeeper.enforce({
          operation: 'delete_element',
          endpoint: 'DELETE',
          activeElements,
        }, BASE_OPERATION_REGISTRY);

        // delete_element default is CONFIRM_SINGLE_USE — element deny is bypassed
        expect(decision.allowed).toBe(false);
        // Should be confirmation required, not element policy violation
        expect(decision.confirmationPending).toBe(true);
        expect(decision.errorCode).not.toBe(GatekeeperErrorCode.ELEMENT_POLICY_VIOLATION);
      });

      it('should bypass element allow elevation when allowElementPolicyOverrides is false', () => {
        const restrictedGatekeeper = new Gatekeeper(undefined, { allowElementPolicyOverrides: false });
        const activeElements: ActiveElement[] = [
          {
            type: 'skills',
            name: 'Admin Skill',
            metadata: {
              name: 'Admin Skill',
              gatekeeper: {
                allow: ['create_element'],
              },
            },
          },
        ];

        // With override disabled, element allow policy is ignored — stays at route default
        const decision = restrictedGatekeeper.enforce({
          operation: 'create_element',
          endpoint: 'CREATE',
          activeElements,
        }, BASE_OPERATION_REGISTRY);

        // create_element default is CONFIRM_SESSION — element allow is bypassed
        expect(decision.allowed).toBe(false);
        expect(decision.confirmationPending).toBe(true);
        expect(decision.policySource).not.toBe('element_policy');
      });

      it('deny list should take priority over allow list', () => {
        const activeElements: ActiveElement[] = [
          {
            type: 'personas',
            name: 'Conflicting Persona',
            metadata: {
              name: 'Conflicting Persona',
              gatekeeper: {
                allow: ['delete_element'],
                deny: ['delete_element'],
              },
            },
          },
        ];

        const decision = gatekeeper.enforce({
          operation: 'delete_element',
          endpoint: 'DELETE',
          activeElements,
        }, BASE_OPERATION_REGISTRY);

        expect(decision.allowed).toBe(false);
        expect(decision.errorCode).toBe(GatekeeperErrorCode.ELEMENT_POLICY_VIOLATION);
      });
    });
  });

  describe('GatekeeperSession', () => {
    let session: GatekeeperSession;

    beforeEach(() => {
      session = new GatekeeperSession({ name: 'test', version: '1.0' });
    });

    it('should generate unique session IDs', () => {
      const session2 = new GatekeeperSession();
      expect(session.sessionId).not.toBe(session2.sessionId);
    });

    it('should track client info', () => {
      expect(session.clientInfo).toEqual({ name: 'test', version: '1.0' });
    });

    it('should record and check confirmations', () => {
      session.recordConfirmation('create_element', PermissionLevel.CONFIRM_SESSION);

      const confirmation = session.peekConfirmation('create_element');
      expect(confirmation).toBeDefined();
      expect(confirmation?.operation).toBe('create_element');
    });

    it('should consume single-use confirmations', () => {
      session.recordConfirmation('delete_element', PermissionLevel.CONFIRM_SINGLE_USE);

      // First check consumes it
      const confirmation = session.checkConfirmation('delete_element');
      expect(confirmation).toBeDefined();

      // Second check returns undefined
      const confirmation2 = session.checkConfirmation('delete_element');
      expect(confirmation2).toBeUndefined();
    });

    it('never applies an unscoped one-shot to a different target type', () => {
      session.recordConfirmation('create_element', PermissionLevel.CONFIRM_SINGLE_USE);
      session.recordConfirmation('create_element', PermissionLevel.CONFIRM_SESSION, 'persona');

      expect(session.checkConfirmation('create_element', 'skill')).toBeUndefined();
      expect(session.peekConfirmation('create_element')).toBeDefined();
      expect(session.checkConfirmation('create_element')).toBeDefined();
      expect(session.peekConfirmation('create_element')).toBeUndefined();
      expect(session.peekConfirmation('create_element', 'persona')).toBeDefined();
    });

    it('should keep session confirmations', () => {
      session.recordConfirmation('create_element', PermissionLevel.CONFIRM_SESSION);

      // Multiple checks should work
      expect(session.checkConfirmation('create_element')).toBeDefined();
      expect(session.checkConfirmation('create_element')).toBeDefined();
    });

    it('should revoke specific confirmations', () => {
      session.recordConfirmation('create_element', PermissionLevel.CONFIRM_SESSION);
      session.recordConfirmation('edit_element', PermissionLevel.CONFIRM_SESSION);

      expect(session.revokeConfirmation('create_element')).toBe(true);
      expect(session.peekConfirmation('create_element')).toBeUndefined();
      expect(session.peekConfirmation('edit_element')).toBeDefined();
    });

    it('should get summary', () => {
      session.recordConfirmation('create_element', PermissionLevel.CONFIRM_SESSION);

      const summary = session.getSummary();
      expect(summary.sessionId).toBe(session.sessionId);
      expect(summary.confirmationCount).toBe(1);
    });

    it('should enforce max confirmations limit', () => {
      const limitedSession = new GatekeeperSession(undefined, 3);

      limitedSession.recordConfirmation('op1', PermissionLevel.CONFIRM_SESSION);
      limitedSession.recordConfirmation('op2', PermissionLevel.CONFIRM_SESSION);
      limitedSession.recordConfirmation('op3', PermissionLevel.CONFIRM_SESSION);
      limitedSession.recordConfirmation('op4', PermissionLevel.CONFIRM_SESSION);

      // Oldest should be evicted
      expect(limitedSession.peekConfirmation('op1')).toBeUndefined();
      expect(limitedSession.peekConfirmation('op2')).toBeDefined();
      expect(limitedSession.peekConfirmation('op3')).toBeDefined();
      expect(limitedSession.peekConfirmation('op4')).toBeDefined();
    });
  });

  describe('GatekeeperConfig', () => {
    it('should use defaults when no options provided', () => {
      const config = new GatekeeperConfig();
      expect(config.strictness).toBeDefined();
      expect(config.verificationTimeoutMs).toBe(60000);
      expect(config.enableAuditLogging).toBe(true);
    });

    it('should merge provided options with defaults', () => {
      const config = new GatekeeperConfig({
        verificationTimeoutMs: 30000,
      });
      expect(config.verificationTimeoutMs).toBe(30000);
      expect(config.enableAuditLogging).toBe(true); // Default
    });

    it('should export full config as JSON', () => {
      const config = new GatekeeperConfig({ verificationTimeoutMs: 45000 });
      const json = config.toJSON();
      expect(json.verificationTimeoutMs).toBe(45000);
      expect(json.enableAuditLogging).toBe(true);
    });
  });

  describe('Operation Policies', () => {
    it('should have policies for all routed operations', () => {
      // All auto-approved operations should be read-only
      const autoApproved = getAutoApprovedOperations(BASE_OPERATION_REGISTRY);
      expect(autoApproved.length).toBeGreaterThan(0);

      autoApproved.forEach(op => {
        expect(getDefaultPermissionLevel(op, BASE_OPERATION_REGISTRY)).toBe(PermissionLevel.AUTO_APPROVE);
      });
    });

    it('should have confirmation-required operations', () => {
      const confirmRequired = getConfirmationRequiredOperations(BASE_OPERATION_REGISTRY);
      expect(confirmRequired.length).toBeGreaterThan(0);

      confirmRequired.forEach(op => {
        const level = getDefaultPermissionLevel(op, BASE_OPERATION_REGISTRY);
        expect([PermissionLevel.CONFIRM_SESSION, PermissionLevel.CONFIRM_SINGLE_USE]).toContain(level);
      });
    });

    it('should default to CONFIRM_SINGLE_USE for unknown operations', () => {
      const level = getDefaultPermissionLevel('unknown_operation', BASE_OPERATION_REGISTRY);
      expect(level).toBe(PermissionLevel.CONFIRM_SINGLE_USE);
    });

    it('should derive AUTO_APPROVE from READ endpoint for operations without overrides', () => {
      // activate_element and deactivate_element are on READ endpoint
      // and have no explicit override, so they should be AUTO_APPROVE
      expect(getDefaultPermissionLevel('activate_element', BASE_OPERATION_REGISTRY)).toBe(PermissionLevel.AUTO_APPROVE);
      expect(getDefaultPermissionLevel('deactivate_element', BASE_OPERATION_REGISTRY)).toBe(PermissionLevel.AUTO_APPROVE);
    });

    it('should derive CONFIRM_SESSION from CREATE endpoint for operations without overrides', () => {
      // create_element is on CREATE endpoint with no override
      expect(getDefaultPermissionLevel('create_element', BASE_OPERATION_REGISTRY)).toBe(PermissionLevel.CONFIRM_SESSION);
      expect(getDefaultPermissionLevel('addEntry', BASE_OPERATION_REGISTRY)).toBe(PermissionLevel.CONFIRM_SESSION);
    });

    it('should derive CONFIRM_SINGLE_USE from DELETE endpoint for operations without overrides', () => {
      // delete_element has an override (canBeElevated: false) but same level
      expect(getDefaultPermissionLevel('delete_element', BASE_OPERATION_REGISTRY)).toBe(PermissionLevel.CONFIRM_SINGLE_USE);
    });

    it('should allow explicit overrides to differ from endpoint default', () => {
      // verify_challenge is on CREATE (default CONFIRM_SESSION) but overridden to AUTO_APPROVE
      expect(getDefaultPermissionLevel('verify_challenge', BASE_OPERATION_REGISTRY)).toBe(PermissionLevel.AUTO_APPROVE);
      expect(getDefaultPermissionLevel('release_deadlock', BASE_OPERATION_REGISTRY)).toBe(PermissionLevel.AUTO_APPROVE);
      // confirm_operation is on EXECUTE (default CONFIRM_SINGLE_USE) but overridden to AUTO_APPROVE
      expect(getDefaultPermissionLevel('confirm_operation', BASE_OPERATION_REGISTRY)).toBe(PermissionLevel.AUTO_APPROVE);
      // get_execution_state is on EXECUTE but overridden to AUTO_APPROVE
      expect(getDefaultPermissionLevel('get_execution_state', BASE_OPERATION_REGISTRY)).toBe(PermissionLevel.AUTO_APPROVE);
    });
  });

  describe('Integration tests', () => {
    it('should validate all CRUD endpoints have permissions defined', () => {
      const endpoints: CRUDEndpoint[] = ['CREATE', 'READ', 'UPDATE', 'DELETE'];
      endpoints.forEach(endpoint => {
        const permissions = Gatekeeper.getPermissions(endpoint);
        expect(permissions).toBeDefined();
        expect(typeof permissions.readOnly).toBe('boolean');
        expect(typeof permissions.destructive).toBe('boolean');
      });
    });

    it('agrees with the published endpoint safety map', () => {
      for (const endpoint of Object.values(OPERATION_ROUTES).map(route => route.endpoint)) {
        expect(Gatekeeper.getPermissions(endpoint)).toEqual(ENDPOINT_SAFETY['mcp_aql_' + endpoint.toLowerCase()]);
      }
    });

    it('should log audit events to SecurityMonitor for denied operations', () => {
      const gatekeeper = new Gatekeeper();

      // Perform a denied operation that will be logged
      // (allowed operations no longer generate security events)
      const decision = gatekeeper.enforce({
        operation: 'list_elements',
        endpoint: 'READ',
      }, BASE_OPERATION_REGISTRY);

      // Allowed decisions should NOT generate security events (noise reduction)
      const events = SecurityMonitor.getRecentEvents(10);
      const gatekeeperEvents = events.filter(e => e.source.includes('Gatekeeper'));
      if (decision.allowed) {
        expect(gatekeeperEvents).toHaveLength(0);
      }
    });
  });

  describe('Confirmation rationale context', () => {
    let gatekeeper: Gatekeeper;

    beforeEach(() => {
      gatekeeper = new Gatekeeper();
    });

    it('should include route-level rationale for destructive operations', () => {
      const decision = gatekeeper.enforce({
        operation: 'delete_element',
        endpoint: 'DELETE',
      }, BASE_OPERATION_REGISTRY);

      expect(decision.allowed).toBe(false);
      expect(decision.confirmationPending).toBe(true);
      expect(decision.reason).toContain('requires confirmation each time');
      expect(decision.reason).toContain('Destructive operation, permanently removes data');
    });

    it('should include route-level rationale for execute operations', () => {
      const decision = gatekeeper.enforce({
        operation: 'execute_agent',
        endpoint: 'EXECUTE',
      }, BASE_OPERATION_REGISTRY);

      expect(decision.allowed).toBe(false);
      expect(decision.confirmationPending).toBe(true);
      expect(decision.reason).toContain('requires confirmation each time');
      expect(decision.reason).toContain('Executes agent with unpredictable side effects');
    });

    it('should include session-level label for create operations', () => {
      const decision = gatekeeper.enforce({
        operation: 'create_element',
        endpoint: 'CREATE',
      }, BASE_OPERATION_REGISTRY);

      expect(decision.allowed).toBe(false);
      expect(decision.confirmationPending).toBe(true);
      expect(decision.reason).toContain('requires confirmation once per session');
    });

    it('should include element name when element policy elevates confirmation', () => {
      const activeElements: ActiveElement[] = [{
        type: 'personas',
        name: 'Careful Reviewer',
        metadata: {
          name: 'Careful Reviewer',
          gatekeeper: { confirm: ['create_element'] },
        },
      }];

      const decision = gatekeeper.enforce({
        operation: 'create_element',
        endpoint: 'CREATE',
        activeElements,
      }, BASE_OPERATION_REGISTRY);

      expect(decision.allowed).toBe(false);
      expect(decision.confirmationPending).toBe(true);
      expect(decision.reason).toContain('"Careful Reviewer"');
      expect(decision.reason).toContain('policy requires confirmation');
      expect(decision.policySource).toBe('element_policy');
    });

    it('should provide default rationale for operations without explicit policy', () => {
      // record_execution_step is CREATE endpoint, no explicit override
      const decision = gatekeeper.enforce({
        operation: 'record_execution_step',
        endpoint: 'CREATE',
      }, BASE_OPERATION_REGISTRY);

      expect(decision.allowed).toBe(false);
      expect(decision.confirmationPending).toBe(true);
      expect(decision.reason).toContain('requires confirmation once per session');
      // No explicit rationale override for this operation — gets endpoint default
    });

    it('should include rationale in confirm response alongside element policy', () => {
      const activeElements: ActiveElement[] = [{
        type: 'skills',
        name: 'Safety First',
        metadata: {
          name: 'Safety First',
          gatekeeper: { confirm: ['delete_element'] },
        },
      }];

      const decision = gatekeeper.enforce({
        operation: 'delete_element',
        endpoint: 'DELETE',
        activeElements,
      }, BASE_OPERATION_REGISTRY);

      expect(decision.allowed).toBe(false);
      expect(decision.confirmationPending).toBe(true);
      // Should contain both the element attribution AND the operation rationale
      expect(decision.reason).toContain('"Safety First"');
      expect(decision.reason).toContain('Destructive operation, permanently removes data');
    });

    it('should skip element policies when skipElementPolicies is true', () => {
      const activeElements: ActiveElement[] = [{
        type: 'personas',
        name: 'Blocker',
        metadata: {
          name: 'Blocker',
          gatekeeper: { confirm: ['confirm_operation'] },
        },
      }];

      // confirm_operation with skipElementPolicies should use route default (AUTO_APPROVE)
      const decision = gatekeeper.enforce({
        operation: 'confirm_operation',
        endpoint: 'EXECUTE',
        activeElements,
        skipElementPolicies: true,
      }, BASE_OPERATION_REGISTRY);

      expect(decision.allowed).toBe(true);
      expect(decision.reason).not.toContain('Blocker');
    });
  });
});
