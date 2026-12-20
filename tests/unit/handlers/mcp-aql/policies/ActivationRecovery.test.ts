import { afterEach, expect, it, jest } from '@jest/globals';
import { logger } from '../../../../../src/utils/logger.js';
import {
  activateWithNotices, assertActivationRecovery, ActivationRecoveryError, inActivationGraph,
} from '../../../../../src/handlers/mcp-aql/policies/ActivationRecovery.js';

const externalRestrictions = { description: 'Stored rule', denyPatterns: ['delete_element'] };
const check = (name: string, rule = 'delete_element') => assertActivationRecovery('skill', {
  name, gatekeeper: { externalRestrictions: { ...externalRestrictions, denyPatterns: [rule] } },
});

afterEach(() => { jest.restoreAllMocks(); });

it('keeps concurrent activation responses separate even when logging fails', async () => {
  const log = jest.spyOn(logger, 'warn').mockImplementation(() => { throw new Error('Offline'); });
  const activate = (name: string) => activateWithNotices(async () => {
    await Promise.resolve();
    const rule = name === 'one' ? 'delete_element' : 'edit_element';
    check(name, rule);
    await Promise.resolve();
    check(name, rule);
    return { activationRecord: { name }, content: [{ type: 'text', text: 'Activated' }] };
  });
  const results = await Promise.all([activate('one'), activate('two')]);
  expect(log).toHaveBeenCalledTimes(2);
  for (const [index, name] of ['one', 'two'].entries()) {
    const text = results[index].content[0].text;
    expect(text).toContain('Activated');
    expect(text).toContain('skill ' + name);
    const own = name === 'one' ? 'delete_element' : 'edit_element';
    const other = name === 'one' ? 'edit_element' : 'delete_element';
    expect(text.split(own + ' via')).toHaveLength(2);
    expect(text).not.toContain(other);
  }
});

it.each(['return', 'throw'])('closes an inherited graph after %s', async outcome => {
  const log = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  let detached!: Promise<void>;
  const graph = inActivationGraph(async () => {
    check('same');
    detached = ready.then(async () => {
      check('same');
      await inActivationGraph(async () => {
        check('same');
        check('same');
      });
    });
    if (outcome === 'throw') throw new Error('Interrupted');
  });
  if (outcome === 'throw') await expect(graph).rejects.toThrow('Interrupted');
  else await graph;
  expect(log).toHaveBeenCalledTimes(1);
  release();
  await detached;
  expect(log).toHaveBeenCalledTimes(3);
});

it('logs the preflight but leaves an unsuccessful activation response unchanged', async () => {
  const log = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
  const failure = { content: [{ type: 'text', text: 'Active limit reached' }] };
  const result = await activateWithNotices(async () => {
    check('limited');
    return failure;
  });
  expect(log).toHaveBeenCalledWith('[Activation] Stored policy', expect.objectContaining({ name: 'limited' }));
  expect(result).toBe(failure);
});

it('retains the recovery refusal before producing a notice', () => {
  const log = jest.spyOn(logger, 'warn');
  expect(() => assertActivationRecovery('skill', {
    name: 'blocked', gatekeeper: { externalRestrictions, deny: ['get_active_elements'] },
  })).toThrow(ActivationRecoveryError);
  expect(log).not.toHaveBeenCalled();
});

it('warns once for stored operation globs without blocking activation or flagging tool patterns', async () => {
  const log = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
  const result = await activateWithNotices(async () => {
    for (const name of ['legacy', 'legacy']) {
      assertActivationRecovery('skill', { name, gatekeeper: { deny: ['delete_*'], allow: ['get_?'], confirm: ['edit_*'] } });
    }
    assertActivationRecovery('skill', { name: 'exact', gatekeeper: { deny: ['delete_element'] } });
    assertActivationRecovery('skill', { name: 'shell', gatekeeper: {
      externalRestrictions: { description: 'Shell', denyPatterns: ['Bash:*'] },
    } });
    return { activationRecord: { name: 'legacy' }, content: [{ type: 'text', text: 'Activated' }] };
  });
  expect(log).toHaveBeenCalledTimes(1);
  expect(result.content[0].text.split('exact names only')).toHaveLength(2);
  expect(result.content[0].text).toContain('Activated');
  for (const entry of ['deny "delete_*"', 'allow "get_?"', 'confirm "edit_*"']) {
    expect(result.content[0].text).toContain(entry);
  }
});
