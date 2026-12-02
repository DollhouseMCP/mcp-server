import { connectClientFromSearch } from './connect-intent.js';

const CLIENT_LABELS = { 'claude-code': 'Claude Code', claude: 'Claude web / Desktop', cursor: 'Cursor', vscode: 'VS Code', codex: 'Codex', antigravity: 'Antigravity' };
const CLIENT_NAMES = {
  'claude-code': ['claude-code', 'claude code', 'claude_code'],
  claude: ['claude', 'claude.ai', 'claude-ai', 'claude-desktop', 'claude desktop', 'claude web'],
  cursor: ['cursor', 'cursor-vscode'], vscode: ['vscode', 'visual studio code', 'vscode-insiders'],
  codex: ['codex', 'codex-cli', 'codex desktop', 'codex_cli_rs', 'codex-desktop'],
  antigravity: ['antigravity', 'google-antigravity', 'google antigravity'],
};
export function initialConsoleTab(available, search, firstRun = false) {
  if (available.includes('connect') && (firstRun || connectClientFromSearch(search))) return 'connect';
  const requested = new URLSearchParams(search).get('tab');
  if (available.includes(requested)) return requested;
  return available.includes('connect') ? 'connect' : available[0];
}
export function hasSelectedLiveSession(sessions, client) {
  const aliases = Object.hasOwn(CLIENT_NAMES, client) ? CLIENT_NAMES[client] : [client];
  return Array.isArray(sessions) && sessions.some(session => session.status === 'active'
    && typeof session.client_info?.name === 'string' && aliases.includes(session.client_info.name.trim().toLowerCase()));
}
/** Progress is presentation only: clicking/copying cannot claim authorization. */
export function createConnectChecklist(host, client, preselected) {
  const root = host.querySelector('[data-connect-checklist]');
  root.innerHTML = `<h3>Get connected in three steps</h3><ol>
    <li data-connect-step="1"><strong>Pick your AI client</strong><span data-step-status></span><button type="button" class="btn btn-ghost" data-pick-client>Choose client</button></li>
    <li data-connect-step="2"><strong>Connect &amp; authorize</strong><span data-step-status></span><button type="button" class="btn btn-ghost" data-open-setup>View setup</button></li>
    <li data-connect-step="3"><strong>Verify live session</strong><span data-step-status></span><button type="button" class="btn btn-ghost" data-verify-session>Verify now</button></li>
    </ol><output data-connect-verified aria-live="polite"></output>`;
  let enabled = false, picked = Boolean(preselected), started = false, sessions = [], failed = false;
  const pick = () => host.querySelector('#connect-search')?.focus();
  root.querySelector('[data-pick-client]').addEventListener('click', pick);
  root.querySelector('[data-open-setup]').addEventListener('click', () => host.querySelector('#connect-client-panel')?.scrollIntoView?.({ block: 'nearest' }));
  root.querySelector('[data-verify-session]').addEventListener('click', () => host.querySelector('#connect-refresh')?.click());
  function render() {
    root.hidden = !enabled;
    const verified = !failed && hasSelectedLiveSession(sessions, client);
    const states = [picked || verified, verified, verified];
    const labels = [picked || verified ? 'Client selected: ' + (CLIENT_LABELS[client] || client) : 'Choose the client you use', setupStatus(verified, started), verificationStatus(verified, failed)];
    for (const [index, step] of [...root.querySelectorAll('[data-connect-step]')].entries()) {
      step.dataset.complete = String(states[index]);
      step.querySelector('[data-step-status]').textContent = labels[index];
      if (!states[index] && !states.slice(0, index).includes(false)) step.setAttribute('aria-current', 'step');
      else step.removeAttribute('aria-current');
    }
    const badge = root.querySelector('[data-connect-verified]'); badge.classList.toggle('connect-verified', verified);
    badge.textContent = verified ? '✓ Live session verified. You’re ready to use DollhouseMCP.' : 'Copying or opening setup is not proof of a connection.';
  }
  render();
  return {
    get enabled() { return enabled; },
    pick(next) { client = next; picked = true; started = false; render(); },
    startSetup() { picked = true; started = true; render(); },
    update(response, unavailable = false) {
      enabled = enabled || response?.connect?.first_run === true;
      sessions = response?.sessions ?? []; failed = unavailable; render();
    },
  };
}

function setupStatus(verified, started) {
  if (verified) return 'Connection authorized';
  if (started) return 'Finish OAuth in your client, then verify';
  return 'Open setup or copy a command below';
}
function verificationStatus(verified, failed) {
  if (verified) return 'Live session verified';
  if (failed) return 'Verification unavailable — try Refresh';
  return 'Waiting for this client’s live session';
}
