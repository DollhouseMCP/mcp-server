import { afterAll, afterEach, it } from '@jest/globals';
import { DatabaseStorageLayerFactory } from '../../../src/storage/DatabaseStorageLayerFactory.js';
import { backupNameCases, exclusiveCreateCases } from '../../helpers/exclusiveCreateCases.js';
import { cleanupAllTestData, closeTestDb, ensureTestUser, fixedUserId, getTestDb } from './test-db-helpers.js';

afterEach(cleanupAllTestData);
afterAll(closeTestDb);

async function databaseBackend() {
  const getCurrentUserId = fixedUserId(await ensureTestUser());
  return { storageLayerFactory: new DatabaseStorageLayerFactory(getTestDb(), getCurrentUserId), getCurrentUserId };
}

for (const { label, concurrent, equivalent, intervening, published } of exclusiveCreateCases(databaseBackend)) {
  it(`${label} publishes exactly one concurrent candidate and refuses the other`, concurrent);
  it(`${label} refuses equivalent spellings concurrently and after publication`, equivalent);
  it(`${label} preserves the independent winner and emits no creation event for the loser`, intervening);
  it(`${label} announces creation exactly once after save`, published);
}

const backups = backupNameCases(databaseBackend);
it('refuses a backup spelling when the repaired memory is already stored', backups.occupied);
it('publishes and audits a free repaired memory name once', backups.free);
it('refuses stacked backup suffixes when the fully repaired memory name is taken', backups.stackedOccupied);
it('repairs stacked backup suffixes in one audited create', backups.stackedFree);
it('serializes competing plain and backup spellings of one memory', backups.race);
