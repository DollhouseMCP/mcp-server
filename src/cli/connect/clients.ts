import { ConnectError } from './errors.js';
import { join, normalize } from 'node:path';
import { parseTree, getNodeValue, modify, applyEdits, type Node } from 'jsonc-parser';
import { parse as parseToml } from 'smol-toml';

export const CONNECT_CLIENTS = ['claude-code', 'cursor', 'vscode', 'codex', 'gemini-cli', 'windsurf', 'devin', 'antigravity'] as const;
export type ConnectClient = typeof CONNECT_CLIENTS[number];
export function hookHost(client: ConnectClient): string { return client === 'devin' ? 'windsurf' : client; }
export interface ClientTarget { relative: string; key: string; value: Record<string, string>; toml?: boolean }
export function clientTarget(client: ConnectClient, endpoint: string, platform = process.platform): ClientTarget {
  const target = clientDefinition(client, endpoint, platform);
  return { ...target, relative: normalize(target.relative) };
}
function clientDefinition(client: ConnectClient, endpoint: string, platform: NodeJS.Platform): ClientTarget {
  switch (client) {
    case 'claude-code': return { relative: '.claude.json', key: 'mcpServers', value: { type: 'http', url: endpoint } };
    case 'cursor': return { relative: '.cursor/mcp.json', key: 'mcpServers', value: { url: endpoint } };
    case 'vscode': return { relative: join(codeUserRoot(platform), 'Code/User/mcp.json'), key: 'servers', value: { type: 'http', url: endpoint } };
    case 'codex': return { relative: '.codex/config.toml', key: 'mcp_servers', value: { url: endpoint }, toml: true };
    case 'gemini-cli': return { relative: '.gemini/settings.json', key: 'mcpServers', value: { httpUrl: endpoint } };
    case 'windsurf': return { relative: '.codeium/windsurf/mcp_config.json', key: 'mcpServers', value: { serverUrl: endpoint } };
    case 'devin': return { relative: platform === 'win32' ? 'AppData/Roaming/devin/mcp_config.json' : '.config/devin/mcp_config.json', key: 'mcpServers', value: { url: endpoint } };
    case 'antigravity': return { relative: '.gemini/config/mcp_config.json', key: 'mcpServers', value: { serverUrl: endpoint } };
  }
}
function codeUserRoot(platform: NodeJS.Platform): string {
  if (platform === 'darwin') return 'Library/Application Support';
  if (platform === 'win32') return 'AppData/Roaming';
  return '.config';
}
function rejectDuplicateKeys(node: Node): void {
  if (node.type === 'object') {
    const keys = node.children?.map(p => p.children?.[0].value) ?? [];
    if (new Set(keys).size !== keys.length) throw new ConnectError('Client config contains duplicate keys.');
  }
  for (const child of node.children ?? []) rejectDuplicateKeys(child);
}
function object(value: unknown): value is Record<string, unknown> { return Boolean(value && typeof value === 'object' && !Array.isArray(value)); }
function checkExisting(root: Record<string, unknown>, target: ClientTarget, name: string): boolean {
  if (!Object.hasOwn(root, target.key)) return false;
  const servers = root[target.key];
  if (!object(servers)) throw new ConnectError('The client server map must be an object.');
  if (!Object.hasOwn(servers, name)) return false;
  const current = servers[name];
  if (!object(current) || Object.keys(current).length !== Object.keys(target.value).length ||
      Object.entries(target.value).some(([key, value]) => current[key] !== value)) throw new ConnectError('Connection name already exists with different settings. Choose another --name.');
  return true;
}
/** Minimal JSONC edits / an appended TOML table preserve unrelated text and comments. */
export function mergeClientConfig(source: string | undefined, target: ClientTarget, name: string): string {
  if (['__proto__', 'constructor', 'prototype'].includes(name) || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u.test(name)) throw new ConnectError('Use a simple connection name (letters, digits, hyphen, underscore).');
  if (target.toml) {
    const text = source ?? '';
    let root: Record<string, unknown>;
    try { root = parseToml(text); } catch { throw new ConnectError('The existing TOML config is invalid.'); }
    if (checkExisting(root, target, name)) return text;
    const merged = text + (text.endsWith('\n') || !text ? '' : '\n') + `\n[${target.key}.${name}]\nurl = ${JSON.stringify(target.value.url)}\n`;
    // An inline mcp_servers table cannot be extended by a later table header.
    try { parseToml(merged); } catch { throw new ConnectError('Adding this server would produce invalid TOML. Use separate [mcp_servers.<name>] tables.'); }
    return merged;
  }
  const text = source ?? '{}\n', errors: import('jsonc-parser').ParseError[] = [];
  const tree = parseTree(text, errors, { allowTrailingComma: true });
  if (!tree || errors.length || tree.type !== 'object') throw new ConnectError('The existing JSON config is invalid.');
  rejectDuplicateKeys(tree);
  if (checkExisting(getNodeValue(tree), target, name)) return text;
  return applyEdits(text, modify(text, [target.key, name], target.value, { formattingOptions: { insertSpaces: true, tabSize: 2 } }));
}
