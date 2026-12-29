import { del, get, post } from './api.js';
import { button, ConsoleDataList, element } from './console-data-list.js';
import { mountTestPush } from './companion-test-push.js';
import { confirmDialog } from './ui-utils.js';

const PATH = '/me/companion/ingest-tokens';
const SCOPES = ['zulip', 'agent', 'webhook', 'dollhouse', 'generic'];
const date = key => item => item[key] ? new Date(item[key]).toLocaleString() : 'Never';
const columns = [
  { key: 'label', label: 'Label' }, { key: 'source_scope', label: 'Scope' },
  { key: 'created_at', label: 'Created', value: date('created_at') },
  { key: 'expires_at', label: 'Expires', value: date('expires_at') },
  { key: 'status', label: 'Status' }, { key: 'last_used_at', label: 'Last used', value: date('last_used_at') },
];

export function canManageTokens(hasRoute) {
  return hasRoute('GET', PATH) && hasRoute('POST', PATH) && hasRoute('DELETE', PATH + '/:token_id');
}

// The API returns the complete metadata list. Apply filters and ordering before slicing.
async function tokenPage({ page, limit, sortBy, sortDir, filters, q, signal }) {
  const response = await get(PATH, { signal }).catch(() => null);
  if (response?.status !== 200 || !Array.isArray(response.body?.tokens)) {
    throw new Error('Could not load Companion tokens. Select Refresh to try again.');
  }
  const needle = q.toLowerCase();
  const items = response.body.tokens.filter(item =>
    Object.entries(filters).every(([key, value]) => item[key] === value) &&
    columns.some(({ key, value }) => String(value ? value(item) : item[key]).toLowerCase().includes(needle)));
  const direction = sortDir === 'asc' ? 1 : -1;
  items.sort((a, b) => direction * (String(a[sortBy] ?? '').localeCompare(String(b[sortBy] ?? '')) ||
    a.token_id.localeCompare(b.token_id)));
  const end = page * limit;
  return { items: items.slice(end - limit, end), page: { next_cursor: end < items.length ? String(end) : null } };
}

function field(title, input, name) {
  const label = element('label', 'data-list-label', title);
  input.name = name;
  input.required = true;
  label.append(input);
  return label;
}

function mintForm() {
  const form = element('form', 'int-token-form');
  const label = element('input');
  label.placeholder = 'e.g. Operations bridge';
  label.autocomplete = 'off';
  const scope = element('select');
  for (const source of SCOPES) scope.append(element('option', '', source));
  const days = element('input');
  Object.assign(days, { type: 'number', min: '1', max: '365', value: '30' });
  const submit = element('button', 'btn btn-primary', 'Mint token');
  submit.type = 'submit';
  form.append(field('Label', label, 'label'), field('Source scope', scope, 'source_scope'),
    field('Expires in days', days, 'expires_in_days'), submit);
  return { form, label, scope, days, submit };
}

