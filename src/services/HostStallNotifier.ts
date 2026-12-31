import { randomUUID } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';
import { contextEnvelope, type ApprovalContextEnvelope } from '../security/contextEnvelope.js';
import type { IntegrationEvent } from '../web-console/modules/companion/CompanionIngestRouter.js';
import { encryptedPayloads, type EncryptedPayload } from '../web-console/modules/companion/PushEncryption.js';

type Notice = Readonly<{ title: string; body: string; context: ApprovalContextEnvelope }>;

export interface HostStallOptions {
  enabled?: boolean;
  origin: string;
  ingestToken: string;
  /** Use the producer/device's agreed inner format. Failure never downgrades to plaintext. */
  sealForDevices?: (notice: Notice) => Promise<EncryptedPayload[]>;
}

interface Session {
  readonly context: ApprovalContextEnvelope;
  eventId?: string;
  pending: boolean;
}

const prompts = [
  /\b(?:sandbox|permission|approval) (?:access )?(?:required|requested|needed)\b/iu,
  /\b(?:awaiting|waiting for) (?:your |user |manual )?(?:approval|confirmation|permission)\b/iu,
  /\b(?:would you like|do you want) to (?:run|allow|proceed|continue|execute|approve|make|apply)\b/iu,
  /\b(?:requesting|requires) (?:sandbox |user )?(?:approval|permission|confirmation)\b/iu,
  /\b(?:allow|approve|confirm) [^?]{1,200}\?/iu,
  /\b(?:enter|return|y) to (?:approve|confirm|allow)\b/iu,
  /[[(]y(?:es)?\/n(?:o)?[\])]/iu,
];

// The host supplies only its current prompt. Never copy terminal output, even
// a truncated excerpt, into logs, session state, identifiers or notices.
function stallReason(prompt: string): string | undefined {
  const text = stripVTControlCharacters(prompt.slice(-2048));
  if (!prompts.some(pattern => pattern.test(text))) return undefined;
  return /\bsandbox\b/iu.test(text)
    ? 'The host is waiting for a local sandbox decision.'
    : 'The host is waiting for local confirmation.';
}

const recovery = 'Return to the host terminal, review the pending action and accept or decline it there.';

/** Explicit local subscriptions only. This class has no terminal or host-control interface. */
export class HostStallNotifier {
  readonly #sessions = new Map<string, Session>();
  readonly #options: HostStallOptions;

  constructor(options: HostStallOptions) {
    this.#options = { ...options };
    if (options.enabled !== true) return;
    const url = URL.canParse(options.origin) ? new URL(options.origin) : undefined;
    if (url?.protocol !== 'https:' || url.origin !== options.origin ||
        !/^dhc_ing_[\w-]{43}$/u.test(options.ingestToken)) {
      throw new Error('Provide an HTTPS origin and a Companion ingest credential');
    }
  }

  register(sessionId: string, context: ApprovalContextEnvelope): void {
    if (this.#options.enabled !== true) return;
    if (!sessionId.trim() || sessionId.length > 256 || this.#sessions.has(sessionId)) {
      throw new Error('Invalid or already registered session');
    }
    const parsed = contextEnvelope.safeParse(context);
    if (!parsed.success || !parsed.data.session_label || !parsed.data.current_task) {
      throw new Error('Provide valid stall context including session_label and current_task');
    }
    this.#sessions.set(sessionId, { context: parsed.data, pending: false });
  }

  unregister(sessionId: string): void {
    this.#sessions.delete(sessionId);
  }

  /** Call on confirmed host progress. Multiple redraws of one prompt share one event. */
  resumed(sessionId: string): void {
    const session = this.#sessions.get(sessionId);
    if (session) this.#sessions.set(sessionId, { context: session.context, pending: false });
  }

  async observe(sessionId: string, prompt: string): Promise<boolean> {
    const session = this.#sessions.get(sessionId);
    if (!session || session.pending) return false;
    const reason = stallReason(prompt);
    if (!reason) return false;
    const context = contextEnvelope.parse({
      ...session.context, reason, impact: 'Work is paused. ' + recovery,
    });
    const notice = { title: 'Host confirmation required', body: recovery, context };
    session.pending = true;
    session.eventId ??= randomUUID();
    try {
      const seal = this.#options.sealForDevices;
      const content = seal === undefined ? notice : { encrypted_payloads: encryptedPayloads.parse(await seal(notice)) };
      if (this.#sessions.get(sessionId) !== session) return false;
      await this.post({ source: 'agent', category: 'INTEGRATION_ALERT', event_id: session.eventId, ...content });
      return true;
    } catch {
      // A retry after an ambiguous delivery reuses the opaque deduplication ID.
      session.pending = false;
      throw new Error('Host stall alert delivery failed');
    }
  }

  private async post(event: IntegrationEvent): Promise<void> {
    if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') throw new Error('TLS verification is required');
    const { origin, ingestToken } = this.#options;
    const response = await fetch(origin + '/api/v1/companion/events/ingest', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: { authorization: 'Bearer ' + ingestToken, 'content-type': 'application/json' },
      body: JSON.stringify(event),
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new Error('Companion rejected the alert');
    }
    const result = await response.json();
    if (result?.accepted !== true) throw new Error('Invalid Companion acknowledgment');
  }
}
