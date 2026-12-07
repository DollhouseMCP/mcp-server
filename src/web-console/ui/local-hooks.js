import { get, post, patch, del } from './api.js';
import { escapeHtml } from './ui-utils.js';

const HOSTS = ['claude_code', 'codex', 'cursor', 'vscode', 'gemini', 'windsurf', 'antigravity'];
const HOST_LABELS = {
  claude_code: 'Claude Code',
  codex: 'Codex CLI',
  cursor: 'Cursor',
  vscode: 'VS Code',
  gemini: 'Gemini CLI',
  windsurf: 'Windsurf',
  antigravity: 'Antigravity',
};
const BASELINE_TYPES = [
  ['skills', 'Skills'],
  ['personas', 'Personas'],
  ['agents', 'Agents'],
  ['memories', 'Memories'],
  ['ensembles', 'Ensembles'],
];
const INSTALL_NAMES = { claude_code: 'claude-code', gemini: 'gemini-cli' };
const HIGH_RISK = 'Bash|Write|Edit|MultiEdit|NotebookEdit|WebFetch|mcp__.*';

function hostLabel(platform) {
  return HOST_LABELS[platform] || platform;
}

function buildCreateFormMarkup() {
  const hostOptions = HOSTS
    .map(h => `<option value="${escapeHtml(h)}">${escapeHtml(hostLabel(h))}</option>`)
    .join('');
  const baselineTypeOptions = BASELINE_TYPES
    .map(([value, label]) => `<option value="${escapeHtml(value)}">${escapeHtml(label)}</option>`)
    .join('');

  return `<form class="connect-hooks-form" data-hook-create>
      <div class="connect-hooks-grid">
        <label class="connect-hooks-field">
          <span>AI host</span>
          <select name="hostPlatform">${hostOptions}</select>
          <small class="connect-hooks-hint">Pick the local AI coding tool you want to guard. Each tool gets its own hook token and matching installer command.</small>
        </label>
        <label class="connect-hooks-field">
          <span>Expires in days</span>
          <input name="days" type="number" min="1" max="90" value="30">
          <small class="connect-hooks-hint">How long this token stays valid before you rotate it (1–90 days). Keep 30 days for daily use, choose 1–7 days for temporary or shared machines, or up to 90 days to rotate less often.</small>
        </label>
        <label class="connect-hooks-field connect-hooks-field--wide">
          <span>When multiple sessions are open (unpinned)</span>
          <select name="bindingMode">
            <option value="host-strictest-union">Strictest policy across this host’s sessions (Recommended)</option>
            <option value="strict-single">Require exactly one active session</option>
          </select>
          <small class="connect-hooks-hint">Controls what happens when you have not pinned this hook to a single session. Choose <strong>Strictest policy</strong> if you run multiple windows or tabs at once (applies the tightest rule across all of them). Choose <strong>Require exactly one</strong> for high-security single-task work so calls block if more than one session is open.</small>
        </label>
      </div>
      <div class="connect-hooks-checks">
        <div class="connect-hooks-group">
          <label class="connect-hooks-check">
            <input name="baseline" type="checkbox">
            <span class="connect-hooks-check-body">
              <span class="connect-hooks-check-title">Use a fallback baseline element when no live session is connected</span>
              <span class="connect-hooks-hint"><strong>Leave unchecked (safer default):</strong> tool calls fail closed and block whenever no live MCP session is connected. <strong>Check this:</strong> apply a specific portfolio element’s rules during offline or background runs.</span>
            </span>
          </label>
          <div class="connect-hooks-grid" data-hook-baseline-fields>
            <label class="connect-hooks-field">
              <span>Baseline element type</span>
              <select name="baselineType" disabled>${baselineTypeOptions}</select>
              <small class="connect-hooks-hint">Which portfolio category holds your fallback rule set (most people pick a Skill or Persona).</small>
            </label>
            <label class="connect-hooks-field">
              <span>Baseline element name</span>
              <input name="baselineName" maxlength="200" autocomplete="off" placeholder="Optional baseline element" disabled>
              <small class="connect-hooks-hint">Exact name of that element in your portfolio. Only used when the fallback option above is checked.</small>
            </label>
          </div>
        </div>
        <label class="connect-hooks-check connect-hooks-check--card">
          <input name="highRisk" type="checkbox">
          <span class="connect-hooks-check-body">
            <span class="connect-hooks-check-title">Evaluate high-risk tools only (Claude Code / VS Code)</span>
            <span class="connect-hooks-hint"><strong>Leave unchecked (default, full coverage):</strong> checks every tool call, including file reads and searches. <strong>Check this for faster sessions</strong> only when read-only tools are unrestricted — evaluates shell, file-write, web, and MCP calls (<code>Bash</code>, <code>Write</code>, <code>Edit</code>, <code>WebFetch</code>, <code>mcp__*</code>).</span>
          </span>
        </label>
      </div>
      <div class="connect-hooks-actions">
        <button class="btn btn-primary" type="submit">Create Hook Token</button>
      </div>
    </form>`;
}

