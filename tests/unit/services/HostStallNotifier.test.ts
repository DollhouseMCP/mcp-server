import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { randomBytes, randomUUID } from 'node:crypto';
import { HostStallNotifier } from '../../../src/services/HostStallNotifier.js';
import { envelope, pushKey } from '../../helpers/web-console/companionPush.js';

const origin = 'https://console.example.org';
const ingestToken = 'dhc_ing_' + randomBytes(32).toString('base64url');
const options = { origin, ingestToken, enabled: true };
const context = {
  session_label: 'Release checks', host_client: 'codex-cli', workspace: 'private-workspace',
  current_task: 'Run the staging tests', recent_step: 'Bearer private-token',
};
const id = 'local-id-only';
const prompt = 'Would you like to run this command outside the sandbox? --password private-output';

function intercept() {
  return jest.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ accepted: true }));
}

describe('opt-in host stall notices', () => {
  afterEach(() => { jest.restoreAllMocks(); });

  it('does nothing by default and observes only explicitly registered active sessions', async () => {
    const send = intercept();
    const disabled = new HostStallNotifier({ origin, ingestToken });
    disabled.register(id, context);
    expect(await disabled.observe(id, prompt)).toBe(false);
    const notifier = new HostStallNotifier(options);
    notifier.register(id, context);
    expect(await notifier.observe('another-session', prompt)).toBe(false);
    expect(await notifier.observe(id, 'Build finished. Sandbox tests passed.')).toBe(false);
    notifier.unregister(id);
    expect(await notifier.observe(id, prompt)).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('rejects insecure endpoints, malformed credentials and ambiguous registrations', () => {
    for (const url of ['bad-url', 'http://example.org', 'https://u:p@example.org', origin + '/?q=abc']) {
      expect(() => new HostStallNotifier({ ...options, origin: url })).toThrow('HTTPS origin');
    }
    expect(() => new HostStallNotifier({ ...options, ingestToken: 'x' })).toThrow('ingest credential');
    const notifier = new HostStallNotifier(options);
    expect(() => notifier.register('', context)).toThrow('session');
    expect(() => notifier.register(id, { ...context, current_task: 'a'.repeat(321) })).toThrow('stall context');
    expect(() => notifier.register(id, {})).toThrow('stall context');
    notifier.register(id, context);
    expect(() => notifier.register(id, context)).toThrow('already registered');
  });

  it('sends one authenticated advisory per stall without exporting the local session ID or terminal text', async () => {
    const send = intercept();
    const notifier = new HostStallNotifier(options);
    notifier.register(id, context);
    const first = notifier.observe(id, prompt);
    expect(await notifier.observe(id, prompt)).toBe(false);
    expect(await first).toBe(true);
    expect(await notifier.observe(id, prompt)).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
    const [url, init] = send.mock.calls[0];
    expect(url).toBe(origin + '/api/v1/companion/events/ingest');
    expect(init).toMatchObject({ method: 'POST', redirect: 'error',
      headers: { authorization: 'Bearer ' + ingestToken, 'content-type': 'application/json' } });
    const event = JSON.parse(String(init?.body));
    expect(event).toEqual({
      source: 'agent', category: 'INTEGRATION_ALERT', event_id: expect.any(String),
      title: 'Host confirmation required', body: expect.stringContaining('accept or decline'),
      context: { ...context, recent_step: '[REDACTED]', reason: expect.stringContaining('sandbox'),
        impact: expect.stringContaining('host terminal') },
    });
    expect(JSON.stringify(event)).not.toMatch(/private-token|private-output|local-id-only|dhc_ing_|approval_id/u);
    notifier.resumed(id);
    expect(await notifier.observe(id, 'Continue? [Y/n]')).toBe(true);
    const next = JSON.parse(String(send.mock.calls[1][1]?.body));
    expect(next.event_id).not.toBe(event.event_id);
    expect(next.context.reason).toContain('local confirmation');
  });

  it.each(['Permission required', 'Awaiting user approval', 'Allow editing file?', 'Press Enter to confirm',
    'Do you want to proceed?', '\u001b[32mSandbox access requested\u001b[0m', '(yes/no)'])(
    'recognizes a current host prompt %s', async text => {
      const send = intercept();
      const notifier = new HostStallNotifier(options);
      notifier.register(id, context);
      expect(await notifier.observe(id, text)).toBe(true);
      expect(send).toHaveBeenCalledTimes(1);
    });

  it('keeps retry IDs stable and does not reflect transport diagnostics', async () => {
    const send = intercept().mockRejectedValueOnce(new Error(ingestToken))
      .mockResolvedValueOnce(new Response(null, { status: 401 }));
    const notifier = new HostStallNotifier(options);
    notifier.register(id, context);
    await expect(notifier.observe(id, prompt)).rejects.toThrow(/^Host stall alert delivery failed$/u);
    await expect(notifier.observe(id, prompt)).rejects.toThrow('delivery failed');
    expect(await notifier.observe(id, prompt)).toBe(true);
    const ids = send.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).event_id);
    expect(new Set(ids).size).toBe(1);
  });

  it('seals only sanitized content, fails closed and sends only the strict encrypted wrapper', async () => {
    const send = intercept();
    const item = envelope(randomUUID(), pushKey());
    const invalid = { ...item, context };
    const sealForDevices = jest.fn(async (_notice: unknown) => [item])
      .mockRejectedValueOnce(new Error('private key error')).mockResolvedValueOnce([])
      .mockResolvedValueOnce([invalid]);
    const notifier = new HostStallNotifier({ ...options, sealForDevices });
    notifier.register(id, context);
    for (let count = 0; count < 3; count++) {
      await expect(notifier.observe(id, prompt)).rejects.toThrow('delivery failed');
    }
    expect(send).not.toHaveBeenCalled();
    expect(await notifier.observe(id, prompt)).toBe(true);
    expect(sealForDevices.mock.calls[0][0]).toMatchObject({ context: { recent_step: '[REDACTED]' } });
    expect(JSON.stringify(sealForDevices.mock.calls)).not.toMatch(/private-output|private-token/u);
    expect(JSON.parse(String(send.mock.calls[0][1]?.body))).toEqual({
      source: 'agent', category: 'INTEGRATION_ALERT', event_id: expect.any(String), encrypted_payloads: [item],
    });
  });

  it('drops a notice when registration ends during recipient lookup', async () => {
    const send = intercept();
    const notifier = new HostStallNotifier({ ...options, sealForDevices: async () => [envelope(randomUUID(), pushKey())] });
    notifier.register(id, context);
    const result = notifier.observe(id, prompt);
    notifier.unregister(id);
    expect(await result).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });
});
