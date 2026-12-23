import { describe, expect, it } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { companionAuthChallenges, companionIngestTokens, companionPushDevices } from '../../../src/database/schema/index.js';

const folder = new URL('../../../src/database/migrations/', import.meta.url);
const tag = '0074_companion_push_devices';
const challengeTag = '0076_companion_auth_challenges';
const pushTag = '0079_companion_push_encryption';
const pushMigration = readFileSync(new URL(pushTag + '.sql', folder), 'utf8');
const extension = readFileSync(new URL(challengeTag + '.sql', folder), 'utf8').replaceAll('\r\n', '\n');
const migration = readFileSync(new URL(tag + '.sql', folder), 'utf8').replaceAll('\r\n', '\n') + extension;

describe('Companion migration and Drizzle schemas', () => {
  it('registers 0074 immediately after 0073', () => {
    const { entries } = JSON.parse(readFileSync(new URL('meta/_journal.json', folder), 'utf8'));
    expect(entries[74]).toMatchObject({ idx: 74, tag, breakpoints: true, version: '7' });
    expect(entries[74].when).toBeGreaterThan(entries[73].when);
    expect(entries[76]).toMatchObject({ idx: 76, tag: challengeTag, breakpoints: true, version: '7' });
    expect(entries[76].when).toBeGreaterThan(entries[75].when);
    expect(entries[79]).toMatchObject({ idx: 79, tag: pushTag, breakpoints: true, version: '7' });
    expect(entries[79].when).toBeGreaterThan(entries[78].when);
  });

  it.each([companionPushDevices, companionIngestTokens, companionAuthChallenges])('matches the SQL columns and owner policy', table => {
    const config = getTableConfig(table);
    const ddl = migration.split(`CREATE TABLE "${config.name}"`)[1].split(');')[0];
    const names = Array.from(ddl.matchAll(/^ {2}"([a-z_]+)"/gmu), match => match[1]);
    if (table === companionPushDevices) {
      names.push(...Array.from(extension.matchAll(/ADD COLUMN "([a-z_]+)"/gu), match => match[1]));
      names.push(...Array.from(pushMigration.matchAll(/ADD COLUMN IF NOT EXISTS "([a-z_]+)" jsonb/gu), match => match[1]));
    }
    expect(names).toEqual(config.columns.map(column => column.name));
    expect(config.foreignKeys[0].onDelete).toBe('cascade');
    expect(migration).toContain(`ALTER TABLE "${config.name}" ENABLE ROW LEVEL SECURITY`);
    expect(migration).toContain(`ALTER TABLE "${config.name}" FORCE ROW LEVEL SECURITY`);
    const owner = "user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid";
    expect(migration).toContain(`CREATE POLICY "${config.name}_owner" ON "${config.name}" FOR ALL
  USING (${owner})
  WITH CHECK (${owner})`);
  });

  it('keys devices by account, app and digest, and stores only a unique ingest digest', () => {
    expect(getTableConfig(companionPushDevices).uniqueConstraints[0].columns.map(column => column.name))
      .toEqual(['user_id', 'bundle_id', 'device_token_hash']);
    expect(companionPushDevices.apnsEnvironment.enumValues).toEqual(['production', 'sandbox']);
    expect(companionIngestTokens.tokenHash.isUnique).toBe(true);
    expect(getTableConfig(companionIngestTokens).columns.map(column => column.name))
      .toEqual(['id', 'user_id', 'label', 'source_scope', 'token_hash', 'created_at', 'last_used_at', 'expires_at', 'revoked_at']);
  });
});