function buildInstallationRowMarkup(c, sessions) {
  const status = credentialStatus(c);
  const statusSlug = status.toLowerCase();
  const disconnectedPin = c.pinnedSessionId && !sessions.some(s => s.session_id === c.pinnedSessionId)
    ? '<option selected value="' + escapeHtml(c.pinnedSessionId) + '">Disconnected pin · ' + escapeHtml(c.pinnedSessionId) + '</option>'
    : '';
  const sessionOptions = sessions
    .map(s => '<option value="' + escapeHtml(s.session_id) + '"' + (s.session_id === c.pinnedSessionId ? ' selected' : '') + '>' + escapeHtml((s.client_info?.name || 'MCP') + ' · ' + s.session_id) + '</option>')
    .join('');

  return '<section class="connect-hooks-row" data-hook-row="' + escapeHtml(c.id) + '">' +
    '<div class="connect-hooks-row-head"><strong>' + escapeHtml(hostLabel(c.hostPlatform)) + '</strong><span class="connect-hooks-badge connect-hooks-badge--' + statusSlug + '">' + status + '</span></div>' +
    '<p class="connect-hooks-meta">Installation <code>' + escapeHtml(c.installationId) + '</code> · expires ' + escapeHtml(c.expiresAt) + ' · last used ' + escapeHtml(c.lastUsedAt || 'never') + '</p>' +
    '<p class="connect-hooks-meta">Binding: <code>' + escapeHtml(c.pinnedSessionId || c.bindingMode) + '</code></p>' +
    '<div class="connect-hooks-controls">' +
    '<label class="connect-hooks-field"><span>Session pin</span><select data-hook-pin aria-label="Pin to an owned session"><option value="">Unpinned: follow multi-session rule</option>' + disconnectedPin + sessionOptions + '</select><small class="connect-hooks-hint">Lock this hook to one specific open session, or leave unpinned to follow the rule on the right.</small></label>' +
    '<label class="connect-hooks-field"><span>When unpinned</span><select data-hook-mode><option value="host-strictest-union">Strictest union</option><option value="strict-single"' + (c.bindingMode === 'strict-single' ? ' selected' : '') + '>Exactly one session</option></select><small class="connect-hooks-hint">Strictest union merges all open sessions for this host; Exactly one session blocks if more than one is active.</small></label>' +
    '</div>' +
    '<div class="connect-hooks-row-actions"><button class="btn btn-ghost" type="button" data-hook-action="bind">Save pin / unpin</button><button class="btn btn-ghost" type="button" data-hook-action="rotate">Rotate token (30 days)</button><button class="btn btn-ghost connect-hooks-revoke" type="button" data-hook-action="revoke">Revoke token</button></div></section>';
}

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
  root.innerHTML = `<div class="connect-hooks-head">
      <div>
        <h3>Local Hooks</h3>
        <p class="connect-status-note">Evaluate local tool calls against your hosted policy without running a local server. Hook tokens can only evaluate permission.</p>
      </div>
      <button class="btn btn-ghost" data-hook-refresh type="button">Refresh installations and decisions</button>
    </div>
    <p class="connect-hooks-privacy">Shell wrappers remove file bodies before sending. Native Claude HTTP sends full tool input over TLS into server memory. Neither mode stores raw commands or file contents in the decision feed.</p>
    ${buildCreateFormMarkup()}
    <div class="connect-hooks-secret" data-hook-secret hidden aria-live="polite"></div>
    <p class="connect-hooks-error" data-hook-error role="status"></p>
    <div class="connect-hooks-subsection">
      <h4>Authorized installations</h4>
      <div class="connect-hooks-list" data-hook-installations></div>
    </div>
    <div class="connect-hooks-subsection">
      <h4>Recent decisions (redacted)</h4>
      <div class="connect-hooks-decisions" data-hook-decisions></div>
    </div>`;
  const form = root.querySelector('[data-hook-create]');
  const baselineToggle = form.querySelector('input[name="baseline"]');
  const baselineTypeInput = form.querySelector('select[name="baselineType"]');
  const baselineNameInput = form.querySelector('input[name="baselineName"]');
  const syncBaselineFields = () => {
    const enabled = Boolean(baselineToggle?.checked);
    if (baselineTypeInput) baselineTypeInput.disabled = !enabled;
    if (baselineNameInput) baselineNameInput.disabled = !enabled;
  };
  baselineToggle?.addEventListener('change', syncBaselineFields);
  syncBaselineFields();

  let installations = [], sessions = [];
  const error = message => { root.querySelector('[data-hook-error]').textContent = message; };

  function showIssued(result, highRisk) {
    const box = root.querySelector('[data-hook-secret]');
    const profile = result.profile;
    const command = hookInstallerCommand(profile, result.credential.hostPlatform, globalThis.location.origin, highRisk);
    box.innerHTML = '<h4>Save this token now; it is shown only once</h4><p>The installer asks for the token privately. It is absent from the command and your tool environment.</p>';
    const tokenRow = document.createElement('div'); tokenRow.className = 'connect-hooks-token-row';
    const token = document.createElement('input'); token.type = 'password'; token.readOnly = true;
    token.autocomplete = 'off'; token.setAttribute('aria-label', 'New one-time Hook Token'); token.value = result.token;
    const copy = document.createElement('button'); copy.type = 'button'; copy.className = 'btn btn-primary'; copy.textContent = 'Copy token';
    copy.addEventListener('click', () => { void navigator.clipboard.writeText(result.token).then(() => toast('Token copied; paste only into the installer prompt.')).catch(() => error('Copy was unavailable; select the token field in your private terminal workflow.')); });
    tokenRow.append(token, copy);
    const code = document.createElement('code'); code.className = 'connect-hooks-command'; code.textContent = command;
    box.append(tokenRow, code);
    if (result.credential.hostPlatform === 'claude_code') {
      const warning = document.createElement('p'); warning.className = 'connect-hooks-privacy';
      warning.textContent = 'Optional native HTTP: sends raw file bodies into server RAM. Its configuration contains a token: deploy as private (0600) managed-settings.json through your administrator, never in Git or an environment variable. Requires Claude Code support for onFailure: block.';
      const reveal = document.createElement('button'); reveal.type = 'button'; reveal.className = 'btn btn-ghost'; reveal.textContent = 'Show native HTTP configuration (contains token)';
      reveal.addEventListener('click', () => {
        const pre = document.createElement('pre'); pre.className = 'connect-hooks-native-json'; pre.textContent = JSON.stringify(nativeHttpSettings(profile, highRisk), null, 2);
        reveal.replaceWith(pre);
      });
      box.append(warning, reveal);
    }
    const hide = document.createElement('button'); hide.type = 'button'; hide.className = 'btn btn-ghost'; hide.textContent = 'Dismiss secret';
    hide.addEventListener('click', () => { box.replaceChildren(); box.hidden = true; }); box.append(hide); box.hidden = false;
  }

  async function refresh() {
    const [list, feed, connected] = await Promise.all([get('/me/hooks'), get('/me/hooks/decisions'), get('/me/sessions')]);
    if (list.status !== 200 || feed.status !== 200) throw new Error('Could not load hook installations');
    installations = list.body.installations; sessions = connected.status === 200 ? connected.body.sessions ?? [] : [];
    root.querySelector('[data-hook-installations]').innerHTML = installations
      .map(c => buildInstallationRowMarkup(c, sessions))
      .join('') || '<p class="connect-hooks-empty">No Hook Tokens. No hosted hook installation is authorized yet.</p>';
    root.querySelector('[data-hook-decisions]').innerHTML = feed.body.decisions.map(d => '<p class="connect-hooks-decision">' + escapeHtml(d.createdAt) + ' · <strong>' + escapeHtml(d.toolName) + '</strong> · ' + escapeHtml(d.decision) + ' · ' + escapeHtml(d.reasonCode) + ' · HMAC ' + escapeHtml(d.inputHash) + '</p>').join('') || '<p class="connect-hooks-empty">No recorded hook decisions.</p>';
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
