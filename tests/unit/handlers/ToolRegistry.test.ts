import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { ToolRegistry } from '../../../src/handlers/ToolRegistry.js';

describe('ToolRegistry', () => {
  let registry: ToolRegistry;

  beforeEach(() => {
    registry = new ToolRegistry();
    jest.clearAllMocks();
  });

  it('register should store tool definitions and handlers', () => {
    const handler = jest.fn<() => Promise<any>>();
    const tool = {
      name: 'test-tool',
      description: 'Test tool description',
      inputSchema: { type: 'object' as const, properties: {} },
    };

    registry.register(tool, handler);

    expect(registry.has('test-tool')).toBe(true);
    expect(registry.getHandler('test-tool')).toBe(handler);

    const allTools = registry.getAllTools();
    expect(allTools).toHaveLength(1);
    expect(allTools[0]).toEqual({
      name: 'test-tool',
      description: 'Test tool description',
      inputSchema: { type: 'object', properties: {} },
    });
  });

  it('emits batched change events for dynamic tool registration and removal', () => {
    const listener = jest.fn();
    registry.onChange(listener);

    registry.registerMany([
      {
        tool: {
          name: 'dynamic_a',
          description: 'A',
          inputSchema: { type: 'object' as const, properties: {} },
        },
      },
      {
        tool: {
          name: 'dynamic_b',
          description: 'B',
          inputSchema: { type: 'object' as const, properties: {} },
        },
      },
    ]);
    registry.unregister('dynamic_a');

    expect(listener).toHaveBeenNthCalledWith(1, {
      reason: 'registered',
      toolNames: ['dynamic_a', 'dynamic_b'],
    });
    expect(listener).toHaveBeenNthCalledWith(2, {
      reason: 'unregistered',
      toolNames: ['dynamic_a'],
    });
  });

  it('registerMany should register multiple tools', () => {
    const handlerA = jest.fn<() => Promise<any>>();
    const handlerB = jest.fn<() => Promise<any>>();

    registry.registerMany([
      {
        tool: {
          name: 'tool-a',
          description: 'A',
          inputSchema: { type: 'object' as const, properties: {} },
        },
        handler: handlerA,
      },
      {
        tool: {
          name: 'tool-b',
          description: 'B',
          inputSchema: { type: 'object' as const, properties: {} },
        },
        handler: handlerB,
      },
    ]);

    expect(registry.has('tool-a')).toBe(true);
    expect(registry.has('tool-b')).toBe(true);
    expect(registry.getHandler('tool-a')).toBe(handlerA);
    expect(registry.getHandler('tool-b')).toBe(handlerB);
  });
});
