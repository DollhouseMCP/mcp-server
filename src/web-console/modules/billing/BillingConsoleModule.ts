import type { ConsoleModuleDescriptor } from '../../platform/ConsolePlatformTypes.js';
import {
  projectBillingCheckout,
  projectBillingPlan,
  projectBillingPolicy,
  projectBillingPortal,
  projectBillingRedeem,
  projectBillingSnapshot,
  projectBillingUsage,
  projectBillingWaitlist,
} from '../../../billing/BillingDtos.js';
import { BillingService, type BillingServiceOptions } from '../../../billing/BillingService.js';

const SELF_CAPABILITY = 'console:self';

export function createBillingConsoleModule(
  options: BillingServiceOptions | { readonly service: BillingService },
): ConsoleModuleDescriptor {
  const service = 'service' in options ? options.service : new BillingService(options);
  const common = {
    audience: 'self',
    requiredCapability: SELF_CAPABILITY,
    ownership: 'authenticated_user',
    elevation: 'none',
    privacyClass: 'self_private',
  } as const;

  return {
    id: 'billing',
    apiVersion: 'v1',
    capabilities: [SELF_CAPABILITY],
    routes: [
      {
        ...common,
        method: 'GET',
        path: '/api/v1/me/billing',
        idempotency: 'not_applicable',
        privacyProjector: projectBillingSnapshot,
        handler: req => service.getBilling(req),
      },
      {
        ...common,
        method: 'GET',
        path: '/api/v1/me/billing/plan',
        idempotency: 'not_applicable',
        privacyProjector: projectBillingPlan,
        handler: req => service.getBilling(req, 'plan'),
      },
      {
        ...common,
        method: 'GET',
        path: '/api/v1/me/billing/usage',
        idempotency: 'not_applicable',
        privacyProjector: projectBillingUsage,
        handler: req => service.getBilling(req, 'usage'),
      },
      {
        // Stripe Checkout sessions return short-lived redirect URLs and are deliberately not cached in the idempotency store.
        ...common,
        method: 'POST',
        path: '/api/v1/me/billing/checkout',
        idempotency: 'not_applicable',
        privacyProjector: projectBillingCheckout,
        handler: req => service.createCheckout(req),
      },
      {
        // Stripe Billing Portal sessions return short-lived URLs and are deliberately not cached in the idempotency store.
        ...common,
        method: 'POST',
        path: '/api/v1/me/billing/portal',
        idempotency: 'not_applicable',
        privacyProjector: projectBillingPortal,
        handler: req => service.createPortal(req),
      },
      {
        // Promo redemptions are rate-limited and DB-atomic; raw promo codes are never persisted in idempotency records.
        ...common,
        method: 'POST',
        path: '/api/v1/me/billing/redeem',
        idempotency: 'not_applicable',
        privacyProjector: projectBillingRedeem,
        handler: req => service.redeemPromo(req),
      },
      {
        ...common,
        method: 'PATCH',
        path: '/api/v1/me/billing/policy',
        idempotency: 'required',
        privacyProjector: projectBillingPolicy,
        handler: req => service.updatePolicy(req),
      },
      {
        // Idempotent by unique (user_id, plan) constraint; safe to invoke directly from the console UI.
        ...common,
        method: 'POST',
        path: '/api/v1/me/billing/waitlist',
        idempotency: 'not_applicable',
        privacyProjector: projectBillingWaitlist,
        handler: req => service.joinWaitlist(req),
      },
    ],
  };
}
