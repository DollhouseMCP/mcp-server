/**
 * Billing & Plan tab — account subscription, independent module entitlements,
 * live quota usage, AI supervision over-limit policy, promo redemption,
 * self-serve portfolio export, and confirmed account deletion.
 *
 * Keep API values out of HTML templates. Use text nodes and DOM properties
 * for account data. All billing payloads follow the shared /api/v1/me/billing*
 * contract.
 */

import { PORTFOLIO_IMPORT_PATH } from './portfolio-import-source.js';
import { get, patch, post } from './api.js';
import { escapeHtml } from './ui-utils.js';

const MODULE_CATALOG = Object.freeze([
  {
    id: 'dollhouse',
    name: 'DollhouseMCP Hosted',
    description: 'Hosted portfolio storage, sync, and MCP runtime sessions.',
  },
  {
    id: 'gateway',
    name: 'Dollhouse AI Supervision Gateway',
    description: 'AI-assisted policy supervision, escalation, and approval guidance.',
  },
  {
    id: 'adapters',
    name: 'MCP-AQL Hosted Adapters',
    description: 'Managed MCP-AQL integration adapters and policy connectors.',
  },
]);

const DAY_ONE_AVAILABLE_MODULES = Object.freeze(['dollhouse']);

const PLAN_CATALOG = Object.freeze({
  free: {
    id: 'free',
    name: 'Free Hosted',
    tagline: 'For getting started with hosted portfolios and local-first MCP workflows.',
    monthlyPrice: '$0',
    monthlyDetail: 'Free forever',
    annualPrice: '$0',
    annualDetail: 'Free forever',
    highlights: [
      '50 MB hosted portfolio storage',
      '2 concurrent MCP sessions',
      '7-day session & audit logs',
      'Zero AI/LLM calls (Deterministic Gatekeeper unlimited)',
    ],
  },
  pro: {
    id: 'pro',
    name: 'Pro',
    tagline: 'For individual builders shipping daily with hosted agents.',
    monthlyPrice: '$9/mo ($108/yr)',
    monthlyDetail: 'USD, billed monthly (or $7/mo billed annually at $84/yr)',
    annualPrice: '$7/mo ($84/yr)',
    annualDetail: 'USD, billed annually — save 22% vs $9/mo',
    highlights: [
      '1 GB hosted portfolio storage',
      '5 concurrent MCP sessions',
      '30-day session & audit logs',
      'Deterministic Gatekeeper included (unlimited)',
    ],
  },
  team: {
    id: 'team',
    name: 'Team',
    tagline: 'For engineering teams sharing policies and workflows.',
    monthlyPrice: null,
    monthlyDetail: 'Multi-user plan',
    annualPrice: null,
    annualDetail: 'Multi-user plan',
    highlights: [
      '10 GB shared workspace storage',
      'Extended session and audit retention window',
      'Shared team policy administration',
    ],
  },
  business: {
    id: 'business',
    name: 'Business',
    tagline: 'For organizations running production MCP fleets at scale.',
    monthlyPrice: null,
    monthlyDetail: 'Organization plan',
    annualPrice: null,
    annualDetail: 'Organization plan',
    highlights: [
      '10 GB shared workspace storage',
      'Extended session and audit retention window',
      'Organization-wide governance controls',
      'Priority hosted adapter capacity',
    ],
  },
  enterprise: {
    id: 'enterprise',
    name: 'Enterprise',
    tagline: 'Custom hosted deployment, quotas, and support agreement.',
    monthlyPrice: null,
    monthlyDetail: 'Custom agreement',
    annualPrice: null,
    annualDetail: 'Custom agreement',
    highlights: [
      'Custom storage and retention',
      'Custom session quotas and compliance controls',
      'Dedicated deployment and support options',
    ],
  },
});

const PORTAL_BUTTONS = '#billing-portal-btn, #billing-past-due-portal-btn';
const DAY_ONE_CHECKOUT_PLANS = Object.freeze(['pro']);
const PAID_CHECKOUT_PLAN_IDS = Object.freeze(['pro', 'team', 'business']);
const WAITLIST_PLAN_IDS = Object.freeze(['team', 'business', 'enterprise']);
const ALL_PLAN_IDS = Object.freeze(['free', 'pro', 'team', 'business', 'enterprise']);

const TIER_LABELS = Object.freeze({
  free: 'Free',
  pro: 'Pro',
  team: 'Team',
  business: 'Business',
  enterprise: 'Enterprise',
});

const STATUS_LABELS = Object.freeze({
  active: 'Active',
  trialing: 'Trialing',
  past_due: 'Past Due',
  grace: 'Grace (Read/Export)',
  expired: 'Expired',
  inactive: 'Inactive',
});

const SOURCE_LABELS = Object.freeze({
  free: 'Free plan',
  trial: 'Free trial',
  subscription: 'Subscription',
  promo: 'Promo code',
  admin_comp: 'Complimentary grant',
});

export function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = n;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return index === 0 ? `${Math.round(value)} B` : `${Number(value.toFixed(1))} ${units[index]}`;
}

export function formatDate(iso) {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

export function computeTrialDaysRemaining(endsAt, nowMs = Date.now()) {
  if (!endsAt) return null;
  const target = new Date(endsAt).getTime();
  if (Number.isNaN(target)) return null;
  return Math.max(0, Math.ceil((target - nowMs) / 86_400_000));
}

// Hosted Stripe surfaces the console may ever redirect to. Anything else (including other
// https hosts or look-alike subdomains such as checkout.stripe.com.evil.example) is refused.
const STRIPE_REDIRECT_HOSTS = Object.freeze(['checkout.stripe.com', 'billing.stripe.com']);

export function safeBillingRedirectUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.trim() === '') return null;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) {
    return null;
  }
  if (!STRIPE_REDIRECT_HOSTS.includes(parsed.hostname)) return null;
  return parsed.toString();
}

export function safeReturnBasePath(pathname = globalThis.location?.pathname) {
  if (typeof pathname !== 'string' || !pathname.startsWith('/') || pathname.startsWith('//')) {
    return '/ui';
  }
  if (/\p{Cc}/u.test(pathname)) return '/ui';
  return pathname;
}

export function triggerJsonDownload(filename, payload) {
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const href = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = href;
  link.download = filename;
  link.hidden = true;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
}

/**
 * Shared self-serve portfolio export helper (also used by Profile & settings
 * when billing is disabled).
 */
