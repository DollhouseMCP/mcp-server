import { sql } from 'drizzle-orm';
import type { DatabaseInstance } from '../../../database/connection.js';
import { withUserContext, withUserRead } from '../../../database/rls.js';

const MAX_RECORDS = 200;
const MAX_BYTES = 16 * 1024 * 1024;

export interface QuarantinedImport {
  readonly digest: string;
  readonly definition: unknown;
  readonly ruleIds: readonly string[];
  readonly createdAt: Date;
}

interface QuarantinedImportSummary {
  readonly digest: string;
  readonly name: string;
  readonly createdAt: Date;
}

export interface PortfolioImportQuarantine {
  save(userId: string, record: QuarantinedImport, assertBinding: () => void): Promise<boolean>;
  list(userId: string): Promise<readonly QuarantinedImportSummary[]>;
  read(userId: string, digest: string): Promise<unknown>;
  discard(userId: string, digest: string): Promise<void>;
}

/**
 * A separate table is the boundary: no element ID, element storage layer, loader,
 * activation, index, sync, or export can resolve one of these records.
 */
export class PostgresPortfolioImportQuarantine implements PortfolioImportQuarantine {
  constructor(private readonly database: DatabaseInstance) {}

  save(userId: string, record: QuarantinedImport, assertBinding: () => void): Promise<boolean> {
    return withUserContext(this.database, userId, async tx => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('portfolio-quarantine:' || ${userId}, 0))`);
      const definition = JSON.stringify(record.definition);
      const bytes = Buffer.byteLength(definition);
      assertBinding();
      const result = await tx.execute(sql`
        INSERT INTO portfolio_import_quarantine (user_id, digest, definition, bytes, rule_ids, created_at)
        SELECT ${userId}::uuid, ${record.digest}, ${definition}::jsonb, ${bytes},
               ${JSON.stringify(record.ruleIds)}::jsonb, ${record.createdAt.toISOString()}::timestamptz
        FROM (
          SELECT count(*) AS records, coalesce(sum(bytes), 0) AS total
          FROM portfolio_import_quarantine WHERE user_id = ${userId}::uuid
        ) usage
        WHERE records < ${MAX_RECORDS} AND total + ${bytes} <= ${MAX_BYTES}
        ON CONFLICT (user_id, digest) DO NOTHING
        RETURNING digest
      `);
      assertBinding();
      if (result.length) return true;
      const duplicate = await tx.execute(sql`
        SELECT 1 FROM portfolio_import_quarantine WHERE user_id = ${userId}::uuid AND digest = ${record.digest}
      `);
      return duplicate.length > 0;
    });
  }

  list(userId: string): Promise<readonly QuarantinedImportSummary[]> {
    return withUserRead(this.database, userId, async tx => {
      const rows = await tx.execute<{ digest: string; name: string; created_at: string }>(sql`
        SELECT digest, definition->>'name' AS name, created_at FROM portfolio_import_quarantine
        WHERE user_id = ${userId}::uuid ORDER BY created_at DESC, digest
      `);
      return rows.map(row => ({ digest: row.digest, name: row.name, createdAt: new Date(row.created_at) }));
    });
  }

  read(userId: string, digest: string): Promise<unknown> {
    return withUserRead(this.database, userId, async tx => {
      const [row] = await tx.execute<{ definition: unknown }>(sql`
        SELECT definition FROM portfolio_import_quarantine WHERE user_id = ${userId}::uuid AND digest = ${digest}
      `);
      return row?.definition;
    });
  }

  async discard(userId: string, digest: string): Promise<void> {
    await withUserContext(this.database, userId, tx => tx.execute(sql`
      DELETE FROM portfolio_import_quarantine WHERE user_id = ${userId}::uuid AND digest = ${digest}
    `));
  }
}
