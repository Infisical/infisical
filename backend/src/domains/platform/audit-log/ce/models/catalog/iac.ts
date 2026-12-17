import { EventType } from "../event-type";

export interface IacStateImportEvent {
  type: EventType.IAC_STATE_IMPORT;
  metadata: {
    stateVersionId: string;
    version: number;
    // Null when the project had no state before the import.
    replacedStateVersionId: string | null;
    replacedVersion: number | null;
    lineage: string;
    resourceCount: number;
    sizeBytes: number;
    checksum: string;
  };
}

export type TIacAuditLogEvent = IacStateImportEvent;
