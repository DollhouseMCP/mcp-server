/**
 * Shared hosted auth chrome, using the Atelier palette and the first-party
 * logo and fonts already served by the embedded authorization server.
 */
const AUTH_STYLES = `
  :root {
    color-scheme: light;
    --ink-950: #0a1020;
    --ink-900: #18243a;
    --ink-700: #324563;
    --ink-500: #586984;
    --line: #c8d5e9;
    --paper: #f3f7ff;
    --paper-strong: #fff;
    --surface-1: #eaf1ff;
    --surface-2: #f8fbff;
    --signal: #1e40af;
    --signal-2: #3b82f6;
    --accent: #f97316;
    --accent-soft: #fff1e5;
    --shadow-card: 0 1.5rem 2.9rem -1.35rem rgba(13, 35, 69, .34);
    --font-body: Manrope, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    --font-heading: "Plus Jakarta Sans", var(--font-body);
    --font-mono: "IBM Plex Mono", ui-monospace, monospace;
    --step--1: .875rem;
    --step-0: 1rem;
    --step-1: 1.125rem;
    --step-2: clamp(1.5rem, 1.25rem + 1vw, 2rem);
    --gutter: max(16px, min(4vw, 2.5rem), env(safe-area-inset-left, 0px), env(safe-area-inset-right, 0px));
    --wash: #dbe8ff;
    --on-signal: #fff;
    --signal-hover: #18358f;
    --alert-bg: #fff2f2;
    --alert-text: #991b1b;
    --success: #166534;
    --warning: #9a3412;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      color-scheme: dark;
      --ink-950: #f3f7ff;
      --ink-900: #e1ebff;
      --ink-700: #c8d5e9;
      --ink-500: #a8bad6;
      --line: #3b506f;
      --paper: #0a1020;
      --paper-strong: #18243a;
      --surface-1: #263955;
      --surface-2: #101b30;
      --signal: #96bfff;
      --signal-2: #60a5fa;
      --accent-soft: #39251e;
      --wash: #172f55;
      --on-signal: #0a1020;
      --signal-hover: #bdd7ff;
      --shadow-card: 0 1.5rem 2.9rem -1.35rem rgba(0, 0, 0, .55);
      --alert-bg: #401e2b;
      --alert-text: #ffbaba;
      --success: #86efac;
      --warning: #fdba74;
    }
  }
  *, *::before, *::after { box-sizing: border-box; }
  [hidden] { display: none !important; }
  body {
    margin: 0;
    min-height: 100vh;
    padding-bottom: env(safe-area-inset-bottom, 0px);
    overflow-wrap: anywhere;
    color: var(--ink-900);
    background:
      radial-gradient(110% 65% at 0% 0%, var(--wash), transparent 64%),
      radial-gradient(90% 50% at 100% 0%, var(--accent-soft), transparent 62%),
      var(--paper);
    font: var(--step-0)/1.55 var(--font-body);
  }
  .auth-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: .55rem 1rem;
    min-height: 4.25rem;
    padding: .65rem var(--gutter);
    padding-top: calc(.65rem + env(safe-area-inset-top, 0px));
    background: var(--paper-strong);
    border-bottom: 1px solid var(--line);
  }
  .auth-brand {
    display: inline-flex;
    align-items: center;
    gap: .7rem;
    color: var(--ink-950);
    font: 800 1.12rem/1.2 var(--font-heading);
  }
  .auth-brand img { display: block; border-radius: .5rem; }
  .auth-panel {
    width: min(32rem, calc(100% - 2 * var(--gutter)));
    margin: clamp(1.5rem, 5vh, 3rem) auto;
    padding: clamp(16px, 4vw, 2.35rem);
    background: var(--paper-strong);
    border: 1px solid var(--line);
    border-radius: 1.3rem;
    box-shadow: var(--shadow-card);
  }
  h1, h2 {
    margin: 0;
    color: var(--ink-950);
    font-family: var(--font-heading);
    line-height: 1.18;
  }
  h1 { font-size: var(--step-2); font-weight: 800; letter-spacing: -.02em; }
  h2 { font-size: var(--step-1); }
  p { margin: .65rem 0 0; }
  a { color: var(--signal); text-underline-offset: .16em; }
  a:hover { color: var(--ink-950); }
  :focus-visible { outline: 3px solid var(--signal-2); outline-offset: 3px; }
  .subtitle, .muted { color: var(--ink-700); }
  .muted { font-size: var(--step--1); }
  .auth-panel form { margin-top: 1.2rem; }
  .auth-panel label { display: block; font-size: var(--step--1); font-weight: 700; }
  .auth-panel input:not([type=hidden], [type=checkbox]) {
    display: block;
    width: 100%;
    min-height: 44px;
    margin: .3rem 0 .85rem;
    padding: .55rem .75rem;
    border: 1px solid #8497b4;
    border-radius: .55rem;
    background: var(--paper-strong);
    color: var(--ink-950);
    font: inherit;
    font-size: 16px;
  }
  input::placeholder { color: var(--ink-500); opacity: 1; }
  input[type=checkbox] { accent-color: var(--signal); }
  fieldset { border: 0; padding: 0; margin: 0; min-inline-size: 0; }
  legend { font-weight: 800; margin-bottom: .45rem; padding: 0; }
  .btn, .auth-panel button {
    display: inline-flex;
    justify-content: center;
    align-items: center;
    min-height: 44px;
    max-width: 100%;
    overflow-wrap: anywhere;
    padding: .62rem 1rem;
    border: 1px solid var(--signal);
    border-radius: .6rem;
    background: var(--signal);
    color: var(--on-signal);
    font: 800 var(--step--1)/1.35 var(--font-body);
    cursor: pointer;
    text-align: center;
    text-decoration: none;
  }
  .btn:hover, .auth-panel button:hover { background: var(--signal-hover); color: var(--on-signal); }
  .btn.btn-secondary, .auth-panel button.btn-secondary {
    border-color: #8497b4;
    background: var(--paper-strong);
    color: var(--signal);
  }
  .btn.btn-secondary:hover, .auth-panel button.btn-secondary:hover { background: var(--surface-1); }
  .auth-panel button:disabled { cursor: wait; opacity: .65; }
  .auth-panel .btn, .auth-panel button { width: 100%; }
  .auth-actions { display: grid; gap: .65rem; list-style: none; padding: 0; margin: 1.2rem 0 0; }
  .auth-actions a { display: flex; }
  .auth-actions p { margin: 0; }
  .auth-footer { margin-top: 1.25rem; padding-top: 1.1rem; border-top: 1px solid var(--line); }
  .auth-note {
    margin-top: 1rem;
    padding: .75rem 1rem;
    border: 1px solid var(--line);
    border-radius: .65rem;
    background: var(--surface-2);
    color: var(--ink-700);
    font-size: var(--step--1);
  }
  .auth-alert {
    margin: 1rem 0 0;
    padding: .65rem .85rem;
    border: 1px solid var(--alert-text);
    border-radius: .55rem;
    background: var(--alert-bg);
    color: var(--alert-text);
    font-size: var(--step--1);
  }
  .auth-symbol {
    display: grid;
    place-items: center;
    width: 3rem;
    height: 3rem;
    margin: 0 0 .95rem;
    border: 1px solid var(--line);
    border-radius: .85rem;
    background: var(--surface-1);
    color: var(--signal);
  }
  code { font-family: var(--font-mono); overflow-wrap: anywhere; }
  .backlink { display: inline-flex; align-items: center; min-height: 44px; margin-top: 1rem; font-weight: 700; }
  .qr { display: flex; justify-content: center; margin-bottom: 1rem; }
  .qr svg { width: 200px; height: 200px; max-width: 100%; }
`;