export async function exportPortfolioBundle({ toast, onStatus, download = triggerJsonDownload } = {}) {
  onStatus?.('Preparing portfolio export…', 'info');
  try {
    const res = await get('/me/portfolio/export');
    if (res.status !== 200 || !res.body) {
      const msg = extractErrorDetail(res, 'Could not export your portfolio.');
      onStatus?.(msg, 'error');
      toast?.(msg, 'error');
      return { ok: false, status: res.status };
    }
    const stamp = new Date().toISOString().slice(0, 10);
    const filename = `dollhouse-portfolio-export-${stamp}.json`;
    download(filename, res.body);
    const count = Number(res.body.total_elements ?? res.body.elements?.length ?? 0);
    const msg = `Exported ${count} portfolio ${count === 1 ? 'element' : 'elements'} to ${filename}.`;
    onStatus?.(msg, 'success');
    toast?.(msg, 'success');
    return { ok: true, count, filename, body: res.body };
  } catch {
    const msg = 'Could not reach the server to export your portfolio.';
    onStatus?.(msg, 'error');
    toast?.(msg, 'error');
    return { ok: false, status: 0 };
  }
}

/**
 * Shared self-serve account deletion helper requiring explicit `DELETE`
 * confirmation.
 */
export async function submitAccountDeletion({
  confirmValue,
  toast,
  onStatus,
  onDeleted,
  navigateTo = url => { globalThis.location.href = url; },
  reauthDelayMs = 1200,
} = {}) {
  if (confirmValue !== 'DELETE') {
    const msg = 'Type DELETE in all caps to confirm account deletion.';
    onStatus?.(msg, 'error');
    return { ok: false, status: 400 };
  }
  onStatus?.('Deleting your account and scheduling any subscription cancellation…', 'info');
  try {
    const res = await post('/me/account/delete', { body: { confirm: 'DELETE' } });
    const reauth = reauthGuidance(res);
    if (reauth) {
      onStatus?.(reauth.message, 'error');
      toast?.(reauth.message, 'warn');
      // Step-up is routed by the shell's `dh:step-up-required` listener; a stale
      // sign-in sends the user back through login, then they retry the deletion.
      if (reauth.loginUrl) {
        setTimeout(() => navigateTo(reauth.loginUrl), reauthDelayMs);
      }
      return { ok: false, status: res.status, reauthRequired: reauth.kind };
    }
    if (res.status !== 200 || !res.body?.deleted) {
      const msg = extractErrorDetail(res, 'Account deletion failed. Your account has not been deleted.');
      onStatus?.(msg, 'error');
      toast?.(msg, 'error');
      return { ok: false, status: res.status };
    }
    const msg = 'Your account has been deleted and all active sessions and credentials have been revoked.';
    onStatus?.(msg, 'success');
    toast?.(msg, 'success');
    if (typeof onDeleted === 'function') onDeleted(res.body);
    else globalThis.location.reload();
    return { ok: true, body: res.body };
  } catch {
    const msg = 'Could not reach the server to delete your account. Your account has not been deleted.';
    onStatus?.(msg, 'error');
    toast?.(msg, 'error');
    return { ok: false, status: 0 };
  }
}

const REAUTH_RETURN_PATH = '/ui';

/**
 * Re-authentication guidance for the irreversible self-delete: a TOTP-enrolled user needs a fresh
 * one-time-code confirmation (`step_up_required`); everyone else needs a recent sign-in
 * (`recent_login_required`). Returns null for any other response.
 */
export function reauthGuidance(res) {
  if (res?.status !== 401) return null;
  if (res.problemCode === 'step_up_required') {
    return {
      kind: 'step_up',
      message: 'Deleting your account needs a fresh one-time-code (TOTP) confirmation. Confirm with your authenticator when prompted, then try again.',
      loginUrl: null,
    };
  }
  if (res.problemCode === 'recent_login_required') {
    const loginUrl = typeof res.body?.extensions?.login_url === 'string' && res.body.extensions.login_url.startsWith('/')
      ? `${res.body.extensions.login_url}?return_to=${encodeURIComponent(REAUTH_RETURN_PATH)}`
      : null;
    return {
      kind: 'recent_login',
      message: 'Deleting your account needs a recent sign-in. You will be sent to sign in again; afterwards, return here and retry within a few minutes.',
      loginUrl,
    };
  }
  return null;
}

function extractErrorDetail(res, fallback) {
  if (typeof res?.body?.detail === 'string' && res.body.detail.trim()) return res.body.detail;
  if (typeof res?.body?.error === 'string' && res.body.error.trim()) return res.body.error;
  if (typeof res?.body?.message === 'string' && res.body.message.trim()) return res.body.message;
  return fallback;
}

function normalizeModules(rawModules) {
  const byId = new Map();
  if (Array.isArray(rawModules)) {
    for (const entry of rawModules) {
      if (entry && typeof entry.module === 'string') byId.set(entry.module, entry);
    }
  }
  const ordered = MODULE_CATALOG.map(spec => {
    const found = byId.get(spec.id);
    byId.delete(spec.id);
    return {
      ...spec,
      status: found?.status || 'inactive',
      sourceType: found?.sourceType || 'free',
      grantedTier: found?.grantedTier || 'free',
      activeUntil: found?.activeUntil ?? null,
      graceUntil: found?.graceUntil ?? null,
    };
  });
  for (const [id, found] of byId.entries()) {
    ordered.push({
      id,
      name: id,
      description: 'Hosted module entitlement.',
      status: found?.status || 'inactive',
      sourceType: found?.sourceType || 'free',
      grantedTier: found?.grantedTier || 'free',
      activeUntil: found?.activeUntil ?? null,
      graceUntil: found?.graceUntil ?? null,
    });
  }
  return ordered;
}

function tierLabel(tier) {
  return TIER_LABELS[tier] || String(tier || 'Free');
}

function statusLabel(status) {
  return STATUS_LABELS[status] || String(status || 'Inactive');
}

function sourceLabel(source) {
  return SOURCE_LABELS[source] || String(source || 'Free');
}

function progressClass(used, max) {
  if (max > 0 && used / max >= 0.85) return 'billing-progress billing-progress--warn';
  return 'billing-progress';
}

