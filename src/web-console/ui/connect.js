/** Guided setup for connecting remote MCP clients to this deployment. */

import { get } from './api.js';
import { connectClientFromSearch } from './connect-intent.js';
import { createConnectChecklist } from './connect-onboarding.js';
import { hookDeviceCodeFromLocation } from './hook-device.js';
import { escapeHtml, relAgo } from './ui-utils.js';
import { connectionArtifacts, DEFAULT_CONNECTION_NAME, validateConnectionName, validateHostedMcpEndpoint } from './connect-config.js';
import { coreConnectionClients } from './connect-catalog.js';
import { nativeConnectionClients } from './connect-native-clients.js';
import { additionalConnectionClients } from './connect-extra-clients.js';

const METADATA_PATH = '/.well-known/oauth-protected-resource';

export { connectionArtifacts, validateHostedMcpEndpoint } from './connect-config.js';

let host;
let notify = () => {};
let sessionsTabAvailable = false;
let selectedClient = 'claude-code';
let selectedRoute = '';
let catalogReady = false;
let checklist;
let nameReady = false;
let nameEdited = false;
let stopLiveChecks = () => {};
let liveChecksStarted = false, sessionRequest = 0;

export function connectedAppsMarkup(sessions, failed = false) {
  if (failed) return '<div class="connect-state connect-state--error"><strong>Could not check connected apps.</strong><span>Use Refresh to try again.</span></div>';
  if (!Array.isArray(sessions) || sessions.length === 0) {
    return '<div class="connect-state"><strong>No connected apps yet.</strong><span>Complete setup and OAuth in your client, then refresh this check.</span></div>';
  }
  const apps = sessions.map(session => {
    const name = session?.client_info?.name || 'MCP client';
    const version = session?.client_info?.version ? ` ${session.client_info.version}` : '';
    const activity = session?.last_active_at ? ` · last active ${relAgo(session.last_active_at)}` : '';
    const escapedSessionLabel = escapeHtml(`${name}${version}${activity}`);
    return `<li>${escapedSessionLabel}</li>`;
  }).join('');
  const appLabel = sessions.length === 1 ? 'app' : 'apps';
  return `<div class="connect-state connect-state--ok"><strong>${sessions.length} connected ${appLabel}</strong><ul>${apps}</ul></div>`;
}

export async function init(panelEl, ctx = {}) {
  host = panelEl;
  stopLiveChecks(); liveChecksStarted = false;
  const hint = connectClientFromSearch(globalThis.location.search);
  selectedClient = hint || 'claude-code';
  nameReady = false;
  nameEdited = false;
  selectedRoute = '';
  catalogReady = false;
  notify = ctx.toast || notify;
  sessionsTabAvailable = ctx.hasRoute?.('GET', '/me/sessions') === true
    && ctx.hasRoute?.('GET', '/me/security/sessions') === true;
  delete host.dataset.endpoint;
  host.innerHTML = pageShell();
  bindStaticActions();
  checklist = createConnectChecklist(host, selectedClient, hint);
  if (ctx.connectBootstrap) applyConnectionStatus(ctx.connectBootstrap);
  await Promise.all([loadEndpoint(), refreshSessions(), mountLocalHooks(ctx)]);
}

async function mountLocalHooks(ctx) {
  if (ctx.hasRoute?.('GET', '/me/hooks') !== true) return;
  const page = host.querySelector('.connect-page') || host;
  const section = document.createElement('section');
  section.className = 'connect-status connect-hooks';
  if (hookDeviceCodeFromLocation()) page.prepend(section);
  else page.append(section);
  const pair = document.createElement('section');
  pair.className = 'connect-status';
  page.append(pair);
  const { initPairLocalHooks } = await import('./pair-local-hooks.js');
  const { initLocalHooks } = await import('./local-hooks.js');
  await Promise.all([initLocalHooks(section, ctx), initPairLocalHooks(pair, ctx)]);
  const notice = host.querySelector('.connect-notice');
  if (notice) notice.textContent = 'Use Local Hooks to apply your hosted Gatekeeper rules to local tool calls.';
}

