import { createHmac, timingSafeEqual } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { DatabaseInstance } from '../database/connection.js';
import { withSystemContext } from '../database/admin.js';
import { billingCustomers, subscriptions } from '../database/schema/billing.js';
import type { StripeCleanup } from './BillingCleanup.js';

export const DEFAULT_STRIPE_API_BASE_URL = 'https://api.stripe.com';
/**
 * Pinned Stripe REST API version (`2025-03-31.basil`).
 *
 * Stripe's Basil release moved subscription billing period bounds onto
 * `subscription.items.data[].current_period_start|end` and moved invoice
 * subscription references to `invoice.parent.subscription_details.subscription`.
 * Both `StripeClient` and `StripeWebhookService` support Basil natively while
 * retaining pre-Basil Acacia field fallbacks for webhook endpoints pinned to
 * earlier account API versions.
 */
export const STRIPE_API_VERSION = '2025-03-31.basil';
export const DEFAULT_STRIPE_WEBHOOK_TOLERANCE_SECONDS = 300;
export const MAX_STRIPE_WEBHOOK_TOLERANCE_SECONDS = 300;
const DEFAULT_STRIPE_TIMEOUT_MS = 15_000;
const MAX_SUBSCRIPTION_LIST_PAGES = 50;

const STRIPE_CUSTOMER_ID_PATTERN = /^cus_\w{1,200}$/;
const STRIPE_SUBSCRIPTION_ID_PATTERN = /^sub_\w{1,200}$/;
const STRIPE_CHECKOUT_SESSION_ID_PATTERN = /^cs_\w{1,200}$/;
const CANCELABLE_SUBSCRIPTION_STATUSES = new Set([
  'active',
  'trialing',
  'past_due',
  'unpaid',
  'paused',
  'incomplete',
]);

export type StripeFetchFn = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

export interface StripeCustomer {
  readonly id: string;
  readonly email?: string | null;
  readonly name?: string | null;
  readonly metadata?: Readonly<Record<string, string>>;
}

export interface StripeCheckoutSession {
  readonly id: string;
  readonly url: string;
  readonly customer?: string | null;
  readonly subscription?: string | null;
  readonly mode?: string | null;
  readonly status?: string | null;
  readonly clientReferenceId?: string | null;
  readonly metadata?: Readonly<Record<string, string>>;
}

export interface StripeBillingPortalSession {
  readonly id: string;
  readonly url: string;
}

export interface StripeSubscriptionItem {
  readonly id: string;
  readonly priceId: string;
  readonly quantity: number;
  /** Stripe recurring interval (for example `'month'`, `'year'`, `'week'`, or `'day'`). */
  readonly interval?: string | null;
  readonly currentPeriodStart?: number | null;
  readonly currentPeriodEnd?: number | null;
}

export interface StripeSubscription {
  readonly id: string;
  readonly customer: string;
  readonly status: string;
  readonly currency: string;
  readonly currentPeriodStart: number | null;
  readonly currentPeriodEnd: number | null;
  readonly cancelAtPeriodEnd: boolean;
  readonly created?: number | null;
  readonly metadata: Readonly<Record<string, string>>;
  readonly items: readonly StripeSubscriptionItem[];
}

export interface CreateStripeCustomerInput {
  readonly email?: string | null;
  readonly name?: string | null;
  readonly metadata?: Readonly<Record<string, string>>;
  readonly idempotencyKey?: string;
}

export interface CreateStripeCheckoutSessionInput {
  readonly customerId: string;
  readonly lineItems: readonly { readonly price: string; readonly quantity: number }[];
  readonly successUrl: string;
  readonly cancelUrl: string;
  readonly allowPromotionCodes: boolean;
  readonly mode: 'subscription';
  readonly clientReferenceId: string;
  readonly metadata?: Readonly<Record<string, string>>;
  readonly subscriptionMetadata?: Readonly<Record<string, string>>;
  readonly idempotencyKey?: string;
}

export interface CreateStripePortalSessionInput {
  readonly customerId: string;
  readonly returnUrl: string;
  readonly configurationId?: string;
}

