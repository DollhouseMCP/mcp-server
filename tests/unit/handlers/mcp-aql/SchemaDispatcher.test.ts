/**
 * Unit tests for SchemaDispatcher
 *
 * Tests the schema-driven dispatch mechanism including:
 * - Operation routing to handlers
 * - Parameter validation
 * - Argument building
 * - Error handling
 */

import { BASE_OPERATION_REGISTRY, type OperationRegistry } from '../../../../src/handlers/mcp-aql/OperationRegistry.js';
import { jest } from '@jest/globals';
import { SchemaDispatcher, __test__ } from '../../../../src/handlers/mcp-aql/SchemaDispatcher.js';
import type { HandlerRegistry } from '../../../../src/handlers/mcp-aql/MCPAQLHandler.js';
import type { OperationInput } from '../../../../src/handlers/mcp-aql/types.js';
import type { IntegrationInvocationContext } from '../../../../src/security/IntegrationEntryPoint.js';

const { getNestedValue, SAFE_PATH_PATTERN, FORBIDDEN_PATHS } = __test__;

/** Every dispatch in this file runs as an mcp_aql_execute call. */
const DISPATCH_CONTEXT: IntegrationInvocationContext = { entry_point: 'mcp_aql_execute' };
const dispatch = (
  operation: string,
  params: Record<string, unknown>,
  registry: HandlerRegistry,
  input: OperationInput | undefined,
  operations: OperationRegistry,
) => SchemaDispatcher.dispatch(operation, params, registry, input, operations, DISPATCH_CONTEXT);