function pageShell() {
  return `
    <div class="connect-page">
      <header class="connect-hero">
        <div><span class="connect-kicker">Hosted connection</span><h2>Connect your AI client</h2></div>
        <p>Choose a client, add this hosted DollhouseMCP endpoint, then authorize in the browser when your client asks.</p>
      </header>
      <section data-connect-checklist class="connect-checklist" hidden aria-label="First connection checklist"></section>
      <div class="connect-notice"><strong>No local server is required for basic hosted access.</strong> Local permission hooks and host audit need separate local support and are not enabled by this setup.</div>
      <details class="connect-compare"><summary>Local or hosted? Keep your workflow</summary>
        <p>Hosted connects your client to this account’s server. A local install runs on your computer with its own portfolio. Switching servers does not move that portfolio automatically; keep both connections while you choose which elements to use.</p>
        <a href="https://github.com/DollhouseMCP/mcp-server#installation-options" target="_blank" rel="noopener noreferrer">Compare local and hosted setup</a>
        <a href="#connect-client-panel" data-local-tools>Pair local tools with this hosted account</a>
      </details>
      <div id="connect-endpoint" class="connect-endpoint" aria-live="polite">Loading the secure endpoint…</div>
      <div class="connect-name">
        <label for="connect-name">Connection name</label>
        <input id="connect-name" value="${DEFAULT_CONNECTION_NAME}" maxlength="64" autocomplete="off" spellcheck="false" aria-describedby="connect-name-help connect-name-error">
        <p id="connect-name-help">Use a name that is free in your client to preserve existing connections. This page cannot check your client's saved names.</p>
        <p id="connect-name-error" role="status"></p>
      </div>
      <div class="connect-setup-layout"><div class="connect-picker">
        <label for="connect-search">Find your AI client</label>
        <input id="connect-search" type="search" autocomplete="off" placeholder="Search clients" aria-controls="connect-client-list">
        <div id="connect-client-list" class="connect-client-list" role="group" aria-label="Choose an AI client"></div>
        <p id="connect-search-empty" class="connect-search-empty" hidden>No matching clients. Try another name.</p>
      </div>
      <div id="connect-client-panel"></div></div>
      <section class="connect-status" aria-labelledby="connect-status-title">
        <div class="connect-status-head"><h3 id="connect-status-title">Connected apps</h3><button class="btn btn-ghost" id="connect-refresh" type="button">Refresh</button></div>
        <div id="connect-session-state" aria-live="polite">Checking your connections…</div>
        <p class="connect-status-note">This lists current-user sessions. To confirm tool access, ask your client to use a Dollhouse tool. Local permission hooks require separate setup.</p>
        ${sessionsTabAvailable ? '<button class="btn btn-ghost" id="connect-open-sessions" type="button">Open Sessions</button>' : ''}
      </section>
    </div>`;
}

function bindStaticActions() {
  // Populate choices while metadata is loading; setup actions remain hidden until the endpoint is validated.
  renderClientList(coreConnectionClients({
    endpoint: '', profile: { connectionName: DEFAULT_CONNECTION_NAME },
    claudeAdd: '', claudeLogin: '', codexAdd: '', codexLogin: '',
    cursorLink: 'cursor://anysphere.cursor-deeplink/mcp/install?',
    vscodeLink: 'vscode:mcp/install?', cursorConfig: '', vscodeConfig: '',
  }));
  host.querySelector('#connect-search').addEventListener('input', filterClients);
  host.querySelector('#connect-name').addEventListener('input', () => { nameEdited = true; renderSetup(); });
  host.querySelector('[data-local-tools]').addEventListener('click', event => {
    event.preventDefault(); host.querySelector('#connect-search').focus();
    notify('Choose your local AI client below. Hosted permission hooks, when available, are managed under Local Hooks; keep existing local connections until verified.', 'info');
  });
  host.querySelector('#connect-refresh').addEventListener('click', refreshSessions);
  host.querySelector('#connect-open-sessions')?.addEventListener('click', () => {
    document.querySelector('.console-tab[data-tab="sessions"]')?.click();
  });
}

