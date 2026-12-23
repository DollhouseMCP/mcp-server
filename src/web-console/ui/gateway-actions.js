import { post } from './api.js';

export const gatewayPath = '/me/supervision-gateway';

export async function openTrace(target, toast) {
  try {
    const result = await post(gatewayPath + '/handoff', { body: target });
    if (result.status !== 200) throw new Error('Trace handoff unavailable');
    const url = new URL(result.body.url);
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if ((url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) ||
        url.username || url.password || url.pathname !== '/console' || url.search || !url.hash.startsWith('#handoff=')) {
      throw new Error('Invalid trace destination');
    }
    globalThis.location.assign(url.href);
  } catch {
    toast('Could not open a deep trace. Request a new link and try again.', 'error');
  }
}

export function remainingTime(expiresAt) {
  const seconds = Math.max(0, Math.ceil((Date.parse(expiresAt) - Date.now()) / 1000));
  if (!Number.isFinite(seconds)) return '';
  return seconds ? Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0') + ' left' : 'Expired';
}

export function updateCountdowns(host) {
  for (const timer of host.querySelectorAll('[data-expires-at]')) {
    timer.textContent = remainingTime(timer.dataset.expiresAt);
    if (timer.textContent === 'Expired') {
      for (const action of timer.closest('article, tr').querySelectorAll('[data-approval-action]')) action.disabled = true;
    }
  }
}
