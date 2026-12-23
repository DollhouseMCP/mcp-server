import { createHmac, randomUUID } from 'node:crypto';
import type { z } from 'zod';
import {
  decisionSchema, detailSchema, gatewayId, gatewayLink, handoffSchema, handoffTarget,
  ledgerQuery, ledgerSchema, pendingSchema, statusSchema, type GatewayLink,
} from './GatewayContract.js';
import { gatewayOrigin, GatewayError, requestGateway } from './GatewayTransport.js';

const sensitive = /authorization|cookie|password|secret|token|signature|api[_-]?key|raw[_-]?body|headers/i;

export class SupervisionGatewayClient {
  readonly #link: GatewayLink;

  constructor(config: GatewayLink) {
    const parsed = gatewayLink.safeParse(config);
    if (!parsed.success) throw new GatewayError();
    this.#link = { ...parsed.data, origin: gatewayOrigin(parsed.data.origin) };
  }

  status() {
    return this.call('/status', statusSchema);
  }

  approvals() {
    return this.call('/approvals', pendingSchema);
  }

  ledger(query: z.infer<typeof ledgerQuery>) {
    const params = new URLSearchParams(ledgerQuery.parse(query));
    return this.call('/ledger?' + params.toString(), ledgerSchema);
  }

  async detail(effectId: string) {
    const record = await this.call('/ledger/' + encodeURIComponent(gatewayId.parse(effectId)), detailSchema);
    if (record.effect_id !== effectId) throw new GatewayError();
    return record;
  }

  async decide(confirmationId: string, decision: 'approve' | 'deny', actor: string,
    source: 'dollhouse_console' | 'companion', reason?: string) {
    const path = '/approvals/' + encodeURIComponent(gatewayId.parse(confirmationId)) + '/decision';
    const action = decision === 'approve' ? 'Approved' : 'Denied';
    const channel = source === 'companion' ? 'Companion' : 'Dollhouse Console';
    const message = reason?.trim().normalize('NFC').slice(0, 512).replace(/[\uD800-\uDBFF]$/u, '').trimEnd();
    const result = await this.call(path, decisionSchema, {
      decision, actor, source, reason: message || `${action} via ${channel}`,
    }, confirmationId);
    if (result.confirmation_id !== confirmationId) throw new GatewayError();
    return result;
  }

  async handoff(target: z.infer<typeof handoffTarget>) {
    const link = await this.call('/handoff', handoffSchema, handoffTarget.parse(target));
    const { origin, tenant } = this.#link;
    // Rebuild the URL so no upstream userinfo, redirect, extra fragment or
    // integration credential can make its way to the browser.
    const url = new URL(link, origin + '/console');
    const params = new URLSearchParams(url.hash.slice(1));
    const ticket = params.get('handoff');
    if (url.origin !== origin || url.username || url.password || url.pathname !== '/console' || url.search ||
        params.size !== 2 || params.get('tenant') !== tenant || !ticket || !/^[\w.~=-]{1,4096}$/u.test(ticket) ||
        this.hasCredential(ticket)) throw new GatewayError();
    return { url: origin + '/console#' + new URLSearchParams({ handoff: ticket, tenant }).toString() };
  }

  private hasCredential(value: string) {
    return value.includes(this.#link.token) || (!!this.#link.hmacSecret && value.includes(this.#link.hmacSecret));
  }

  private sign(body: string, confirmationId?: string): Record<string, string> {
    const { tenant, hmacSecret } = this.#link;
    if (!hmacSecret) return {};
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = randomUUID();
    const fields = confirmationId === undefined
      ? [tenant, 'handoff', timestamp, nonce, body]
      : [tenant, confirmationId, body];
    return {
      'X-Console-Timestamp': timestamp,
      'X-Console-Nonce': nonce,
      'X-Console-Signature': createHmac('sha256', hmacSecret).update(fields.join('\n')).digest('hex'),
    };
  }

  private async call<T>(path: string, schema: z.ZodType<T>, payload?: object, confirmationId?: string): Promise<T> {
    const { origin, token, tenant } = this.#link;
    const body = payload && JSON.stringify(payload);
    const headers = {
      Accept: 'application/json', Authorization: 'Bearer ' + token, 'X-Tenant-ID': tenant,
      ...(body && { 'Content-Type': 'application/json', ...this.sign(body, confirmationId) }),
    };
    try {
      const raw = await requestGateway(new URL('/api/v1/console' + path, origin), headers, body);
      const value = JSON.parse(raw, (key, field: unknown) => {
        if (sensitive.test(key)) return undefined;
        if (this.hasCredential(key) || (typeof field === 'string' && this.hasCredential(field))) throw new GatewayError();
        return field;
      });
      return schema.parse(value);
    } catch (error) {
      throw error instanceof GatewayError ? error : new GatewayError();
    }
  }
}

/** No implicit shared tenant. An entry grants exactly one console account access. */
export class GatewayLinks {
  readonly #clients = new Map<string, SupervisionGatewayClient>();

  constructor(config?: string) {
    if (!config) return;
    try {
      const entries: unknown = JSON.parse(config);
      if (!entries || typeof entries !== 'object' || Array.isArray(entries)) throw new GatewayError();
      for (const [account, link] of Object.entries(entries)) {
        if (!gatewayId.safeParse(account).success) throw new GatewayError();
        this.#clients.set(account, new SupervisionGatewayClient(link));
      }
    } catch {
      throw new Error('Invalid AI Supervision Gateway configuration');
    }
  }

  get(userId: string) {
    return this.#clients.get(userId);
  }

  accounts() {
    return this.#clients.entries();
  }
}