async function loadEndpoint() {
  try {
    const response = await fetch(METADATA_PATH, {
      headers: { accept: 'application/json' },
      credentials: 'omit',
      redirect: 'error',
    });
    if (!response.ok) throw new Error('metadata unavailable');
    const metadata = await response.json();
    const endpoint = validateHostedMcpEndpoint(metadata?.resource, globalThis.location.origin);
    host.dataset.endpoint = endpoint;
    const target = host.querySelector('#connect-endpoint');
    target.replaceChildren();
    const label = document.createElement('span');
    label.textContent = 'MCP endpoint';
    const code = document.createElement('code');
    code.textContent = endpoint;
    target.append(label, code, copyButton(endpoint, 'Copy endpoint'));
    renderSetup();
  } catch {
    host.dataset.endpoint = '';
    host.querySelector('#connect-endpoint').innerHTML = '<div class="connect-state connect-state--error"><strong>Connection setup is unavailable.</strong><span>The server did not provide a safe MCP endpoint. Try again later.</span></div>';
    host.querySelector('#connect-client-panel').innerHTML = '<div class="connect-state">Setup instructions will appear when endpoint discovery is available.</div>';
  }
}

function selectClient(client) {
  checklist?.pick(client);
  selectedClient = client;
  selectedRoute = '';
  host.querySelectorAll('[data-client]').forEach(button => {
    const active = button.dataset.client === client;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', String(active));
  });
  renderSetup();
}

function renderSetup() {
  if (!nameReady) return;
  const endpoint = host.dataset.endpoint;
  if (!endpoint) return;
  const nameInput = host.querySelector('#connect-name');
  const nameError = host.querySelector('#connect-name-error');
  const target = host.querySelector('#connect-client-panel');
  let connectionName;
  try {
    connectionName = validateConnectionName(nameInput.value);
  } catch (error) {
    nameInput.setAttribute('aria-invalid', 'true');
    nameError.textContent = error.message;
    target.replaceChildren(instructions('Choose a valid connection name to show setup actions.'));
    return;
  }
  nameInput.removeAttribute('aria-invalid');
  nameError.textContent = '';
  const artifacts = connectionArtifacts(endpoint, globalThis.location.origin, connectionName);
  const clients = [
    ...coreConnectionClients(artifacts),
    ...nativeConnectionClients(artifacts.profile, globalThis.location.origin),
    ...additionalConnectionClients(artifacts.profile, globalThis.location.origin),
  ];
  if (!catalogReady) {
    renderClientList(clients);
    catalogReady = true;
  }
  const client = clients.find(item => item.id === selectedClient) || clients[0];
  target.replaceChildren(renderClientPanel(client));
}

function renderClientList(clients) {
  const list = host.querySelector('#connect-client-list');
  list.replaceChildren();
  for (const group of [...new Set(clients.map(client => client.group))]) {
    const section = document.createElement('div'); section.className = 'connect-client-group';
    const title = document.createElement('h3'); title.textContent = group;
    section.append(title);
    for (const client of clients.filter(item => item.group === group)) {
      const button = document.createElement('button'); button.type = 'button';
      button.className = 'connect-client-tab'; button.dataset.client = client.id;
      button.setAttribute('aria-pressed', String(client.id === selectedClient));
      button.classList.toggle('is-active', client.id === selectedClient);
      const label = document.createElement('strong'); label.textContent = client.label;
      const summary = document.createElement('span'); summary.textContent = client.summary;
      button.append(label, summary);
      button.addEventListener('click', () => selectClient(client.id));
      section.append(button);
    }
    list.append(section);
  }
  filterClients();
  const selected = list.querySelector('[aria-pressed="true"]');
  if (selected) list.scrollTop += selected.getBoundingClientRect().top - list.getBoundingClientRect().top;
}

function filterClients() {
  const query = host.querySelector('#connect-search').value.trim().toLocaleLowerCase();
  let matches = 0;
  host.querySelectorAll('.connect-client-group').forEach(group => {
    let groupMatches = 0;
    group.querySelectorAll('[data-client]').forEach(button => {
      const visible = button.textContent.toLocaleLowerCase().includes(query);
      button.hidden = !visible;
      if (visible) groupMatches++;
    });
    group.hidden = groupMatches === 0;
    matches += groupMatches;
  });
  host.querySelector('#connect-search-empty').hidden = matches > 0;
}