function formatTrialCountdown(days, dateText) {
  if (days === null) {
    return 'Your trial is currently active.';
  }
  if (days === 0) {
    return `Your trial ends today (${dateText}).`;
  }
  const unit = days === 1 ? 'day' : 'days';
  return `Your trial ends in ${days} ${unit} (${dateText}).`;
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function billingBanner(kind, heading, message, role = 'status') {
  const banner = element('div', `billing-banner billing-banner--${kind}`);
  banner.id = `billing-${kind}-banner`;
  banner.setAttribute('role', role);
  const paragraph = document.createElement('p');
  if (heading) paragraph.append(element('strong', '', heading), ' ');
  paragraph.append(message);
  banner.append(paragraph);
  return banner;
}

function renderTrialBanner(trial, nowMs) {
  const days = computeTrialDaysRemaining(trial.endsAt, nowMs);
  const countdown = formatTrialCountdown(days, formatDate(trial.endsAt));
  return billingBanner('trial', 'Free trial active:', `${countdown} Upgrade anytime to keep your features, or export your portfolio anytime.`);
}

function promoSummary(modules) {
  return modules.filter(mod => mod.sourceType === 'promo' && mod.status === 'active').map(mod => {
    const expiry = mod.activeUntil ? ` (valid until ${formatDate(mod.activeUntil)})` : '';
    return `${tierLabel(mod.grantedTier)} on ${mod.name}${expiry}`;
  }).join('; ');
}

function isPastDue(billing) {
  return billing?.subscriptionStatus === 'past_due';
}

function renderPastDueBanner() {
  const banner = billingBanner('past-due', 'Payment failed.',
    'Stripe is retrying your renewal payment. Your plan stays active during retries. Update your payment method to avoid losing write access.',
    'alert');
  const button = element('button', 'btn btn-primary', 'Update payment method');
  button.id = 'billing-past-due-portal-btn';
  button.type = 'button';
  banner.append(button);
  return banner;
}

function renderCheckoutBanner(checkoutParam) {
  if (checkoutParam === 'success') {
    return `
      <div class="billing-banner billing-banner--success" id="billing-checkout-banner" role="status">
        <p><strong>Returned from checkout.</strong> If your new plan isn’t visible yet, refresh in a moment while Stripe confirms the change.</p>
      </div>`;
  }
  if (checkoutParam === 'cancel') {
    return `
      <div class="billing-banner billing-banner--warn" id="billing-checkout-banner" role="status">
        <p>Checkout was canceled. Your current plan and billing settings were not changed.</p>
      </div>`;
  }
  return '';
}

function resolveAvailableModules(billing) {
  if (Array.isArray(billing?.availableModules)) {
    return billing.availableModules.filter(id => typeof id === 'string');
  }
  return [...DAY_ONE_AVAILABLE_MODULES];
}

function moduleStatus(mod, billing) {
  // Only the display badge changes during dunning. The module stays writable.
  if (mod.status === 'active' && mod.sourceType === 'subscription' && isPastDue(billing)) return 'past_due';
  return ['active', 'trialing', 'grace', 'expired', 'inactive'].includes(mod.status) ? mod.status : 'inactive';
}

function moduleDetail(label, value) {
  const row = document.createElement('div');
  row.append(element('dt', '', label), element('dd', '', value));
  return row;
}

function renderModuleCard(mod, status, available) {
  const card = element('article', 'billing-module-card');
  card.dataset.billingModule = mod.id;
  card.dataset.moduleAvailability = available ? 'available' : 'coming_soon';
  card.dataset.moduleStatus = status;
  const head = element('div', 'billing-module-head');
  const badges = element('div', 'billing-module-badges');
  if (!available) {
    card.classList.add('billing-module-card--coming-soon');
    badges.append(element('span', 'billing-availability-badge billing-availability-badge--coming-soon', 'Coming soon'));
  }
  badges.append(element('span', `billing-status-badge billing-status-badge--${status}`, statusLabel(status)));
  head.append(element('h4', '', mod.name), badges);
  const meta = element('dl', 'billing-module-meta');
  meta.append(moduleDetail('Tier', tierLabel(mod.grantedTier)), moduleDetail('Source', sourceLabel(mod.sourceType)));
  if (mod.activeUntil) meta.append(moduleDetail('Active until', formatDate(mod.activeUntil)));
  if (mod.graceUntil) meta.append(moduleDetail('Grace until', formatDate(mod.graceUntil)));
  card.append(head, element('p', 'billing-module-desc', mod.description), meta);
  return card;
}

// Free and Pro carry 0 AI Supervision Credits. Showing a "0 / 0" bar for an
// allowance the plan does not have is noise, so hide it unless credits are (or
// were this period) actually in play. The effective limit already folds in any
// credit grants.
function hasSupervisionCredits(billing) {
  const maxCredits = Math.max(0, Number(billing?.limits?.supervisionCreditsMonthly ?? 0));
  const usedCredits = Math.max(0, Number(billing?.usage?.supervisionCreditsUsed ?? 0));
  return maxCredits > 0 || usedCredits > 0;
}

// A metered budget (metered_cap with a positive spend cap) can still be spent
// when included credits are 0 (e.g. after a Team -> Pro downgrade), so the user
// must always be able to see and change it, even with no credits bar.
function hasActiveMeteredBudget(billing) {
  return billing?.overLimitPolicy === 'metered_cap'
    && Math.max(0, Number(billing?.monthlySpendCapCents ?? 0)) > 0;
}

function showOverLimitPolicy(billing) {
  return hasSupervisionCredits(billing) || hasActiveMeteredBudget(billing);
}

function quotaItem(key, label, value, used, max, note) {
  const item = element('div', 'billing-quota-item');
  item.dataset.quota = key;
  const row = element('div', 'billing-quota-row');
  row.append(element('span', 'billing-quota-label', label), element('span', 'billing-quota-value', value));
  item.append(row);
  if (Number.isFinite(max) && Number.isFinite(used)) {
    const progress = element('progress', progressClass(used, max));
    progress.max = max || 1;
    progress.value = Math.min(used, progress.max);
    progress.setAttribute('aria-label', `${label} used`);
    item.append(progress);
  }
  if (note) item.append(element('p', 'billing-note', note));
  return item;
}

function renderUsage(grid, billing, usageFailed) {
  if (!grid) return;
  if (usageFailed || !billing.usage) {
    const message = usageFailed ? 'Usage is unavailable. Select Refresh to try again.' : 'Loading usage…';
    grid.replaceChildren(element('p', 'billing-note', message));
    return;
  }
  grid.replaceChildren();
  const limits = billing?.limits || {};
  const usage = billing.usage;
  const maxElements = limits.maxElements == null ? null : Math.max(0, Number(limits.maxElements));
  const usedElements = Math.max(0, Number(usage.elements ?? 0));
  const maxStorage = Math.max(0, Number(limits.maxStorageBytes ?? 0));
  const usedStorage = Math.max(0, Number(usage.storageBytes ?? 0));
  const maxSessions = Math.max(0, Number(limits.maxSessions ?? 0));
  const usedSessions = Math.max(0, Number(usage.sessions ?? 0));
  const retentionDays = Math.max(0, Number(limits.retentionDays ?? 0));
  const maxCredits = Math.max(0, Number(limits.supervisionCreditsMonthly ?? 0));
  const usedCredits = Math.max(0, Number(usage.supervisionCreditsUsed ?? 0));
  const periodStart = formatDate(usage.supervisionCreditsPeriodStart);
  const periodEnd = formatDate(usage.supervisionCreditsPeriodEnd);
  const periodText = usage.supervisionCreditsPeriodStart && usage.supervisionCreditsPeriodEnd
    ? `Period: ${periodStart} – ${periodEnd}`
    : 'Monthly supervision credit allowance';

  grid.append(
    quotaItem('storage', 'Storage', `${formatBytes(usedStorage)} / ${formatBytes(maxStorage)}`, usedStorage, maxStorage),
    quotaItem('elements', 'Portfolio Elements', maxElements == null ? usedElements : `${usedElements} / ${maxElements}`, usedElements, maxElements),
    quotaItem('sessions', 'Active Sessions', `${usedSessions} / ${maxSessions}`, usedSessions, maxSessions),
    quotaItem('retention', 'Audit & Session Retention', `${retentionDays} ${retentionDays === 1 ? 'day' : 'days'}`,
      null, null, 'History retained according to your effective plan tier.'),
  );
  if (hasSupervisionCredits(billing)) {
    grid.append(quotaItem('supervisionCredits', 'AI Supervision Credits', `${usedCredits} / ${maxCredits} credits`, usedCredits, maxCredits, periodText));
  }
}

function renderPolicyAndPromo() {
  return `
    <div class="billing-two-col billing-two-col--single">
      <template id="billing-policy-template">
      <form class="billing-card" id="billing-policy-form" aria-labelledby="billing-policy-heading">
        <div class="billing-card-head">
          <h3 id="billing-policy-heading">Supervision Over-Limit Policy</h3>
        </div>
        <p class="billing-note">Choose what happens if your monthly AI supervision credits run out. Deterministic Gatekeeper checks always remain unlimited (0 credits).</p>
        <div class="billing-policy-options">
          <label class="billing-radio-option">
            <input type="radio" name="overLimitPolicy" value="human_confirm_fallback">
            <span>
              <span class="billing-radio-title">Hard-Cap Human Confirm Fallback</span>
              <span class="billing-radio-desc">Pause AI supervision when credits are exhausted and require human confirmation. No metered overage charges.</span>
            </span>
          </label>
          <label class="billing-radio-option">
            <input type="radio" name="overLimitPolicy" value="metered_cap">
            <span>
              <span class="billing-radio-title">Metered Overage with Spend Cap</span>
              <span class="billing-radio-desc">Continue AI supervision beyond included credits up to your monthly spend cap (<span data-billing-currency></span>).</span>
            </span>
          </label>
        </div>
        <div class="billing-field-row">
          <label class="billing-field">
            <span>Monthly Spend Cap (<span data-billing-currency></span>)</span>
            <input type="number" id="billing-spend-cap-dollars" name="monthlySpendCapDollars" min="0" step="1">
          </label>
          <button class="btn btn-primary" id="billing-policy-save" type="submit">Save policy</button>
        </div>
        <div class="billing-feedback" id="billing-policy-feedback" aria-live="polite"></div>
      </form>
      </template>
      <form class="billing-card" id="billing-promo-form" aria-labelledby="billing-promo-heading">
        <div class="billing-card-head">
          <h3 id="billing-promo-heading">Redeem Promo / Event Code</h3>
        </div>
        <p class="billing-note">Have an event, partner, or promotional code? Redeem it to activate plan credits or module access.</p>
        <div class="billing-field-row">
          <label class="billing-field">
            <span>Promo or event code</span>
            <input type="text" id="billing-promo-code" name="code" autocomplete="off" maxlength="64" placeholder="Enter code">
          </label>
          <button class="btn btn-primary" id="billing-promo-submit" type="submit">Redeem</button>
        </div>
        <div class="billing-feedback" id="billing-promo-feedback" aria-live="polite"></div>
      </form>
    </div>`;
}

function resolveEnabledCheckoutPlans(billing) {
  if (Array.isArray(billing?.availablePlans)) {
    return billing.availablePlans.filter(id => PAID_CHECKOUT_PLAN_IDS.includes(id));
  }
  return [...DAY_ONE_CHECKOUT_PLANS];
}

function renderPlanPrice(plan, interval) {
  const price = interval === 'year' ? plan.annualPrice : plan.monthlyPrice;
  const detail = interval === 'year' ? plan.annualDetail : plan.monthlyDetail;
  if (!price && !detail) return '';
  return `
    <p class="billing-plan-price" data-plan-price="${escapeHtml(plan.id)}">
      ${price ? `<strong>${escapeHtml(price)}</strong>` : ''}
      ${detail ? `<span class="billing-plan-price-sub">${escapeHtml(detail)}</span>` : ''}
    </p>`;
}

function hasPaidSubscriptionForPlan(billing, planId) {
  if (!planId || planId === 'free') return false;
  const modules = Array.isArray(billing?.modules) ? billing.modules : [];
  return modules.some(
    mod => mod?.sourceType === 'subscription'
      && mod?.status === 'active'
      && mod?.grantedTier === planId,
  );
}

function resolveWaitlistPlans(billing) {
  return Array.isArray(billing?.waitlistPlans)
    ? billing.waitlistPlans.filter(id => typeof id === 'string')
    : [];
}

function renderComingSoonPlanAction(plan, { isCurrent, canJoinWaitlist, onWaitlist, isJoiningWaitlist }) {
  if (isCurrent) {
    return '<button class="btn btn-ghost" type="button" disabled>Current plan</button>';
  }
  if (!WAITLIST_PLAN_IDS.includes(plan.id)) {
    return '<button class="btn btn-ghost" type="button" disabled>Coming soon</button>';
  }
  if (onWaitlist) {
    return `<button class="btn btn-ghost billing-waitlist-btn billing-waitlist-btn--joined" type="button" data-waitlist-plan="${escapeHtml(plan.id)}" data-waitlist-joined="true" disabled>On Waitlist ✓</button>`;
  }
  if (!canJoinWaitlist) {
    return '<button class="btn btn-ghost" type="button" disabled>Coming soon</button>';
  }
  const disabledAttr = isJoiningWaitlist ? ' disabled' : '';
  const label = isJoiningWaitlist ? 'Joining…' : 'Join Waitlist';
  return `<button class="btn btn-ghost billing-waitlist-btn" type="button" data-waitlist-plan="${escapeHtml(plan.id)}" data-waitlist-joined="false"${disabledAttr}>${label}</button>`;
}

function renderPlanAction(
  plan,
  {
    isCurrent,
    isPaidCurrent,
    canCheckout,
    checkoutAvailable,
    effectiveTier,
    canJoinWaitlist,
    onWaitlist,
    isJoiningWaitlist,
  },
) {
  if (plan.id === 'free') {
    return isCurrent
      ? '<button class="btn btn-ghost" type="button" disabled>Current plan</button>'
      : '<p class="billing-note">Manage downgrades anytime via Manage Billing &amp; Invoices.</p>';
  }
  if (isPaidCurrent) {
    return '<button class="btn btn-ghost" type="button" disabled>Current plan</button>';
  }
  if (!canCheckout) {
    return renderComingSoonPlanAction(plan, { isCurrent, canJoinWaitlist, onWaitlist, isJoiningWaitlist });
  }
  const actionLabel = effectiveTier === 'free' || effectiveTier === plan.id
    ? `Upgrade to ${escapeHtml(plan.name)}`
    : `Switch to ${escapeHtml(plan.name)}`;
  return `
    <button class="btn btn-primary" type="button" data-checkout-plan="${escapeHtml(plan.id)}"${checkoutAvailable ? '' : ' disabled'}>
      ${actionLabel}
    </button>`;
}

function renderUpgradePlans(billing, interval, canJoinWaitlist, pendingWaitlistPlans) {
  const effectiveTier = billing?.effectiveTier || 'free';
  const checkoutAvailable = billing?.checkoutAvailable === true;
  const enabledCheckoutPlans = resolveEnabledCheckoutPlans(billing);
  const waitlistPlans = resolveWaitlistPlans(billing);
  const visiblePlanIds = [...ALL_PLAN_IDS];
  const hasUnlaunchedMultiUserPlans = !enabledCheckoutPlans.includes('team') || !enabledCheckoutPlans.includes('business');

  return `
    <section class="billing-card" aria-labelledby="billing-plans-heading">
      <div class="billing-card-head">
        <div>
          <h3 id="billing-plans-heading">Plans &amp; Upgrades</h3>
          <p class="billing-note">${checkoutAvailable
            ? 'Review pricing and select a billing interval before continuing to hosted checkout.'
            : 'Self-serve checkout is not configured for this deployment.'}</p>
        </div>
        <div class="billing-interval-toggle" role="group" aria-label="Billing interval">
          <button class="billing-interval-btn${interval === 'month' ? ' is-active' : ''}" type="button" data-billing-interval="month" aria-pressed="${interval === 'month'}">Monthly</button>
          <button class="billing-interval-btn${interval === 'year' ? ' is-active' : ''}" type="button" data-billing-interval="year" aria-pressed="${interval === 'year'}">Annual</button>
        </div>
      </div>
      <div class="billing-plans-grid">
        ${visiblePlanIds.map(planId => {
          const plan = PLAN_CATALOG[planId];
          const isCurrent = effectiveTier === plan.id;
          const isPaidCurrent = hasPaidSubscriptionForPlan(billing, plan.id);
          const canCheckout = enabledCheckoutPlans.includes(plan.id);
          // Deployment availability ("available" vs "coming_soon") is strictly separate from
          // whether this account currently holds the tier (e.g. via promo or comp).
          const isAvailable = plan.id === 'free' || canCheckout;
          const availability = isAvailable ? 'available' : 'coming_soon';
          const cardClasses = [
            'billing-plan-card',
            isCurrent ? 'billing-plan-card--current' : '',
            !isAvailable ? 'billing-plan-card--coming-soon' : '',
          ].filter(Boolean).join(' ');
          return `
            <article class="${cardClasses}" data-billing-plan="${escapeHtml(plan.id)}" data-plan-availability="${availability}" data-plan-current="${isCurrent ? 'true' : 'false'}">
              <div>
                <div class="billing-plan-head">
                  <h4>${escapeHtml(plan.name)}</h4>
                  ${isAvailable ? '' : '<span class="billing-availability-badge billing-availability-badge--coming-soon">Coming soon</span>'}
                </div>
                ${renderPlanPrice(plan, interval)}
                <p class="billing-note">${escapeHtml(plan.tagline)}</p>
                <ul class="billing-plan-list">
                  ${plan.highlights.map(item => `<li>${escapeHtml(item)}</li>`).join('')}
                </ul>
              </div>
              <div>
                ${renderPlanAction(plan, {
                  isCurrent,
                  isPaidCurrent,
                  canCheckout,
                  checkoutAvailable,
                  effectiveTier,
                  canJoinWaitlist,
                  onWaitlist: waitlistPlans.includes(plan.id),
                  isJoiningWaitlist: pendingWaitlistPlans?.has(plan.id) === true,
                })}
              </div>
            </article>`;
        }).join('')}
      </div>
      ${hasUnlaunchedMultiUserPlans
        ? '<p class="billing-note billing-plans-coming-soon" id="billing-plans-coming-soon">Team, Business, and Enterprise plans are coming soon. Join a waitlist above to be notified when they open.</p>'
        : ''}
      <div class="billing-feedback" id="billing-checkout-feedback" aria-live="polite"></div>
    </section>`;
}

function renderAccountActions(canExport, canDelete, canImport) {
  if (!canExport && !canDelete && !canImport) return '';
  return `
    <div class="billing-account-grid">
      ${canExport ? `
        <section class="billing-card" aria-labelledby="billing-export-heading">
          <h3 id="billing-export-heading">Export My Portfolio</h3>
          <p class="billing-note">Download a portable JSON bundle containing all of your portfolio elements, metadata, and content. Always available in every plan state — including active, trial, past-due, grace read-only, and free hosted.</p>
          <div>
            <button class="btn" id="billing-export-portfolio" type="button">Export my portfolio</button>
          </div>
          <div class="billing-feedback" id="billing-export-feedback" aria-live="polite"></div>
        </section>` : ''}
      ${canImport ? `
        <section class="billing-card" aria-labelledby="billing-import-heading">
          <h3 id="billing-import-heading">Restore a Portfolio Export</h3>
          <p class="billing-note">Open Portfolio to preview and restore a JSON bundle downloaded here.</p>
          <button class="btn" id="billing-import-portfolio" type="button">Import portfolio</button>
        </section>` : ''}
      ${canDelete ? `
        <form class="billing-card billing-danger-card" id="billing-delete-form" aria-labelledby="billing-delete-heading">
          <h3 id="billing-delete-heading">Delete Account</h3>
          <p class="billing-note">Permanently close your account. Your account is removed, any active subscription is queued for cancellation in the same step, and all active console sessions, OAuth grants, and local hook credentials are revoked. You will be asked to confirm with your authenticator code (or sign in again) first. Export your portfolio before continuing.</p>
          <div class="billing-field-row">
            <label class="billing-field">
              <span>Type <code>DELETE</code> to confirm</span>
              <input type="text" id="billing-delete-confirm" name="confirm" autocomplete="off" placeholder="DELETE">
            </label>
            <button class="btn btn-danger" id="billing-delete-submit" type="submit" disabled>Delete account</button>
          </div>
          <div class="billing-feedback" id="billing-delete-feedback" aria-live="polite"></div>
        </form>` : ''}
    </div>`;
}

export async function init(panelEl, deps = {}) {
  const toast = deps.toast || (() => {});
  const hasRoute = deps.hasRoute || (() => true);
  // Older servers advertise only the complete snapshot.
  const splitReads = deps.hasRoute?.('GET', '/me/billing/plan') && hasRoute('GET', '/me/billing/usage');
  const navigateTo = deps.navigateTo || (url => { globalThis.location.href = url; });
  const now = deps.now || (() => Date.now());
  const download = deps.download || triggerJsonDownload;
  const onAccountDeleted = deps.onAccountDeleted;

  const state = {
    billing: null,
    pendingLoad: false,
    usageFailed: false,
    loadGeneration: 0,
    loadError: null,
    interval: 'month',
    checkoutParam: new URLSearchParams(globalThis.location?.search || '').get('checkout'),
    pendingWaitlistPlans: new Set(),
    portalPending: false,
  };

  function setFeedback(id, message, kind = 'info') {
    const el = panelEl.querySelector(`#${id}`);
    if (!el) return;
    el.className = `billing-feedback billing-feedback--${kind}`;
    el.textContent = message;
  }

  function populateBilling(billing) {
    panelEl.querySelector('#billing-tier-badge').textContent = tierLabel(billing.effectiveTier);
    const modules = normalizeModules(billing.modules);
    const available = resolveAvailableModules(billing);
    const grid = panelEl.querySelector('.billing-modules-grid');
    for (const mod of modules) {
      grid.append(renderModuleCard(mod, moduleStatus(mod, billing), available.includes(mod.id)));
    }
    populateUsage(billing);

    const banners = document.createDocumentFragment();
    if (isPastDue(billing)) banners.append(renderPastDueBanner());
    if (billing.trial?.active) banners.append(renderTrialBanner(billing.trial, now()));
    const promo = promoSummary(modules);
    if (promo) banners.append(billingBanner('promo', 'Active promo grant:', `${promo}.`));
    panelEl.querySelector('.billing-card').before(banners);
  }

  function populateUsage(billing) {
    renderUsage(panelEl.querySelector('.billing-quota-grid'), billing, state.usageFailed);
    // Usage can reveal spent credits on a downgraded plan. Add the form once
    // without replacing an existing form or disturbing any edits in progress.
    const template = panelEl.querySelector('#billing-policy-template');
    if (!template || !showOverLimitPolicy(billing)) return;
    const policyForm = template.content.querySelector('form');
    template.parentElement.classList.remove('billing-two-col--single');
    template.replaceWith(policyForm);
    const policy = billing.overLimitPolicy === 'metered_cap' ? 'metered_cap' : 'human_confirm_fallback';
    const cap = policyForm.querySelector('#billing-spend-cap-dollars');
    cap.disabled = policy !== 'metered_cap';
    cap.value = (Math.max(0, Number(billing.monthlySpendCapCents ?? 0)) / 100).toFixed(2);
    policyForm.querySelectorAll('[data-billing-currency]').forEach(node => {
      node.textContent = String(billing.currency || 'usd').toUpperCase();
    });
    policyForm.querySelectorAll('input[name="overLimitPolicy"]').forEach(radio => {
      radio.checked = radio.value === policy;
      radio.addEventListener('change', () => {
        cap.disabled = radio.value !== 'metered_cap' || !radio.checked;
      });
    });
    policyForm.addEventListener('submit', event => {
      event.preventDefault();
      saveOverLimitPolicy(policyForm).catch(() => toast('Could not save the billing policy.', 'error'));
    });
  }

  function render() {
    const canExport = hasRoute('GET', '/me/portfolio/export');
    const canImport = deps.hasRoute?.('POST', PORTFOLIO_IMPORT_PATH) === true;
    const canDelete = hasRoute('POST', '/me/account/delete');
    const canJoinWaitlist = hasRoute('POST', '/me/billing/waitlist');
    const billing = state.billing;
    const loading = state.pendingLoad && !billing;

    // Only fixed markup and local catalog copy go in the template. Account
    // values are assigned to the resulting DOM in populateBilling below.
    panelEl.innerHTML = `
      <div class="billing-page">
        <header class="billing-hero">
          <div class="billing-hero-copy">
            <p class="billing-kicker">Account &amp; Plan</p>
            <div class="billing-hero-title-row">
              <h2>Billing &amp; Plan</h2>
              ${billing ? `<span class="billing-tier-badge" id="billing-tier-badge"></span>` : ''}
            </div>
            <p class="billing-hero-sub">Manage your hosted plan, independent module access, usage quotas, and account data portability.</p>
          </div>
          <div class="billing-hero-actions">
            <button class="btn btn-ghost" id="billing-refresh-btn" type="button"${state.pendingLoad ? ' disabled' : ''}>Refresh</button>
            <button class="btn btn-primary" id="billing-portal-btn" type="button" disabled>Manage Billing &amp; Invoices</button>
          </div>
        </header>
        ${loading ? '<p class="billing-note" role="status">Loading your plan and usage…</p>' : ''}
        ${billing ? `
          ${renderCheckoutBanner(state.checkoutParam)}
          <section class="billing-card" aria-labelledby="billing-modules-heading">
            <div class="billing-card-head">
              <h3 id="billing-modules-heading">Module Entitlements</h3>
              <span class="billing-note">Each hosted module tracks its own status and grace window independently.</span>
            </div>
            <div class="billing-modules-grid"></div>
          </section>
          <section class="billing-card" aria-labelledby="billing-usage-heading">
            <div class="billing-card-head">
              <h3 id="billing-usage-heading">Usage &amp; Quotas</h3>
              <span class="billing-note">Live usage against your current plan limits.</span>
            </div>
            <div class="billing-quota-grid" aria-live="polite"></div>
            <div class="billing-gatekeeper-note" id="billing-gatekeeper-note">
              <strong>Deterministic Gatekeeper:</strong> Always required, unlimited, and uses <strong>0 credits</strong> regardless of plan or over-limit policy.
            </div>
          </section>
          ${renderPolicyAndPromo()}
          ${renderUpgradePlans(billing, state.interval, canJoinWaitlist, state.pendingWaitlistPlans)}
        ` : ''}
        ${loading ? '' : renderAccountActions(canExport, canDelete, canImport)}
      </div>`;

    if (loading) return;
    if (billing) populateBilling(billing);
    if (state.loadError) {
      const error = billingBanner('error', '', state.loadError, 'alert');
      error.id = 'billing-load-error';
      panelEl.querySelector('.billing-hero').after(error);
    }
    bindEvents();
  }

  function bindEvents() {
    panelEl.querySelector('#billing-import-portfolio')?.addEventListener('click', () => {
      Promise.resolve(deps.viewPortfolioImport?.()).catch(() => toast('Could not open portfolio import.', 'error'));
    });

    panelEl.querySelector('#billing-refresh-btn')?.addEventListener('click', event => {
      if (state.pendingLoad) return;
      event.currentTarget.disabled = true;
      loadBilling().catch(() => toast('Could not refresh billing details.', 'error'));
    });

    updatePortalButtons();
    panelEl.querySelectorAll(PORTAL_BUTTONS).forEach(button => {
      button.addEventListener('click', () => {
        openBillingPortal().catch(() => {
          const message = 'Could not reach the billing portal.';
          setFeedback('billing-checkout-feedback', message, 'error');
          toast(message, 'error');
        });
      });
    });

    const promoForm = panelEl.querySelector('#billing-promo-form');
    if (promoForm) {
      promoForm.addEventListener('submit', event => {
        event.preventDefault();
        redeemPromoCode(promoForm).catch(() => toast('Could not redeem the promo code.', 'error'));
      });
    }

    panelEl.querySelectorAll('[data-billing-interval]').forEach(button => {
      button.addEventListener('click', () => {
        const next = button.dataset.billingInterval;
        if (next === 'month' || next === 'year') {
          state.interval = next;
          render();
        }
      });
    });

    panelEl.querySelectorAll('[data-checkout-plan]').forEach(button => {
      button.addEventListener('click', () => {
        const plan = button.dataset.checkoutPlan;
        if (plan) startCheckout(plan, button).catch(() => toast('Could not start checkout.', 'error'));
      });
    });

    panelEl.querySelectorAll('[data-waitlist-plan]').forEach(button => {
      button.addEventListener('click', () => {
        const plan = button.dataset.waitlistPlan;
        if (plan && button.dataset.waitlistJoined !== 'true') {
          joinPlanWaitlist(plan, button).catch(() => toast('Could not join the waitlist.', 'error'));
        }
      });
    });

    panelEl.querySelector('#billing-export-portfolio')?.addEventListener('click', async event => {
      const btn = event.currentTarget;
      btn.disabled = true;
      try {
        await exportPortfolioBundle({
          toast,
          download,
          onStatus: (message, kind) => setFeedback('billing-export-feedback', message, kind),
        });
      } catch {
        setFeedback('billing-export-feedback', 'Could not export your portfolio.', 'error');
      } finally {
        btn.disabled = false;
      }
    });

    const deleteForm = panelEl.querySelector('#billing-delete-form');
    if (deleteForm) {
      const confirmInput = deleteForm.querySelector('#billing-delete-confirm');
      const submitBtn = deleteForm.querySelector('#billing-delete-submit');
      confirmInput?.addEventListener('input', () => {
        if (submitBtn) submitBtn.disabled = confirmInput.value !== 'DELETE';
      });
      deleteForm.addEventListener('submit', async event => {
        event.preventDefault();
        if (!submitBtn || !confirmInput) return;
        submitBtn.disabled = true;
        try {
          const result = await submitAccountDeletion({
            confirmValue: confirmInput.value,
            toast,
            onStatus: (message, kind) => setFeedback('billing-delete-feedback', message, kind),
            onDeleted: onAccountDeleted,
          });
          if (!result.ok) {
            submitBtn.disabled = confirmInput.value !== 'DELETE';
          }
        } catch {
          submitBtn.disabled = confirmInput.value !== 'DELETE';
        }
      });
    }
  }

  async function loadBilling() {
    const request = get(splitReads ? '/me/billing/plan' : '/me/billing');
    const usageRequest = splitReads ? get('/me/billing/usage').catch(() => null) : null;
    const generation = ++state.loadGeneration;
    state.pendingLoad = true;
    state.loadError = null;
    // Show the shell immediately on first load, but keep the page stable on refresh.
    if (!state.billing) render();

    const res = await request.catch(() => null);
    // A newer snapshot from promo redemption supersedes an outstanding refresh.
    if (state.loadGeneration !== generation) return;
    state.pendingLoad = false;
    state.usageFailed = false;
    if (res?.status === 200 && res.body) {
      state.billing = res.body;
    } else {
      state.billing = null;
      state.loadError = res
        ? extractErrorDetail(res, 'Billing details are currently unavailable.')
        : 'Could not reach the billing service.';
    }
    render();
    if (usageRequest && state.billing) {
      // Don't hold up tab initialization or let late usage replace a newer plan.
      usageRequest.then(result => {
        if (state.loadGeneration !== generation || !state.billing) return;
        if (result?.status === 200 && result.body) {
          state.billing = { ...state.billing, usage: result.body };
        } else {
          state.usageFailed = true;
        }
        populateUsage(state.billing);
      }).catch(() => {
        if (state.loadGeneration !== generation || !state.billing) return;
        state.usageFailed = true;
        // Render just the retry note, without rebuilding quotas or the policy form.
        renderUsage(panelEl.querySelector('.billing-quota-grid'), state.billing, state.usageFailed);
      });
    }
  }

  function updatePortalButtons() {
    panelEl.querySelectorAll(PORTAL_BUTTONS).forEach(button => {
      button.disabled = state.portalPending || state.billing?.portalAvailable !== true;
    });
  }

  async function openBillingPortal() {
    if (state.portalPending || !state.billing?.portalAvailable) return;
    state.portalPending = true;
    updatePortalButtons();
    try {
      const base = safeReturnBasePath();
      const res = await post('/me/billing/portal', {
        body: { returnUrl: `${base}?tab=billing` },
      });
      const redirect = safeBillingRedirectUrl(res.body?.url);
      if (res.status === 200 && redirect) {
        navigateTo(redirect);
        return;
      }
      const msg = res.status === 200
        ? 'Billing portal returned an invalid redirect URL.'
        : extractErrorDetail(res, 'Could not open the billing portal.');
      toast(msg, 'error');
      setFeedback('billing-checkout-feedback', msg, 'error');
    } finally {
      state.portalPending = false;
      updatePortalButtons();
    }
  }

  async function startCheckout(plan, button) {
    button.disabled = true;
    setFeedback('billing-checkout-feedback', 'Starting checkout session…', 'info');
    const base = safeReturnBasePath();
    try {
      const res = await post('/me/billing/checkout', {
        body: {
          plan,
          interval: state.interval,
          modules: ['dollhouse'],
          successUrl: `${base}?tab=billing&checkout=success`,
          cancelUrl: `${base}?tab=billing&checkout=cancel`,
        },
      });
      const redirect = safeBillingRedirectUrl(res.body?.url);
      if (res.status === 200 && redirect) {
        navigateTo(redirect);
        return;
      }
      const msg = res.status === 200
        ? 'Checkout returned an invalid redirect URL.'
        : extractErrorDetail(res, 'Could not start checkout.');
      setFeedback('billing-checkout-feedback', msg, 'error');
      toast(msg, 'error');
    } catch {
      const msg = 'Could not reach checkout.';
      setFeedback('billing-checkout-feedback', msg, 'error');
      toast(msg, 'error');
    } finally {
      button.disabled = state.billing?.checkoutAvailable !== true || hasPaidSubscriptionForPlan(state.billing, plan);
    }
  }

  function findWaitlistButton(plan, fallbackButton) {
    if (fallbackButton?.isConnected) return fallbackButton;
    return [...panelEl.querySelectorAll('[data-waitlist-plan]')].find(el => el.dataset.waitlistPlan === plan) || null;
  }

  async function joinPlanWaitlist(plan, button) {
    if (state.pendingWaitlistPlans.has(plan)) return;
    state.pendingWaitlistPlans.add(plan);
    button.disabled = true;
    button.textContent = 'Joining…';
    setFeedback('billing-checkout-feedback', 'Adding you to the waitlist…', 'info');
    try {
      const res = await post('/me/billing/waitlist', { body: { plan } });
      if (res.status === 200 && res.body?.joined === true) {
        state.pendingWaitlistPlans.delete(plan);
        const current = resolveWaitlistPlans(state.billing);
        const serverPlans = Array.isArray(res.body.waitlistPlans)
          ? res.body.waitlistPlans.filter(id => typeof id === 'string')
          : [];
        const updatedWaitlist = [...new Set([...current, ...serverPlans, plan])];
        state.billing = { ...state.billing, waitlistPlans: updatedWaitlist };
        const planName = PLAN_CATALOG[plan]?.name || tierLabel(plan);
        const msg = `You’re on the ${planName} waitlist. We’ll notify you as soon as it opens.`;
        render();
        setFeedback('billing-checkout-feedback', msg, 'success');
        toast(msg, 'success');
        return;
      }
      state.pendingWaitlistPlans.delete(plan);
      const msg = extractErrorDetail(res, 'Could not join the waitlist.');
      const liveBtn = findWaitlistButton(plan, button);
      if (liveBtn && liveBtn.dataset.waitlistJoined !== 'true') {
        liveBtn.disabled = false;
        liveBtn.textContent = 'Join Waitlist';
      }
      setFeedback('billing-checkout-feedback', msg, 'error');
      toast(msg, 'error');
    } catch {
      state.pendingWaitlistPlans.delete(plan);
      const msg = 'Could not reach the billing service.';
      const liveBtn = findWaitlistButton(plan, button);
      if (liveBtn && liveBtn.dataset.waitlistJoined !== 'true') {
        liveBtn.disabled = false;
        liveBtn.textContent = 'Join Waitlist';
      }
      setFeedback('billing-checkout-feedback', msg, 'error');
      toast(msg, 'error');
    }
  }

  async function saveOverLimitPolicy(form) {
    const saveBtn = form.querySelector('#billing-policy-save');
    const selected = form.querySelector('input[name="overLimitPolicy"]:checked')?.value || 'human_confirm_fallback';
    const rawDollars = Number(form.querySelector('#billing-spend-cap-dollars')?.value ?? 0);
    if (selected === 'metered_cap' && (!Number.isFinite(rawDollars) || rawDollars < 0)) {
      setFeedback('billing-policy-feedback', 'Enter a valid non-negative spend cap.', 'error');
      return;
    }
    const monthlySpendCapCents = selected === 'metered_cap' ? Math.round(rawDollars * 100) : 0;
    if (saveBtn) saveBtn.disabled = true;
    setFeedback('billing-policy-feedback', 'Saving policy…', 'info');
    try {
      const res = await patch('/me/billing/policy', {
        body: {
          overLimitPolicy: selected,
          monthlySpendCapCents,
        },
      });
      if (res.status !== 200 || !res.body) {
        const msg = extractErrorDetail(res, 'Could not save over-limit policy.');
        setFeedback('billing-policy-feedback', msg, 'error');
        toast(msg, 'error');
        return;
      }
      if (state.billing) {
        state.billing = {
          ...state.billing,
          overLimitPolicy: res.body.overLimitPolicy ?? selected,
          monthlySpendCapCents: res.body.monthlySpendCapCents ?? monthlySpendCapCents,
        };
      }
      setFeedback('billing-policy-feedback', 'Over-limit policy saved.', 'success');
      toast('Over-limit policy saved.', 'success');
    } catch {
      const msg = 'Could not reach the server to save policy.';
      setFeedback('billing-policy-feedback', msg, 'error');
      toast(msg, 'error');
    } finally {
      if (saveBtn) saveBtn.disabled = false;
    }
  }

  async function redeemPromoCode(form) {
    const input = form.querySelector('#billing-promo-code');
    const submitBtn = form.querySelector('#billing-promo-submit');
    const code = String(input?.value || '').trim();
    if (!code) {
      setFeedback('billing-promo-feedback', 'Enter a promo or event code first.', 'error');
      return;
    }
    if (submitBtn) submitBtn.disabled = true;
    setFeedback('billing-promo-feedback', 'Redeeming code…', 'info');
    try {
      const res = await post('/me/billing/redeem', { body: { code } });
      if (res.status !== 200 || !res.body?.redeemed) {
        const fallback = res.status === 429
          ? 'Too many promo attempts. Please wait and try again.'
          : 'Promo code could not be redeemed.';
        const msg = extractErrorDetail(res, fallback);
        setFeedback('billing-promo-feedback', msg, 'error');
        toast(msg, 'error');
        return;
      }
      state.usageFailed = false;
      if (res.body.billing) {
        state.loadGeneration += 1;
        state.pendingLoad = false;
        state.billing = res.body.billing;
        state.loadError = null;
        render();
      } else {
        await loadBilling();
      }
      const expires = res.body.expiresAt ? ` (valid until ${formatDate(res.body.expiresAt)})` : '';
      const msg = `Promo code redeemed: ${tierLabel(res.body.tier)} access granted${expires}.`;
      setFeedback('billing-promo-feedback', msg, 'success');
      toast(msg, 'success');
    } catch {
      const msg = 'Could not reach the server to redeem code.';
      setFeedback('billing-promo-feedback', msg, 'error');
      toast(msg, 'error');
    } finally {
      const currentBtn = panelEl.querySelector('#billing-promo-submit');
      if (currentBtn) currentBtn.disabled = false;
    }
  }

  await loadBilling();
}