export const ENVELOPE_ICON = '<span class="auth-symbol" aria-hidden="true"><svg width="25" height="25" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="3"/><path d="m4 7 8 6 8-6"/></svg></span>';

interface AuthPageOptions {
  readonly styleNonce?: string;
  readonly styles?: string;
  readonly head?: string;
  readonly script?: string;
  readonly headerDetails?: string;
  readonly wide?: boolean;
}

/** The embedded AS stamps its response nonce. A standalone route can supply its own. */
export function renderAuthPage(title: string, content: string, options: AuthPageOptions = {}): string {
  const nonce = options.styleNonce ? ` nonce="${escapeAuthHtml(options.styleNonce)}"` : '';
  const mainClass = options.wide ? 'auth-shell' : 'auth-panel';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${escapeAuthHtml(title)}</title>
<link rel="icon" type="image/png" href="/dollhouse-logo.png">
<link rel="stylesheet" href="/fonts.css">
${options.head ?? ''}
<style${nonce}>${AUTH_STYLES}${options.styles ?? ''}</style>
</head>
<body>
<header class="auth-header">
  <div class="auth-brand"><img src="/dollhouse-logo.png" alt="" width="34" height="34">DollhouseMCP</div>
  ${options.headerDetails ?? ''}
</header>
<main class="${mainClass}">
${content}
</main>
${options.script ?? ''}
</body>
</html>`;
}

export function escapeAuthHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}
