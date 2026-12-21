import { get, post } from './api.js';
import { element } from './console-data-list.js';

export function normalizeSetupCode(raw) {
  const code = raw?.trim();
  if (!code || !/^[23456789A-HJ-NP-Za-hj-np-z]{4}-?[23456789A-HJ-NP-Za-hj-np-z]{4}$/.test(code)) return null;
  return (code.length === 8 ? code.slice(0, 4) + '-' + code.slice(4) : code).toUpperCase();
}

export function hookDeviceCodeFromLocation() {
  return normalizeSetupCode(new URLSearchParams(globalThis.location.search).get('hook_device'));
}

export function hookDeviceReturnPath() {
  const code = hookDeviceCodeFromLocation();
  return code ? '/ui/?hook_device=' + encodeURIComponent(code) : '/ui';
}

function clearHookDeviceUrl() {
  const url = new URL(globalThis.location.href);
  if (!url.searchParams.has('hook_device')) return;
  url.searchParams.delete('hook_device');
  globalThis.history.replaceState(globalThis.history.state, '', url.pathname + url.search + url.hash);
}

export function hookApprovalMarkup() {
  return `<section class="connect-hooks-approval" data-hook-approval aria-labelledby="hook-device-heading" hidden></section>
    <p class="connect-hooks-error" data-hook-device-error role="status"></p>
    <p class="connect-hooks-device-result" data-hook-device-result role="status" hidden></p>`;
}

export function hookPairingFormMarkup() {
  return `<form class="connect-hooks-device-form" data-hook-device-form>
      <label class="connect-hooks-field">
        <span>Pairing code</span>
        <input name="userCode" maxlength="9" placeholder="e.g. ABCD-2345" aria-describedby="hook-pairing-help" autocomplete="off" spellcheck="false" required>
      </label>
      <button class="btn btn-ghost" type="submit">Look up pairing code</button>
    </form>`;
}

export async function initHookDeviceApproval(root, { hostLabel, onApproved, formatError }) {
  const form = root.querySelector('[data-hook-device-form]');
  const input = form.elements.userCode;
  const lookup = form.querySelector('button');
  const card = root.querySelector('[data-hook-approval]');
  const feedback = root.querySelector('[data-hook-device-error]');
  const result = root.querySelector('[data-hook-device-result]');

  async function decide(userCode, action) {
    setBusy(true);
    feedback.textContent = '';
    try {
      const response = await post('/me/hooks/device/approve', { body: { userCode, action } });
      if (response.status !== 200) {
        feedback.textContent = formatError(response, 'Could not respond to the setup request');
        return;
      }
      card.hidden = true;
      card.replaceChildren();
      clearHookDeviceUrl();
      showResult(response.body.status);
      if (response.body.status === 'approved') await onApproved();
    } catch {
      feedback.textContent = 'Could not complete the setup request. Check your connection and try again.';
    } finally { setBusy(false); }
  }

  function setBusy(busy) {
    input.disabled = lookup.disabled = busy;
    for (const button of card.querySelectorAll('button')) button.disabled = busy;
  }

  function showResult(status) {
    result.classList.toggle('is-approved', status === 'approved');
    result.textContent = status === 'approved'
      ? 'Approved! Return to your terminal — your hooks are being installed now.'
      : 'Setup denied. Return to your terminal to start a new request.';
    result.hidden = false;
  }

  async function preview(userCode) {
    card.hidden = true;
    card.replaceChildren();
    result.hidden = true;
    feedback.textContent = '';
    if (!userCode) { feedback.textContent = 'Enter the pairing code shown in your terminal.'; return; }
    setBusy(true);
    try {
      const response = await get('/me/hooks/device/' + encodeURIComponent(userCode));
      if (response.status !== 200) {
        feedback.textContent = formatError(response, 'Could not load this setup request');
        return;
      }
      const request = response.body;
      if (request.status !== 'pending') {
        showResult(request.status);
        clearHookDeviceUrl();
        return;
      }
      renderApproval(card, request, hostLabel);
      card.querySelector('[data-hook-device-approve]').addEventListener('click', () => void decide(userCode, 'approve'));
      card.querySelector('[data-hook-device-deny]').addEventListener('click', () => void decide(userCode, 'deny'));
      card.hidden = false;
      card.querySelector('h4').focus();
    } catch {
      feedback.textContent = 'Could not load this setup request. Check your connection and try again.';
    } finally { setBusy(false); }
  }

  form.addEventListener('submit', event => {
    event.preventDefault();
    if (lookup.disabled) return;
    if (form.nextElementSibling !== card) form.after(card, feedback, result);
    void preview(normalizeSetupCode(input.value));
  });
  const code = hookDeviceCodeFromLocation();
  if (code) {
    input.value = code;
    await preview(code);
  }
}

function renderApproval(card, request, hostLabel) {
  const heading = element('h4', '', 'Approve Hooks on ' + (request.deviceLabel || 'this device'));
  heading.id = 'hook-device-heading';
  heading.tabIndex = -1;
  const code = element('p', '', 'Pairing code ');
  code.append(element('code', 'connect-hooks-user-code', request.userCode));
  const tools = element('ul', 'connect-hooks-device-tools');
  for (const platform of request.platforms) tools.append(element('li', '', hostLabel(platform)));
  card.replaceChildren(heading, element('p', '', 'Confirm this code matches the one displayed in your terminal.'), code, tools);
  if (request.highRiskOnly) card.append(element('p', '', 'Only high-risk tool calls will be checked.'));
  const actions = element('div', 'connect-hooks-row-actions');
  const approve = element('button', 'btn btn-primary', 'Approve Hooks on This Device');
  const deny = element('button', 'btn btn-ghost', 'Deny');
  approve.type = deny.type = 'button';
  approve.dataset.hookDeviceApprove = '';
  deny.dataset.hookDeviceDeny = '';
  actions.append(approve, deny);
  card.append(actions);
}
