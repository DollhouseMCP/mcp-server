/** Progressive enhancement for the nonce-protected signup form. */
export const SIGNUP_PAGE_SCRIPT = `
(() => {
  const form = document.querySelector('form[action="/signup"]');
  const row = document.getElementById('tos-row');
  const consent = document.getElementById('tos-checkbox');
  const tosAlert = document.getElementById('tos-alert');
  const email = document.getElementById('signup-email');
  const emailButton = form.querySelector('button[value=magic-link]');
  const submitError = document.getElementById('signup-error');
  const signup = document.getElementById('signup-form-panel');
  const inbox = document.getElementById('signup-inbox-panel');
  const inboxTitle = document.getElementById('signup-inbox-title');
  const changeEmail = document.getElementById('signup-change-email');
  const csrf = form.elements.namedItem('_csrf');
  const buttons = form.querySelectorAll('button[type=submit]');
  const json = { Accept: 'application/json' };
  const unavailable = 'We couldn’t start sign-up. Please try again.';
  let busy = false;

  function setBusy(value) {
    busy = value;
    for (const button of buttons) button.disabled = value;
  }

  function clearTosError() {
    tosAlert.hidden = true;
    row.classList.remove('tos-error');
    consent.removeAttribute('aria-invalid');
    consent.removeAttribute('aria-describedby');
  }

  function showError(message) {
    submitError.textContent = message;
    submitError.hidden = false;
    submitError.focus();
  }

  function resetVerification() {
    const widget = form.querySelector('.cf-turnstile');
    if (widget && typeof window.turnstile?.reset === 'function') {
      window.turnstile.reset(widget);
    }
  }

  async function refreshCsrf() {
    try {
      const response = await fetch('/signup', { headers: json, mode: 'same-origin' });
      if (!response.ok) return false;
      const result = await response.json();
      if (typeof result.csrfToken !== 'string') return false;
      csrf.value = result.csrfToken;
      return true;
    } catch {
      return false;
    }
  }

  async function sendLink(submitter) {
    const body = new URLSearchParams(new FormData(form));
    body.set('provider', submitter.value);
    const address = email.value.trim();
    const originalLabel = submitter.textContent;
    setBusy(true);
    submitter.textContent = 'Sending link…';
    try {
      const response = await fetch('/signup', {
        method: 'POST',
        mode: 'same-origin',
        headers: { ...json, 'Content-Type': 'application/x-www-form-urlencoded' },
        body
      });
      const result = await response.json();
      if (!response.ok) {
        if (result.error === 'invalid_csrf' && await refreshCsrf()) {
          showError('Your sign-up session was refreshed. Please try again.');
        } else {
          showError(result.message || unavailable);
        }
        return;
      }
      // Preserve the real console login transaction and its signed interaction
      // cookies. Only the bound magic-link interaction can acknowledge the send.
      const next = new URL(result.redirectTo, location.origin);
      if (next.origin !== location.origin || next.pathname !== '/api/v1/auth/login') {
        throw new Error('Unexpected signup handoff');
      }
      const handoff = await fetch(next, { headers: json, mode: 'same-origin' });
      if (!handoff.ok || (await handoff.json()).status !== 'check_email') {
        throw new Error('Signup handoff did not complete');
      }
      document.getElementById('signup-inbox-email').textContent = address;
      signup.hidden = true;
      inbox.hidden = false;
      inboxTitle.focus();
    } catch {
      await refreshCsrf();
      showError(unavailable);
    } finally {
      setBusy(false);
      submitter.textContent = originalLabel;
      if (inbox.hidden) resetVerification();
    }
  }

  form.noValidate = true;
  form.addEventListener('submit', (event) => {
    if (busy) {
      event.preventDefault();
      return;
    }
    submitError.hidden = true;
    if (!consent.checked) {
      event.preventDefault();
      tosAlert.hidden = false;
      row.classList.add('tos-error');
      consent.setAttribute('aria-invalid', 'true');
      consent.setAttribute('aria-describedby', 'tos-alert');
      consent.focus();
      row.scrollIntoView({ block: 'nearest' });
      return;
    }
    const submitter = event.submitter;
    if (!email || submitter?.value !== 'magic-link') return;
    email.required = true;
    const valid = email.reportValidity();
    email.required = false;
    if (!valid || typeof fetch === 'function') event.preventDefault();
    if (valid && typeof fetch === 'function') {
      sendLink(submitter).catch(() => showError(unavailable));
    }
  });

  // Implicit submission otherwise picks the first provider button.
  email?.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.isComposing || event.defaultPrevented) return;
    event.preventDefault();
    if (!busy) form.requestSubmit(emailButton);
  });

  consent.addEventListener('change', () => {
    if (consent.checked) clearTosError();
  });

  changeEmail?.addEventListener('click', async () => {
    changeEmail.disabled = true;
    const refreshed = await refreshCsrf();
    form.reset();
    clearTosError();
    document.getElementById('signup-inbox-email').textContent = '';
    inbox.hidden = true;
    signup.hidden = false;
    changeEmail.disabled = false;
    resetVerification();
    if (refreshed) email.focus();
    else showError('We couldn’t refresh sign-up. Reload the page or try again.');
  });
})();
`;
