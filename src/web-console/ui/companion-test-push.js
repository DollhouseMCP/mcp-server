import { get, post } from './api.js';
import { button, element } from './console-data-list.js';

const KEYS = '/me/companion/push-keys';
const TEST = '/me/companion/test-notification';
const ALGORITHM = 'x25519-hkdf-sha256-aes256gcm-v1';
const utf8 = new TextEncoder();
const message = utf8.encode(JSON.stringify({
  v: 1, title: 'Dollhouse encryption test', body: 'Your Companion device decrypted this notification.',
}));

function encode(bytes) {
  return btoa(String.fromCodePoint(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

// Companion push v1 binds both the key derivation and the GCM tag to the routing context.
async function seal({ device_id, key_id, alg, public_key }) {
  if (alg !== ALGORITHM || !/^[A-Za-z0-9_-]{43}$/u.test(public_key)) throw new Error('Invalid push key');
  const recipient = Uint8Array.from(atob(public_key.replaceAll('-', '+').replaceAll('_', '/')), c => c.codePointAt(0));
  const { subtle } = crypto;
  const peer = await subtle.importKey('raw', recipient, 'X25519', false, []);
  const pair = await subtle.generateKey('X25519', false, ['deriveKey']);
  const epk = new Uint8Array(await subtle.exportKey('raw', pair.publicKey));
  const material = await subtle.deriveKey({ name: 'X25519', public: peer }, pair.privateKey, 'HKDF', false, ['deriveKey']);
  const context = `${device_id}|${key_id}|dollhouse`;
  const key = await subtle.deriveKey({
    name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array([...epk, ...recipient]),
    info: utf8.encode('dollhouse-companion-push-e2ee-v1|' + context),
  }, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ct = await subtle.encrypt({
    name: 'AES-GCM', iv: nonce, additionalData: utf8.encode(`v1|${alg}|${context}`),
  }, key, message);
  return { device_id, key_id, alg, epk: encode(epk), nonce: encode(nonce), ct: encode(new Uint8Array(ct)) };
}

function failure(status) {
  if (status === 401 || status === 403) return 'Sign in again to test notifications.';
  if (status === 429) return 'Too many requests. Try again later.';
  if (status === 409) return 'Device keys changed. Try again to refresh them.';
  return 'Could not send the encrypted test notification. Try again later.';
}

async function sendTest(signal) {
  const discovery = await get(KEYS, { signal });
  const keys = discovery.body?.push_keys;
  if (discovery.status !== 200 || !Array.isArray(keys)) return failure(discovery.status);
  if (!keys.length) return 'Enroll a push encryption key in Companion first.';
  if (keys.length > 20) return 'This test supports up to 20 enrolled devices.';
  const encrypted_payloads = await Promise.all(keys.map(seal)).catch(() => null);
  if (!encrypted_payloads) return 'Encryption failed. Check browser support for X25519 and your device keys.';
  if (signal.aborted) return '';
  const response = await post(TEST, { body: { encrypted_payloads }, signal });
  const count = response.body?.apns_accepted;
  if (response.status !== 200 || !Number.isInteger(count) || count < 0 || count > keys.length) return failure(response.status);
  if (!count) return 'APNs accepted no notifications. Check your push configuration and device registration.';
  const summary = keys.length === 1 ? 'APNs accepted the notification.' : `APNs accepted ${count} of ${keys.length} notifications.`;
  return summary + ' Check Companion for the decrypted test message.';
}

export function mountTestPush(host, hasRoute, signal) {
  if (!hasRoute?.('GET', KEYS) || !hasRoute('POST', TEST)) return;
  const card = element('section', 'int-card int-token-card');
  const status = element('p');
  status.setAttribute('role', 'status');
  const send = button('Send Test Encrypted Notification', async () => {
    send.disabled = true;
    status.textContent = 'Preparing encrypted test…';
    const outcome = await sendTest(signal).catch(() => failure());
    if (signal.aborted) return;
    status.textContent = outcome;
    send.disabled = false;
  });
  card.append(element('h2', 'int-title', 'Encrypted notifications'),
    element('p', '', 'Your browser encrypts a Dollhouse test message for each enrolled device. No ingest token is needed.'),
    send, status);
  host.append(card);
}