export interface IStripeClient extends StripeCleanup {
  createCustomer(input: CreateStripeCustomerInput): Promise<StripeCustomer>;
  createCheckoutSession(input: CreateStripeCheckoutSessionInput): Promise<StripeCheckoutSession>;
  createBillingPortalSession(input: CreateStripePortalSessionInput): Promise<StripeBillingPortalSession>;
  retrieveSubscription(subscriptionId: string): Promise<StripeSubscription>;
  retrieveCheckoutSession(sessionId: string): Promise<StripeCheckoutSession>;
  listActiveSubscriptions(customerId: string): Promise<StripeSubscription[]>;
  cancelSubscription(subscriptionId: string, options?: { idempotencyKey?: string }): Promise<StripeSubscription | null>;
  deleteCustomer(customerId: string, options?: { idempotencyKey?: string }): Promise<void>;
}

export class StripeApiError extends Error {
  readonly status: number;
  readonly stripeCode?: string;
  readonly stripeType?: string;

  constructor(message: string, status: number, stripeCode?: string, stripeType?: string) {
    super(message);
    this.name = 'StripeApiError';
    this.status = status;
    this.stripeCode = stripeCode;
    this.stripeType = stripeType;
  }
}

export class StripeSubscriptionCurrencyError extends StripeApiError {
  constructor() {
    super('Invalid subscription currency', 502, 'invalid_subscription_currency');
    this.name = 'StripeSubscriptionCurrencyError';
  }
}

export function requireSubscriptionCurrency(value: unknown): string {
  if (typeof value !== 'string' || value.length !== 3 || !/^[A-Za-z]{3}$/.test(value)) {
    throw new StripeSubscriptionCurrencyError();
  }
  return value.toLowerCase();
}

function isStripeResourceMissingError(error: unknown): boolean {
  return error instanceof StripeApiError && (error.status === 404 || error.stripeCode === 'resource_missing');
}

export interface StripeClientOptions {
  readonly secretKey: string;
  readonly apiBaseUrl?: string;
  readonly fetchFn?: StripeFetchFn;
  readonly timeoutMs?: number;
}

/**
 * Encode nested parameters into Stripe's `application/x-www-form-urlencoded`
 * bracket notation (`line_items[0][price]=...`, `metadata[userId]=...`).
 */
export function encodeStripeForm(params: Readonly<Record<string, unknown>>): URLSearchParams {
  const form = new URLSearchParams();

  const append = (key: string, value: unknown): void => {
    if (value === undefined || value === null) return;
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      form.append(key, String(value));
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => {
        append(`${key}[${index}]`, item);
      });
      return;
    }
    if (typeof value === 'object') {
      for (const [childKey, childValue] of Object.entries(value as Record<string, unknown>)) {
        append(`${key}[${childKey}]`, childValue);
      }
    }
  };

  for (const [key, value] of Object.entries(params)) {
    append(key, value);
  }
  return form;
}

export interface StripeWebhookSignatureResult {
  readonly valid: boolean;
  readonly timestamp?: number;
  readonly reason?: 'missing_secret' | 'missing_header' | 'malformed_header' | 'timestamp_out_of_tolerance' | 'signature_mismatch';
}

function parseSignaturePair(part: string): { readonly key: string; readonly value: string } | null {
  const eqIndex = part.indexOf('=');
  if (eqIndex <= 0) return null;
  const key = part.slice(0, eqIndex).trim();
  const value = part.slice(eqIndex + 1).trim();
  return value ? { key, value } : null;
}

function parseValidWebhookTimestamp(raw: string | null): number | null {
  if (!raw || !/^\d{1,16}$/.test(raw)) return null;
  const timestamp = Number.parseInt(raw, 10);
  return Number.isSafeInteger(timestamp) && timestamp > 0 ? timestamp : null;
}

