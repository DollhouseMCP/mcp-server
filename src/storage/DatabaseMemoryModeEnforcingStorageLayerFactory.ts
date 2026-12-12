/** Trusted database memory composition; every legacy mutation requires an explicit durable mode. */
import type { DatabaseInstance } from '../database/connection.js';
import type { UserIdResolver } from '../database/UserContext.js';
import type { FileStorageOptions } from './IStorageLayerFactory.js';
import type { IStorageLayer } from './IStorageLayer.js';
import { DatabaseStorageLayerFactory } from './DatabaseStorageLayerFactory.js';
import { DatabaseMemoryStorageLayer } from './DatabaseMemoryStorageLayer.js';
import { DatabaseMemoryLegacyMutationGuard } from './DatabaseMemoryLegacyMutationGuard.js';
import {
  NOOP_ELEMENT_WRITE_ADMISSION_PROVIDER,
  type ElementWriteAdmissionProvider,
} from '../billing/ElementWriteAdmissionPort.js';

export class DatabaseMemoryModeEnforcingStorageLayerFactory extends DatabaseStorageLayerFactory {
  constructor(
    private readonly boundDb: DatabaseInstance,
    private readonly boundTenant: UserIdResolver,
    writeAdmission: ElementWriteAdmissionProvider = NOOP_ELEMENT_WRITE_ADMISSION_PROVIDER,
  ) {
    super(boundDb, boundTenant, writeAdmission);
  }

  override createForElement(elementType: string, options: FileStorageOptions): IStorageLayer {
    if (elementType !== 'memories') return super.createForElement(elementType, options);
    return new DatabaseMemoryStorageLayer(this.boundDb, this.boundTenant,
      new DatabaseMemoryLegacyMutationGuard(this.boundDb, this.boundTenant), this.writeAdmission);
  }
}
