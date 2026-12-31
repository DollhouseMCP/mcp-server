/* global document */
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { JSDOM } from 'jsdom';

const get = jest.fn<(...args: any[]) => Promise<any>>();
const post = jest.fn<(...args: any[]) => Promise<any>>();
const patch = jest.fn<(...args: any[]) => Promise<any>>();
const put = jest.fn<(...args: any[]) => Promise<any>>();
const del = jest.fn<(...args: any[]) => Promise<any>>();
const whoami = jest.fn<(...args: any[]) => Promise<any>>();
const login = jest.fn();
const logout = jest.fn();
const stepUp = jest.fn();
const stepDown = jest.fn();

jest.unstable_mockModule('../../../../src/web-console/ui/api', () => ({
  get,
  post,
  patch,
  put,
  del,
  whoami,
  login,
  logout,
  stepUp,
  stepDown,
}));

let dom: JSDOM;
let billingUi: typeof import('../../../../src/web-console/ui/billing');
let consoleMeta: typeof import('../../../../src/web-console/ui/console-meta');
let appShell: typeof import('../../../../src/web-console/ui/app');

function billingSnapshot(overrides: Record<string, unknown> = {}) {
  return {
    billingEnabled: true,
    effectiveTier: 'pro',
    currency: 'usd',
    overLimitPolicy: 'human_confirm_fallback',
    monthlySpendCapCents: 0,
    portalAvailable: true,
    checkoutAvailable: true,
    trial: {
      active: true,
      endsAt: '2026-12-17T00:00:00.000Z',
    },
    limits: {
      maxElements: null,
      maxStorageBytes: 1024 ** 3,
      maxSessions: 10,
      retentionDays: 30,
      supervisionCreditsMonthly: 500,
    },
    usage: {
      elements: 42,
      storageBytes: 1_572_864,
      sessions: 3,
      supervisionCreditsUsed: 120,
      supervisionCreditsPeriodStart: '2026-12-01T00:00:00.000Z',
      supervisionCreditsPeriodEnd: '2027-01-01T00:00:00.000Z',
    },
    modules: [
      {
        module: 'dollhouse',
        status: 'trialing',
        sourceType: 'trial',
        grantedTier: 'pro',
        activeUntil: '2026-12-17T00:00:00.000Z',
        graceUntil: null,
      },
      {
        module: 'gateway',
        status: 'grace',
        sourceType: 'subscription',
        grantedTier: 'team',
        activeUntil: '2026-12-01T00:00:00.000Z',
        graceUntil: '2026-12-31T00:00:00.000Z',
      },
      {
        module: 'adapters',
        status: 'expired',
        sourceType: 'free',
        grantedTier: 'free',
        activeUntil: null,
        graceUntil: null,
      },
    ],
    deterministicGatekeeper: {
      required: true,
      unlimited: true,
      credits: 0,
    },
    ...overrides,
  };
}

function flushMicrotasks(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 0));
}

beforeAll(async () => {
  dom = new JSDOM(
    '<!doctype html><body><main id="panel"></main><nav id="console-tabs"><button class="console-tab" data-tab="connect" hidden>Connect</button><button class="console-tab" data-tab="billing" hidden>Billing &amp; Plan</button></nav><button id="account-settings" hidden></button><button id="account-security" hidden></button></body>',
    { url: 'https://console.example.test/ui/?tab=billing', pretendToBeVisual: true },
  );
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: dom.window.document },
    window: { configurable: true, value: dom.window },
    HTMLElement: { configurable: true, value: dom.window.HTMLElement },
    CustomEvent: { configurable: true, value: dom.window.CustomEvent },
    localStorage: { configurable: true, value: dom.window.localStorage },
    location: { configurable: true, value: dom.window.location },
    addEventListener: { configurable: true, value: dom.window.addEventListener.bind(dom.window) },
    removeEventListener: { configurable: true, value: dom.window.removeEventListener.bind(dom.window) },
    dispatchEvent: { configurable: true, value: dom.window.dispatchEvent.bind(dom.window) },
  });
  whoami.mockResolvedValue(null);
  billingUi = await import('../../../../src/web-console/ui/billing');
  consoleMeta = await import('../../../../src/web-console/ui/console-meta');
  appShell = await import('../../../../src/web-console/ui/app');
});

beforeEach(() => {
  document.body.innerHTML = `
    <main id="panel"></main>
    <nav id="console-tabs">
      <button class="console-tab" data-tab="connect" hidden>Connect</button>
      <button class="console-tab" data-tab="billing" hidden>Billing &amp; Plan</button>
    </nav>
    <button id="account-settings" hidden></button>
    <button id="account-security" hidden></button>
  `;
  get.mockReset();
  post.mockReset();
  patch.mockReset();
  put.mockReset();
  del.mockReset();
});

afterAll(() => {
  dom.window.close();
  for (const key of ['document', 'window', 'HTMLElement', 'CustomEvent', 'localStorage', 'location', 'addEventListener', 'removeEventListener', 'dispatchEvent']) {
    Reflect.deleteProperty(globalThis, key);
  }
});

describe('Billing tab visibility via the route manifest (single source of truth: billing module presence)', () => {
  const roleCatalog = { roles: [], capabilities: [], grants: {} };

  it('keeps Billing & Plan tab hidden when GET /me/billing is absent from the route manifest', async () => {
    get.mockResolvedValueOnce({
      status: 200,
      body: {
        apiVersion: 'v1',
        routes: [{ method: 'GET', path: '/api/v1/me/sessions' }],
      },
    });
    get.mockResolvedValueOnce({ status: 200, body: roleCatalog });

    const meta = await consoleMeta.loadConsoleMetadata();
    expect(meta.hasRoute('GET', '/me/billing')).toBe(false);
    appShell.configureAvailableTabs(meta);
    expect(document.querySelector<HTMLButtonElement>('[data-tab="connect"]')?.hidden).toBe(false);
    expect(document.querySelector<HTMLButtonElement>('[data-tab="billing"]')?.hidden).toBe(true);
  });

  it('reveals Billing & Plan tab when GET /me/billing is present in the route manifest', async () => {
    get.mockResolvedValueOnce({
      status: 200,
      body: {
        apiVersion: 'v1',
        routes: [
          { method: 'GET', path: '/api/v1/me/sessions' },
          { method: 'GET', path: '/api/v1/me/billing' },
        ],
      },
    });
    get.mockResolvedValueOnce({ status: 200, body: roleCatalog });

    const meta = await consoleMeta.loadConsoleMetadata();
    expect(meta.hasRoute('GET', '/me/billing')).toBe(true);
    appShell.configureAvailableTabs(meta);
    expect(document.querySelector<HTMLButtonElement>('[data-tab="connect"]')?.hidden).toBe(false);
    expect(document.querySelector<HTMLButtonElement>('[data-tab="billing"]')?.hidden).toBe(false);
  });
});