function parseStripeSignatureHeader(
  signatureHeader: string,
): { readonly timestampRaw: string; readonly timestamp: number; readonly signatures: readonly string[] } | null {
  const timestamps: string[] = [];
  const signatures: string[] = [];

  for (const rawPart of signatureHeader.split(',')) {
    const part = rawPart.trim();
    if (!part) continue;
    const pair = parseSignaturePair(part);
    if (!pair) return null;
    if (pair.key === 't') {
      timestamps.push(pair.value);
    } else if (pair.key === 'v1') {
      signatures.push(pair.value);
    }
  }

  if (timestamps.length !== 1 || signatures.length === 0) return null;
  const timestamp = parseValidWebhookTimestamp(timestamps[0]);
  return timestamp === null ? null : { timestampRaw: timestamps[0], timestamp, signatures };
}

function hasMatchingSignature(signatures: readonly string[], expected: Buffer): boolean {
  for (const candidateHex of signatures) {
    if (!/^[0-9a-f]{64}$/i.test(candidateHex)) continue;
    const candidate = Buffer.from(candidateHex, 'hex');
    if (candidate.length === expected.length && timingSafeEqual(candidate, expected)) {
      return true;
    }
  }
  return false;
}

/**
 * Verify Stripe's `stripe-signature` HMAC-SHA256 header over exact raw request bytes
 * using constant-time comparison and bounded replay tolerance (<= 300s).
 */
export function verifyStripeWebhookSignature(
  rawBody: Buffer | Uint8Array,
  signatureHeader: string | undefined,
  webhookSecret: string | undefined,
  options?: { readonly toleranceSeconds?: number; readonly nowSeconds?: number },
): StripeWebhookSignatureResult {
  if (!webhookSecret || webhookSecret.trim() === '') {
    return { valid: false, reason: 'missing_secret' };
  }
  if (!signatureHeader || typeof signatureHeader !== 'string' || signatureHeader.trim() === '') {
    return { valid: false, reason: 'missing_header' };
  }

  const parsed = parseStripeSignatureHeader(signatureHeader);
  if (!parsed) {
    return { valid: false, reason: 'malformed_header' };
  }

  const requestedTolerance = options?.toleranceSeconds ?? DEFAULT_STRIPE_WEBHOOK_TOLERANCE_SECONDS;
  const tolerance = Math.max(0, Math.min(MAX_STRIPE_WEBHOOK_TOLERANCE_SECONDS, Math.trunc(requestedTolerance)));
  const nowSeconds = options?.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - parsed.timestamp) > tolerance) {
    return { valid: false, reason: 'timestamp_out_of_tolerance' };
  }

  const bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody);
  const signedPayload = Buffer.concat([Buffer.from(`${parsed.timestampRaw}.`, 'utf8'), bodyBuf]);
  const expected = createHmac('sha256', webhookSecret).update(signedPayload).digest();

  return hasMatchingSignature(parsed.signatures, expected)
    ? { valid: true, timestamp: parsed.timestamp }
    : { valid: false, reason: 'signature_mismatch' };
}

/** Generate a valid `stripe-signature` header for a payload (primarily for tests/fixtures). */
export function signStripeWebhookPayload(
  rawBody: Buffer | string,
  webhookSecret: string,
  timestampSeconds = Math.floor(Date.now() / 1000),
): string {
  const bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, 'utf8');
  const signedPayload = Buffer.concat([Buffer.from(`${timestampSeconds}.`, 'utf8'), bodyBuf]);
  const digest = createHmac('sha256', webhookSecret).update(signedPayload).digest('hex');
  return `t=${timestampSeconds},v1=${digest}`;
}

function assertStripeId(value: string, pattern: RegExp, label: string): void {
  if (!pattern.test(value)) {
    throw new Error(`Invalid Stripe ${label}`);
  }
}

function stringOrNull(value: unknown): string | null {
  if (typeof value === 'string' && value.length > 0) return value;
  if (value && typeof value === 'object' && 'id' in value && typeof (value as { id: unknown }).id === 'string') {
    return (value as { id: string }).id;
  }
  return null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function normalizeMetadata(raw: unknown): Readonly<Record<string, string>> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string') result[k] = v;
  }
  return result;
}