function renderClientPanel(client) {
  const panel = document.createElement('section');
  panel.className = 'connect-client-panel';
  const head = document.createElement('div'); head.className = 'connect-client-heading';
  const heading = document.createElement('h3'); heading.textContent = client.label;
  const docs = safeLink(client.docsUrl, 'Client setup docs');
  head.append(heading);
  if (docs) head.append(docs);
  panel.append(head);
  if (client.availability) panel.append(instructions(client.availability));
  const routeHeader = document.createElement('div'); routeHeader.className = 'connect-route-header';
  const routes = document.createElement('div'); routes.className = 'connect-route-tabs';
  routes.setAttribute('role', 'group'); routes.setAttribute('aria-label', `Setup route for ${client.label}`);
  const orderedRoutes = [...client.routes].sort((a, b) => routePriority(a.id) - routePriority(b.id));
  const activeRoute = orderedRoutes.find(route => route.id === selectedRoute) || orderedRoutes[0];
  for (const route of orderedRoutes) {
    const button = document.createElement('button'); button.type = 'button';
    button.className = 'connect-route-tab'; button.dataset.route = route.id;
    button.textContent = route.label;
    button.setAttribute('aria-pressed', String(route.id === activeRoute.id));
    button.classList.toggle('is-active', route.id === activeRoute.id);
    button.addEventListener('click', () => {
      selectedRoute = route.id;
      renderSetup();
      host.querySelector(`[data-route="${route.id}"]`)?.focus();
    });
    routes.append(button);
  }
  routeHeader.append(routes);
  const nativeRoute = orderedRoutes.find(route => route.id === 'native');
  const nativeStep = nativeRoute?.steps.find(step => step.href);
  const nativeLink = nativeStep && safeLink(nativeStep.href, nativeStep.linkLabel || `Open in ${client.label}`);
  if (nativeLink) {
    const action = document.createElement('div'); action.className = 'connect-direct-action';
    const label = document.createElement('span'); label.className = 'connect-direct-label'; label.textContent = 'Direct install';
    nativeLink.classList.add('btn', 'btn-primary');
    nativeLink.addEventListener('click', () => notify(`Review the import in ${client.label}, then complete OAuth and verify a Dollhouse tool call.`, 'info'));
    const hint = instructions('Review the import in your client, then authorize.');
    action.append(label, nativeLink, hint);
    routeHeader.append(action);
  }
  panel.append(routeHeader);
  panel.append(renderSetupSteps(activeRoute, nativeStep, nativeLink));
  if (client.connectionNote) panel.append(connectionNote(client.connectionNote));
  return panel;
}

function renderSetupSteps(activeRoute, nativeStep, nativeLink) {
  const steps = document.createElement('ol'); steps.className = 'connect-steps';
  for (const item of activeRoute.steps) {
    const li = document.createElement('li'); li.className = 'connect-step';
    const title = document.createElement('h4'); title.textContent = item.title;
    li.append(title, instructions(item.text));
    if (item.value) li.append(valueBlock(item.value, item.copyLabel || 'Copy'));
    if (item.href && !(activeRoute.id === 'native' && item === nativeStep && nativeLink)) {
      const link = safeLink(item.href, item.linkLabel || 'Open setup');
      if (link) {
        li.append(link);
      } else {
        li.append(instructions('This setup link is unavailable. Use another setup route or the client documentation.'));
      }
    }
    steps.append(li);
  }
  return steps;
}

function routePriority(id) {
  if (id === 'inside' || id === 'in-app') return 0;
  if (id === 'terminal') return 1;
  if (id === 'manual' || id === 'config') return 2;
  if (id === 'native') return 3;
  return 4;
}

export function safeSetupHref(href) {
  if (typeof href !== 'string') return false;
  if (href.startsWith('cursor://anysphere.cursor-deeplink/mcp/install?')
    || href.startsWith('vscode:mcp/install?')
    || href.startsWith('lmstudio://add_mcp?')) return true;
  let url;
  try { url = new URL(href); } catch { return false; }
  return url.protocol === 'https:' && !url.username && !url.password
    && OFFICIAL_SETUP_HOSTS.has(url.hostname);
}

