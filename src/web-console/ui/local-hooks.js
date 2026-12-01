import { get, post, patch, del } from './api.js';
import { escapeHtml } from './ui-utils.js';

const HOSTS = ['claude_code', 'codex', 'cursor', 'vscode', 'gemini', 'windsurf', 'antigravity'];
const INSTALL_NAMES = { claude_code: 'claude-code', gemini: 'gemini-cli' };
const HIGH_RISK = 'Bash|Write|Edit|MultiEdit|NotebookEdit|WebFetch|mcp__.*';

export function hookInstallerCommand(profile, platform, origin, highRisk = false) {
  const endpoint = new URL(profile.endpoint);
  if (!HOSTS.includes(platform) || endpoint.origin !== origin || endpoint.pathname !== '/hooks/v1/evaluate' ||
      endpoint.search || endpoint.hash || endpoint.username || endpoint.password ||
      (endpoint.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)) ||
      !/^[a-f0-9-]{36}$/iu.test(profile.installationId)) throw new Error('Unsafe hook setup target');
  const quote = value => "'" + value.replaceAll("'", String.raw`'\''`) + "'";
  return 'dollhouse-hooks install --platform ' + quote(INSTALL_NAMES[platform] || platform) +
    ' --endpoint ' + quote(endpoint.href) + ' --installation-id ' + quote(profile.installationId) +
    (highRisk ? ' --high-risk-only' : '');
}

export function nativeHttpSettings(profile, highRisk = false) {
  return { allowedHttpHookUrls: [profile.endpoint], allowManagedHooksOnly: true,
    hooks: { PreToolUse: [{ matcher: highRisk ? HIGH_RISK : '*', hooks: [{ type: 'http', url: profile.endpoint,
      headers: { Authorization: 'Bearer ' + profile.token }, timeout: 10, onFailure: 'block' }] }] } };
}