function labelError(raw, normalized) {
  if (!normalized || normalized.length > 128 || /[\p{Cc}\p{Cs}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(raw)) {
    return 'Use a label with 1–128 visible characters on one line.';
  }
  if (/dhc_ing_[A-Za-z0-9_-]{43}/u.test(normalized)) return 'Remove the ingest token from the label.';
  return '';
}

function mintRejection(status) {
  switch (status) {
    case 400: return 'Check the label, source scope and expiration.';
    case 401:
    case 403: return 'Sign in again before minting a token.';
    case 429: return 'Too many requests. Wait a minute before trying again.';
    default: return '';
  }
}

function validMint(body) {
  return typeof body?.token === 'string' && /^dhc_ing_[A-Za-z0-9_-]{43}$/u.test(body.token) &&
    typeof body.token_id === 'string' && /^[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/iu.test(body.token_id);
}

function reveal(container, token, notify, dismiss) {
  const card = element('section', 'int-card int-token-card int-token-reveal');
  const title = element('h3', 'int-card-name', 'Copy your token now');
  title.tabIndex = -1;
  const line = element('div', 'int-token-copy');
  const snippet = element('code', '', 'DOLLHOUSE_COMPANION_INGEST_TOKEN=');
  const value = element('span', '', token);
  snippet.append(value);
  async function copy(prefix) {
    try {
      await navigator.clipboard.writeText(prefix + value.textContent);
      notify('Copied to clipboard.', 'success');
    } catch {
      notify('Clipboard unavailable. Select and copy the token manually.', 'error');
    }
  }
  line.append(snippet, button('Copy', () => copy('')),
    button('Copy environment variable', () => copy('DOLLHOUSE_COMPANION_INGEST_TOKEN=')));
  card.append(title, element('p', '', 'This token will never be shown again. Save it in your bridge’s secret manager.'),
    line, button('Dismiss', dismiss));
  container.replaceChildren(card);
  title.focus();
}

export function mountCompanionTokens(host, notify, hasRoute) {
  const controller = new AbortController();
  const { signal } = controller;
  const { form, label, scope, days, submit } = mintForm();
  const card = element('section', 'int-card int-token-card');
  const error = element('div', 'int-form-error');
  error.setAttribute('role', 'alert');
  const secret = element('div');
  card.append(element('h2', 'int-title', 'Companion Ingest Tokens'),
    element('p', '', 'Let a bridge send alerts to your Companion devices. Choose generic only if it needs every source.'),
    form, error);
  host.replaceChildren();
  mountTestPush(host, hasRoute, signal);
  host.append(card, secret);

  let revealedId;
  function dismiss() {
    revealedId = undefined;
    secret.replaceChildren();
    submit.disabled = false;
    label.focus();
  }

  function revokeAction(item) {
    if (item.status !== 'active') return null;
    const revoke = button('Revoke', async () => {
      const approved = await confirmDialog(`Revoke “${item.label}”? Its bridge will stop sending alerts.`, 'Revoke');
      if (!approved || signal.aborted) return;
      revoke.disabled = true;
      const response = await del(PATH + '/' + encodeURIComponent(item.token_id), { signal }).catch(() => null);
      if (signal.aborted) return;
      if (response?.status === 200) {
        if (revealedId === item.token_id) dismiss();
        notify('Token revoked.', 'success');
      } else notify('Could not revoke this token.', 'error');
      list.resetPage();
    });
    revoke.classList.add('int-danger');
    revoke.setAttribute('aria-label', 'Revoke ' + item.label);
    return revoke;
  }

  const list = new ConsoleDataList(host, {
    label: 'Companion ingest tokens', empty: 'No tokens yet. Mint a token to connect a bridge.',
    columns, sortableFields: ['created_at', 'label', 'source_scope', 'expires_at', 'status', 'last_used_at'],
    filterFacets: [
      { key: 'source_scope', label: 'Scope', options: SCOPES },
      { key: 'status', label: 'Status', options: ['active', 'expired', 'revoked'] },
    ],
    fetchPage: tokenPage, renderAction: revokeAction,
  });
  list.activate();

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const normalized = label.value.normalize('NFC').trim();
    error.textContent = labelError(label.value, normalized);
    if (error.textContent) {
      label.focus();
      return;
    }
    submit.disabled = true;
    const body = { label: normalized, source_scope: scope.value, expires_in_days: days.valueAsNumber };
    const response = await post(PATH, { body, signal, idempotencyKey: null }).catch(() => null);
    if (signal.aborted) return;
    if (response?.status === 201 && validMint(response.body)) {
      revealedId = response.body.token_id;
      reveal(secret, response.body.token, notify, dismiss);
      label.value = '';
    } else {
      submit.disabled = false;
      const rejection = mintRejection(response?.status);
      if (rejection) {
        error.textContent = rejection;
        return;
      }
      error.textContent = 'Could not show a new token. Check the list before retrying.';
    }
    list.resetPage();
  });

  return {
    refresh: () => list.resetPage(),
    destroy() {
      controller.abort();
      list.destroy();
      secret.replaceChildren();
      host.replaceChildren();
    },
  };
}
