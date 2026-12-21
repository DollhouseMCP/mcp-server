import { sql, type SQL } from 'drizzle-orm';
import { withSystemContext } from '../../../database/admin.js';
import type { DatabaseInstance } from '../../../database/connection.js';
import { browsePage, searchFields, type AuditBrowse, type AuditFeed } from './AuditBrowse.js';
import type { AuditPageDto } from './AuditDtos.js';
import type { AuditListQuery } from './AuditQueries.js';

// Expose the same string fields that toAuthenticationAuditDto projects.
// A JSON object (or an array of proofs) must never become searchable text.
function identityString(key: string): SQL {
  return sql`CASE WHEN jsonb_typeof(e.details -> ${key}::text) = 'string'
    THEN nullif(e.details ->> ${key}::text, '') END`;
}

const sources = {
  admin: sql`SELECT e.*, e.actor_sub AS actor, coalesce(e.target_user_id::text, e.resource_id) AS target
    FROM admin_audit_events e`,
  approvals: sql`SELECT id, occurred_at, account_correlation_id, session_id, tool_name, operation,
    result, decision_source, correlation_id FROM approval_audit_events`,
  authentication: sql`SELECT e.id, e.timestamp AS occurred_at, e.type AS event, a.user_id AS actor_user_id,
    e.sub AS actor_sub, coalesce(e.sub, a.user_id::text) AS actor, e.details,
    coalesce(${identityString('result')}, 'recorded') AS result,
    ${identityString('error_code')} AS error_code, ${identityString('client_ip')} AS client_ip,
    ${identityString('correlation_id')} AS correlation_id, ${identityString('user_agent')} AS user_agent
    FROM auth_identity_events e LEFT JOIN auth_accounts a ON a.sub = e.sub`,
};

// Every admin read appends an event. Fence page jumps at the original high
// water mark so those reads cannot shift later offsets.
const watermarks = {
  admin: sql`(SELECT max(sequence_id) FROM admin_audit_events)`,
  approvals: sql`(SELECT floor(extract(epoch FROM max(occurred_at)) * 1000)::bigint FROM approval_audit_events)`,
  authentication: sql`(SELECT max(timestamp) FROM auth_identity_events)`,
};

function predicates(feed: AuditFeed, browse: AuditBrowse): SQL {
  const tests: SQL[] = [];
  const timestamp = (value: string) => feed === 'authentication' ? sql`${Date.parse(value)}` : sql`${value}::timestamptz`;
  if (browse.snapshot !== undefined) {
    const column = feed === 'admin' ? sql`sequence_id` : sql`occurred_at`;
    const bound = feed === 'approvals'
      ? sql`occurred_at < to_timestamp(${browse.snapshot + 1} / 1000.0)`
      : sql`${column} <= ${browse.snapshot}`;
    tests.push(bound);
  }
  if (browse.from) tests.push(sql`occurred_at >= ${timestamp(browse.from)}`);
  if (browse.to) tests.push(sql`occurred_at <= ${timestamp(browse.to)}`);
  for (const [key, value] of Object.entries(browse.filters)) {
    tests.push(key === 'actor'
      ? sql`(actor = ${value} OR actor_user_id::text = ${value})`
      : sql`${sql.identifier(key)} = ${value}`);
  }
  if (browse.q) {
    // Literal substring, including percent, underscore and backslash.
    const matches = searchFields[feed].map(key =>
      sql`strpos(lower(${sql.identifier(key)}::text), lower(${browse.q})) > 0`);
    const anyMatch = sql.join(matches, sql` OR `);
    tests.push(sql`(${anyMatch})`);
  }
  return tests.length ? sql.join(tests, sql` AND `) : sql`true`;
}

// Lookup happens after LIMIT, once per displayed event using the sequence
// index. Its chain neighbour can be outside the filter or on another page.
export const adminPredecessorJoin = sql`LEFT JOIN LATERAL (
    SELECT sequence_id AS prior_sequence, chain_hmac AS prior_hmac
    FROM admin_audit_events WHERE sequence_id < p.sequence_id
    ORDER BY sequence_id DESC LIMIT 1
  ) prior ON true`;

export interface ChainPredecessor {
  readonly prior_sequence: string | null;
  readonly prior_hmac: Buffer | null;
}

export async function browsePostgres<Row, Item>(
  db: DatabaseInstance, feed: AuditFeed, query: AuditListQuery, browse: AuditBrowse,
  project: (row: Row) => Item | Promise<Item>,
): Promise<AuditPageDto<Item>> {
  const direction = browse.sortDir === 'asc' ? sql`ASC` : sql`DESC`;
  const field = browse.sortBy === 'occurred_at'
    ? sql`occurred_at` : sql`lower(coalesce(${sql.identifier(browse.sortBy)}::text, '')) COLLATE "C"`;
  const tie = feed === 'admin' ? sql`sequence_id` : sql`id`;
  const order = sql`${field} ${direction}, ${tie} ${direction}`;
  const rows = await withSystemContext(db, tx => tx.execute(sql`
    SELECT p.*, ${feed === 'admin' ? sql`prior.*,` : sql.empty()}
      ${watermarks[feed]} AS high_water
    FROM (
      SELECT * FROM (${sources[feed]}) audit
      WHERE ${predicates(feed, browse)}
      ORDER BY ${order}
      LIMIT ${query.limit + 1} OFFSET ${(browse.page - 1) * query.limit}
    ) p
    ${feed === 'admin' ? adminPredecessorJoin : sql.empty()}
    ORDER BY ${order}
  `)) as unknown as (Row & { high_water: string })[];
  const result = browsePage(rows, query, browse, browse.snapshot ?? Number(rows[0]?.high_water ?? 0));
  return { items: await Promise.all(result.items.map(project)), page: result.page };
}
