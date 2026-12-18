/** Presentation hints only; never an authentication or return-origin decision. */
export const CONNECT_CLIENT_HINTS = Object.freeze(['claude-code', 'cursor', 'vscode', 'claude', 'codex', 'antigravity']);
export function validConnectClient(value) {
  return typeof value === 'string' && CONNECT_CLIENT_HINTS.includes(value) ? value : null;
}
export function connectClientFromSearch(search) {
  const values = new URLSearchParams(search).getAll('client');
  return values.length === 1 ? validConnectClient(values[0]) : null;
}
export function connectReturnPath(search = '') {
  const client = connectClientFromSearch(search);
  const params = new URLSearchParams({ tab: 'connect' });
  if (client) params.set('client', client);
  return '/ui?' + params.toString();
}
/** Preserve a known tab for ordinary sign-in; a valid client explicitly opens Connect. */
export function consoleLoginReturnPath(search = '') {
  if (connectClientFromSearch(search)) return connectReturnPath(search);
  const tab = new URLSearchParams(search).get('tab');
  const tabs = ['connect', 'portfolio', 'sessions', 'logs', 'integrations', 'billing', 'users', 'operations', 'audit', 'security'];
  return tabs.includes(tab) ? '/ui?' + new URLSearchParams({ tab }) : '/ui';
}
