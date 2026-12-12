import { get, post, patch, del } from './api.js';
import { escapeHtml } from './ui-utils.js';
import { hookApprovalMarkup, hookPairingFormMarkup, initHookDeviceApproval } from './hook-device.js';

const HOSTS = ['claude_code', 'codex', 'cursor', 'vscode', 'gemini', 'windsurf', 'antigravity'];
const HOST_LABELS = {
  claude_code: 'Claude Code',
  codex: 'Codex CLI',
  cursor: 'Grok Build (Cursor)',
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
const HOOK_ERROR_GUIDANCE = new Map([
  ['invalid_hook_configuration', 'Check the AI tool, token expiry (1–90 days), and fallback baseline settings.'],
  ['invalid_pin', 'Choose an active session for this AI tool from your account, or leave the hook unpinned.'],
  ['hook_management_unavailable', 'Hook management is temporarily unavailable. Refresh installations before trying again.'],
  ['csrf_invalid', 'Reload the page to refresh your security token, then try again.'],
  ['unauthorized', 'Sign in to the Console again, then retry this hook action.'],
]);

function extractHookError(response, fallback) {
  const { body, status } = response ?? {};
  const detail = [body?.error?.message, body?.detail, body?.message]
    .find(value => typeof value === 'string' && value.trim());
  if (detail) return detail.trim();
  return HOOK_ERROR_GUIDANCE.get(body?.code) ??
    (status ? `${fallback} (HTTP ${status}).` : `${fallback}.`);
}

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
      <div class="connect-hooks-primary">
        <label class="connect-hooks-field">
          <span>AI coding tool</span>
          <select name="hostPlatform">${hostOptions}</select>
        </label>
        <button class="btn btn-primary" type="submit" aria-describedby="connect-hooks-setup-note">Generate Setup Token &amp; Command</button>
      </div>
      <div class="connect-hooks-advanced-fields">
        <div class="connect-hooks-grid">
          <label class="connect-hooks-field">
            <span>Expires in days</span>
            <input name="days" type="number" min="1" max="90" value="30">
            <small class="connect-hooks-hint">Choose how long the token works before you need to rotate it (1–90 days).</small>
          </label>
          <label class="connect-hooks-field">
            <span>When the hook is unpinned</span>
            <select name="bindingMode">
              <option value="host-strictest-union">Strictest policy across this tool’s sessions (Recommended)</option>
              <option value="strict-single">Require exactly one active session</option>
            </select>
            <small class="connect-hooks-hint">Apply the strictest rules across open sessions for this tool, or block when more than one session is open.</small>
          </label>
        </div>
        <div class="connect-hooks-group">
          <label class="connect-hooks-check">
            <input name="baseline" type="checkbox">
            <span class="connect-hooks-check-body">
              <span class="connect-hooks-check-title">Use fallback rules when no session is connected</span>
              <span class="connect-hooks-hint">By default, tool calls are blocked when no live MCP session is connected. Enable this to apply rules from a portfolio element instead.</span>
            </span>
          </label>
          <div class="connect-hooks-grid" data-hook-baseline-fields>
            <label class="connect-hooks-field">
              <span>Baseline element type</span>
              <select name="baselineType" disabled>${baselineTypeOptions}</select>
              <small class="connect-hooks-hint">Choose the portfolio category for your fallback rules.</small>
            </label>
            <label class="connect-hooks-field">
              <span>Baseline element name</span>
              <input name="baselineName" maxlength="200" autocomplete="off" placeholder="Optional baseline element" disabled>
              <small class="connect-hooks-hint">Enter the exact name of the element in your portfolio.</small>
            </label>
          </div>
        </div>
        <label class="connect-hooks-check connect-hooks-check--card">
          <input name="highRisk" type="checkbox">
          <span class="connect-hooks-check-body">
            <span class="connect-hooks-check-title">Evaluate high-risk tools only (Claude Code / VS Code)</span>
            <span class="connect-hooks-hint">By default, every tool call is checked. Enable this to check only shell, file-write, web, and MCP calls.</span>
          </span>
        </label>
      </div>
    </form>`;
}

function installationRowStart(c, status) {
  return '<section class="connect-hooks-row" data-hook-row="' + escapeHtml(c.id) + '">' +
    '<div class="connect-hooks-row-head"><strong>' + escapeHtml(hostLabel(c.hostPlatform)) + '</strong><span class="connect-hooks-badge connect-hooks-badge--' + status.toLowerCase() + '">' + status + '</span></div>' +
    '<p class="connect-hooks-meta">Installation <code>' + escapeHtml(c.installationId) + '</code> · expires ' + escapeHtml(c.expiresAt) + ' · last used ' + escapeHtml(c.lastUsedAt || 'never') + '</p>';
}

function buildInactiveRowMarkup(c, status) {
  const revoked = c.revokedAt ? ` · revoked ${escapeHtml(c.revokedAt)}` : '';
  return `${installationRowStart(c, status)}
    <p class="connect-hooks-meta">Created ${escapeHtml(c.createdAt)}${revoked}</p>
    <div class="connect-hooks-row-actions">
      <button class="btn btn-ghost connect-hooks-revoke" type="button" data-hook-action="purge">Delete</button>
    </div></section>`;
}

function buildInstallationRowMarkup(c, sessions) {
  const disconnectedPin = c.pinnedSessionId && !sessions.some(s => s.session_id === c.pinnedSessionId)
    ? '<option selected value="' + escapeHtml(c.pinnedSessionId) + '">Disconnected pin · ' + escapeHtml(c.pinnedSessionId) + '</option>'
    : '';
  const sessionOptions = sessions
    .map(s => '<option value="' + escapeHtml(s.session_id) + '"' + (s.session_id === c.pinnedSessionId ? ' selected' : '') + '>' + escapeHtml((s.client_info?.name || 'MCP') + ' · ' + s.session_id) + '</option>')
    .join('');

  return installationRowStart(c, 'Active') +
    '<p class="connect-hooks-meta">Binding: <code>' + escapeHtml(c.pinnedSessionId || c.bindingMode) + '</code></p>' +
    '<div class="connect-hooks-controls">' +
    '<label class="connect-hooks-field"><span>Session pin</span><select data-hook-pin aria-label="Pin to an owned session"><option value="">Unpinned: follow multi-session rule</option>' + disconnectedPin + sessionOptions + '</select><small class="connect-hooks-hint">Lock this hook to one specific open session, or leave unpinned to follow the rule on the right.</small></label>' +
    '<label class="connect-hooks-field"><span>When unpinned</span><select data-hook-mode><option value="host-strictest-union">Strictest union</option><option value="strict-single"' + (c.bindingMode === 'strict-single' ? ' selected' : '') + '>Exactly one session</option></select><small class="connect-hooks-hint">Strictest union merges all open sessions for this host; Exactly one session blocks if more than one is active.</small></label>' +
    '</div>' +
    '<div class="connect-hooks-row-actions"><button class="btn btn-ghost" type="button" data-hook-action="bind">Save pin / unpin</button><button class="btn btn-ghost" type="button" data-hook-action="rotate">Rotate token (30 days)</button><button class="btn btn-ghost connect-hooks-revoke" type="button" data-hook-action="revoke">Revoke token</button></div></section>';
}

function renderInstallations(root, installations, sessions) {
  const active = [], inactive = [];
  const now = Date.now();
  for (const credential of installations) {
    const status = credentialStatus(credential, now);
    if (status === 'Active') active.push(buildInstallationRowMarkup(credential, sessions));
    else inactive.push(buildInactiveRowMarkup(credential, status));
  }
  root.querySelector('[data-hook-installations]').innerHTML = active.join('') ||
    '<p class="connect-hooks-empty">No hook installations are authorized yet.</p>';
  const drawer = root.querySelector('[data-hook-inactive]');
  drawer.hidden = inactive.length === 0;
  if (drawer.hidden) drawer.open = false;
  drawer.querySelector('summary').textContent = 'Revoked & expired installations (' + inactive.length + ')';
  drawer.querySelector('.connect-hooks-list').innerHTML = inactive.join('');
}

export function hookInstallerCommand(profile, platform, origin, highRisk = false) {
  const endpoint = new URL(profile.endpoint);
  if (!HOSTS.includes(platform) || endpoint.href !== origin + '/hooks/v1/evaluate' ||
      (endpoint.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)) ||
      typeof profile.installationId !== 'string' || profile.installationId.length !== 36 ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(profile.installationId)) throw new Error('Unsafe hook setup target');
  return 'npx -y @dollhousemcp/hooks install --platform ' + shellQuote(INSTALL_NAMES[platform] || platform) +
    ' --endpoint ' + shellQuote(endpoint.href) + ' --installation-id ' + shellQuote(profile.installationId) +
    (highRisk ? ' --high-risk-only' : '');
}

function shellQuote(value) {
  return "'" + value.replaceAll("'", String.raw`'\''`) + "'";
}

export function hookSetupCommand(origin) {
  const command = 'npx @dollhousemcp/hooks';
  return origin === 'https://mcp.dollhousemcp.com' ? command : command + ' --endpoint ' + shellQuote(origin);
}

export function nativeHttpSettings(profile, highRisk = false) {
  return { allowedHttpHookUrls: [profile.endpoint], allowManagedHooksOnly: true,
    hooks: { PreToolUse: [{ matcher: highRisk ? HIGH_RISK : '*', hooks: [{ type: 'http', url: profile.endpoint,
      headers: { Authorization: 'Bearer ' + profile.token }, timeout: 10, onFailure: 'block' }] }] } };
}

/** No local/session storage, secret-bearing command, or automatic clipboard write. */
export async function initLocalHooks(root, { toast = () => {} } = {}) {
  root.innerHTML = `<div class="connect-hooks-head">
      <h3>Local Hooks</h3>
      <p class="connect-status-note">Guard local shell commands and file edits in your AI coding tool using your hosted DollhouseMCP rules — free and unlimited on every plan.</p>
    </div>
    ${hookApprovalMarkup()}
    <section class="connect-hooks-quickstart" aria-labelledby="hook-quickstart-heading">
      <h4 id="hook-quickstart-heading">Step 1 — Quick setup (recommended)</h4>
      <p class="connect-hooks-step-description">Run this in your terminal on the computer where you use Claude Code, Codex, Cursor, VS Code, or Gemini CLI. It detects your AI tools, prints a one-time pairing code, and opens this page automatically. Approve the request in your browser to finish normal setup.</p>
      <div class="connect-hooks-token-row" data-hook-setup-command></div>
    </section>
    <section class="connect-hooks-pairing" aria-labelledby="hook-pairing-heading">
      <h4 id="hook-pairing-heading">Step 2 — Enter a pairing code manually (optional)</h4>
      <p class="connect-hooks-step-description" id="hook-pairing-help">Only needed if you ran <code>npx @dollhousemcp/hooks</code> over SSH or on another computer and your browser didn’t open automatically. If the browser opened on its own, skip this step.</p>
      ${hookPairingFormMarkup()}
    </section>
    <p class="connect-hooks-error" data-hook-error role="status"></p>
    <div class="connect-hooks-subsection">
      <div class="connect-hooks-row-head">
        <h4>Connected devices and hook installations</h4>
        <button class="btn btn-ghost" data-hook-refresh type="button">Refresh installations and decisions</button>
      </div>
      <div class="connect-hooks-list" data-hook-installations></div>
      <details class="connect-hooks-inactive" data-hook-inactive hidden>
        <summary>Revoked &amp; expired installations</summary>
        <div class="connect-hooks-inactive-content">
          <div class="connect-hooks-row-head">
            <button class="btn btn-ghost connect-hooks-revoke" type="button" data-hook-clear-inactive>Clear all revoked &amp; expired</button>
          </div>
          <div class="connect-hooks-list"></div>
        </div>
      </details>
    </div>
    <div class="connect-hooks-subsection">
      <h4>Recent decisions (redacted)</h4>
      <div class="connect-hooks-decisions" data-hook-decisions></div>
    </div>
    <details class="connect-hooks-advanced">
      <summary>
        Step 3 — Advanced: Manual token setup
        <span class="connect-hooks-hint" id="connect-hooks-setup-note">Only needed for headless CI, containers, or editing tool config files by hand. Most users should use Step 1 instead.</span>
      </summary>
      ${buildCreateFormMarkup()}
      <div class="connect-hooks-secret" data-hook-secret hidden aria-live="polite"></div>
    </details>`;
  const form = root.querySelector('[data-hook-create]');
  const baselineToggle = form.querySelector('input[name="baseline"]');
  const baselineTypeInput = form.querySelector('select[name="baselineType"]');
  const baselineNameInput = form.querySelector('input[name="baselineName"]');
  const syncBaselineFields = () => {
    baselineTypeInput.disabled = !baselineToggle.checked;
    baselineNameInput.disabled = !baselineToggle.checked;
  };
  baselineToggle.addEventListener('change', syncBaselineFields);
  syncBaselineFields();
  form.addEventListener('invalid', event => {
    const advanced = event.target.closest('.connect-hooks-advanced');
    if (advanced) advanced.open = true;
  }, true);

  let installations = [];
  let sessions = [];
  let refreshId = 0;
  const status = root.querySelector('[data-hook-error]');
  const box = root.querySelector('[data-hook-secret]');
  const advanced = root.querySelector('.connect-hooks-advanced');
  const error = message => { status.textContent = message; };

  function clearIssued() {
    box.replaceChildren();
    box.hidden = true;
  }

  function copyHookValue(label, value, success, failure) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn btn-ghost';
    button.textContent = label;
    button.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(value);
        toast(success);
      } catch {
        error(failure);
      }
    });
    return button;
  }

  const setupCommand = hookSetupCommand(globalThis.location.origin);
  const setupCode = document.createElement('code');
  setupCode.className = 'connect-hooks-command';
  setupCode.textContent = setupCommand;
  root.querySelector('[data-hook-setup-command]').append(setupCode, copyHookValue('Copy setup command', setupCommand,
    'Setup command copied.', 'Select the setup command to copy it manually.'));

  function tokenVisibilityButton(token) {
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'btn btn-ghost';
    toggle.textContent = 'Show';
    toggle.setAttribute('aria-label', 'Show Hook Token');
    toggle.addEventListener('click', () => {
      const show = token.type === 'password';
      token.type = show ? 'text' : 'password';
      toggle.textContent = show ? 'Hide' : 'Show';
      toggle.setAttribute('aria-label', toggle.textContent + ' Hook Token');
    });
    return toggle;
  }

  function showIssued(result, highRisk) {
    const profile = result.profile;
    const command = hookInstallerCommand(profile, result.credential.hostPlatform, globalThis.location.origin, highRisk);
    box.innerHTML = '<h4>Save this token now. It is shown only once.</h4><p>Run the install command, then paste the token into the private installer prompt.</p>';
    const tokenRow = document.createElement('div'); tokenRow.className = 'connect-hooks-token-row';
    const token = document.createElement('input'); token.type = 'password'; token.readOnly = true;
    token.autocomplete = 'off'; token.setAttribute('aria-label', 'New one-time Hook Token'); token.value = result.token;
    tokenRow.append(token, tokenVisibilityButton(token), copyHookValue('Copy token', result.token,
      'Token copied. Paste it into the installer prompt only.', 'Copy was unavailable. Select the token field to copy it manually.'));
    const commandRow = document.createElement('div'); commandRow.className = 'connect-hooks-token-row';
    const code = document.createElement('code'); code.className = 'connect-hooks-command'; code.textContent = command;
    commandRow.append(code, copyHookValue('Copy install command', command,
      'Install command copied.', 'Copy was unavailable. Select the command to copy it manually.'));
    const privacy = document.createElement('p'); privacy.className = 'connect-hooks-privacy';
    privacy.textContent = 'Shell wrappers remove file contents before sending. Native Claude HTTP sends full tool input over TLS to server memory. The decision feed stores redacted records only.';
    box.append(tokenRow, commandRow, privacy);
    if (result.credential.hostPlatform === 'claude_code') {
      const warning = document.createElement('p');
      warning.textContent = 'Native HTTP configuration contains the token. Ask your administrator to deploy it as private (0600) managed-settings.json. Keep it out of Git and environment variables. Requires Claude Code support for onFailure: block.';
      const reveal = document.createElement('button'); reveal.type = 'button'; reveal.className = 'btn btn-ghost'; reveal.textContent = 'Show native HTTP configuration (contains token)';
      reveal.addEventListener('click', () => {
        const pre = document.createElement('pre'); pre.className = 'connect-hooks-native-json'; pre.textContent = JSON.stringify(nativeHttpSettings(profile, highRisk), null, 2);
        const json = document.createElement('div'); json.className = 'connect-hooks-native-row';
        json.append(pre, copyHookValue('Copy JSON', pre.textContent,
          'Native HTTP configuration copied.', 'Select the JSON to copy it manually.'));
        reveal.replaceWith(json);
      });
      box.append(warning, reveal);
    }
    const hide = document.createElement('button'); hide.type = 'button'; hide.className = 'btn btn-ghost'; hide.textContent = 'Dismiss secret';
    hide.addEventListener('click', clearIssued); box.append(hide); box.hidden = false; advanced.open = true;
  }

  async function refresh() {
    const id = ++refreshId;
    try {
      const [list, feed, connected] = await Promise.all([get('/me/hooks'), get('/me/hooks/decisions'), get('/me/sessions')]);
      if (id !== refreshId) return;
      if (list.status !== 200) { error(extractHookError(list, 'Could not load hook installations')); return; }
      installations = list.body.installations;
      sessions = connected.status === 200 ? connected.body.sessions ?? [] : [];
      renderInstallations(root, installations, sessions);
      if (feed.status !== 200) { error(extractHookError(feed, 'Could not load hook decisions')); return; }
      root.querySelector('[data-hook-decisions]').innerHTML = feed.body.decisions.map(d => '<p class="connect-hooks-decision">' + escapeHtml(d.createdAt) + ' · <strong>' + escapeHtml(d.toolName) + '</strong> · ' + escapeHtml(d.decision) + ' · ' + escapeHtml(d.reasonCode) + ' · HMAC ' + escapeHtml(d.inputHash) + '</p>').join('') || '<p class="connect-hooks-empty">No recorded hook decisions.</p>';
    } catch (error_) {
      if (id === refreshId) error(clientHookError(error_, 'Could not load Local Hooks', 'Use Refresh to try again.'));
    }
  }

  async function submitHookChange(button, request, { expectedStatus, fallback, highRisk = false, onSuccess }) {
    button.disabled = true;
    error('');
    try {
      const response = await request();
      if (response.status !== expectedStatus) {
        error(extractHookError(response, fallback));
        return;
      }
      if (response.body?.token) showIssued(response.body, highRisk);
      onSuccess?.();
      await refresh();
    } catch (error_) {
      error(clientHookError(error_, fallback, 'Refresh installations before retrying.'));
    } finally {
      button.disabled = false;
    }
  }

  form.addEventListener('submit', event => {
    event.preventDefault();
    const submit = form.querySelector('button[type="submit"]');
    if (submit.disabled) return;
    const values = new FormData(form);
    const highRisk = values.has('highRisk'), hostPlatform = formText(values, 'hostPlatform');
    if (highRisk && !['claude_code', 'vscode'].includes(hostPlatform)) { error('This matcher preset is supported by Claude Code and VS Code. Other hosts use their native matcher settings.'); return; }
    const body = { hostPlatform, expiresInDays: Number(values.get('days')), bindingMode: formText(values, 'bindingMode'),
      zeroSessionPolicy: values.has('baseline') ? 'baseline' : 'unavailable', baselineElements: values.has('baseline')
        ? [{ type: formText(values, 'baselineType'), name: formText(values, 'baselineName') }] : [] };
    void submitHookChange(submit, () => post('/me/hooks', { body }), {
      expectedStatus: 201, fallback: 'Could not generate the setup token and command', highRisk,
    });
  });
  root.addEventListener('click', event => {
    const button = event.target.closest?.('[data-hook-action]'); if (!button) return;
    const row = button.closest('[data-hook-row]'), c = installations.find(i => i.id === row.dataset.hookRow);
    if (!c) return;
    const action = button.dataset.hookAction, path = '/me/hooks/' + encodeURIComponent(c.id);
    if (action === 'purge' || action === 'revoke') {
      const purging = action === 'purge';
      void submitHookChange(button, () => del(purging ? path + '/purge' : path), {
        expectedStatus: 204, fallback: purging ? 'Could not delete the hook installation' : 'Could not revoke the token',
        onSuccess: () => {
          if (!purging) clearIssued();
          installations = purging ? installations.filter(i => i.id !== c.id)
            : installations.map(i => i.id === c.id ? { ...i, revokedAt: new Date().toISOString() } : i);
          renderInstallations(root, installations, sessions);
        },
      });
      return;
    }
    void submitHookChange(button, () => updateHook(action, path, bindingBody(action, row, c)), {
      expectedStatus: 200, fallback: 'Could not update the hook installation',
    });
  });
  root.querySelector('[data-hook-clear-inactive]').addEventListener('click', event => {
    void submitHookChange(event.currentTarget, () => del('/me/hooks/inactive'), {
      expectedStatus: 200, fallback: 'Could not clear revoked and expired installations',
      onSuccess: () => {
        const now = Date.now();
        installations = installations.filter(c => credentialStatus(c, now) === 'Active');
        renderInstallations(root, installations, sessions);
      },
    });
  });
  root.querySelector('[data-hook-refresh]').addEventListener('click', () => { error(''); void refresh(); });
  await Promise.all([refresh(), initHookDeviceApproval(root, { hostLabel, onApproved: refresh, formatError: extractHookError })]);
}

function clientHookError(failure, fallback, guidance) {
  const detail = failure instanceof Error ? failure.message : '';
  return detail ? `${fallback} (${detail}). ${guidance}` : `${fallback}. ${guidance}`;
}

function formText(values, key) {
  const value = values.get(key);
  return typeof value === 'string' ? value : '';
}
function credentialStatus(c, now) {
  if (c.revokedAt) return 'Revoked';
  return Date.parse(c.expiresAt) <= now ? 'Expired' : 'Active';
}
function bindingBody(action, row, c) {
  const rotating = action === 'rotate';
  const pin = rotating ? c.pinnedSessionId : row.querySelector('[data-hook-pin]').value;
  const mode = rotating ? c.bindingMode : row.querySelector('[data-hook-mode]').value;
  return { hostPlatform: c.hostPlatform, pinnedSessionId: pin || null, bindingMode: pin ? 'pinned' : mode,
    zeroSessionPolicy: c.zeroSessionPolicy, baselineElements: c.baselineElements, expiresInDays: 30 };
}
function updateHook(action, path, body) {
  if (action === 'rotate') return post(path + '/rotate', { body });
  return patch(path, { body });
}
