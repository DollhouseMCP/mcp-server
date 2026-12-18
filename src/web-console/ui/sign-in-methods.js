import { get, post } from './api.js';
import { confirmDialog, escapeHtml } from './ui-utils.js';

const PATH = '/me/security/logins';

export function renderSignInMethods({ logins, methods }) {
  const count = logins.filter(login => login.active).length;
  const rows = logins.map((login, index) => {
    const disabled = count <= Number(login.active);
    const label = escapeHtml([login.label, login.name || login.sub].join(' · '));
    return `<li>
      <span>${label}${login.current ? ' (current)' : ''}${login.active ? '' : ' (unavailable)'}</span>
      <button type="button" class="btn btn-ghost" data-unlink="${index}" aria-label="Unlink ${label}"
        ${disabled ? 'disabled aria-describedby="keep-login"' : ''}>Unlink</button>
    </li>`;
  });
  return `
    <h3 class="security-section-title">Sign-in methods</h3>
    <ul class="security-logins">${rows.join('')}</ul>
    ${count <= 1 ? '<p class="security-muted" id="keep-login">Keep at least one working sign-in method. Link another before removing your last one.</p>' : ''}
    <form class="security-actions">
      <label class="portfolio-field">Add a sign-in method
        <select name="method">${methods.map((method, i) => `<option value="${i}">${escapeHtml(method.label)}</option>`).join('')}</select>
      </label>
      <label class="portfolio-field" data-email hidden>Email address
        <input name="email" type="email" autocomplete="email" maxlength="254">
      </label>
      <button class="btn btn-primary" type="submit">Link method</button>
    </form>
    <p role="status" class="security-muted"></p>
    <a href="/api/v1/auth/reauth?return_to=%2Fui%2F%3Fsecurity%3D1" hidden>Verify your identity</a>`;
}

function showResult(section, result) {
  const message = section.querySelector('[role="status"]');
  if (result.problemCode === 'recent_login_required') {
    message.textContent = 'Verify your identity, then try again within five minutes.';
    section.querySelector('a').hidden = false;
  } else if (result.status === 429) {
    message.textContent = 'Too many attempts. Wait a minute and try again.';
  } else if (result.body?.sent) {
    message.textContent = 'Check your email and open the link in this browser within five minutes.';
  } else {
    message.textContent = 'Could not change sign-in methods. Close Security and try again.';
  }
}

async function change(section, operation, body) {
  if (section.hasAttribute('aria-busy')) return;
  section.setAttribute('aria-busy', 'true');
  try {
    const result = await post(PATH + '/' + operation, { body });
    if (result.status !== 200) return showResult(section, result);
    if (result.body.signed_out) {
      globalThis.location.href = '/api/v1/auth/login';
    } else if (result.body.unlinked) {
      await loadSignInMethods(section);
      section.querySelector('[role="status"]').textContent = 'Sign-in method unlinked.';
      section.querySelector('select').focus();
    } else if (result.body.url) {
      const url = new URL(result.body.url, globalThis.location.origin);
      if (url.protocol !== 'https:' && url.origin !== globalThis.location.origin) throw new Error('Invalid sign-in URL');
      globalThis.location.assign(url.href);
    } else {
      showResult(section, result);
    }
  } catch {
    showResult(section, {});
  } finally {
    section.removeAttribute('aria-busy');
  }
}

export async function loadSignInMethods(section) {
  const result = await get(PATH);
  if (result.status !== 200) throw new Error('Sign-in methods unavailable');
  const { methods, logins } = result.body;
  section.innerHTML = renderSignInMethods(result.body);
  const select = section.querySelector('select');
  const email = section.querySelector('input');
  const selected = () => methods[Number(select.value)];
  const update = () => {
    email.required = selected().email;
    section.querySelector('[data-email]').hidden = !email.required;
  };
  update();
  select.addEventListener('change', update);
  section.querySelector('form').addEventListener('submit', event => {
    event.preventDefault();
    const method = selected();
    void change(section, 'link', { method: method.id, ...(method.email ? { email: email.value } : {}) });
  });
  section.querySelectorAll('[data-unlink]').forEach(button => button.addEventListener('click', async () => {
    const login = logins[Number(button.dataset.unlink)];
    const warning = login.current ? ' This will sign you out.' : '';
    if (await confirmDialog(`Unlink ${login.label} (${login.name || login.sub})?${warning}`, 'Unlink')) {
      await change(section, 'unlink', { sub: login.sub });
    }
  }));
}