/** No local/session storage, secret-bearing command, or automatic clipboard write. */
export async function initLocalHooks(root, { toast = () => {} } = {}) {
  root.innerHTML = `<h3>Local Hooks</h3>
    <p>Evaluate local tool calls against your hosted policy without running a local server. Hook tokens can only evaluate permission.</p>
    <p>Shell wrappers remove file bodies before sending. Native Claude HTTP sends full tool input over TLS into server memory. Neither mode stores raw commands or file contents in the decision feed.</p>
    <form data-hook-create>
      <label>AI host <select name="hostPlatform">${HOSTS.map(h => '<option>' + h + '</option>').join('')}</select></label>
      <label>Expires in days <input name="days" type="number" min="1" max="90" value="30"></label>
      <label>Unpinned sessions <select name="bindingMode"><option value="host-strictest-union">Use strictest policy across this host’s sessions</option><option value="strict-single">Require exactly one session</option></select></label>
      <label><input name="baseline" type="checkbox">When no session is connected, use this explicit baseline instead of blocking</label>
      <label>Baseline type <select name="baselineType"><option>skills</option><option>personas</option><option>agents</option><option>memories</option><option>ensembles</option></select></label>
      <label>Baseline element name <input name="baselineName" maxlength="200" autocomplete="off"></label>
      <label><input name="highRisk" type="checkbox">High-risk matcher only (Claude Code / VS Code; use only when read tools are unrestricted)</label>
      <button class="btn" type="submit">Create Hook Token</button>
    </form>
    <div data-hook-secret hidden aria-live="polite"></div>
    <p data-hook-error role="status"></p>
    <button class="btn btn-ghost" data-hook-refresh type="button">Refresh installations and decisions</button>
    <div data-hook-installations></div><h4>Recent decisions (redacted)</h4><div data-hook-decisions></div>`;
  const form = root.querySelector('[data-hook-create]');
  let installations = [], sessions = [];
  const error = message => { root.querySelector('[data-hook-error]').textContent = message; };

  function showIssued(result, highRisk) {
    const box = root.querySelector('[data-hook-secret]');
    const profile = result.profile;
    const command = hookInstallerCommand(profile, result.credential.hostPlatform, globalThis.location.origin, highRisk);
    box.innerHTML = '<h4>Save this token now; it is shown only once</h4><p>The installer asks for the token privately. It is absent from the command and your tool environment.</p>';
    const token = document.createElement('input'); token.type = 'password'; token.readOnly = true;
    token.autocomplete = 'off'; token.setAttribute('aria-label', 'New one-time Hook Token'); token.value = result.token;
    const copy = document.createElement('button'); copy.type = 'button'; copy.textContent = 'Copy token';
    copy.addEventListener('click', () => { void navigator.clipboard.writeText(result.token).then(() => toast('Token copied; paste only into the installer prompt.')).catch(() => error('Copy was unavailable; select the token field in your private terminal workflow.')); });
    const code = document.createElement('code'); code.textContent = command;
    box.append(token, copy, code);
    if (result.credential.hostPlatform === 'claude_code') {
      const warning = document.createElement('p');
      warning.textContent = 'Optional native HTTP: sends raw file bodies into server RAM. Its configuration contains a token: deploy as private (0600) managed-settings.json through your administrator, never in Git or an environment variable. Requires Claude Code support for onFailure: block.';
      const reveal = document.createElement('button'); reveal.type = 'button'; reveal.textContent = 'Show native HTTP configuration (contains token)';
      reveal.addEventListener('click', () => {
        const pre = document.createElement('pre'); pre.textContent = JSON.stringify(nativeHttpSettings(profile, highRisk), null, 2);
        reveal.replaceWith(pre);
      });
      box.append(warning, reveal);
    }
    const hide = document.createElement('button'); hide.type = 'button'; hide.textContent = 'Dismiss secret';
    hide.addEventListener('click', () => { box.replaceChildren(); box.hidden = true; }); box.append(hide); box.hidden = false;
  }

  async function refresh() {
    const [list, feed, connected] = await Promise.all([get('/me/hooks'), get('/me/hooks/decisions'), get('/me/sessions')]);
    if (list.status !== 200 || feed.status !== 200) throw new Error('Could not load hook installations');
    installations = list.body.installations; sessions = connected.status === 200 ? connected.body.sessions ?? [] : [];
    root.querySelector('[data-hook-installations]').innerHTML = installations.map(c => {
      const status = credentialStatus(c);
      return '<section data-hook-row="' + escapeHtml(c.id) + '"><strong>' + escapeHtml(c.hostPlatform) + '</strong> · ' + status +
        '<p>Installation ' + escapeHtml(c.installationId) + ' · expires ' + escapeHtml(c.expiresAt) + ' · last used ' + escapeHtml(c.lastUsedAt || 'never') + '</p>' +
        '<p>Binding: ' + escapeHtml(c.pinnedSessionId || c.bindingMode) + '</p>' +
        '<select data-hook-pin aria-label="Pin to an owned session"><option value="">Unpinned: strictest union</option>' + (c.pinnedSessionId && !sessions.some(s => s.session_id === c.pinnedSessionId) ? '<option selected value="' + escapeHtml(c.pinnedSessionId) + '">Disconnected pin · ' + escapeHtml(c.pinnedSessionId) + '</option>' : '') + sessions.map(s => '<option value="' + escapeHtml(s.session_id) + '"' + (s.session_id === c.pinnedSessionId ? ' selected' : '') + '>' + escapeHtml((s.client_info?.name || 'MCP') + ' · ' + s.session_id) + '</option>').join('') + '</select>' +
        '<label>When unpinned <select data-hook-mode><option value="host-strictest-union">Strictest union</option><option value="strict-single"' + (c.bindingMode === 'strict-single' ? ' selected' : '') + '>Exactly one session</option></select></label><button type="button" data-hook-action="bind">Save pin / unpin</button><button type="button" data-hook-action="rotate">Rotate token (30 days)</button><button type="button" data-hook-action="revoke">Revoke token</button></section>';
    }).join('') || '<p>No Hook Tokens. No hosted hook installation is authorized yet.</p>';
    root.querySelector('[data-hook-decisions]').innerHTML = feed.body.decisions.map(d => '<p>' + escapeHtml(d.createdAt) + ' · ' + escapeHtml(d.toolName) + ' · ' + escapeHtml(d.decision) + ' · ' + escapeHtml(d.reasonCode) + ' · HMAC ' + escapeHtml(d.inputHash) + '</p>').join('') || '<p>No recorded hook decisions.</p>';
  }

  form.addEventListener('submit', event => {
    event.preventDefault(); error('');
    const submit = form.querySelector('button[type="submit"]');
    if (submit.disabled) return;
    const values = new FormData(form);
    const highRisk = values.has('highRisk'), hostPlatform = formText(values, 'hostPlatform');
    if (highRisk && !['claude_code', 'vscode'].includes(hostPlatform)) { error('This matcher preset is supported by Claude Code and VS Code. Other hosts use their native matcher settings.'); return; }
    const body = { hostPlatform, expiresInDays: Number(values.get('days')), bindingMode: formText(values, 'bindingMode'),
      zeroSessionPolicy: values.has('baseline') ? 'baseline' : 'unavailable', baselineElements: values.has('baseline')
        ? [{ type: formText(values, 'baselineType'), name: formText(values, 'baselineName') }] : [] };
    submit.disabled = true;
    void post('/me/hooks', { body }).then(async response => {
      if (response.status !== 201) throw new Error('Hook token creation was refused');
      showIssued(response.body, highRisk); await refresh();
    }).catch(() => error('Could not create the Hook Token. Check the host, baseline and expiry; refresh before another attempt.'))
      .finally(() => { submit.disabled = false; });
  });
  root.addEventListener('click', event => {
    const button = event.target.closest?.('[data-hook-action]'); if (!button) return;
    const row = button.closest('[data-hook-row]'), c = installations.find(i => i.id === row.dataset.hookRow);
    if (!c) return;
    const action = button.dataset.hookAction, path = '/me/hooks/' + encodeURIComponent(c.id);
    const pin = action === 'rotate' ? c.pinnedSessionId : row.querySelector('[data-hook-pin]').value;
    let mode = c.bindingMode;
    if (action !== 'rotate') { mode = row.querySelector('[data-hook-mode]').value; if (pin) mode = 'pinned'; }
    const body = { hostPlatform: c.hostPlatform, pinnedSessionId: pin || null, bindingMode: mode,
      zeroSessionPolicy: c.zeroSessionPolicy, baselineElements: c.baselineElements, expiresInDays: 30 };
    const operation = updateHook(action, path, body);
    button.disabled = true;
    void operation.then(async response => {
      if (![200, 204].includes(response.status)) throw new Error('Hook update refused');
      if (action === 'revoke') { const box = root.querySelector('[data-hook-secret]'); box.replaceChildren(); box.hidden = true; }
      if (response.body?.token) showIssued(response.body, false);
      await refresh();
    }).catch(() => error('Hook update was refused or its outcome is unknown. Refresh before retrying; a pin must belong to this host and your active session.'))
      .finally(() => { button.disabled = false; });
  });
  root.querySelector('[data-hook-refresh]').addEventListener('click', () => { void refresh().catch(() => error('Hook status is unavailable.')); });
  await refresh().catch(() => error('Hook status is unavailable.'));
}

function formText(values, key) {
  const value = values.get(key);
  return typeof value === 'string' ? value : '';
}
function credentialStatus(c) {
  if (c.revokedAt) return 'Revoked';
  return Date.parse(c.expiresAt) <= Date.now() ? 'Expired' : 'Active';
}
function updateHook(action, path, body) {
  if (action === 'revoke') return del(path);
  if (action === 'rotate') return post(path + '/rotate', { body });
  return patch(path, { body });
}