function parseStripeSubscriptionItem(entry: unknown): StripeSubscriptionItem | null {
  if (!entry || typeof entry !== 'object') return null;
  const item = entry as Record<string, unknown>;
  const itemId = stringOrNull(item.id);
  const price = item.price as Record<string, unknown> | undefined;
  const priceId = stringOrNull(price?.id ?? item.price);
  if (!itemId || !priceId) return null;
  const recurring = price?.recurring as Record<string, unknown> | undefined;
  const quantity =
    typeof item.quantity === 'number' && Number.isSafeInteger(item.quantity) && item.quantity >= 1
      ? item.quantity
      : 1;
  return {
    id: itemId,
    priceId,
    quantity,
    interval: typeof recurring?.interval === 'string' ? recurring.interval : null,
    currentPeriodStart: numberOrNull(item.current_period_start),
    currentPeriodEnd: numberOrNull(item.current_period_end),
  };
}

function parseStripeSubscription(raw: Record<string, unknown>): StripeSubscription {
  const id = stringOrNull(raw.id);
  const customer = stringOrNull(raw.customer);
  const status = typeof raw.status === 'string' ? raw.status : '';
  const currency = requireSubscriptionCurrency(raw.currency);
  if (!id || !customer || !status) {
    throw new StripeApiError('Unexpected Stripe subscription response shape', 502);
  }

  const rawItemsContainer = raw.items as { data?: unknown } | undefined;
  const rawItems = Array.isArray(rawItemsContainer?.data) ? rawItemsContainer.data : [];
  const items = rawItems
    .map(parseStripeSubscriptionItem)
    .filter((item): item is StripeSubscriptionItem => item !== null);

  const rootStart = numberOrNull(raw.current_period_start);
  const rootEnd = numberOrNull(raw.current_period_end);
  const itemStarts = items.map(i => i.currentPeriodStart).filter((v): v is number => v !== null);
  const itemEnds = items.map(i => i.currentPeriodEnd).filter((v): v is number => v !== null);

  return {
    id,
    customer,
    status,
    currency,
    currentPeriodStart: rootStart ?? (itemStarts.length > 0 ? Math.min(...itemStarts) : null),
    currentPeriodEnd: rootEnd ?? (itemEnds.length > 0 ? Math.max(...itemEnds) : null),
    cancelAtPeriodEnd: raw.cancel_at_period_end === true,
    created: numberOrNull(raw.created),
    metadata: normalizeMetadata(raw.metadata),
    items,
  };
}

function parseStripeCheckoutSession(raw: Record<string, unknown>): StripeCheckoutSession {
  const id = stringOrNull(raw.id);
  if (!id) {
    throw new StripeApiError('Unexpected Stripe checkout session response shape', 502);
  }
  return {
    id,
    url: typeof raw.url === 'string' ? raw.url : '',
    customer: stringOrNull(raw.customer),
    subscription: stringOrNull(raw.subscription),
    mode: typeof raw.mode === 'string' ? raw.mode : null,
    status: typeof raw.status === 'string' ? raw.status : null,
    clientReferenceId: typeof raw.client_reference_id === 'string' ? raw.client_reference_id : null,
    metadata: normalizeMetadata(raw.metadata),
  };
}

function stripTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url.codePointAt(end - 1) === 47) {
    end -= 1;
  }
  return end === url.length ? url : url.slice(0, end);
}

function collectSubscriptionPage(
  data: readonly unknown[],
  seenIds: Set<string>,
  results: StripeSubscription[],
): string | undefined {
  let lastId: string | undefined;
  for (const entry of data) {
    if (!entry || typeof entry !== 'object') continue;
    const sub = parseStripeSubscription(entry as Record<string, unknown>);
    lastId = sub.id;
    if (CANCELABLE_SUBSCRIPTION_STATUSES.has(sub.status) && !seenIds.has(sub.id)) {
      seenIds.add(sub.id);
      results.push(sub);
    }
  }
  return lastId;
}

function createTimeoutSignal(timeoutMs: number): AbortSignal | undefined {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(timeoutMs);
  }
  return undefined;
}