const OFFICIAL_SETUP_HOSTS = new Set([
  'code.claude.com', 'claude.ai', 'support.claude.com', 'developers.openai.com',
  'code.visualstudio.com', 'cursor.com', 'kiro.dev', 'lmstudio.ai',
  'github.com', 'opencode.ai', 'docs.openclaw.ai', 'zed.dev',
  'junie.jetbrains.com', 'docs.github.com', 'developer.apple.com',
  'support.microsoft.com', 'learn.microsoft.com', 'support.google.com',
  'docs.cloud.google.com', 'ai.google.dev', 'www.antigravity.google',
  'roocodeinc.github.io', 'docs.continue.dev', 'docs.windsurf.com',
  'www.librechat.ai', 'docs.openwebui.com', 'www.perplexity.ai',
  'www.jetbrains.com',
]);

function safeLink(href, label) {
  if (!safeSetupHref(href)) return null;
  const link = document.createElement('a');
  link.href = href;
  link.addEventListener('click', () => checklist?.startSetup());
  if (href.startsWith('https:')) {
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = `${label} ↗`;
    link.setAttribute('aria-label', `${label} (opens in a new tab)`);
  } else {
    link.textContent = label;
  }
  return link;
}

function instructions(text) {
  const p = document.createElement('p'); p.textContent = text; return p;
}

function valueBlock(value, label) {
  const wrap = document.createElement('div'); wrap.className = 'connect-value';
  const code = document.createElement('code'); code.textContent = value;
  wrap.append(code, copyButton(value, label)); return wrap;
}

function copyButton(value, label) {
  const button = document.createElement('button'); button.className = 'btn btn-ghost'; button.type = 'button'; button.textContent = label;
  button.addEventListener('click', () => copyText(value, button)); return button;
}

async function copyText(value, button) {
  checklist?.startSetup();
  try {
    if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable');
    await navigator.clipboard.writeText(value);
    notify('Copied.', 'success');
  } catch {
    const selection = document.createElement('textarea');
    selection.value = value; selection.readOnly = true; selection.className = 'connect-copy-fallback';
    button.after(selection); selection.select();
    notify('Copy failed. The text is selected so you can copy it manually.', 'warn');
  }
}

function connectionNote(text) {
  const note = document.createElement('p'); note.className = 'connect-oauth-note';
  note.textContent = text;
  return note;
}

async function refreshSessions() {
  const root = host, request = ++sessionRequest;
  const target = root.querySelector('#connect-session-state');
  target.textContent = 'Checking your connections…';
  try {
    const response = await get('/me/sessions');
    if (root !== host || request !== sessionRequest) return;
    if (response.status !== 200 || !Array.isArray(response.body?.sessions)) throw new Error('sessions unavailable');
    target.innerHTML = connectedAppsMarkup(response.body.sessions);
    applyConnectionStatus(response.body);
  } catch {
    if (root !== host || request !== sessionRequest) return;
    target.innerHTML = connectedAppsMarkup([], true);
    checklist?.update(null, true);
    initializeSetupName(DEFAULT_CONNECTION_NAME);
  }
}

// Only the first response supplies a default. Polls must leave focus and manual copy selections intact.
function initializeSetupName(value) {
  if (nameReady) return;
  if (!nameEdited) {
    const input = host.querySelector('#connect-name');
    try { input.value = validateConnectionName(value ?? DEFAULT_CONNECTION_NAME); }
    catch { input.value = DEFAULT_CONNECTION_NAME; }
  }
  nameReady = true;
  renderSetup();
}

function applyConnectionStatus(body) {
  initializeSetupName(body.connect?.default_connection_name);
  checklist?.update(body);
  if (checklist?.enabled && !liveChecksStarted) { liveChecksStarted = true; startLiveChecks(); }
}

function startLiveChecks() {
  stopLiveChecks();
  const started = Date.now(), root = host;
  let busy = false;
  const timer = setInterval(() => {
    if (!root.isConnected || Date.now() - started >= 10 * 60_000) { clearInterval(timer); return; }
    if (document.hidden || root.hidden || busy) return;
    busy = true;
    void refreshSessions().finally(() => { busy = false; });
  }, 5000);
  stopLiveChecks = () => clearInterval(timer);
}
export function dispose() { stopLiveChecks(); sessionRequest++; }
