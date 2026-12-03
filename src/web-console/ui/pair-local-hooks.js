import { get, del } from './api.js';
import { validateHostedMcpEndpoint } from './connect-config.js';

export function pairLocalHooksCommand(origin) {
  const endpoint = validateHostedMcpEndpoint(origin + '/mcp', origin);
  return 'npx @dollhousemcp/mcp-server connect --url ' + new URL(endpoint).origin + ' --with-hooks';
}

/** Public metadata only. All mutations use the Console's CSRF/idempotency client. */
export async function initPairLocalHooks(root, { toast = () => {} } = {}) {
  root.innerHTML = `<h3>Pair local hooks</h3>
    <p>Run this locally, choose your AI client, then consent in your browser. Hook credentials stay in private local profiles and can only evaluate permission. Each client completes its own MCP OAuth login.</p>
    <div class="connect-value"><code data-pair-command></code><button type="button" class="btn btn-ghost" data-pair-copy>Copy command</button></div>
    <button type="button" class="btn btn-ghost" data-pair-refresh>Refresh pairing status</button>
    <p data-pair-status role="status"></p><div data-pair-installations></div>`;
  const status = root.querySelector('[data-pair-status]');
  const command = pairLocalHooksCommand(globalThis.location.origin);
  root.querySelector('[data-pair-command]').textContent = command;
  root.querySelector('[data-pair-copy]').addEventListener('click', () => {
    if (!navigator.clipboard?.writeText) { status.textContent = 'Copy unavailable. Select the command and copy it manually.'; return; }
    void navigator.clipboard.writeText(command).then(() => toast('Command copied.', 'success')).catch(() => {
      status.textContent = 'Copy unavailable. Select the command and copy it manually.';
    });
  });
  let refreshing = false;
  async function refresh() {
    if (refreshing) return;
    refreshing = true;
    try {
      const response = await get('/me/hooks');
      if (response.status !== 200 || !Array.isArray(response.body?.installations)) throw new Error('Unavailable');
      const list = root.querySelector('[data-pair-installations]'); list.replaceChildren();
      const active = response.body.installations.filter(item => !item.revokedAt && Date.parse(item.expiresAt) > Date.now());
      status.textContent = active.length ? `${active.length} paired installation(s). Status refreshes every 15 seconds while this card is open.` : 'No active hook installations.';
      for (const credential of active) {
        const row = document.createElement('p'), label = document.createElement('span'), revoke = document.createElement('button');
        label.textContent = `dhk_${credential.id.slice(0, 8)}… · ${credential.hostPlatform} · installation ${credential.installationId} · ${credential.bindingMode || 'host-strictest-union'} · created ${credential.createdAt} · last used ${credential.lastUsedAt || 'never'}`;
        revoke.type = 'button'; revoke.className = 'btn btn-ghost'; revoke.textContent = 'Revoke';
        revoke.addEventListener('click', () => {
          revoke.disabled = true;
          void del('/me/hooks/' + encodeURIComponent(credential.id)).then(async result => {
            if (result.status !== 204 && result.status !== 200) throw new Error('Unavailable');
            await refresh();
          }).catch(() => { status.textContent = 'Revocation failed. Refresh and try again.'; revoke.disabled = false; });
        });
        row.append(label, revoke); list.append(row);
      }
    } catch { status.textContent = 'Pairing status unavailable. Use Refresh to try again.'; } finally { refreshing = false; }
  }
  root.querySelector('[data-pair-refresh]').addEventListener('click', () => { void refresh(); });
  await refresh();
  // Self-terminating when the Connect tab is replaced; no hidden-tab polling.
  const timer = setInterval(() => { if (!root.isConnected) clearInterval(timer); else if (!document.hidden) void refresh(); }, 15_000);
  return () => clearInterval(timer);
}