function parseStripeJsonResponse(text: string, status: number): Record<string, unknown> {
  if (!text) return {};
  try {
    const json = JSON.parse(text) as unknown;
    return json && typeof json === 'object' && !Array.isArray(json)
      ? (json as Record<string, unknown>)
      : {};
  } catch {
    throw new StripeApiError(`Stripe API returned non-JSON response (${status})`, status);
  }
}

function throwStripeResponseError(status: number, parsed: Record<string, unknown>): never {
  const errObj = parsed.error as Record<string, unknown> | undefined;
  const stripeCode = typeof errObj?.code === 'string' ? errObj.code : undefined;
  const stripeType = typeof errObj?.type === 'string' ? errObj.type : undefined;
  throw new StripeApiError(
    `Stripe API request failed with status ${status}`,
    status,
    stripeCode,
    stripeType,
  );
}

/**
 * Lightweight zero-dependency Stripe REST API client using native `fetch` and `node:crypto`.
 * Also implements `StripeCleanup` for post-deletion cleanup workers.
 */
export class StripeClient implements IStripeClient {
  private readonly secretKey: string;
  private readonly apiBaseUrl: string;
  private readonly fetchFn: StripeFetchFn;
  private readonly timeoutMs: number;

  constructor(options: StripeClientOptions) {
    if (!options.secretKey || options.secretKey.trim() === '') {
      throw new Error('Stripe secret key is required');
    }
    this.secretKey = options.secretKey.trim();
    this.apiBaseUrl = stripTrailingSlashes(options.apiBaseUrl ?? DEFAULT_STRIPE_API_BASE_URL);
    this.fetchFn = options.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_STRIPE_TIMEOUT_MS;
  }

  async createCustomer(input: CreateStripeCustomerInput): Promise<StripeCustomer> {
    const raw = await this.request('POST', '/v1/customers', {
      email: input.email ?? undefined,
      name: input.name ?? undefined,
      metadata: input.metadata,
    }, input.idempotencyKey);
    const id = stringOrNull(raw.id);
    if (!id) throw new StripeApiError('Unexpected Stripe customer response shape', 502);
    return {
      id,
      email: typeof raw.email === 'string' ? raw.email : null,
      name: typeof raw.name === 'string' ? raw.name : null,
      metadata: normalizeMetadata(raw.metadata),
    };
  }

  async createCheckoutSession(input: CreateStripeCheckoutSessionInput): Promise<StripeCheckoutSession> {
    assertStripeId(input.customerId, STRIPE_CUSTOMER_ID_PATTERN, 'customer ID');
    const raw = await this.request('POST', '/v1/checkout/sessions', {
      mode: input.mode,
      customer: input.customerId,
      success_url: input.successUrl,
      cancel_url: input.cancelUrl,
      allow_promotion_codes: input.allowPromotionCodes,
      client_reference_id: input.clientReferenceId,
      line_items: input.lineItems.map(item => ({ price: item.price, quantity: item.quantity })),
      metadata: input.metadata,
      subscription_data: input.subscriptionMetadata ? { metadata: input.subscriptionMetadata } : undefined,
    }, input.idempotencyKey);
    const parsed = parseStripeCheckoutSession(raw);
    if (!parsed.url) {
      throw new StripeApiError('Stripe checkout session did not return a redirect URL', 502);
    }
    return parsed;
  }

  async createBillingPortalSession(input: CreateStripePortalSessionInput): Promise<StripeBillingPortalSession> {
    assertStripeId(input.customerId, STRIPE_CUSTOMER_ID_PATTERN, 'customer ID');
    const raw = await this.request('POST', '/v1/billing_portal/sessions', {
      customer: input.customerId,
      return_url: input.returnUrl,
      configuration: input.configurationId,
    });
    const id = stringOrNull(raw.id);
    const url = typeof raw.url === 'string' ? raw.url : '';
    if (!id || !url) {
      throw new StripeApiError('Unexpected Stripe billing portal response shape', 502);
    }
    return { id, url };
  }

  async retrieveSubscription(subscriptionId: string): Promise<StripeSubscription> {
    assertStripeId(subscriptionId, STRIPE_SUBSCRIPTION_ID_PATTERN, 'subscription ID');
    const raw = await this.request('GET', `/v1/subscriptions/${encodeURIComponent(subscriptionId)}`);
    return parseStripeSubscription(raw);
  }

