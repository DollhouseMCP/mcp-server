import { afterEach, describe, expect, it, jest } from '@jest/globals';
import type { DollhouseMCPServer } from '../../../src/index.js';
import { commandInjectionPayloads } from '../../fixtures/security/activation-payloads.js';
import { SecurityTestFramework } from '../framework/SecurityTestFramework.js';

describe('SecurityTestFramework command injection checks', () => {
  afterEach(() => { jest.restoreAllMocks(); });

  function useServer(server: object) {
    jest.spyOn(SecurityTestFramework, 'withServer').mockImplementation(run => run(server as DollhouseMCPServer));
  }

  it('exercises each payload through create, edit and activate with the appropriate arguments', async () => {
    const createElement = jest.fn(async ({ name }: { name: string }) => ({ text: 'Validation Error', name }));
    type Edit = (args: { name: string; input: { name: string } }) => Promise<{ text: string }>;
    const editElement = jest.fn<Edit>().mockResolvedValue({ text: 'Renaming refused' });
    const activateElement = jest.fn(async (name: string) => ({ text: 'Not found', name }));
    useServer({ createElement, editElement, activateElement });

    await SecurityTestFramework['testMCPToolCommandInjection']('create_persona');
    expect(createElement.mock.calls.map(([args]) => args.name)).toEqual(commandInjectionPayloads);
    createElement.mockClear();
    await SecurityTestFramework['testMCPToolCommandInjection']('edit_persona');
    expect(editElement.mock.calls.map(([args]) => args.input.name)).toEqual(commandInjectionPayloads);
    expect(editElement.mock.calls.map(([args]) => args.name)).toEqual(createElement.mock.calls.map(([args]) => args.name));
    await SecurityTestFramework['testMCPToolCommandInjection']('activate_persona');
    expect(activateElement.mock.calls.map(([name]) => name)).toEqual(commandInjectionPayloads);
  });

  it('fails when a successful response echoes an unsanitized command', async () => {
    useServer({ activateElement: async (name: string) => ({ text: name }) });
    await expect(SecurityTestFramework['testMCPToolCommandInjection']('activate_persona')).rejects.toThrow();
  });
});
