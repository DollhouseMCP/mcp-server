import { describe, it, expect } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

// These exercise the real jq programs used by the POSIX Bash wrappers.
const describeShell = process.platform === 'win32' ? describe.skip : describe;
function framed(program: 'input' | 'response', platform: string, input: string): string[] {
  const output = execFileSync('jq', [program === 'input' ? '-jes' : '-Rjs', '--arg', 'platform', platform,
    '--arg', 'installation_id', 'fixture-installation', '-f', join(process.cwd(), 'scripts', `permission-hook-${program}.jq`)], { input, encoding: 'utf8', timeout: 5000 });
  const fields = output.split('\0');
  expect(fields.pop()).toBe('');
  expect(fields).toHaveLength(5);
  if (program === 'input' && platform !== 'claude_code') expect(fields[4]).toBe('');
  return fields;
}

describeShell('permission hook wire payload', () => {
  it('frames only the Claude session and transcript path for local collection', () => {
    const context = { session_id: 'local-only', transcript_path: '/private/session "1".jsonl' };
    const event = { tool_name: 'Read', tool_input: { file_path: 'example' }, sessionId: 'ignored', ...context };
    const fields = framed('input', 'claude_code', JSON.stringify(event));
    expect(JSON.parse(fields[4])).toEqual(context);
    expect(JSON.parse(fields[3])).toEqual({ tool_name: 'Read', input: event.tool_input,
      platform: 'claude_code', transcript_path: context.transcript_path });
    expect(framed('input', 'codex', JSON.stringify(event))[4]).toBe('');
    expect(framed('input', 'claude_code', JSON.stringify({ ...event, transcript_path: undefined }))[4]).toBe('');
  });

  it.each([['tool_name', 'tool_input'], ['toolName', 'toolInput'], ['name', 'input'], ['tool', 'toolArgs']])(
    'normalizes custom %s and %s, minimizing edits before transport', (name, args) => {
      const metadata = { cwd: '/tmp', turn_id: 't', tool_use_id: 'u', model: 'm', transcript_path: 'local' };
      const fields = framed('input', 'custom', JSON.stringify({ hook_event_name: 'PreToolUse', [name]: 'Edit',
        [args]: { file_path: 'file', old_string: 'PRIVATE', new_string: 'PRIVATE' }, session_id: 'ignored', ...metadata }));
      expect(JSON.parse(fields[3])).toEqual({ tool_name: 'Edit', input: { file_path: 'file' }, platform: 'custom', ...metadata });
    });

  it.each([{ tool_name: 'Bad\u0085Name' }, { model: 'bad\nmodel' }, { name: 'Read' }, { input: [] },
    { hook_event_name: 'PostToolUse' }, { toolInput: {} }, { tool_name: 'x\u202ey' }])(
    'rejects malformed or ambiguous custom fields %p', fields => {
      expect(() => framed('input', 'custom', JSON.stringify({ tool_name: 'Bash', input: {}, ...fields }))).toThrow();
    });

  it.each(['allow', 'deny', 'ask'])('returns only the bound custom %s decision', permissionDecision => {
    const hookSpecificOutput = { hookEventName: 'PreToolUse', permissionDecision };
    const marker = { version: 1, installationId: 'fixture-installation' };
    const payload = JSON.stringify({ hookSpecificOutput, _dollhouseHook: marker, extra: 'discard' });
    expect(JSON.parse(framed('response', 'custom', payload)[4])).toEqual({
      hookSpecificOutput: { ...hookSpecificOutput, permissionDecisionReason: '' },
    });
    expect(framed('response', 'custom', payload.replace('fixture-installation', 'wrong'))[0]).toBe('outage');
    expect(framed('response', 'custom', payload.replace('PreToolUse', 'other'))[0]).toBe('malformed');
  });

  it.each([
    ['Write', { file_path: 'fixture.txt', content: 'PRIVATE_BODY', encoding: 'utf8' }, { file_path: 'fixture.txt', encoding: 'utf8' }],
    ['Edit', { file_path: 'fixture.txt', old_string: 'PRIVATE_OLD', new_string: 'PRIVATE_NEW' }, { file_path: 'fixture.txt' }],
    ['NotebookEdit', { file_path: 'fixture.ipynb', new_source: 'PRIVATE_SOURCE' }, { file_path: 'fixture.ipynb' }],
    ['MultiEdit', { file_path: 'fixture.txt', edits: [{ old_string: 'PRIVATE_OLD', new_string: 'PRIVATE_NEW', line: 2 }] },
      { file_path: 'fixture.txt', edits: [{ line: 2 }] }],
  ])('strips bodies from %s before producing any HTTP payload', (tool, input, expected) => {
    const fields = framed('input', 'claude_code', JSON.stringify({ tool_name: tool, tool_input: input,
      session_id: 'caller-claim', sessionId: 'other-claim', cwd: '/fixture' }));
    const payload = JSON.parse(fields[3]);
    expect(payload).toEqual({ tool_name: tool, input: expected, platform: 'claude_code', cwd: '/fixture' });
    expect(fields.join(' ')).not.toContain('PRIVATE_');
    expect(fields[3]).not.toContain('claim');
  });

  it.each([
    ['claude_code', { tool_name: 'Bash', tool_input: { command: 'git status' } }],
    ['codex', { tool_name: 'Bash', input: { command: 'git status' } }],
    ['gemini', { tool_name: 'Bash', tool_input: { command: 'git status' } }],
    ['cursor', { hook_event_name: 'beforeShellExecution', command: 'git status' }],
    ['vscode', { toolName: 'runTerminalCommand', toolInput: { commandLine: 'git status' } }],
    ['windsurf', { agent_action_name: 'pre_run_command', tool_info: { command_line: 'git status' } }],
  ] as Array<[string, Record<string, unknown>]>)('preserves %s native command normalization', (platform, input) => {
    expect(JSON.parse(framed('input', platform, JSON.stringify(input))[3])).toEqual({
      tool_name: 'Bash', input: { command: 'git status' }, platform,
    });
  });

  it('retains unknown tool arguments and frames escaped controls safely', () => {
    const input = { opaque: [1, false, 'fixture\0value'] };
    const fields = framed('input', 'claude_code', JSON.stringify({ tool_name: 'future_tool', tool_input: input }));
    expect(JSON.parse(fields[3]).input).toEqual(input);
  });

  it('rejects a control character in a framing field', () => {
    expect(() => framed('input', 'claude_code', JSON.stringify({ tool_name: 'Bash\0spoof', input: {} }))).toThrow();
  });

  it.each([
    ['not JSON', 'not_json'],
    ['{"unrecognized":true}', 'outage'],
    ['{} {}', 'not_json'],
  ])('distinguishes response failure: %s', (input, status) => {
    expect(framed('response', 'claude_code', input)[0]).toBe(status);
  });

  it.each([
    ['codex', '{}', 'server_version_mismatch'],
    ['claude_code', '{"hookSpecificOutput":{"permissionDecision":"ask"}}', 'server_version_mismatch'],
    ['antigravity', '{"decision":"deny","reason":"private"}', 'server_version_mismatch'],
    ['claude_code', '{"decision":"maybe"}', 'session_unavailable'],
    ['claude_code', '{"decision":"allow","_dollhouseHook":null}', 'session_unavailable'],
    ['codex', '{"decision":"allow","_dollhouseHook":{"version":1,"installationId":"other"}}', 'session_unavailable'],
  ])('rejects unverified %s response %s with %s', (platform, payload, code) => {
    expect(framed('response', platform, payload)).toEqual(['outage', code, 'false', '', '']);
  });

  it('never emits a raw server outage reason', () => {
    expect(framed('response', 'claude_code', JSON.stringify({ status: 'outage', code: 'session_unavailable',
      reason: 'PRIVATE_RESPONSE\0injection' }))).toEqual(['outage', 'session_unavailable', 'false', '', '']);
  });
});