describe('Billing & Plan UI', () => {
  it('shows a non-interactive shell immediately, makes one GET and enables actions only after a successful retry', async () => {
    const panel = document.querySelector<HTMLElement>('#panel')!;
    get.mockRejectedValueOnce(new Error('offline'));
    const pending = billingUi.init(panel);
    const refresh = () => panel.querySelector<HTMLButtonElement>('#billing-refresh-btn')!;
    const portal = () => panel.querySelector<HTMLButtonElement>('#billing-portal-btn')!;

    expect(panel.querySelector('h2')?.textContent).toBe('Billing & Plan');
    expect(panel.querySelector('[role="status"]')?.textContent).toContain('Loading');
    expect(panel.querySelector('#billing-tier-badge, [data-checkout-plan], #billing-delete-form')).toBeNull();
    expect(refresh().disabled).toBe(true);
    expect(portal().disabled).toBe(true);
    refresh().click();
    await pending;
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith('/me/billing');
    expect(panel.querySelector('#billing-load-error')?.textContent).toContain('Could not reach');
    expect(refresh().disabled).toBe(false);
    expect(portal().disabled).toBe(true);

    get.mockResolvedValueOnce({ status: 200, body: billingSnapshot() });
    refresh().click();
    refresh().click();
    await flushMicrotasks();
    expect(get).toHaveBeenCalledTimes(2);
    expect(post).not.toHaveBeenCalled();
    expect(panel.querySelector('#billing-load-error')).toBeNull();
    expect(panel.querySelector('#billing-tier-badge')?.textContent).toBe('Pro');
    expect(portal().disabled).toBe(false);
  });

  it('uses one complete snapshot if the server does not advertise both separate reads', async () => {
    const panel = document.querySelector<HTMLElement>('#panel')!;
    get.mockResolvedValueOnce({ status: 200, body: billingSnapshot() });
    await billingUi.init(panel, { hasRoute: (_method: string, path: string) => path !== '/me/billing/usage' });
    expect(get.mock.calls).toEqual([['/me/billing']]);
    expect(panel.querySelector('[data-quota="sessions"]')?.textContent).toContain('3 / 10');
  });

  it('starts both reads together and makes the plan usable before usage arrives without resetting forms', async () => {
    const panel = document.querySelector<HTMLElement>('#panel')!;
    const { usage, ...plan } = billingSnapshot();
    let finishUsage!: (response: unknown) => void;
    get.mockResolvedValueOnce({ status: 200, body: plan })
      .mockReturnValueOnce(new Promise(resolve => { finishUsage = resolve; }));

    const initialized = billingUi.init(panel, { hasRoute: () => true });
    expect(get.mock.calls).toEqual([['/me/billing/plan'], ['/me/billing/usage']]);
    await initialized;
    expect(panel.querySelector('#billing-tier-badge')?.textContent).toBe('Pro');
    expect(panel.querySelector<HTMLButtonElement>('#billing-portal-btn')?.disabled).toBe(false);
    expect(panel.querySelector('.billing-quota-grid')?.textContent).toContain('Loading usage');
    expect(panel.querySelector('[data-quota]')).toBeNull();
    const promo = panel.querySelector<HTMLInputElement>('#billing-promo-code')!;
    promo.value = 'PARTLY-TYPED';
    const cap = panel.querySelector<HTMLInputElement>('#billing-spend-cap-dollars')!;
    cap.value = '42';

    finishUsage({ status: 200, body: usage });
    await flushMicrotasks();
    expect(panel.querySelector('[data-quota="storage"]')?.textContent).toContain('1.5 MB / 1 GB');
    expect(panel.querySelector('.billing-quota-grid')?.textContent).not.toContain('Loading');
    expect(panel.querySelector('#billing-promo-code')).toBe(promo);
    expect(panel.querySelector<HTMLInputElement>('#billing-spend-cap-dollars')?.value).toBe('42');
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('keeps the plan on usage failure, retries on refresh and reveals policy for previously spent credits', async () => {
    const panel = document.querySelector<HTMLElement>('#panel')!;
    const { usage, ...plan } = billingSnapshot();
    plan.limits.supervisionCreditsMonthly = 0;
    get.mockResolvedValueOnce({ status: 200, body: plan }).mockRejectedValueOnce(new Error('offline'));
    await billingUi.init(panel, { hasRoute: () => true });
    await flushMicrotasks();
    expect(panel.querySelector('.billing-quota-grid')?.textContent).toContain('Usage is unavailable');
    expect(panel.querySelector('#billing-tier-badge')?.textContent).toBe('Pro');
    expect(panel.querySelector('#billing-policy-form, [data-quota]')).toBeNull();

    get.mockResolvedValueOnce({ status: 200, body: plan }).mockResolvedValueOnce({ status: 200, body: usage });
    panel.querySelector<HTMLButtonElement>('#billing-refresh-btn')!.click();
    await flushMicrotasks();
    expect(panel.querySelector('[data-quota="supervisionCredits"]')?.textContent).toContain('120 / 0 credits');
    expect(panel.querySelector('#billing-policy-form')).not.toBeNull();
  });

  it('clears a late usage rejection when a promo replaces the plan before new usage is available', async () => {
    const panel = document.querySelector<HTMLElement>('#panel')!;
    const plan = billingSnapshot({ usage: null });
    let rejectUsage!: (error: Error) => void;
    get.mockResolvedValueOnce({ status: 200, body: plan })
      .mockReturnValueOnce(new Promise((_resolve, reject) => { rejectUsage = reject; }));
    await billingUi.init(panel, { hasRoute: () => true });
    rejectUsage(new Error('offline'));
    await flushMicrotasks();
    expect(panel.querySelector('.billing-quota-grid')?.textContent).toContain('Select Refresh to try again');

    post.mockResolvedValueOnce({
      status: 200,
      body: { redeemed: true, tier: 'team', billing: { ...plan, effectiveTier: 'team' } },
    });
    panel.querySelector<HTMLInputElement>('#billing-promo-code')!.value = 'EVENT-2026';
    panel.querySelector<HTMLFormElement>('#billing-promo-form')!
      .dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await flushMicrotasks();
    expect(panel.querySelector('#billing-tier-badge')?.textContent).toBe('Team');
    expect(panel.querySelector('.billing-quota-grid')?.textContent).toContain('Loading usage');
  });

  it('shows the retry note if rendering a successful usage response throws', async () => {
    const panel = document.querySelector<HTMLElement>('#panel')!;
    const { usage, ...plan } = billingSnapshot();
    let finishUsage!: (response: unknown) => void;
    get.mockResolvedValueOnce({ status: 200, body: plan })
      .mockReturnValueOnce(new Promise(resolve => { finishUsage = resolve; }));
    await billingUi.init(panel, { hasRoute: () => true });
    const grid = panel.querySelector<HTMLElement>('.billing-quota-grid')!;
    jest.spyOn(grid, 'append').mockImplementationOnce(() => { throw new Error('quota render failed'); });
    finishUsage({ status: 200, body: usage });
    await flushMicrotasks();
    expect(grid.textContent).toContain('Select Refresh to try again');
    expect(grid.querySelector('[data-quota]')).toBeNull();
    expect(panel.querySelector('#billing-tier-badge')?.textContent).toBe('Pro');
  });

  it('continues updating the policy if the quota grid is removed before usage arrives', async () => {
    const panel = document.querySelector<HTMLElement>('#panel')!;
    const { usage, ...plan } = billingSnapshot();
    plan.limits.supervisionCreditsMonthly = 0;
    let finishUsage!: (response: unknown) => void;
    get.mockResolvedValueOnce({ status: 200, body: plan })
      .mockReturnValueOnce(new Promise(resolve => { finishUsage = resolve; }));
    await billingUi.init(panel, { hasRoute: () => true });
    panel.querySelector('.billing-quota-grid')!.remove();
    expect(panel.querySelector('#billing-policy-form')).toBeNull();
    finishUsage({ status: 200, body: usage });
    await flushMicrotasks();
    expect(panel.querySelector('#billing-policy-form')).not.toBeNull();
    expect(panel.querySelector('.billing-quota-grid')).toBeNull();
  });

  it('ignores late usage after refresh and never shows usage alone if the plan fails', async () => {
    const panel = document.querySelector<HTMLElement>('#panel')!;
    const { usage, ...plan } = billingSnapshot();
    let finishOldUsage!: (response: unknown) => void;
    get.mockResolvedValueOnce({ status: 200, body: plan })
      .mockReturnValueOnce(new Promise(resolve => { finishOldUsage = resolve; }));
    await billingUi.init(panel, { hasRoute: () => true });
    get.mockResolvedValueOnce({ status: 200, body: { ...plan, effectiveTier: 'free' } })
      .mockResolvedValueOnce({ status: 200, body: { ...usage, elements: 7 } });
    panel.querySelector<HTMLButtonElement>('#billing-refresh-btn')!.click();
    await flushMicrotasks();
    finishOldUsage({ status: 200, body: usage });
    await flushMicrotasks();
    expect(panel.querySelector('#billing-tier-badge')?.textContent).toBe('Free');
    expect(panel.querySelector('[data-quota="elements"] .billing-quota-value')?.textContent).toBe('7');

    get.mockResolvedValueOnce({ status: 503 }).mockResolvedValueOnce({ status: 200, body: usage });
    panel.querySelector<HTMLButtonElement>('#billing-refresh-btn')!.click();
    await flushMicrotasks();
    expect(panel.querySelector('#billing-load-error')).not.toBeNull();
    expect(panel.querySelector('#billing-tier-badge, [data-quota], [data-checkout-plan]')).toBeNull();
  });

  it('renders trial countdown banner, independent module status cards, quota bars, and Deterministic Gatekeeper 0-credit notice', async () => {
    get.mockResolvedValueOnce({ status: 200, body: billingSnapshot() });
    const panel = document.querySelector<HTMLElement>('#panel')!;

    await billingUi.init(panel, {
      toast: jest.fn(),
      now: () => Date.parse('2026-12-03T00:00:00.000Z'),
    });

    expect(panel.querySelector('#billing-tier-badge')?.textContent).toBe('Pro');
    expect(panel.querySelector('#billing-trial-banner')?.textContent).toContain('Your trial ends in 14 days (Dec 17, 2026).');

    // Module status cards
    const dollhouseCard = panel.querySelector('[data-billing-module="dollhouse"]')!;
    expect(dollhouseCard.textContent).toContain('DollhouseMCP Hosted');
    expect(dollhouseCard.getAttribute('data-module-status')).toBe('trialing');
    expect(dollhouseCard.textContent).toContain('Dec 17, 2026');

    const gatewayCard = panel.querySelector('[data-billing-module="gateway"]')!;
    expect(gatewayCard.textContent).toContain('Dollhouse AI Supervision Gateway');
    expect(gatewayCard.getAttribute('data-module-status')).toBe('grace');
    expect(gatewayCard.textContent).toContain('Dec 31, 2026');

    const adaptersCard = panel.querySelector('[data-billing-module="adapters"]')!;
    expect(adaptersCard.textContent).toContain('MCP-AQL Hosted Adapters');
    expect(adaptersCard.getAttribute('data-module-status')).toBe('expired');

    // Usage vs quota bars
    const elements = panel.querySelector('[data-quota="elements"]');
    expect(elements?.querySelector('.billing-quota-value')?.textContent).toBe('42');
    expect(elements?.querySelector('progress')).toBeNull();
    expect(panel.querySelector('[data-quota="storage"]')?.textContent).toContain('1.5 MB / 1 GB');
    expect(panel.querySelector('[data-quota="sessions"]')?.textContent).toContain('3 / 10');
    expect(panel.querySelector('[data-quota="retention"]')?.textContent).toContain('30 days');
    expect(panel.querySelector('[data-quota="supervisionCredits"]')?.textContent).toContain('120 / 500 credits');
    expect(panel.querySelector('#billing-gatekeeper-note')?.textContent).toContain('0 credits');
    expect(panel.querySelector('#billing-gatekeeper-note')?.textContent).toContain('unlimited');
  });

  it('hides the 0 / 0 AI Supervision Credits bar and over-limit policy form when the plan has no credits', async () => {
    get.mockResolvedValueOnce({
      status: 200,
      body: billingSnapshot({
        effectiveTier: 'free',
        limits: { maxElements: 50, maxStorageBytes: 52_428_800, maxSessions: 2, retentionDays: 7, supervisionCreditsMonthly: 0 },
        usage: { elements: 1, storageBytes: 1024, sessions: 1, supervisionCreditsUsed: 0, supervisionCreditsPeriodStart: null, supervisionCreditsPeriodEnd: null },
      }),
    });
    const panel = document.querySelector<HTMLElement>('#panel')!;
    await billingUi.init(panel, { toast: jest.fn() });

    expect(panel.querySelector('[data-quota="supervisionCredits"]')).toBeNull();
    expect(panel.querySelector('#billing-policy-form')).toBeNull();
    expect(panel.textContent).not.toContain('0 / 0 credits');
    expect(panel.textContent).not.toContain('Supervision Over-Limit Policy');
    // Other quotas, the Gatekeeper note, and promo redemption stay.
    expect(panel.querySelector('[data-quota="elements"]')).not.toBeNull();
    expect(panel.querySelector('#billing-gatekeeper-note')).not.toBeNull();
    expect(panel.querySelector('#billing-promo-form')).not.toBeNull();
  });

  it('keeps the over-limit policy form (but not the empty credits bar) for an active metered budget with 0 included credits', async () => {
    const noCredits = {
      limits: { maxElements: 500, maxStorageBytes: 1_073_741_824, maxSessions: 5, retentionDays: 30, supervisionCreditsMonthly: 0 },
      usage: { elements: 1, storageBytes: 1024, sessions: 1, supervisionCreditsUsed: 0, supervisionCreditsPeriodStart: null, supervisionCreditsPeriodEnd: null },
    };
    const panel = document.querySelector<HTMLElement>('#panel')!;

    // (a) Standard Pro, no metered budget: both hidden. Also hidden for metered_cap with a $0 cap.
    for (const budget of [
      { overLimitPolicy: 'human_confirm_fallback', monthlySpendCapCents: 0 },
      { overLimitPolicy: 'human_confirm_fallback', monthlySpendCapCents: 2500 },
      { overLimitPolicy: 'metered_cap', monthlySpendCapCents: 0 },
    ]) {
      get.mockResolvedValueOnce({ status: 200, body: billingSnapshot({ ...noCredits, ...budget }) });
      await billingUi.init(panel, { toast: jest.fn() });
      expect(panel.querySelector('#billing-policy-form')).toBeNull();
      expect(panel.querySelector('[data-quota="supervisionCredits"]')).toBeNull();
    }

    // (b) Active metered budget: the policy form stays so it can be viewed and disabled; the 0 / 0 bar stays hidden.
    get.mockResolvedValueOnce({ status: 200, body: billingSnapshot({ ...noCredits, overLimitPolicy: 'metered_cap', monthlySpendCapCents: 2500 }) });
    await billingUi.init(panel, { toast: jest.fn() });
    expect(panel.querySelector('#billing-policy-form')).not.toBeNull();
    expect(panel.querySelector<HTMLInputElement>('input[name="overLimitPolicy"][value="metered_cap"]')?.checked).toBe(true);
    expect(panel.querySelector<HTMLInputElement>('#billing-spend-cap-dollars')?.value).toBe('25.00');
    expect(panel.querySelector('[data-quota="supervisionCredits"]')).toBeNull();
  });

  it('still shows the credits bar and policy form when credits are granted or were used this period', async () => {
    get.mockResolvedValueOnce({
      status: 200,
      body: billingSnapshot({ limits: { maxElements: 50, maxStorageBytes: 52_428_800, maxSessions: 2, retentionDays: 7, supervisionCreditsMonthly: 0 }, usage: { supervisionCreditsUsed: 12 } }),
    });
    const panel = document.querySelector<HTMLElement>('#panel')!;
    await billingUi.init(panel, { toast: jest.fn() });
    expect(panel.querySelector('[data-quota="supervisionCredits"]')).not.toBeNull();
    expect(panel.querySelector('#billing-policy-form')).not.toBeNull();
  });

  it('hides the trial countdown banner when trial.active is false', async () => {
    get.mockResolvedValueOnce({
      status: 200,
      body: billingSnapshot({ trial: { active: false, endsAt: null } }),
    });
    const panel = document.querySelector<HTMLElement>('#panel')!;

    await billingUi.init(panel, { toast: jest.fn() });
    expect(panel.querySelector('#billing-trial-banner')).toBeNull();
  });

  it('saves supervision over-limit policy via PATCH /api/v1/me/billing/policy', async () => {
    const toast = jest.fn();
    get.mockResolvedValueOnce({ status: 200, body: billingSnapshot() });
    patch.mockResolvedValueOnce({
      status: 200,
      body: { overLimitPolicy: 'metered_cap', monthlySpendCapCents: 2500 },
    });

    const panel = document.querySelector<HTMLElement>('#panel')!;
    await billingUi.init(panel, { toast });

    const meteredRadio = panel.querySelector<HTMLInputElement>('input[name="overLimitPolicy"][value="metered_cap"]')!;
    const capInput = panel.querySelector<HTMLInputElement>('#billing-spend-cap-dollars')!;
    expect(capInput.disabled).toBe(true);

    meteredRadio.checked = true;
    meteredRadio.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    expect(capInput.disabled).toBe(false);

    capInput.value = '25';
    panel.querySelector<HTMLFormElement>('#billing-policy-form')!
      .dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await flushMicrotasks();

    expect(patch).toHaveBeenCalledWith('/me/billing/policy', {
      body: {
        overLimitPolicy: 'metered_cap',
        monthlySpendCapCents: 2500,
      },
    });
    expect(panel.querySelector('#billing-policy-feedback')?.textContent).toContain('Over-limit policy saved.');
    expect(toast).toHaveBeenCalledWith('Over-limit policy saved.', 'success');
  });

  it('redeems promo / event codes via POST /api/v1/me/billing/redeem and handles errors', async () => {
    const toast = jest.fn();
    get.mockResolvedValueOnce({ status: 200, body: billingSnapshot({ effectiveTier: 'free' }) });
    const panel = document.querySelector<HTMLElement>('#panel')!;
    await billingUi.init(panel, { toast });

    // Rate-limited error
    post.mockResolvedValueOnce({ status: 429, body: { detail: 'Promo rate limit exceeded.' } });
    const input = panel.querySelector<HTMLInputElement>('#billing-promo-code')!;
    input.value = 'BAD-CODE';
    panel.querySelector<HTMLFormElement>('#billing-promo-form')!
      .dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await flushMicrotasks();
    expect(panel.querySelector('#billing-promo-feedback')?.textContent).toContain('Promo rate limit exceeded.');

    // An in-flight manual refresh must not overwrite the newer grant.
    let finishRefresh!: (response: unknown) => void;
    get.mockReturnValueOnce(new Promise(resolve => { finishRefresh = resolve; }));
    const refresh = panel.querySelector<HTMLButtonElement>('#billing-refresh-btn')!;
    refresh.click();
    refresh.click();
    expect(refresh.disabled).toBe(true);
    expect(get).toHaveBeenCalledTimes(2);

    // Successful redemption refreshes the view with returned billing snapshot
    post.mockResolvedValueOnce({
      status: 200,
      body: {
        redeemed: true,
        tier: 'team',
        modules: ['dollhouse'],
        expiresAt: '2027-01-03T00:00:00.000Z',
        billing: billingSnapshot({ effectiveTier: 'team' }),
      },
    });
    input.value = 'EVENT-2026';
    panel.querySelector<HTMLFormElement>('#billing-promo-form')!
      .dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await flushMicrotasks();

    expect(post).toHaveBeenLastCalledWith('/me/billing/redeem', { body: { code: 'EVENT-2026' } });
    expect(panel.querySelector('#billing-tier-badge')?.textContent).toBe('Team');
    expect(panel.querySelector('#billing-promo-feedback')?.textContent).toContain('Team access granted');
    finishRefresh({ status: 200, body: billingSnapshot({ effectiveTier: 'free' }) });
    await flushMicrotasks();
    expect(panel.querySelector('#billing-tier-badge')?.textContent).toBe('Team');
    expect(panel.querySelector<HTMLButtonElement>('#billing-refresh-btn')?.disabled).toBe(false);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['free', 50 * 1024 ** 2, '50 MB'],
    ['team', 10 * 1024 ** 3, '10 GB'],
    ['business', 10 * 1024 ** 3, '10 GB'],
  ])('renders the %s storage quota from the billing response', async (effectiveTier, maxStorageBytes, label) => {
    const snapshot = billingSnapshot();
    get.mockResolvedValueOnce({ status: 200, body: {
      ...snapshot,
      effectiveTier,
      limits: { ...snapshot.limits, maxStorageBytes },
    } });
    const panel = document.querySelector<HTMLElement>('#panel')!;
    await billingUi.init(panel, { toast: jest.fn() });

    const storage = panel.querySelector('[data-quota="storage"]');
    expect(storage?.textContent).toContain(`1.5 MB / ${label}`);
    expect(storage?.querySelector('progress')?.getAttribute('max')).toBe(String(maxStorageBytes));
    expect(panel.querySelector('[data-quota="elements"] progress')).toBeNull();
  });

  it('renders all tier cards with bold monthly/yearly Pro pricing, grays out unlaunched Team/Business/Enterprise plans, and hides unlaunched upgrade buttons', async () => {
    get.mockResolvedValueOnce({ status: 200, body: billingSnapshot({ effectiveTier: 'free' }) });
    const panel = document.querySelector<HTMLElement>('#panel')!;
    await billingUi.init(panel, { toast: jest.fn() });

    // Free Hosted card
    const freeCard = panel.querySelector('[data-billing-plan="free"]')!;
    expect(freeCard).not.toBeNull();
    expect(freeCard.textContent).toContain('Free Hosted');
    expect(freeCard.textContent).toContain('$0');
    expect(freeCard.textContent).toContain('50 MB hosted portfolio storage');
    expect(freeCard.textContent).not.toContain('50 portfolio elements');
    expect(freeCard.textContent).toContain('2 concurrent MCP sessions');
    expect(freeCard.textContent).toContain('7-day session & audit logs');
    expect(freeCard.textContent).toContain('Zero AI/LLM calls');
    expect(freeCard.textContent).toContain('Current plan');

    // Pro card — monthly default USD price (with bold yearly total) & Day-1 limits, NO supervision credits claim
    const proCardMonthly = panel.querySelector('[data-billing-plan="pro"]')!;
    expect(proCardMonthly).not.toBeNull();
    expect(proCardMonthly.querySelector('[data-plan-price="pro"] strong')?.textContent).toContain('$9/mo ($108/yr)');
    expect(proCardMonthly.querySelector('[data-plan-price="pro"]')?.textContent).toContain('$7/mo billed annually at $84/yr');
    expect(proCardMonthly.textContent).toContain('1 GB hosted portfolio storage');
    expect(proCardMonthly.textContent).not.toContain('500 portfolio elements');
    expect(proCardMonthly.textContent).toContain('5 concurrent MCP sessions');
    expect(proCardMonthly.textContent).toContain('30-day session & audit logs');
    expect(proCardMonthly.textContent?.toLowerCase()).not.toContain('supervision credits');
    expect(panel.querySelector('[data-checkout-plan="pro"]')).not.toBeNull();

    // Unlaunched Team, Business & Enterprise plans render with Coming soon availability, a Join Waitlist button, and NO live upgrade buttons on Day 1
    for (const planId of ['team', 'business', 'enterprise']) {
      const card = panel.querySelector(`[data-billing-plan="${planId}"]`);
      expect(card).not.toBeNull();
      expect(card?.classList.contains('billing-plan-card--coming-soon')).toBe(true);
      expect(card?.getAttribute('data-plan-availability')).toBe('coming_soon');
      expect(card?.getAttribute('data-plan-current')).toBe('false');
      expect(card?.textContent).toContain('Coming soon');
      const waitlistBtn = card?.querySelector<HTMLButtonElement>(`[data-waitlist-plan="${planId}"]`);
      expect(waitlistBtn).not.toBeNull();
      expect(waitlistBtn?.disabled).toBe(false);
      expect(waitlistBtn?.textContent).toBe('Join Waitlist');
      expect(waitlistBtn?.getAttribute('data-waitlist-joined')).toBe('false');
      expect(panel.querySelector(`[data-checkout-plan="${planId}"]`)).toBeNull();
    }
    for (const planId of ['team', 'business']) {
      expect(panel.querySelector(`[data-billing-plan="${planId}"]`)?.textContent)
        .toContain('10 GB shared workspace storage');
    }
    expect(panel.querySelector('[data-billing-plan="enterprise"]')?.textContent)
      .toContain('Custom storage and retention');
    expect(panel.querySelector('#billing-plans-coming-soon')?.textContent).toContain('Team, Business, and Enterprise plans are coming soon.');

    // Switching to Annual shows bold $7/mo ($84/yr) before Stripe Checkout redirect
    panel.querySelector<HTMLButtonElement>('[data-billing-interval="year"]')!.click();
    const proPriceAnnual = panel.querySelector('[data-plan-price="pro"]')?.textContent || '';
    expect(panel.querySelector('[data-plan-price="pro"] strong')?.textContent).toContain('$7/mo ($84/yr)');
    expect(proPriceAnnual).toContain('$7/mo');
    expect(proPriceAnnual).toContain('$84/yr');
  });

  it('handles 1-click Join Waitlist, persists On Waitlist state, recovers on error, and falls back when route is absent', async () => {
    const toast = jest.fn();
    get.mockResolvedValueOnce({
      status: 200,
      body: billingSnapshot({ effectiveTier: 'free', waitlistPlans: ['enterprise'] }),
    });
    const panel = document.querySelector<HTMLElement>('#panel')!;
    await billingUi.init(panel, { toast });

    // Enterprise already joined on initial load
    const enterpriseBtn = panel.querySelector<HTMLButtonElement>('[data-waitlist-plan="enterprise"]')!;
    expect(enterpriseBtn.disabled).toBe(true);
    expect(enterpriseBtn.getAttribute('data-waitlist-joined')).toBe('true');
    expect(enterpriseBtn.textContent).toBe('On Waitlist ✓');

    // Error on Team re-enables button cleanly
    post.mockResolvedValueOnce({ status: 503, body: { detail: 'Waitlist temporarily unavailable.' } });
    const teamBtn = panel.querySelector<HTMLButtonElement>('[data-waitlist-plan="team"]')!;
    teamBtn.click();
    await flushMicrotasks();
    expect(post).toHaveBeenLastCalledWith('/me/billing/waitlist', { body: { plan: 'team' } });
    expect(teamBtn.disabled).toBe(false);
    expect(teamBtn.textContent).toBe('Join Waitlist');
    expect(toast).toHaveBeenCalledWith('Waitlist temporarily unavailable.', 'error');

    // Successful join flips Team to disabled On Waitlist ✓ and keeps Enterprise joined
    post.mockResolvedValueOnce({
      status: 200,
      body: { joined: true, plan: 'team', alreadyJoined: false, waitlistPlans: ['team', 'enterprise'] },
    });
    teamBtn.click();
    await flushMicrotasks();
    const updatedTeamBtn = panel.querySelector<HTMLButtonElement>('[data-waitlist-plan="team"]')!;
    expect(updatedTeamBtn.disabled).toBe(true);
    expect(updatedTeamBtn.getAttribute('data-waitlist-joined')).toBe('true');
    expect(updatedTeamBtn.textContent).toBe('On Waitlist ✓');
    expect(panel.querySelector<HTMLButtonElement>('[data-waitlist-plan="enterprise"]')?.disabled).toBe(true);
    expect(panel.querySelector('#billing-checkout-feedback')?.textContent).toContain('Team waitlist');
    expect(toast).toHaveBeenCalledWith(expect.stringContaining('Team waitlist'), 'success');

    // When POST /me/billing/waitlist is not advertised by manifest, falls back to disabled Coming soon button
    get.mockResolvedValueOnce({ status: 200, body: billingSnapshot({ effectiveTier: 'free', waitlistPlans: [] }) });
    await billingUi.init(panel, {
      toast,
      hasRoute: (method: string, path: string) => method === 'GET' && path === '/me/billing',
    });
    const fallbackBtn = panel.querySelector<HTMLButtonElement>('[data-billing-plan="business"] button')!;
    expect(fallbackBtn.disabled).toBe(true);
    expect(fallbackBtn.textContent).toBe('Coming soon');
    expect(panel.querySelector('[data-waitlist-plan="business"]')).toBeNull();
  });

  it('never renders a Join Waitlist button for Pro when availablePlans is empty and merges concurrent out-of-order waitlist responses', async () => {
    const toast = jest.fn();
    get.mockResolvedValueOnce({
      status: 200,
      body: billingSnapshot({ effectiveTier: 'free', availablePlans: [], waitlistPlans: [] }),
    });
    const panel = document.querySelector<HTMLElement>('#panel')!;
    await billingUi.init(panel, { toast });

    // Pro is not a waitlist plan — falls back to disabled Coming soon with no data-waitlist-plan
    const proCard = panel.querySelector('[data-billing-plan="pro"]')!;
    expect(proCard.querySelector('[data-waitlist-plan]')).toBeNull();
    expect(proCard.querySelector('[data-checkout-plan]')).toBeNull();
    const proBtn = proCard.querySelector<HTMLButtonElement>('button')!;
    expect(proBtn.disabled).toBe(true);
    expect(proBtn.textContent).toBe('Coming soon');

    // Concurrent clicks on Team and Business where Business resolves first with ['team', 'business']
    // and Team's earlier response resolves second with only ['team'] must keep BOTH joined.
    let resolveTeam!: (value: unknown) => void;
    let resolveBusiness!: (value: unknown) => void;
    post
      .mockImplementationOnce(() => new Promise(resolve => { resolveTeam = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { resolveBusiness = resolve; }));

    const teamBtn = panel.querySelector<HTMLButtonElement>('[data-waitlist-plan="team"]')!;
    const businessBtn = panel.querySelector<HTMLButtonElement>('[data-waitlist-plan="business"]')!;
    teamBtn.click();
    businessBtn.click();
    expect(teamBtn.disabled).toBe(true);
    expect(businessBtn.disabled).toBe(true);

    resolveBusiness({
      status: 200,
      body: { joined: true, plan: 'business', waitlistPlans: ['team', 'business'] },
    });
    await flushMicrotasks();

    expect(panel.querySelector<HTMLButtonElement>('[data-waitlist-plan="business"]')?.getAttribute('data-waitlist-joined')).toBe('true');

    resolveTeam({
      status: 200,
      body: { joined: true, plan: 'team', waitlistPlans: ['team'] },
    });
    await flushMicrotasks();

    const finalTeamBtn = panel.querySelector<HTMLButtonElement>('[data-waitlist-plan="team"]')!;
    const finalBusinessBtn = panel.querySelector<HTMLButtonElement>('[data-waitlist-plan="business"]')!;
    expect(finalTeamBtn.disabled).toBe(true);
    expect(finalTeamBtn.getAttribute('data-waitlist-joined')).toBe('true');
    expect(finalTeamBtn.textContent).toBe('On Waitlist ✓');
    expect(finalBusinessBtn.disabled).toBe(true);
    expect(finalBusinessBtn.getAttribute('data-waitlist-joined')).toBe('true');
    expect(finalBusinessBtn.textContent).toBe('On Waitlist ✓');
  });

  it('tracks product availability (available vs coming_soon) independently of account status (active vs inactive) and shows Active Promo banner (#3418)', async () => {
    get.mockResolvedValueOnce({
      status: 200,
      body: billingSnapshot({
        effectiveTier: 'team',
        trial: { active: false, endsAt: null },
        modules: [
          {
            module: 'dollhouse',
            status: 'active',
            sourceType: 'promo',
            grantedTier: 'team',
            activeUntil: '2027-01-06T00:00:00.000Z',
            graceUntil: null,
          },
          {
            module: 'gateway',
            status: 'active',
            sourceType: 'promo',
            grantedTier: 'pro',
            activeUntil: '2027-01-06T00:00:00.000Z',
            graceUntil: null,
          },
          {
            module: 'adapters',
            status: 'inactive',
            sourceType: 'free',
            grantedTier: 'free',
            activeUntil: null,
            graceUntil: null,
          },
        ],
      }),
    });
    const panel = document.querySelector<HTMLElement>('#panel')!;
    await billingUi.init(panel, { toast: jest.fn() });

    const promoBanner = panel.querySelector('#billing-promo-banner');
    expect(promoBanner).not.toBeNull();
    expect(promoBanner?.textContent).toContain('Active promo grant:');
    expect(promoBanner?.textContent).toContain('Team on DollhouseMCP Hosted');
    expect(promoBanner?.textContent).toContain('Pro on Dollhouse AI Supervision Gateway');
    expect(promoBanner?.textContent).toContain('Jan 6, 2027');

    // Launched module: available (no Coming soon badge)
    const dollhouseCard = panel.querySelector('[data-billing-module="dollhouse"]')!;
    expect(dollhouseCard.getAttribute('data-module-availability')).toBe('available');
    expect(dollhouseCard.getAttribute('data-module-status')).toBe('active');
    expect(dollhouseCard.querySelector('.billing-availability-badge')).toBeNull();

    // Unlaunched module active on account: BOTH Coming soon availability AND Active account status
    const gatewayCard = panel.querySelector('[data-billing-module="gateway"]')!;
    expect(gatewayCard.getAttribute('data-module-availability')).toBe('coming_soon');
    expect(gatewayCard.getAttribute('data-module-status')).toBe('active');
    expect(gatewayCard.querySelector('.billing-availability-badge')?.textContent).toBe('Coming soon');
    expect(gatewayCard.querySelector('.billing-status-badge')?.textContent).toBe('Active');

    // Unlaunched module inactive on account: BOTH Coming soon availability AND Inactive account status
    const adaptersCard = panel.querySelector('[data-billing-module="adapters"]')!;
    expect(adaptersCard.getAttribute('data-module-availability')).toBe('coming_soon');
    expect(adaptersCard.getAttribute('data-module-status')).toBe('inactive');
    expect(adaptersCard.querySelector('.billing-availability-badge')?.textContent).toBe('Coming soon');
    expect(adaptersCard.querySelector('.billing-status-badge')?.textContent).toBe('Inactive');

    // Unlaunched Team plan held via promo shows BOTH coming_soon availability AND current plan state
    const teamCard = panel.querySelector('[data-billing-plan="team"]')!;
    expect(teamCard.getAttribute('data-plan-availability')).toBe('coming_soon');
    expect(teamCard.getAttribute('data-plan-current')).toBe('true');
    expect(teamCard.classList.contains('billing-plan-card--current')).toBe(true);
    expect(teamCard.querySelector('.billing-availability-badge')?.textContent).toBe('Coming soon');
    expect(teamCard.textContent).toContain('Current plan');

    // Launched module that is inactive on account is NOT marked Coming soon
    get.mockResolvedValueOnce({
      status: 200,
      body: billingSnapshot({
        effectiveTier: 'free',
        trial: { active: false, endsAt: null },
        availableModules: ['dollhouse', 'gateway'],
        modules: [
          { module: 'dollhouse', status: 'inactive', sourceType: 'free', grantedTier: 'free', activeUntil: null, graceUntil: null },
          { module: 'gateway', status: 'inactive', sourceType: 'free', grantedTier: 'free', activeUntil: null, graceUntil: null },
          { module: 'adapters', status: 'inactive', sourceType: 'free', grantedTier: 'free', activeUntil: null, graceUntil: null },
        ],
      }),
    });
    await billingUi.init(panel, { toast: jest.fn() });
    expect(panel.querySelector('[data-billing-module="dollhouse"]')?.getAttribute('data-module-availability')).toBe('available');
    expect(panel.querySelector('[data-billing-module="dollhouse"] .billing-availability-badge')).toBeNull();
    expect(panel.querySelector('[data-billing-module="gateway"]')?.getAttribute('data-module-availability')).toBe('available');
    expect(panel.querySelector('[data-billing-module="gateway"] .billing-availability-badge')).toBeNull();
    expect(panel.querySelector('[data-billing-module="adapters"]')?.getAttribute('data-module-availability')).toBe('coming_soon');
    expect(panel.querySelector('[data-billing-module="adapters"] .billing-status-badge')?.textContent).toBe('Inactive');
  });

  it('renders gracefully when a user is already on Team, Business, or Enterprise without exposing unlaunched upgrade buttons', async () => {
    for (const [tier, expectedLabel] of [
      ['team', 'Team'],
      ['business', 'Business'],
      ['enterprise', 'Enterprise'],
    ] as const) {
      get.mockResolvedValueOnce({ status: 200, body: billingSnapshot({ effectiveTier: tier }) });
      const panel = document.querySelector<HTMLElement>('#panel')!;
      await billingUi.init(panel, { toast: jest.fn() });

      expect(panel.querySelector('#billing-tier-badge')?.textContent).toBe(expectedLabel);
      const currentCard = panel.querySelector(`[data-billing-plan="${tier}"]`);
      expect(currentCard).not.toBeNull();
      expect(currentCard?.classList.contains('billing-plan-card--current')).toBe(true);
      expect(currentCard?.textContent).toContain('Current plan');
      expect(panel.querySelector('[data-checkout-plan="team"]')).toBeNull();
      expect(panel.querySelector('[data-checkout-plan="business"]')).toBeNull();
    }
  });

  it('keeps Pro checkout enabled during trial or promo grants and disables it only for an active paid Pro subscription', async () => {
    const navigateTo = jest.fn();

    // 1. Pro trial user (effectiveTier === 'pro' via trial) can still click Upgrade to Pro
    get.mockResolvedValueOnce({ status: 200, body: billingSnapshot() });
    const panel = document.querySelector<HTMLElement>('#panel')!;
    await billingUi.init(panel, { toast: jest.fn(), navigateTo });
    const trialCheckoutBtn = panel.querySelector<HTMLButtonElement>('[data-checkout-plan="pro"]');
    expect(trialCheckoutBtn).not.toBeNull();
    expect(trialCheckoutBtn?.disabled).toBe(false);
    expect(trialCheckoutBtn?.textContent).toContain('Upgrade to Pro');

    // Failed checkout keeps button re-enabled for trial user (not locked out by effectiveTier === 'pro')
    post.mockResolvedValueOnce({ status: 500, body: { detail: 'Transient Stripe error' } });
    trialCheckoutBtn!.click();
    await flushMicrotasks();
    expect(trialCheckoutBtn?.disabled).toBe(false);

    // 2. Pro promo user (effectiveTier === 'pro' via promo) can also upgrade to paid Pro
    get.mockResolvedValueOnce({
      status: 200,
      body: billingSnapshot({
        trial: { active: false, endsAt: null },
        modules: [
          {
            module: 'dollhouse',
            status: 'active',
            sourceType: 'promo',
            grantedTier: 'pro',
            activeUntil: '2027-01-01T00:00:00.000Z',
            graceUntil: null,
          },
        ],
      }),
    });
    await billingUi.init(panel, { toast: jest.fn(), navigateTo });
    const promoCheckoutBtn = panel.querySelector<HTMLButtonElement>('[data-checkout-plan="pro"]');
    expect(promoCheckoutBtn).not.toBeNull();
    expect(promoCheckoutBtn?.disabled).toBe(false);

    // 3. Active paid Pro subscriber sees disabled "Current plan" instead of checkout
    get.mockResolvedValueOnce({
      status: 200,
      body: billingSnapshot({
        trial: { active: false, endsAt: null },
        modules: [
          {
            module: 'dollhouse',
            status: 'active',
            sourceType: 'subscription',
            grantedTier: 'pro',
            activeUntil: '2027-01-01T00:00:00.000Z',
            graceUntil: null,
          },
        ],
      }),
    });
    await billingUi.init(panel, { toast: jest.fn(), navigateTo });
    expect(panel.querySelector('[data-checkout-plan="pro"]')).toBeNull();
    expect(panel.querySelector('[data-billing-plan="pro"]')?.textContent).toContain('Current plan');
  });

  it('shows a Past Due badge and payment-failed banner with an Update payment method portal CTA, and keeps Pro checkout blocked', async () => {
    const navigateTo = jest.fn();
    get.mockResolvedValueOnce({
      status: 200,
      body: billingSnapshot({
        effectiveTier: 'pro',
        trial: { active: false, endsAt: null },
        subscriptionStatus: 'past_due',
        modules: [
          { module: 'dollhouse', status: 'active', sourceType: 'subscription', grantedTier: 'pro', activeUntil: '2026-12-31T00:00:00.000Z', graceUntil: null },
          { module: 'gateway', status: 'inactive', sourceType: 'free', grantedTier: 'free', activeUntil: null, graceUntil: null },
          { module: 'adapters', status: 'inactive', sourceType: 'free', grantedTier: 'free', activeUntil: null, graceUntil: null },
        ],
      }),
    });
    const panel = document.querySelector<HTMLElement>('#panel')!;
    await billingUi.init(panel, { toast: jest.fn(), navigateTo });

    const banner = panel.querySelector('#billing-past-due-banner')!;
    expect(banner.getAttribute('role')).toBe('alert');
    expect(banner.textContent).toContain('Payment failed');
    expect(banner.textContent).toContain('retrying');
    expect(banner.textContent).toContain('Update payment method');
    const dollhouseCard = panel.querySelector('[data-billing-module="dollhouse"]')!;
    expect(dollhouseCard.getAttribute('data-module-status')).toBe('past_due');
    expect(dollhouseCard.textContent).toContain('Past Due');
    // Modules that are not on the failing subscription are unaffected.
    expect(panel.querySelector('[data-billing-module="gateway"]')?.getAttribute('data-module-status')).toBe('inactive');
    // The paying subscriber still cannot start a second Pro checkout.
    expect(panel.querySelector<HTMLButtonElement>('[data-checkout-plan="pro"]')?.disabled ?? true).toBe(true);

    post.mockResolvedValueOnce({ status: 200, body: { url: 'https://billing.stripe.com/p/session/bps_past_due' } });
    panel.querySelector<HTMLButtonElement>('#billing-past-due-portal-btn')!.click();
    await flushMicrotasks();
    expect(post).toHaveBeenCalledWith('/me/billing/portal', { body: { returnUrl: '/ui/?tab=billing' } });
    expect(navigateTo).toHaveBeenCalledWith('https://billing.stripe.com/p/session/bps_past_due');
  });

  it('handles a failed portal request across a rerender and clears the alert and badge on recovery', async () => {
    const panel = document.querySelector<HTMLElement>('#panel')!;
    const paid = billingSnapshot({
      trial: { active: false, endsAt: null },
      modules: [{ module: 'dollhouse', status: 'active', sourceType: 'subscription', grantedTier: 'pro' }],
    });
    get.mockResolvedValueOnce({ status: 200, body: { ...paid, subscriptionStatus: 'past_due' } });
    const toast = jest.fn();
    const navigateTo = jest.fn();
    await billingUi.init(panel, { toast, navigateTo });
    const update = () => panel.querySelector<HTMLButtonElement>('#billing-past-due-portal-btn')!;
    const portal = () => panel.querySelector<HTMLButtonElement>('#billing-portal-btn')!;

    post.mockRejectedValueOnce(new Error('offline'));
    update().click();
    panel.querySelector<HTMLButtonElement>('[data-billing-interval="year"]')!.click();
    expect(update().disabled).toBe(true);
    expect(portal().disabled).toBe(true);
    portal().click();
    await flushMicrotasks();
    expect(post).toHaveBeenCalledTimes(1);
    expect(navigateTo).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith('Could not reach the billing portal.', 'error');
    expect(update().disabled).toBe(false);
    expect(portal().disabled).toBe(false);

    const url = 'https://billing.stripe.com/p/session/bps_retry';
    post.mockResolvedValueOnce({ status: 200, body: { url } });
    update().click();
    await flushMicrotasks();
    expect(navigateTo).toHaveBeenCalledWith(url);
    get.mockResolvedValueOnce({ status: 200, body: { ...paid, subscriptionStatus: 'active' } });
    panel.querySelector<HTMLButtonElement>('#billing-refresh-btn')!.click();
    await flushMicrotasks();
    expect(panel.querySelector('#billing-past-due-banner')).toBeNull();
    expect(panel.querySelector('.billing-status-badge--past_due')).toBeNull();
    expect(panel.querySelector('[data-billing-module="dollhouse"] .billing-status-badge')?.textContent).toBe('Active');
  });

  it('renders API text literally and disables both portal buttons when the portal is unavailable', async () => {
    const panel = document.querySelector<HTMLElement>('#panel')!;
    const label = '<b>Unknown</b>';
    get.mockResolvedValueOnce({ status: 200, body: billingSnapshot({
      effectiveTier: label, portalAvailable: false, subscriptionStatus: 'past_due',
      modules: [{ module: label, status: 'active', sourceType: 'promo', grantedTier: 'team' }],
    }) });
    await billingUi.init(panel);
    expect(panel.querySelector('#billing-tier-badge')?.textContent).toBe(label);
    expect(panel.querySelector('#billing-promo-banner')?.textContent).toContain(label);
    expect(panel.querySelector('b')).toBeNull();
    expect(panel.querySelector<HTMLButtonElement>('#billing-past-due-portal-btn')?.disabled).toBe(true);
    expect(panel.querySelector<HTMLButtonElement>('#billing-portal-btn')?.disabled).toBe(true);
    get.mockResolvedValueOnce({ status: 503, body: { detail: label } });
    panel.querySelector<HTMLButtonElement>('#billing-refresh-btn')!.click();
    await flushMicrotasks();
    expect(panel.querySelector('#billing-load-error')?.textContent).toBe(label);
    expect(panel.querySelector('b')).toBeNull();
  });

  it('shows no Past Due banner or badge for active, trialing, or no subscription', async () => {
    for (const subscriptionStatus of ['active', 'trialing', null]) {
      get.mockResolvedValueOnce({ status: 200, body: billingSnapshot({ subscriptionStatus }) });
      const panel = document.querySelector<HTMLElement>('#panel')!;
      await billingUi.init(panel, { toast: jest.fn() });
      expect(panel.querySelector('#billing-past-due-banner')).toBeNull();
      expect(panel.querySelector('[data-module-status="past_due"]')).toBeNull();
    }
  });

  it('shows the countdown banner for a no-card reverse trial and still starts Pro checkout mid-trial', async () => {
    const navigateTo = jest.fn();
    get.mockResolvedValueOnce({
      status: 200,
      body: billingSnapshot({
        effectiveTier: 'pro',
        trial: { active: true, endsAt: '2026-12-17T00:00:00.000Z' },
        subscriptionStatus: null,
        modules: [
          { module: 'dollhouse', status: 'trialing', sourceType: 'trial', grantedTier: 'pro', activeUntil: '2026-12-17T00:00:00.000Z', graceUntil: null },
          { module: 'gateway', status: 'trialing', sourceType: 'trial', grantedTier: 'pro', activeUntil: '2026-12-17T00:00:00.000Z', graceUntil: null },
          { module: 'adapters', status: 'inactive', sourceType: 'free', grantedTier: 'free', activeUntil: null, graceUntil: null },
        ],
      }),
    });
    const panel = document.querySelector<HTMLElement>('#panel')!;
    await billingUi.init(panel, { toast: jest.fn(), navigateTo, now: () => Date.parse('2026-12-10T00:00:00.000Z') });

    expect(panel.querySelector('#billing-trial-banner')?.textContent).toContain('Your trial ends in 7 days (Dec 17, 2026).');
    expect(panel.querySelector('[data-billing-module="dollhouse"]')?.textContent).toContain('Free trial');
    const upgrade = panel.querySelector<HTMLButtonElement>('[data-checkout-plan="pro"]')!;
    expect(upgrade.disabled).toBe(false);

    post.mockResolvedValueOnce({ status: 200, body: { url: 'https://checkout.stripe.com/c/pay/cs_trial', sessionId: 'cs_trial' } });
    upgrade.click();
    await flushMicrotasks();
    expect(post).toHaveBeenCalledWith('/me/billing/checkout', expect.objectContaining({ body: expect.objectContaining({ plan: 'pro' }) }));
    expect(navigateTo).toHaveBeenCalledWith('https://checkout.stripe.com/c/pay/cs_trial');
  });

  it('starts checkout and billing portal sessions and rejects unsafe redirect URLs', async () => {
    const navigateTo = jest.fn();
    const toast = jest.fn();
    get.mockResolvedValueOnce({ status: 200, body: billingSnapshot({ effectiveTier: 'free' }) });
    const panel = document.querySelector<HTMLElement>('#panel')!;
    await billingUi.init(panel, { toast, navigateTo });

    // Switch interval to annual and verify price is shown before redirecting to checkout
    panel.querySelector<HTMLButtonElement>('[data-billing-interval="year"]')!.click();
    expect(panel.querySelector('[data-plan-price="pro"]')?.textContent).toContain('$7/mo');
    expect(panel.querySelector('[data-plan-price="pro"]')?.textContent).toContain('$84/yr');
    post.mockResolvedValueOnce({
      status: 200,
      body: { url: 'https://checkout.stripe.com/c/pay/cs_test_123', sessionId: 'cs_test_123' },
    });
    panel.querySelector<HTMLButtonElement>('[data-checkout-plan="pro"]')!.click();
    await flushMicrotasks();

    expect(post).toHaveBeenCalledWith('/me/billing/checkout', {
      body: {
        plan: 'pro',
        interval: 'year',
        modules: ['dollhouse'],
        successUrl: '/ui/?tab=billing&checkout=success',
        cancelUrl: '/ui/?tab=billing&checkout=cancel',
      },
    });
    expect(navigateTo).toHaveBeenCalledWith('https://checkout.stripe.com/c/pay/cs_test_123');

    // Portal navigation
    post.mockResolvedValueOnce({
      status: 200,
      body: { url: 'https://billing.stripe.com/p/session/bps_test_123' },
    });
    panel.querySelector<HTMLButtonElement>('#billing-portal-btn')!.click();
    await flushMicrotasks();
    expect(post).toHaveBeenCalledWith('/me/billing/portal', {
      body: { returnUrl: '/ui/?tab=billing' },
    });
    expect(navigateTo).toHaveBeenCalledWith('https://billing.stripe.com/p/session/bps_test_123');

    // Reject non-https redirect URL
    expect(billingUi.safeBillingRedirectUrl('http://checkout.stripe.com/c/pay/1')).toBeNull();
    expect(billingUi.safeBillingRedirectUrl('javascript:alert(1)')).toBeNull();
    expect(billingUi.safeBillingRedirectUrl('https://checkout.stripe.com/c/pay/1')).toBe('https://checkout.stripe.com/c/pay/1');
    expect(billingUi.safeBillingRedirectUrl('https://billing.stripe.com/p/session/bps_1')).toBe('https://billing.stripe.com/p/session/bps_1');
    // Pin to Stripe-hosted checkout/portal hosts only.
    for (const rejected of [
      'https://evil.example/c/pay/1',
      'https://stripe.com/c/pay/1',
      'https://checkout.stripe.com.evil.example/c/pay/1',
      'https://evilcheckout.stripe.com/c/pay/1',
      'https://js.stripe.com/v3',
      'https://user:pass@checkout.stripe.com/c/pay/1',
      'https://checkout.stripe.com:8443/c/pay/1',
      '//checkout.stripe.com/c/pay/1',
      '',
      null,
    ]) {
      expect(billingUi.safeBillingRedirectUrl(rejected as string)).toBeNull();
    }
  });

  it('exports portfolio bundle even during GraceReadOnly / past-due states', async () => {
    const download = jest.fn();
    const toast = jest.fn();
    get.mockResolvedValueOnce({
      status: 200,
      body: billingSnapshot({
        effectiveTier: 'free',
        modules: [
          {
            module: 'dollhouse',
            status: 'grace',
            sourceType: 'subscription',
            grantedTier: 'pro',
            activeUntil: '2026-12-01T00:00:00.000Z',
            graceUntil: '2026-12-31T00:00:00.000Z',
          },
        ],
      }),
    });
    get.mockResolvedValueOnce({
      status: 200,
      body: {
        format: 'dollhouse.portfolio.export.v1',
        exported_at: '2026-12-03T12:00:00.000Z',
        total_elements: 2,
        elements: [{ name: 'persona-1' }, { name: 'skill-1' }],
      },
    });

    const panel = document.querySelector<HTMLElement>('#panel')!;
    await billingUi.init(panel, { toast, download });

    panel.querySelector<HTMLButtonElement>('#billing-export-portfolio')!.click();
    await flushMicrotasks();

    expect(get).toHaveBeenCalledWith('/me/portfolio/export');
    expect(download).toHaveBeenCalledWith(
      expect.stringMatching(/^dollhouse-portfolio-export-\d{4}-\d{2}-\d{2}\.json$/),
      expect.objectContaining({ total_elements: 2 }),
    );
    expect(panel.querySelector('#billing-export-feedback')?.textContent).toContain('Exported 2 portfolio elements');
  });

  it('refuses download and surfaces a prominent error when portfolio export is incomplete (503)', async () => {
    const download = jest.fn();
    const toast = jest.fn();
    get.mockResolvedValueOnce({ status: 200, body: billingSnapshot() });
    get.mockResolvedValueOnce({
      status: 503,
      body: {
        code: 'portfolio_export_incomplete',
        detail: 'Portfolio export could not be completed because 1 element could not be read. Resolve unreadable elements or retry before deleting your account.',
        failures: [{ reference: 'skills/corrupt.md', reason: 'Corrupt YAML' }],
      },
    });

    const panel = document.querySelector<HTMLElement>('#panel')!;
    await billingUi.init(panel, { toast, download });

    panel.querySelector<HTMLButtonElement>('#billing-export-portfolio')!.click();
    await flushMicrotasks();

    expect(download).not.toHaveBeenCalled();
    expect(panel.querySelector('#billing-export-feedback')?.textContent).toContain('could not be completed');
    expect(toast).toHaveBeenCalledWith(expect.stringContaining('could not be completed'), 'error');
  });

  it('enforces DELETE confirmation, surfaces fail-closed errors, and completes account deletion', async () => {
    const toast = jest.fn();
    const onAccountDeleted = jest.fn();
    get.mockResolvedValueOnce({ status: 200, body: billingSnapshot() });

    const panel = document.querySelector<HTMLElement>('#panel')!;
    await billingUi.init(panel, { toast, onAccountDeleted });

    const input = panel.querySelector<HTMLInputElement>('#billing-delete-confirm')!;
    const submitBtn = panel.querySelector<HTMLButtonElement>('#billing-delete-submit')!;
    expect(submitBtn.disabled).toBe(true);

    input.value = 'delete';
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    expect(submitBtn.disabled).toBe(true);

    input.value = 'DELETE';
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    expect(submitBtn.disabled).toBe(false);

    // Fail-closed response from backend (e.g. Stripe cancellation error)
    post.mockResolvedValueOnce({
      status: 503,
      body: {
        code: 'subscription_cancellation_failed',
        detail: 'Could not cancel your active subscription. Your account was not deleted.',
      },
    });
    panel.querySelector<HTMLFormElement>('#billing-delete-form')!
      .dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await flushMicrotasks();

    expect(onAccountDeleted).not.toHaveBeenCalled();
    expect(panel.querySelector('#billing-delete-feedback')?.textContent).toContain('Your account was not deleted');
    expect(submitBtn.disabled).toBe(false);

    // Successful deletion
    post.mockResolvedValueOnce({
      status: 200,
      body: { deleted: true, deleted_at: '2026-12-03T12:00:00.000Z' },
    });
    panel.querySelector<HTMLFormElement>('#billing-delete-form')!
      .dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await flushMicrotasks();

    expect(post).toHaveBeenLastCalledWith('/me/account/delete', { body: { confirm: 'DELETE' } });
    expect(onAccountDeleted).toHaveBeenCalledTimes(1);
  });
});

describe('Self-delete re-authentication guidance', () => {
  it('maps step_up_required and recent_login_required to clear guidance and ignores other responses', () => {
    expect(billingUi.reauthGuidance({ status: 401, problemCode: 'step_up_required', body: {} })).toMatchObject({
      kind: 'step_up',
      loginUrl: null,
    });
    expect(billingUi.reauthGuidance({
      status: 401,
      problemCode: 'recent_login_required',
      body: { extensions: { login_url: '/api/v1/auth/login' } },
    })).toMatchObject({ kind: 'recent_login', loginUrl: '/api/v1/auth/login?return_to=%2Fui' });
    // A hostile/absolute login_url is never followed.
    expect(billingUi.reauthGuidance({
      status: 401,
      problemCode: 'recent_login_required',
      body: { extensions: { login_url: 'https://evil.example/login' } },
    })).toMatchObject({ kind: 'recent_login', loginUrl: null });
    expect(billingUi.reauthGuidance({ status: 503, problemCode: 'billing_cancellation_unavailable', body: {} })).toBeNull();
    expect(billingUi.reauthGuidance(undefined)).toBeNull();
  });

  it('surfaces re-auth guidance instead of a cryptic error, keeps the account, and routes a stale sign-in to login', async () => {
    const onStatus = jest.fn();
    const toast = jest.fn();
    const navigateTo = jest.fn();

    post.mockResolvedValueOnce({
      status: 401,
      problemCode: 'step_up_required',
      body: { code: 'step_up_required', detail: 'x' },
    });
    const deletion = { confirmValue: 'DELETE', onStatus, toast, navigateTo, reauthDelayMs: 0 };
    const stepUp = await billingUi.submitAccountDeletion(deletion);
    expect(stepUp).toMatchObject({ ok: false, status: 401, reauthRequired: 'step_up' });
    expect(onStatus).toHaveBeenLastCalledWith(expect.stringContaining('one-time-code'), 'error');
    expect(navigateTo).not.toHaveBeenCalled();

    post.mockResolvedValueOnce({
      status: 401,
      problemCode: 'recent_login_required',
      body: { code: 'recent_login_required', extensions: { login_url: '/api/v1/auth/login' } },
    });
    const stale = await billingUi.submitAccountDeletion(deletion);
    expect(stale).toMatchObject({ ok: false, status: 401, reauthRequired: 'recent_login' });
    expect(onStatus).toHaveBeenLastCalledWith(expect.stringContaining('recent sign-in'), 'error');
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(navigateTo).toHaveBeenCalledWith('/api/v1/auth/login?return_to=%2Fui');
  });
});

describe('Billing plans 5-card grid stylesheet', () => {
  it('uses a 6-column desktop grid where row 2 cards split 50/50 and collapse to 1 column on narrow viewports', () => {
    const css = readFileSync(new URL('../../../../src/web-console/ui/billing.css', import.meta.url), 'utf8');
    expect(css).toContain('grid-template-columns: repeat(6, minmax(0, 1fr));');
    expect(css).toContain('grid-column: span 2;');
    expect(css).toContain('.billing-plan-card:nth-child(4):nth-last-child(2)');
    expect(css).toContain('.billing-plan-card:nth-child(5):nth-last-child(1)');
    expect(css).toContain('grid-column: span 3;');
    const narrowMediaIndex = css.indexOf('@media (max-width: 860px)');
    expect(narrowMediaIndex).toBeGreaterThan(-1);
    expect(css.slice(narrowMediaIndex)).toContain('grid-column: auto;');
    expect(css).toContain('.btn.billing-waitlist-btn--joined:disabled');
    expect(css).toMatch(/\.btn\.billing-waitlist-btn--joined:disabled\s*\{[^}]*opacity:\s*1;/);
  });
});