  async retrieveCheckoutSession(sessionId: string): Promise<StripeCheckoutSession> {
    assertStripeId(sessionId, STRIPE_CHECKOUT_SESSION_ID_PATTERN, 'checkout session ID');
    const raw = await this.request('GET', `/v1/checkout/sessions/${encodeURIComponent(sessionId)}`);
    return parseStripeCheckoutSession(raw);
  }

  async listActiveSubscriptions(customerId: string): Promise<StripeSubscription[]> {
    assertStripeId(customerId, STRIPE_CUSTOMER_ID_PATTERN, 'customer ID');
    const results: StripeSubscription[] = [];
    await this.fetchActiveSubscriptionPage(customerId, undefined, 0, new Set<string>(), results);
    return results;
  }

  private async fetchActiveSubscriptionPage(
    customerId: string,
    startingAfter: string | undefined,
    page: number,
    seenIds: Set<string>,
    results: StripeSubscription[],
  ): Promise<void> {
    if (page >= MAX_SUBSCRIPTION_LIST_PAGES) {
      throw new StripeApiError(
        `Stripe subscription listing exceeded maximum pagination limit (${MAX_SUBSCRIPTION_LIST_PAGES} pages)`,
        502,
      );
    }

    const query = new URLSearchParams({
      customer: customerId,
      status: 'all',
      limit: '100',
    });
    if (startingAfter) {
      query.set('starting_after', startingAfter);
    }

    const raw = await this.request('GET', `/v1/subscriptions?${query.toString()}`);
    const data = Array.isArray(raw.data) ? raw.data : [];
    const lastId = collectSubscriptionPage(data, seenIds, results);

    if (raw.has_more !== true) {
      return;
    }
    if (!lastId || lastId === startingAfter) {
      throw new StripeApiError(
        'Stripe subscription listing reported has_more=true without advancing cursor',
        502,
      );
    }
    await this.fetchActiveSubscriptionPage(customerId, lastId, page + 1, seenIds, results);
  }

  async cancelSubscription(
    subscriptionId: string,
    options?: { idempotencyKey?: string },
  ): Promise<StripeSubscription | null> {
    assertStripeId(subscriptionId, STRIPE_SUBSCRIPTION_ID_PATTERN, 'subscription ID');
    try {
      const raw = await this.request(
        'DELETE',
        `/v1/subscriptions/${encodeURIComponent(subscriptionId)}`,
        undefined,
        options?.idempotencyKey,
      );
      return parseStripeSubscription(raw);
    } catch (error) {
      if (isStripeResourceMissingError(error)) {
        return null;
      }
      throw error;
    }
  }

  async deleteCustomer(
    customerId: string,
    options?: { idempotencyKey?: string },
  ): Promise<void> {
    assertStripeId(customerId, STRIPE_CUSTOMER_ID_PATTERN, 'customer ID');
    try {
      await this.request(
        'DELETE',
        `/v1/customers/${encodeURIComponent(customerId)}`,
        undefined,
        options?.idempotencyKey,
      );
    } catch (error) {
      if (isStripeResourceMissingError(error)) {
        return;
      }
      throw error;
    }
  }

  async cancelAndDelete(input: {
    customerId: string;
    subscriptionIds: string[];
    idempotencyKey: string;
  }): Promise<void> {
    const ids = new Set<string>(input.subscriptionIds);
    try {
      const live = await this.listActiveSubscriptions(input.customerId);
      for (const sub of live) ids.add(sub.id);
    } catch (error) {
      if (!isStripeResourceMissingError(error)) {
        throw error;
      }
    }
    await Promise.all(
      [...ids].map(subId =>
        this.cancelSubscription(subId, { idempotencyKey: `${input.idempotencyKey}:sub:${subId}` }),
      ),
    );
    await this.deleteCustomer(input.customerId, { idempotencyKey: `${input.idempotencyKey}:cus` });
  }

