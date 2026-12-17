import { EventType } from "../event-type";

export interface IacStateImportEvent {
  type: EventType.IAC_STATE_IMPORT;
  metadata: {
    stackId: string;
    stackName: string;
    stateVersionId: string;
    version: number;
    // Null when the stack had no state before the import.
    replacedStateVersionId: string | null;
    replacedVersion: number | null;
    lineage: string;
    resourceCount: number;
    sizeBytes: number;
    checksum: string;
  };
}

export interface IacStackDeleteEvent {
  type: EventType.IAC_STACK_DELETE;
  metadata: {
    stackId: string;
    stackName: string;
    // The state deleted with the stack. Null when it had none.
    currentStateVersionId: string | null;
    currentStateVersion: number | null;
  };
}

export type TIacAuditLogEvent = IacStateImportEvent | IacStackDeleteEvent;