describe('SchemaDispatcher', () => {
  // Mock handlers for testing
  const mockCollectionHandler = {
    browseCollection: jest.fn().mockResolvedValue({ items: [] }),
    searchCollection: jest.fn().mockResolvedValue({ results: [] }),
    searchCollectionEnhanced: jest.fn().mockResolvedValue({ results: [] }),
    getCollectionContent: jest.fn().mockResolvedValue({ content: 'test' }),
    getCollectionCacheHealth: jest.fn().mockResolvedValue({ healthy: true }),
    installContent: jest.fn().mockResolvedValue({ installed: true }),
    submitContent: jest.fn().mockResolvedValue({ submitted: true }),
  };

  const mockAuthHandler = {
    setupGitHubAuth: jest.fn().mockResolvedValue({ url: 'https://github.com' }),
    checkGitHubAuth: jest.fn().mockResolvedValue({ authenticated: true }),
    clearGitHubAuth: jest.fn().mockResolvedValue({ cleared: true }),
    configureOAuth: jest.fn().mockResolvedValue({ configured: true }),
    getOAuthHelperStatus: jest.fn().mockResolvedValue({ status: 'running' }),
  };

  const mockEnhancedIndexHandler = {
    findSimilarElements: jest.fn().mockResolvedValue({ similar: [] }),
    getElementRelationships: jest.fn().mockResolvedValue({ relationships: [] }),
    searchByVerb: jest.fn().mockResolvedValue({ results: [] }),
    getRelationshipStats: jest.fn().mockResolvedValue({ stats: {} }),
  };

  const mockTemplateRenderer = {
    render: jest.fn().mockResolvedValue('rendered content'),
  };

  const mockPersonaHandler = {
    importPersona: jest.fn().mockResolvedValue({ imported: true }),
  };

  const mockConfigHandler = {
    handleConfigOperation: jest.fn().mockResolvedValue({ config: {} }),
  };

  const mockBuildInfoService = {
    getBuildInfo: jest.fn().mockResolvedValue({ version: '1.0.0' }),
    formatBuildInfo: jest.fn().mockReturnValue('Build Info: 1.0.0'),
  };

  const mockRegistry: HandlerRegistry = {
    elementCRUD: {} as any,
    memoryManager: {} as any,
    agentManager: {} as any,
    templateRenderer: mockTemplateRenderer as any,
    elementQueryService: {} as any,
    portfolioManager: {} as any,
    collectionHandler: mockCollectionHandler as any,
    authHandler: mockAuthHandler as any,
    enhancedIndexHandler: mockEnhancedIndexHandler as any,
    personaHandler: mockPersonaHandler as any,
    configHandler: mockConfigHandler as any,
    buildInfoService: mockBuildInfoService as any,
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('canDispatch()', () => {
    it('should return true for schema-driven operations', () => {
      expect(SchemaDispatcher.canDispatch('browse_collection', BASE_OPERATION_REGISTRY)).toBe(true);
      expect(SchemaDispatcher.canDispatch('setup_github_auth', BASE_OPERATION_REGISTRY)).toBe(true);
      expect(SchemaDispatcher.canDispatch('render', BASE_OPERATION_REGISTRY)).toBe(true);
      expect(SchemaDispatcher.canDispatch('introspect', BASE_OPERATION_REGISTRY)).toBe(true);
    });

    it('should return false for legacy operations', () => {
      // Legacy operations not yet migrated to schema
      expect(SchemaDispatcher.canDispatch('execute_agent', BASE_OPERATION_REGISTRY)).toBe(false);
      expect(SchemaDispatcher.canDispatch('addEntry', BASE_OPERATION_REGISTRY)).toBe(false);
      expect(SchemaDispatcher.canDispatch('activate_element', BASE_OPERATION_REGISTRY)).toBe(false);
    });

    it('should return true for ElementCRUD operations (Issue #251)', () => {
      // ElementCRUD operations are now schema-driven
      expect(SchemaDispatcher.canDispatch('create_element', BASE_OPERATION_REGISTRY)).toBe(true);
      expect(SchemaDispatcher.canDispatch('list_elements', BASE_OPERATION_REGISTRY)).toBe(true);
      expect(SchemaDispatcher.canDispatch('get_element', BASE_OPERATION_REGISTRY)).toBe(true);
      expect(SchemaDispatcher.canDispatch('edit_element', BASE_OPERATION_REGISTRY)).toBe(true);
      expect(SchemaDispatcher.canDispatch('delete_element', BASE_OPERATION_REGISTRY)).toBe(true);
    });
  });

  describe('dispatch() - Collection operations', () => {
    it('should dispatch browse_collection', async () => {
      await dispatch(
        'browse_collection',
        { section: 'skills', type: 'productivity' },
        mockRegistry, undefined, BASE_OPERATION_REGISTRY
      );

      expect(mockCollectionHandler.browseCollection).toHaveBeenCalledWith(
        'skills',
        'productivity'
      );
    });

    it('should dispatch search_collection', async () => {
      await dispatch(
        'search_collection',
        { query: 'test' },
        mockRegistry, undefined, BASE_OPERATION_REGISTRY
      );

      expect(mockCollectionHandler.searchCollection).toHaveBeenCalledWith('test');
    });

    it('should dispatch search_collection_enhanced with spread args', async () => {
      await dispatch(
        'search_collection_enhanced',
        { query: 'test', limit: 10 },
        mockRegistry, undefined, BASE_OPERATION_REGISTRY
      );

      expect(mockCollectionHandler.searchCollectionEnhanced).toHaveBeenCalledWith(
        'test',
        { query: 'test', limit: 10 }
      );
    });

    it('should dispatch get_collection_cache_health with no args', async () => {
      await dispatch(
        'get_collection_cache_health',
        {},
        mockRegistry, undefined, BASE_OPERATION_REGISTRY
      );

      expect(mockCollectionHandler.getCollectionCacheHealth).toHaveBeenCalled();
    });
  });

  describe('dispatch() - Auth operations', () => {
    it('should dispatch setup_github_auth', async () => {
      await dispatch(
        'setup_github_auth',
        {},
        mockRegistry, undefined, BASE_OPERATION_REGISTRY
      );

      expect(mockAuthHandler.setupGitHubAuth).toHaveBeenCalled();
    });

    it('should dispatch check_github_auth', async () => {
      await dispatch(
        'check_github_auth',
        {},
        mockRegistry, undefined, BASE_OPERATION_REGISTRY
      );

      expect(mockAuthHandler.checkGitHubAuth).toHaveBeenCalled();
    });

    it('should dispatch configure_oauth with client_id', async () => {
      await dispatch(
        'configure_oauth',
        { client_id: 'test-client-id' },
        mockRegistry, undefined, BASE_OPERATION_REGISTRY
      );

      expect(mockAuthHandler.configureOAuth).toHaveBeenCalledWith('test-client-id');
    });
  });

  describe('dispatch() - Enhanced Index operations', () => {
    it('should dispatch find_similar_elements with mapped params', async () => {
      await dispatch(
        'find_similar_elements',
        { element_name: 'TestPersona', element_type: 'persona', limit: 5 },
        mockRegistry, undefined, BASE_OPERATION_REGISTRY
      );

      expect(mockEnhancedIndexHandler.findSimilarElements).toHaveBeenCalledWith({
        elementName: 'TestPersona',
        elementType: 'persona',
        limit: 5,
        threshold: 0.5, // default value
      });
    });

    it('should dispatch search_by_verb with default limit', async () => {
      await dispatch(
        'search_by_verb',
        { verb: 'create' },
        mockRegistry, undefined, BASE_OPERATION_REGISTRY
      );

      expect(mockEnhancedIndexHandler.searchByVerb).toHaveBeenCalledWith({
        verb: 'create',
        limit: 20, // default value
      });
    });
  });

  describe('dispatch() - Template operations', () => {
    it('should dispatch render', async () => {
      // Issue #290: Use element_name for consistency
      await dispatch(
        'render',
        { element_name: 'TestTemplate', variables: { foo: 'bar' } },
        mockRegistry, undefined, BASE_OPERATION_REGISTRY
      );

      expect(mockTemplateRenderer.render).toHaveBeenCalledWith(
        'TestTemplate',
        { foo: 'bar' },
        undefined,
        undefined
      );
    });
  });

  describe('dispatch() - Persona operations', () => {
    it('should dispatch import_persona', async () => {
      await dispatch(
        'import_persona',
        { source: '/path/to/persona.md', overwrite: true },
        mockRegistry, undefined, BASE_OPERATION_REGISTRY
      );

      expect(mockPersonaHandler.importPersona).toHaveBeenCalledWith(
        '/path/to/persona.md',
        true
      );
    });
  });

  describe('dispatch() - Config operations', () => {
    it.each([
      ['autoLoad.memories', ['first', 'second']],
      ['elements.auto_activate.skills', ['example']],
      ['sync.privacy.excluded_patterns', ['private/*']],
      ['display.indicator.style', 'minimal'],
      ['autoLoad.enabled', true],
      ['example.number', 12],
      ['example.object', { enabled: true }],
    ] as const)('passes the native value for %s to configuration validation', async (setting, value) => {
      const params = { action: 'set', setting, value };
      await dispatch('dollhouse_config', params, mockRegistry, undefined, BASE_OPERATION_REGISTRY);
      expect(mockConfigHandler.handleConfigOperation).toHaveBeenCalledWith(params);
    });

    it('should dispatch dollhouse_config', async () => {
      await dispatch(
        'dollhouse_config',
        { action: 'get', setting: 'debug' },
        mockRegistry, undefined, BASE_OPERATION_REGISTRY
      );

      expect(mockConfigHandler.handleConfigOperation).toHaveBeenCalledWith({
        action: 'get',
        setting: 'debug',
      });
    });

    it('should dispatch get_build_info', async () => {
      const result = await dispatch(
        'get_build_info',
        {},
        mockRegistry, undefined, BASE_OPERATION_REGISTRY
      );

      expect(mockBuildInfoService.getBuildInfo).toHaveBeenCalled();
      expect(mockBuildInfoService.formatBuildInfo).toHaveBeenCalled();
      expect(result).toEqual({
        structuredContent: { version: '1.0.0' },
        content: [{ type: 'text', text: 'Build Info: 1.0.0' }],
      });
    });
  });

  describe('dispatch() - Introspection', () => {
    it('should dispatch introspect', async () => {
      const result = await dispatch(
        'introspect',
        { query: 'operations' },
        mockRegistry, undefined, BASE_OPERATION_REGISTRY
      );

      // Introspect returns operation list
      expect(result).toBeDefined();
      expect(typeof result).toBe('object');
    });
  });

  describe('dispatch() - Error handling', () => {
    it('should throw for unknown operations', async () => {
      await expect(
        dispatch('nonexistent', {}, mockRegistry, undefined, BASE_OPERATION_REGISTRY)
      ).rejects.toThrow("No schema definition found for operation 'nonexistent'");
    });

    it('should throw for missing required params', async () => {
      await expect(
        dispatch('search_collection', {}, mockRegistry, undefined, BASE_OPERATION_REGISTRY)
      ).rejects.toThrow("Missing required parameter 'query' for operation 'search_collection'");
    });

    it('should throw for missing handler', async () => {
      const registryWithoutCollection = {
        ...mockRegistry,
        collectionHandler: undefined,
      };

      await expect(
        dispatch('browse_collection', {}, registryWithoutCollection, undefined, BASE_OPERATION_REGISTRY)
      ).rejects.toThrow('CollectionHandler operations not available');
    });
  });

  describe('dispatch() - ElementCRUD input normalization (Issue #251)', () => {
    const mockElementCRUD = {
      createElement: jest.fn().mockResolvedValue({ name: 'TestElement', type: 'persona' }),
      listElements: jest.fn().mockResolvedValue([]),
      getElementDetails: jest.fn().mockResolvedValue({ name: 'TestElement' }),
      editElement: jest.fn().mockResolvedValue({ edited: true }),
      validateElement: jest.fn().mockResolvedValue({ valid: true }),
      deleteElement: jest.fn().mockResolvedValue({ deleted: true }),
    };

    const registryWithElementCRUD = {
      ...mockRegistry,
      elementCRUD: mockElementCRUD as any,
    };

    beforeEach(() => {
      jest.clearAllMocks();
    });

    it('should resolve type from input.elementType when params.element_type is missing', async () => {
      await dispatch(
        'create_element',
        { element_name: 'TestPersona', description: 'A test persona' },
        registryWithElementCRUD,
        { operation: 'create_element', elementType: 'persona', params: {} }, BASE_OPERATION_REGISTRY
      );

      // Issue #290: mapTo converts element_name->elementName, element_type->elementType
      expect(mockElementCRUD.createElement).toHaveBeenCalledWith(
        expect.objectContaining({
          elementName: 'TestPersona',
          elementType: 'persona',
          description: 'A test persona',
        }),
        'typed'
      );
    });

    it('should resolve type from params.type when input.elementType is missing', async () => {
      await dispatch(
        'create_element',
        { element_name: 'TestSkill', element_type: 'skill', description: 'A test skill' },
        registryWithElementCRUD,
        { operation: 'create_element', params: { element_type: 'skill' } }, BASE_OPERATION_REGISTRY
      );

      // Issue #290: mapTo converts element_name->elementName, element_type->elementType
      expect(mockElementCRUD.createElement).toHaveBeenCalledWith(
        expect.objectContaining({
          elementName: 'TestSkill',
          elementType: 'skill',
          description: 'A test skill',
        }),
        'typed'
      );
    });

    it('should prefer input.elementType over params.element_type (source order)', async () => {
      await dispatch(
        'create_element',
        { element_name: 'TestElement', element_type: 'template', description: 'Test' },
        registryWithElementCRUD,
        { operation: 'create_element', elementType: 'persona', params: { element_type: 'template' } }, BASE_OPERATION_REGISTRY
      );

      // input.elementType is checked first in sources array
      expect(mockElementCRUD.createElement).toHaveBeenCalledWith(
        expect.objectContaining({
          elementType: 'persona',
        }),
        'typed'
      );
    });

    it('should handle list_elements with type from input', async () => {
      await dispatch(
        'list_elements',
        {},
        registryWithElementCRUD,
        { operation: 'list_elements', elementType: 'skill', params: {} }, BASE_OPERATION_REGISTRY
      );

      // typeWithParams argBuilder passes (type, fullParams)
      expect(mockElementCRUD.listElements).toHaveBeenCalledWith('skill', {});
    });

    it('should handle get_element with type from input', async () => {
      await dispatch(
        'get_element',
        { element_name: 'MyPersona' },
        registryWithElementCRUD,
        { operation: 'get_element', elementType: 'persona', params: {} }, BASE_OPERATION_REGISTRY
      );

      expect(mockElementCRUD.getElementDetails).toHaveBeenCalledWith('MyPersona', 'persona');
    });

    it('should handle edit_element with namedWithType argBuilder', async () => {
      await dispatch(
        'edit_element',
        { element_name: 'MyPersona', input: { description: 'Updated description' } },
        registryWithElementCRUD,
        { operation: 'edit_element', elementType: 'persona', params: {} }, BASE_OPERATION_REGISTRY
      );

      // Issue #290: mapTo converts element_name->elementName, element_type->elementType
      expect(mockElementCRUD.editElement).toHaveBeenCalledWith(
        expect.objectContaining({
          elementName: 'MyPersona',
          elementType: 'persona',
          input: { description: 'Updated description' },
        }), 'typed'
      );
    });

    it('should merge top-level template variables into metadata on create_element', async () => {
      await dispatch(
        'create_element',
        {
          element_name: 'RenderTemplate',
          description: 'A renderable template',
          content: 'Hello {{name}}',
          variables: [{ name: 'name', type: 'string', required: true }],
        },
        registryWithElementCRUD,
        { operation: 'create_element', elementType: 'template', params: {} }, BASE_OPERATION_REGISTRY
      );

      expect(mockElementCRUD.createElement).toHaveBeenCalledWith(
        expect.objectContaining({
          elementName: 'RenderTemplate',
          elementType: 'template',
          metadata: {
            variables: [{ name: 'name', type: 'string', required: true }],
          },
        }),
        'typed'
      );
    });

    it('should ignore non-array top-level template variables on create_element', async () => {
      await dispatch(
        'create_element',
        {
          element_name: 'RenderTemplate',
          description: 'A renderable template',
          content: 'Hello {{name}}',
          variables: 'name',
        },
        registryWithElementCRUD,
        { operation: 'create_element', elementType: 'template', params: {} }, BASE_OPERATION_REGISTRY
      );

      expect(mockElementCRUD.createElement).toHaveBeenCalledWith(
        expect.objectContaining({
          elementName: 'RenderTemplate',
          elementType: 'template',
        }),
        'typed'
      );
      expect(mockElementCRUD.createElement).not.toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({
            variables: 'name',
          }),
        }),
        'typed'
      );
    });

    it('should throw if type cannot be resolved from any source', async () => {
      await expect(
        dispatch(
          'create_element',
          { element_name: 'NoType', description: 'Missing type' },
          registryWithElementCRUD,
          { operation: 'create_element', params: {} }, BASE_OPERATION_REGISTRY
        )
      ).rejects.toThrow("Missing required parameter 'element_type'");
    });

    describe('Security - Path validation', () => {
      it('should validate paths and handle valid schema sources', async () => {
        // The schema uses predefined safe paths like 'input.elementType' and 'params.element_type'
        // This test verifies that valid paths work correctly
        const validInput = {
          operation: 'list_elements',
          elementType: 'persona',
          params: { element_type: 'persona' },
        };

        await dispatch(
          'list_elements',
          { element_type: 'persona' },
          registryWithElementCRUD,
          validInput, BASE_OPERATION_REGISTRY
        );

        // Verify the handler was called (paths validated internally)
        expect(mockElementCRUD.listElements).toHaveBeenCalled();
      });

      it('should use validated source resolution for create_element', async () => {
        // Valid paths should work - tests the path validation in getNestedValue
        const validInput = {
          operation: 'create_element',
          elementType: 'persona',
          params: { element_name: 'test', description: 'Test', element_type: 'persona' },
        };

        await dispatch(
          'create_element',
          { element_name: 'test', description: 'Test' },
          registryWithElementCRUD,
          validInput, BASE_OPERATION_REGISTRY
        );

        expect(mockElementCRUD.createElement).toHaveBeenCalled();
      });
    });
  });

  describe('dispatch() - element import and export contracts', () => {
    const mockElementCRUD = {
      getElementDetails: jest.fn(),
      createElement: jest.fn(),
    };
    const registryWithElementCRUD = {
      ...mockRegistry,
      elementCRUD: mockElementCRUD as any,
    };

    beforeEach(() => {
      jest.clearAllMocks();
      mockElementCRUD.getElementDetails.mockResolvedValue({
        metadata: { name: 'portable-persona', description: 'Portable' },
        content: 'Portable content',
      });
      mockElementCRUD.createElement.mockResolvedValue({ created: true });
    });

    it('uses the schema-provided JSON default when exporting', async () => {
      const result = await dispatch(
        'export_element',
        { element_name: 'portable-persona', element_type: 'persona' },
        registryWithElementCRUD, undefined, BASE_OPERATION_REGISTRY
      );

      expect(mockElementCRUD.getElementDetails).toHaveBeenCalledWith('portable-persona', 'persona');
      expect(result).toEqual(expect.objectContaining({
        elementName: 'portable-persona',
        elementType: 'persona',
        format: 'json',
      }));
    });

    it('creates an imported element when the storage lookup reports not found', async () => {
      mockElementCRUD.getElementDetails.mockRejectedValue(new Error('Persona not found'));
      const data = {
        exportVersion: '1.0',
        elementType: 'personas',
        elementName: 'imported-persona',
        format: 'json',
        data: {
          name: 'imported-persona',
          description: 'Imported',
          content: 'Imported content',
        },
      };

      await dispatch('import_element', { data }, registryWithElementCRUD, undefined, BASE_OPERATION_REGISTRY);

      expect(mockElementCRUD.createElement).toHaveBeenCalledWith({
        name: 'imported-persona',
        type: 'personas',
        description: 'Imported',
        content: 'Imported content',
        instructions: undefined,
        metadata: undefined,
      }, 'typed', 'import');
    });

    it('rejects an existing imported element when overwrite is false', async () => {
      const data = {
        exportVersion: '1.0',
        elementType: 'personas',
        elementName: 'existing-persona',
        format: 'json',
        data: { name: 'existing-persona', description: 'Duplicate' },
      };

      await expect(
        dispatch('import_element', { data, overwrite: false }, registryWithElementCRUD, undefined, BASE_OPERATION_REGISTRY)
      ).rejects.toThrow("Element 'existing-persona' already exists. Use overwrite: true to replace.");
      expect(mockElementCRUD.createElement).not.toHaveBeenCalled();
    });
  });

  describe('dispatch() - Portfolio paramStyle conversion (Issue #252)', () => {
    const mockPortfolioHandler = {
      portfolioStatus: jest.fn().mockResolvedValue({ status: 'ok' }),
      initPortfolio: jest.fn().mockResolvedValue({ initialized: true }),
      portfolioConfig: jest.fn().mockResolvedValue({ configured: true }),
      syncPortfolio: jest.fn().mockResolvedValue({ synced: true }),
      searchPortfolio: jest.fn().mockResolvedValue({ results: [] }),
      searchAll: jest.fn().mockResolvedValue({ results: [] }),
    };

    const mockSyncHandler = {
      handleSyncOperation: jest.fn().mockResolvedValue({ completed: true }),
    };

    const registryWithPortfolio = {
      ...mockRegistry,
      portfolioHandler: mockPortfolioHandler as any,
      syncHandler: mockSyncHandler as any,
    };

    beforeEach(() => {
      jest.clearAllMocks();
    });

    it('should convert snake_case params to camelCase', async () => {
      await dispatch(
        'sync_portfolio',
        { direction: 'push', dry_run: true, confirm_deletions: false },
        registryWithPortfolio, undefined, BASE_OPERATION_REGISTRY
      );

      expect(mockPortfolioHandler.syncPortfolio).toHaveBeenCalledWith(
        expect.objectContaining({
          direction: 'push',
          dryRun: true,
          confirmDeletions: false,
        })
      );
    });

    it('should apply default values during conversion', async () => {
      await dispatch(
        'sync_portfolio',
        { direction: 'pull' },
        registryWithPortfolio, undefined, BASE_OPERATION_REGISTRY
      );

      expect(mockPortfolioHandler.syncPortfolio).toHaveBeenCalledWith(
        expect.objectContaining({
          direction: 'pull',
          force: false,
          dryRun: false,
        })
      );
    });

    it('should respect mapTo override over paramStyle', async () => {
      await dispatch(
        'search_portfolio',
        { query: 'test', type: 'persona', fuzzy_match: true },
        registryWithPortfolio, undefined, BASE_OPERATION_REGISTRY
      );

      // 'type' should map to 'elementType' (explicit mapTo)
      // 'fuzzy_match' should convert to 'fuzzyMatch' (paramStyle)
      expect(mockPortfolioHandler.searchPortfolio).toHaveBeenCalledWith(
        expect.objectContaining({
          query: 'test',
          elementType: 'persona',
          fuzzyMatch: true,
        })
      );
    });

    it('should handle search_all with multiple snake_case params', async () => {
      await dispatch(
        'search_all',
        { query: 'test', page_size: 20, sort_by: 'name' },
        registryWithPortfolio, undefined, BASE_OPERATION_REGISTRY
      );

      expect(mockPortfolioHandler.searchAll).toHaveBeenCalledWith(
        expect.objectContaining({
          query: 'test',
          pageSize: 20,
          sortBy: 'name',
        })
      );
    });

    it('validates fields as a string or an array containing only strings', async () => {
      await dispatch(
        'search_portfolio',
        { query: 'test', fields: 'minimal' },
        registryWithPortfolio, undefined, BASE_OPERATION_REGISTRY
      );
      await dispatch(
        'search_portfolio',
        { query: 'test', fields: ['element_name', 'description'] },
        registryWithPortfolio, undefined, BASE_OPERATION_REGISTRY
      );

      await expect(dispatch(
        'search_portfolio',
        { query: 'test', fields: ['element_name', 42] },
        registryWithPortfolio, undefined, BASE_OPERATION_REGISTRY
      )).rejects.toThrow(
        "Parameter 'fields' for operation 'search_portfolio' must be a string or string array, got array"
      );
    });

    it('should handle init_portfolio with snake_case params', async () => {
      await dispatch(
        'init_portfolio',
        { repository_name: 'my-portfolio', private: true, description: 'My notes' },
        registryWithPortfolio, undefined, BASE_OPERATION_REGISTRY
      );

      expect(mockPortfolioHandler.initPortfolio).toHaveBeenCalledWith(
        expect.objectContaining({
          repositoryName: 'my-portfolio',
          private: true,
          description: 'My notes',
        })
      );
    });

    it('should dispatch portfolio_element_manager to syncHandler', async () => {
      await dispatch(
        'portfolio_element_manager',
        { operation: 'download', element_name: 'TestPersona', element_type: 'persona' },
        registryWithPortfolio, undefined, BASE_OPERATION_REGISTRY
      );

      expect(mockSyncHandler.handleSyncOperation).toHaveBeenCalledWith(
        expect.objectContaining({
          operation: 'download',
          element_name: 'TestPersona',
          element_type: 'persona',
        })
      );
    });
  });

  /**
   * Issue #134 - Agent V2 field merging
   * Tests that V2 fields passed at top level are merged into metadata
   */
  describe('dispatch() - Agent V2 field merging (Issue #134)', () => {
    const TEST_AGENT_DESCRIPTION = 'A test agent';
    const mockElementCRUD = {
      createElement: jest.fn().mockResolvedValue({ name: 'TestAgent', type: 'agent' }),
      listElements: jest.fn().mockResolvedValue([]),
      getElementDetails: jest.fn().mockResolvedValue({ name: 'TestAgent' }),
      editElement: jest.fn().mockResolvedValue({ edited: true }),
      validateElement: jest.fn().mockResolvedValue({ valid: true }),
      deleteElement: jest.fn().mockResolvedValue({ deleted: true }),
    };

    const registryWithElementCRUD = {
      ...mockRegistry,
      elementCRUD: mockElementCRUD as any,
    };

    beforeEach(() => {
      jest.clearAllMocks();
    });

    it('should merge systemPrompt from top level into metadata', async () => {
      await dispatch(
        'create_element',
        {
          element_name: 'TestAgent',
          element_type: 'agent',
          description: TEST_AGENT_DESCRIPTION,
          systemPrompt: 'You are a helpful assistant.',
        },
        registryWithElementCRUD, undefined, BASE_OPERATION_REGISTRY
      );

      expect(mockElementCRUD.createElement).toHaveBeenCalledWith(
        expect.objectContaining({
          elementName: 'TestAgent',
          elementType: 'agent',
          metadata: expect.objectContaining({
            systemPrompt: 'You are a helpful assistant.',
          }),
        }),
        'typed'
      );
    });

    it('should merge system_prompt (snake_case) from top level into metadata as systemPrompt (Issue #725)', async () => {
      await dispatch(
        'create_element',
        {
          element_name: 'SnakePromptAgent',
          element_type: 'agent',
          description: TEST_AGENT_DESCRIPTION,
          system_prompt: 'You are a snake_case assistant.',
        },
        registryWithElementCRUD, undefined, BASE_OPERATION_REGISTRY
      );

      expect(mockElementCRUD.createElement).toHaveBeenCalledWith(
        expect.objectContaining({
          elementName: 'SnakePromptAgent',
          elementType: 'agent',
          metadata: expect.objectContaining({
            systemPrompt: 'You are a snake_case assistant.',
          }),
        }),
        'typed'
      );
    });

    it('should merge goal from top level into metadata', async () => {
      const goal = {
        template: 'Complete {task}',
        parameters: [{ name: 'task', type: 'string', required: true }],
      };

      await dispatch(
        'create_element',
        {
          element_name: 'TestAgent',
          element_type: 'agent',
          description: TEST_AGENT_DESCRIPTION,
          goal,
        },
        registryWithElementCRUD, undefined, BASE_OPERATION_REGISTRY
      );

      expect(mockElementCRUD.createElement).toHaveBeenCalledWith(
        expect.objectContaining({
          elementName: 'TestAgent',
          elementType: 'agent',
          metadata: expect.objectContaining({
            goal,
          }),
        }),
        'typed'
      );
    });

    it('should merge activates from top level into metadata', async () => {
      const activates = {
        personas: ['reviewer'],
        skills: ['code-analysis'],
      };

      await dispatch(
        'create_element',
        {
          element_name: 'TestAgent',
          element_type: 'agent',
          description: TEST_AGENT_DESCRIPTION,
          activates,
        },
        registryWithElementCRUD, undefined, BASE_OPERATION_REGISTRY
      );

      expect(mockElementCRUD.createElement).toHaveBeenCalledWith(
        expect.objectContaining({
          elementName: 'TestAgent',
          elementType: 'agent',
          metadata: expect.objectContaining({
            activates,
          }),
        }),
        'typed'
      );
    });

    it('should merge tools from top level into metadata', async () => {
      const tools = {
        allowed: ['read_file', 'search'],
        denied: ['delete_file'],
      };

      await dispatch(
        'create_element',
        {
          element_name: 'TestAgent',
          element_type: 'agent',
          description: TEST_AGENT_DESCRIPTION,
          tools,
        },
        registryWithElementCRUD, undefined, BASE_OPERATION_REGISTRY
      );

      expect(mockElementCRUD.createElement).toHaveBeenCalledWith(
        expect.objectContaining({
          elementName: 'TestAgent',
          elementType: 'agent',
          metadata: expect.objectContaining({
            tools,
          }),
        }),
        'typed'
      );
    });

    it('should merge autonomy from top level into metadata', async () => {
      const autonomy = {
        riskTolerance: 'moderate',
        maxAutonomousSteps: 10,
      };

      await dispatch(
        'create_element',
        {
          element_name: 'TestAgent',
          element_type: 'agent',
          description: TEST_AGENT_DESCRIPTION,
          autonomy,
        },
        registryWithElementCRUD, undefined, BASE_OPERATION_REGISTRY
      );

      expect(mockElementCRUD.createElement).toHaveBeenCalledWith(
        expect.objectContaining({
          elementName: 'TestAgent',
          elementType: 'agent',
          metadata: expect.objectContaining({
            autonomy,
          }),
        }),
        'typed'
      );
    });

    it('should merge all V2 fields from top level into metadata', async () => {
      const v2Fields = {
        goal: { template: 'Test goal', parameters: [] },
        activates: { personas: ['test'] },
        tools: { allowed: ['read'], denied: [] },
        systemPrompt: 'Test prompt',
        autonomy: { riskTolerance: 'low' },
      };

      await dispatch(
        'create_element',
        {
          element_name: 'CompleteAgent',
          element_type: 'agent',
          description: 'Complete V2 agent',
          ...v2Fields,
        },
        registryWithElementCRUD, undefined, BASE_OPERATION_REGISTRY
      );

      expect(mockElementCRUD.createElement).toHaveBeenCalledWith(
        expect.objectContaining({
          elementName: 'CompleteAgent',
          elementType: 'agent',
          metadata: expect.objectContaining(v2Fields),
        }),
        'typed'
      );
    });

    it('should NOT overwrite V2 fields already in metadata', async () => {
      await dispatch(
        'create_element',
        {
          element_name: 'TestAgent',
          element_type: 'agent',
          description: TEST_AGENT_DESCRIPTION,
          systemPrompt: 'Top level prompt',
          metadata: {
            systemPrompt: 'Metadata prompt',
          },
        },
        registryWithElementCRUD, undefined, BASE_OPERATION_REGISTRY
      );

      // Should keep the metadata value, not overwrite with top-level
      expect(mockElementCRUD.createElement).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({
            systemPrompt: 'Metadata prompt',
          }),
        }),
        'typed'
      );
    });

    it('should NOT merge V2 fields for non-agent types', async () => {
      await dispatch(
        'create_element',
        {
          element_name: 'TestPersona',
          element_type: 'persona',
          description: 'A test persona',
          systemPrompt: 'Should not be merged',
        },
        registryWithElementCRUD, undefined, BASE_OPERATION_REGISTRY
      );

      // For non-agent types, systemPrompt should NOT be in metadata
      expect(mockElementCRUD.createElement).toHaveBeenCalledWith(
        expect.not.objectContaining({
          metadata: expect.objectContaining({
            systemPrompt: 'Should not be merged',
          }),
        }),
        'typed'
      );
    });
  });

  /**
   * Issue #255 - Runtime type validation
   */
  describe('dispatch() - Type validation', () => {
    describe('string type validation', () => {
      it('should accept valid string parameter', async () => {
        await dispatch(
          'search_collection',
          { query: 'test query' },
          mockRegistry, undefined, BASE_OPERATION_REGISTRY
        );

        expect(mockCollectionHandler.searchCollection).toHaveBeenCalledWith('test query');
      });

      it('should reject number when string expected', async () => {
        await expect(
          dispatch('search_collection', { query: 123 }, mockRegistry, undefined, BASE_OPERATION_REGISTRY)
        ).rejects.toThrow("Parameter 'query' for operation 'search_collection' must be a string, got number");
      });

      it('should reject object when string expected', async () => {
        await expect(
          dispatch('search_collection', { query: { foo: 'bar' } }, mockRegistry, undefined, BASE_OPERATION_REGISTRY)
        ).rejects.toThrow("Parameter 'query' for operation 'search_collection' must be a string, got object");
      });

      it('should reject null when string expected', async () => {
        await expect(
          dispatch('search_collection', { query: null }, mockRegistry, undefined, BASE_OPERATION_REGISTRY)
        ).rejects.toThrow("Parameter 'query' for operation 'search_collection' must be a string, got null");
      });

      it('should reject array when string expected', async () => {
        await expect(
          dispatch('search_collection', { query: ['test'] }, mockRegistry, undefined, BASE_OPERATION_REGISTRY)
        ).rejects.toThrow("Parameter 'query' for operation 'search_collection' must be a string, got array");
      });
    });

    describe('number type validation', () => {
      it('should accept valid number parameter', async () => {
        await dispatch(
          'find_similar_elements',
          { element_name: 'test', limit: 10, threshold: 0.5 },
          mockRegistry, undefined, BASE_OPERATION_REGISTRY
        );

        expect(mockEnhancedIndexHandler.findSimilarElements).toHaveBeenCalled();
      });

      it('should reject string when number expected', async () => {
        await expect(
          dispatch(
            'find_similar_elements',
            { element_name: 'test', limit: 'ten' },
            mockRegistry, undefined, BASE_OPERATION_REGISTRY
          )
        ).rejects.toThrow("Parameter 'limit' for operation 'find_similar_elements' must be a number, got string");
      });

      it('should reject NaN', async () => {
        await expect(
          dispatch(
            'find_similar_elements',
            { element_name: 'test', limit: Number.NaN },
            mockRegistry, undefined, BASE_OPERATION_REGISTRY
          )
        ).rejects.toThrow("Parameter 'limit' for operation 'find_similar_elements' must be a number, got number");
      });
    });

    describe('boolean type validation', () => {
      it('should accept valid boolean parameter', async () => {
        await dispatch(
          'import_persona',
          { source: '/path/to/file', overwrite: true },
          mockRegistry, undefined, BASE_OPERATION_REGISTRY
        );

        expect(mockPersonaHandler.importPersona).toHaveBeenCalledWith('/path/to/file', true);
      });

      it('should reject string when boolean expected', async () => {
        await expect(
          dispatch(
            'import_persona',
            { source: '/path/to/file', overwrite: 'true' },
            mockRegistry, undefined, BASE_OPERATION_REGISTRY
          )
        ).rejects.toThrow("Parameter 'overwrite' for operation 'import_persona' must be a boolean, got string");
      });

      it('should reject number when boolean expected', async () => {
        await expect(
          dispatch(
            'import_persona',
            { source: '/path/to/file', overwrite: 1 },
            mockRegistry, undefined, BASE_OPERATION_REGISTRY
          )
        ).rejects.toThrow("Parameter 'overwrite' for operation 'import_persona' must be a boolean, got number");
      });
    });

    describe('object type validation', () => {
      it('should accept valid object parameter', async () => {
        // Issue #290: Use element_name for render operation
        await dispatch(
          'render',
          { element_name: 'test', variables: { foo: 'bar' } },
          mockRegistry, undefined, BASE_OPERATION_REGISTRY
        );

        expect(mockTemplateRenderer.render).toHaveBeenCalledWith('test', { foo: 'bar' }, undefined, undefined);
      });

      it('should reject string when object expected', async () => {
        await expect(
          dispatch(
            'render',
            { element_name: 'test', variables: 'not an object' },
            mockRegistry, undefined, BASE_OPERATION_REGISTRY
          )
        ).rejects.toThrow("Parameter 'variables' for operation 'render' must be an object, got string");
      });

      it('should reject array when object expected', async () => {
        await expect(
          dispatch(
            'render',
            { element_name: 'test', variables: ['array'] },
            mockRegistry, undefined, BASE_OPERATION_REGISTRY
          )
        ).rejects.toThrow("Parameter 'variables' for operation 'render' must be an object, got array");
      });

      it('should reject null when object expected', async () => {
        await expect(
          dispatch(
            'render',
            { element_name: 'test', variables: null },
            mockRegistry, undefined, BASE_OPERATION_REGISTRY
          )
        ).rejects.toThrow("Parameter 'variables' for operation 'render' must be an object, got null");
      });
    });

    describe('string[] type validation', () => {
      it('should accept valid string array parameter', async () => {
        await dispatch(
          'get_element_relationships',
          { element_name: 'test', relationship_types: ['similar', 'depends'] },
          mockRegistry, undefined, BASE_OPERATION_REGISTRY
        );

        expect(mockEnhancedIndexHandler.getElementRelationships).toHaveBeenCalled();
      });

      it('should reject non-array when string[] expected', async () => {
        await expect(
          dispatch(
            'get_element_relationships',
            { element_name: 'test', relationship_types: 'similar' },
            mockRegistry, undefined, BASE_OPERATION_REGISTRY
          )
        ).rejects.toThrow("Parameter 'relationship_types' for operation 'get_element_relationships' must be a string array, got string");
      });

      it('should reject array with non-string elements', async () => {
        await expect(
          dispatch(
            'get_element_relationships',
            { element_name: 'test', relationship_types: ['similar', 123] },
            mockRegistry, undefined, BASE_OPERATION_REGISTRY
          )
        ).rejects.toThrow("Parameter 'relationship_types[1]' for operation 'get_element_relationships' must be a string, got number");
      });
    });

    describe('optional parameter validation', () => {
      it('should allow undefined for optional parameters', async () => {
        await dispatch(
          'find_similar_elements',
          { element_name: 'test' }, // limit and threshold are optional
          mockRegistry, undefined, BASE_OPERATION_REGISTRY
        );

        expect(mockEnhancedIndexHandler.findSimilarElements).toHaveBeenCalled();
      });

      it('should still validate type when optional param is provided', async () => {
        await expect(
          dispatch(
            'find_similar_elements',
            { element_name: 'test', limit: 'ten' },
            mockRegistry, undefined, BASE_OPERATION_REGISTRY
          )
        ).rejects.toThrow("must be a number");
      });
    });
  });

  /**
   * Security tests for getNestedValue path validation
   * Verifies protection against prototype pollution and path injection attacks
   */
  describe('Security - getNestedValue path validation', () => {
    const testObj = {
      input: { elementType: 'persona', name: 'test' },
      params: { element_type: 'skill' },
      nested: { deep: { value: 42 } },
    };

    describe('valid paths', () => {
      it('should resolve simple paths', () => {
        expect(getNestedValue(testObj, 'input')).toEqual({ elementType: 'persona', name: 'test' });
      });

      it('should resolve nested paths', () => {
        expect(getNestedValue(testObj, 'input.elementType')).toBe('persona');
        expect(getNestedValue(testObj, 'nested.deep.value')).toBe(42);
      });

      it('should return undefined for missing paths', () => {
        expect(getNestedValue(testObj, 'nonexistent')).toBeUndefined();
        expect(getNestedValue(testObj, 'input.missing')).toBeUndefined();
      });

      it('should handle paths with underscores', () => {
        expect(getNestedValue(testObj, 'params.element_type')).toBe('skill');
      });

      it('should handle paths starting with $ or _', () => {
        const obj = { $special: 'value', _private: 'data' };
        expect(getNestedValue(obj, '$special')).toBe('value');
        expect(getNestedValue(obj, '_private')).toBe('data');
      });
    });

    describe('prototype pollution protection', () => {
      it('should block __proto__ path segment', () => {
        expect(() => getNestedValue(testObj, '__proto__')).toThrow('Forbidden property path segment: __proto__');
      });

      it('should block __proto__ in nested path', () => {
        expect(() => getNestedValue(testObj, 'input.__proto__')).toThrow('Forbidden property path segment: __proto__');
      });

      it('should block __proto__ anywhere in path', () => {
        expect(() => getNestedValue(testObj, '__proto__.polluted')).toThrow('Forbidden property path segment: __proto__');
      });

      it('should block constructor path segment', () => {
        expect(() => getNestedValue(testObj, 'constructor')).toThrow('Forbidden property path segment: constructor');
      });

      it('should block constructor in nested path', () => {
        expect(() => getNestedValue(testObj, 'input.constructor')).toThrow('Forbidden property path segment: constructor');
      });

      it('should block prototype path segment', () => {
        expect(() => getNestedValue(testObj, 'prototype')).toThrow('Forbidden property path segment: prototype');
      });

      it('should block prototype in nested path', () => {
        expect(() => getNestedValue(testObj, 'constructor.prototype')).toThrow('Forbidden property path segment: constructor');
      });
    });

    describe('path format validation', () => {
      const INVALID_PATH_FORMAT_ERROR = 'Invalid property path format';

      it('should reject paths with special characters', () => {
        expect(() => getNestedValue(testObj, 'input[0]')).toThrow(INVALID_PATH_FORMAT_ERROR);
        expect(() => getNestedValue(testObj, 'input["key"]')).toThrow(INVALID_PATH_FORMAT_ERROR);
      });

      it('should reject paths with semicolons (injection attempt)', () => {
        expect(() => getNestedValue(testObj, 'input;malicious')).toThrow(INVALID_PATH_FORMAT_ERROR);
      });

      it('should reject paths with parentheses (function call attempt)', () => {
        expect(() => getNestedValue(testObj, 'toString()')).toThrow(INVALID_PATH_FORMAT_ERROR);
      });

      it('should reject paths starting with numbers', () => {
        expect(() => getNestedValue(testObj, '0.input')).toThrow(INVALID_PATH_FORMAT_ERROR);
      });

      it('should reject empty paths', () => {
        expect(() => getNestedValue(testObj, '')).toThrow(INVALID_PATH_FORMAT_ERROR);
      });

      it('should reject paths with spaces', () => {
        expect(() => getNestedValue(testObj, 'input value')).toThrow(INVALID_PATH_FORMAT_ERROR);
      });

      it('should reject paths with newlines', () => {
        expect(() => getNestedValue(testObj, 'input\nvalue')).toThrow(INVALID_PATH_FORMAT_ERROR);
      });
    });

    describe('security constants verification', () => {
      it('should have SAFE_PATH_PATTERN that matches valid identifiers', () => {
        expect(SAFE_PATH_PATTERN.test('validPath')).toBe(true);
        expect(SAFE_PATH_PATTERN.test('valid.nested.path')).toBe(true);
        expect(SAFE_PATH_PATTERN.test('_private')).toBe(true);
        expect(SAFE_PATH_PATTERN.test('$special')).toBe(true);
        expect(SAFE_PATH_PATTERN.test('camelCase')).toBe(true);
        expect(SAFE_PATH_PATTERN.test('snake_case')).toBe(true);
      });

      it('should have SAFE_PATH_PATTERN that rejects dangerous patterns', () => {
        expect(SAFE_PATH_PATTERN.test('')).toBe(false);
        expect(SAFE_PATH_PATTERN.test('path[0]')).toBe(false);
        expect(SAFE_PATH_PATTERN.test('func()')).toBe(false);
        expect(SAFE_PATH_PATTERN.test('a;b')).toBe(false);
      });

      it('should have FORBIDDEN_PATHS containing all prototype pollution vectors', () => {
        expect(FORBIDDEN_PATHS.has('__proto__')).toBe(true);
        expect(FORBIDDEN_PATHS.has('constructor')).toBe(true);
        expect(FORBIDDEN_PATHS.has('prototype')).toBe(true);
      });

      it('should not block legitimate paths in FORBIDDEN_PATHS', () => {
        expect(FORBIDDEN_PATHS.has('input')).toBe(false);
        expect(FORBIDDEN_PATHS.has('params')).toBe(false);
        expect(FORBIDDEN_PATHS.has('elementType')).toBe(false);
      });
    });
  });
});