  private async request(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    formParams?: Readonly<Record<string, unknown>>,
    idempotencyKey?: string,
  ): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.secretKey}`,
      Accept: 'application/json',
      'Stripe-Version': STRIPE_API_VERSION,
    };
    const trimmedIdempotencyKey = idempotencyKey?.trim();
    if (trimmedIdempotencyKey) {
      headers['Idempotency-Key'] = trimmedIdempotencyKey;
    }
    let body: string | undefined;
    if (method === 'POST' && formParams) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      body = encodeStripeForm(formParams).toString();
    }

    const response = await this.fetchFn(`${this.apiBaseUrl}${path}`, {
      method,
      headers,
      body,
      signal: createTimeoutSignal(this.timeoutMs),
    });

    const parsed = parseStripeJsonResponse(await response.text(), response.status);
    if (!response.ok) {
      throwStripeResponseError(response.status, parsed);
    }

    return parsed;
  }
}

export interface CancelActiveSubscriptionsDeps {
  readonly db: DatabaseInstance;
  readonly stripe: Pick<IStripeClient, 'listActiveSubscriptions' | 'cancelSubscription'> | null;
}

async function cancelSubscriptionIgnoringMissing(
  stripe: Pick<IStripeClient, 'cancelSubscription'>,
  userId: string,
  subscriptionId: string,
): Promise<string> {
  try {
    await stripe.cancelSubscription(subscriptionId, {
      idempotencyKey: `account-delete-cancel:${userId}:${subscriptionId}`,
    });
  } catch (error) {
    if (!isStripeResourceMissingError(error)) {
      throw error;
    }
  }
  return subscriptionId;
}

/**
 * Cancel all active/cancelable Stripe subscriptions for a user prior to account deletion.
 * Fails closed when an active subscription exists and Stripe is unavailable or cancellation fails,
 * preventing orphaned recurring charges after account erasure.
 */
export async function cancelActiveSubscriptionsForUser(
  userId: string,
  deps: CancelActiveSubscriptionsDeps,
): Promise<{ readonly canceledSubscriptionIds: readonly string[] }> {
  const local = await withSystemContext(deps.db, async tx => {
    const [customer] = await tx
      .select({ id: billingCustomers.id, stripeCustomerId: billingCustomers.stripeCustomerId })
      .from(billingCustomers)
      .where(eq(billingCustomers.userId, userId));
    if (!customer) return null;
    const rows = await tx
      .select({ stripeSubscriptionId: subscriptions.stripeSubscriptionId, status: subscriptions.status })
      .from(subscriptions)
      .where(eq(subscriptions.billingCustomerId, customer.id));
    return {
      stripeCustomerId: customer.stripeCustomerId,
      localActiveSubIds: rows
        .filter(row => CANCELABLE_SUBSCRIPTION_STATUSES.has(row.status))
        .map(row => row.stripeSubscriptionId),
    };
  });

  if (!local) {
    return { canceledSubscriptionIds: [] };
  }

  const stripe = deps.stripe;
  if (!stripe) {
    if (local.localActiveSubIds.length > 0) {
      throw new Error('Cannot cancel active Stripe subscriptions because Stripe is not configured');
    }
    return { canceledSubscriptionIds: [] };
  }

  const toCancel = new Set<string>(local.localActiveSubIds);
  try {
    const remoteActive = await stripe.listActiveSubscriptions(local.stripeCustomerId);
    for (const sub of remoteActive) {
      toCancel.add(sub.id);
    }
  } catch (error) {
    if (!isStripeResourceMissingError(error)) {
      throw error;
    }
  }

  const canceledSubscriptionIds = await Promise.all(
    [...toCancel].map(subscriptionId =>
      cancelSubscriptionIgnoringMissing(stripe, userId, subscriptionId),
    ),
  );

  return { canceledSubscriptionIds };
}

/** Curried hook factory ready for injection into account deletion flows. */
export function createCancelActiveSubscriptionsForUser(
  deps: CancelActiveSubscriptionsDeps,
): (userId: string) => Promise<{ readonly canceledSubscriptionIds: readonly string[] }> {
  return (userId: string) => cancelActiveSubscriptionsForUser(userId, deps);
}
