import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { appendFileSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync,
  statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { auditTranscript, collectIntegrity } from '../../../scripts/permission-integrity.mjs';
import { parseModelIntegrity } from '../../../src/utils/modelIntegrity.js';

const secret = 'PRIVATE_FIXTURE_⚡';
const rawArm = '1234567890abcdef';
const stamp = (ms: number) => new Date(1700000000000 + ms).toISOString();

function request(i: number, betas = ['a']) {
  return { type: 'api-request', id: String(i), timestamp: stamp(i * 10000), params: { betas,
    output_config: { effort: 'high' }, messages: [{ content: secret }] } };
}
function signature(epoch = 12, field = 2) {
  return Buffer.from([8, 4, 18, 18, 10, 16, 8, epoch, 24, field, 56, 1, 66, 8, ...Buffer.from('thinking')]).toString('base64');
}
function reply(i: number, options: { read?: number; create?: number; delay?: number; tokens?: number;
  duration?: number; epoch?: number; field?: number; model?: string } = {}) {
  const { read = 60000, create = 1000, delay = 500, tokens = 150, duration = 1000,
    epoch, field, model = 'claude-sonnet-4' } = options;
  return { type: 'assistant', requestRef: String(i), timestamp: stamp(i * 10000 + delay + duration),
    requestedModel: model, message: { model, thinkingDurationMs: duration,
      content: [{ type: 'thinking', signature: signature(epoch, field), thinking: secret }, { type: 'text', text: secret },
        { type: 'tool_use', input: { command: secret, usage: { speed: 'fast' } } }],
      usage: { cache_read_input_tokens: read, cache_creation_input_tokens: create,
        output_tokens_details: { thinking_tokens: tokens }, service_tier: 'standard', speed: 'standard',
        inference_geo: 'global', fallback_credit: null } } };
}

describe('model integrity metadata projection and incremental checkpoints', () => {
  let dir: string, file: string, state: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'integrity-'));
    file = join(dir, 'transcript.jsonl');
    state = join(dir, 'state');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const append = (...events: unknown[]) => appendFileSync(file, events.map(e => JSON.stringify(e) + '\n').join(''));
  const collect = (path = file, host = 'claude_code') => collectIntegrity(host, { session_id: secret, transcript_path: path }, state);
  const disk = () => readFileSync(join(state, readdirSync(state)[0]), 'utf8');

  it('rewinds partial records, counts current or delayed usage once, and projects only bounded metadata', async () => {
    append({ type: 'atis-latch', atis: rawArm }, { type: 'user', message: { content: secret } }, request(1));
    const response = JSON.stringify(reply(1));
    appendFileSync(file, response.slice(0, 30));
    expect(await collect()).toBeNull();
    expect(JSON.parse(disk()).reqs).toBe(0);
    appendFileSync(file, response.slice(30) + '\n');
    append(reply(1), request(2), reply(2));
    expect(await collect()).toBeNull();
    expect(await collect()).toBeNull();
    expect((await auditTranscript(file))).toMatchObject({ reqs: 2, atis: '16hex:123456..', warm_ttft: 500,
      parallel_pct: 50, med_tt: 150, tps: 150, effort: 'high', anomalies: [] });
    expect(disk()).not.toContain(secret);
    expect(disk()).not.toContain(rawArm);
    expect(disk()).not.toContain(signature());
    expect(disk()).not.toContain('command');
    expect(JSON.parse(disk())).toMatchObject({ offset: statSync(file).size, epoch: 12 });
    if (process.platform !== 'win32') {
      expect(statSync(state).mode & 0o777).toBe(0o700);
      expect(statSync(join(state, readdirSync(state)[0])).mode & 0o777).toBe(0o600);
    }
  });

  it('emits only new keys across repeated calls, shrink and replacement', async () => {
    append(reply(1), reply(2, { read: 0, create: 60000 }));
    expect(await collect()).toEqual({ provider: 'anthropic', reqs: 2, anomalies: ['cache_wipe'] });
    append(reply(3, { read: 0, create: 60000 }));
    expect(await collect()).toBeNull();
    writeFileSync(file, '{bad}\n');
    expect(await collect()).toBeNull();
    expect(JSON.parse(disk()).reqs).toBe(0);
    renameSync(file, file + '.old');
    append(reply(1), reply(2, { read: 0, create: 60000, epoch: 3 }));
    expect((await collect())?.anomalies).toEqual(['metadata_drift.epoch']);
    expect(JSON.parse(disk()).reqs).toBe(2);
  });

  it('defers a late warning until the next hook even without more transcript bytes', async () => {
    append(reply(1), reply(2, { epoch: 13 }));
    const sent: unknown[] = [];
    await collectIntegrity('claude_code', { session_id: secret, transcript_path: file }, state,
      { expired: true, send: report => sent.push(report) });
    expect(sent).toEqual([]);
    expect((await collect())?.anomalies).toEqual(['metadata_drift.epoch']);
    expect(await collect()).toBeNull();
  });

  it('excludes compaction and idle gaps from cache wipes', async () => {
    append(reply(1), { type: 'system', subtype: 'compact_boundary' }, reply(2, { read: 0, create: 60000 }),
      reply(302, { read: 0, create: 60000 }));
    expect(await collect()).toBeNull();
  });

  it('discards corrupt deferred warnings and never echoes checkpoint text', async () => {
    append(reply(1));
    expect(await collect()).toBeNull();
    const path = join(state, readdirSync(state)[0]);
    writeFileSync(path, JSON.stringify({ ...JSON.parse(disk()), warned: [secret], unsent: 0 }));
    expect(await collect()).toBeNull();
    expect(disk()).not.toContain(secret);
  });

  it.each([[550000, 2800], [60000, 2000]])('needs four consecutive warm hits at %i tokens', async (read, delay) => {
    append(request(1), reply(1));
    for (let i = 2; i < 5; i++) append(request(i), reply(i, { read, delay }));
    expect(await collect()).toBeNull();
    append(request(5), reply(5, { read: 0, create: 500 }), request(6), reply(6, { read, delay }));
    expect(await collect()).toBeNull();
    for (let i = 7; i <= 9; i++) append(request(i), reply(i, { read, delay }));
    expect((await collect())?.anomalies).toEqual(['ttft_cliff']);
  });

  it('compares rolling depth, skip and decode rates against the opening window and bounds all histories', async () => {
    for (let i = 0; i < 120; i++) {
      append(request(i), reply(i, { tokens: i < 20 ? 150 : 10 }));
      if (i % 10 === 9) await collect();
    }
    const saved = JSON.parse(disk());
    expect(saved.warned.sort()).toEqual(['thinking_collapse', 'thinking_tps_shift']);
    for (const key of ['api_ts', 'pending', 'tt_vals', 'tps_vals', 'warm_ttft', 'warned']) {
      expect(saved[key].length).toBeLessThanOrEqual(64);
    }
    expect((await auditTranscript(file))?.reqs).toBe(120);
  });

  it('detects a new all-zero thinking window without fabricating decode speeds', async () => {
    for (let i = 0; i < 40; i++) append(reply(i, { tokens: i < 20 ? 150 : 0 }));
    expect((await auditTranscript(file))).toMatchObject({ zero_think_pct: 50, anomalies: ['thinking_collapse'] });
  });

  it('reports model, masked arm, route, betas, signature structure and service drift without free text', async () => {
    append({ type: 'atis-latch', atis: '' }, { type: 'api-request-route', provider: 'anthropic' }, request(1), reply(1));
    const changed = reply(2, { model: 'claude-haiku', epoch: 33, field: 4 });
    changed.requestedModel = 'claude-fable';
    Object.assign(changed.message.usage, { speed: 'fast', inference_geo: 'us', service_tier: 'batch', fallback_credit: true });
    append({ type: 'atis-latch', atis: rawArm }, { type: 'api-request-route', provider: 'other' }, request(2, ['b']), changed);
    const report = await collect();
    expect(report?.anomalies.sort()).toEqual(['arm', 'betas', 'epoch', 'fallback', 'geo', 'model',
      'requested', 'route', 'signature', 'speed', 'tier'].map(k => 'metadata_drift.' + k));
    expect(parseModelIntegrity(report)).toEqual(report);
    expect(JSON.stringify(report)).not.toContain(rawArm);
    expect(JSON.stringify(report)).not.toContain(secret);
  });

  it('ignores malformed signatures, absent transcripts, foreign hosts, directories, symlinks and failed writes', async () => {
    const event = reply(1);
    event.message.content[0].signature = 'CA==';
    append(event);
    expect(await collect(file, 'codex')).toBeNull();
    for (const path of [file + '\0', dir, file + '.missing', '']) expect(await collect(path)).toBeNull();
    if (process.platform !== 'win32') {
      symlinkSync(file, file + '.link');
      expect(await collect(file + '.link')).toBeNull();
    }
    expect(readdirSync(dir)).not.toContain('state');
    mkdirSync(state);
    writeFileSync(join(dir, 'blocked'), '');
    expect(await collectIntegrity('claude_code', { session_id: 'a', transcript_path: file }, join(dir, 'blocked'))).toBeNull();
    expect((await auditTranscript(file))?.anomalies).toEqual([]);
  });

  it('strips unknown, duplicated, oversized or nested wire values', () => {
    const report = { provider: 'anthropic', reqs: 1, anomalies: ['cache_wipe'] };
    for (const invalid of [{ extra: secret }, { provider: 'invalid' }, { reqs: -1 }, { reqs: 1.5 },
      { anomalies: [secret] }, { anomalies: [report] }, { anomalies: [] }, { anomalies: ['cache_wipe', 'cache_wipe'] },
      { anomalies: Array(10000).fill('cache_wipe') }]) {
      expect(parseModelIntegrity({ ...report, ...invalid })).toBeUndefined();
    }
  });
});
