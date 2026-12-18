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

type TIacCloudCredentialSettings = {
  // Null for the project's credential, which stacks without their own use.
  stackId: string | null;
  stackName: string | null;
  provider: "aws";
  appConnectionId: string;
  // Null when the connection was deleted before the event was recorded.
  appConnectionName: string | null;
  // Null when plans use the same connection as applies.
  planAppConnectionId: string | null;
  planAppConnectionName: string | null;
  region: string;
  sessionDurationSeconds: number;
};

export interface IacCloudCredentialSaveEvent {
  type: EventType.IAC_CLOUD_CREDENTIAL_SAVE;
  metadata: TIacCloudCredentialSettings;
}

export interface IacCloudCredentialDeleteEvent {
  type: EventType.IAC_CLOUD_CREDENTIAL_DELETE;
  metadata: TIacCloudCredentialSettings;
}

// Short-lived credentials handed to a run when its job started.
export interface IacCloudCredentialIssueEvent {
  type: EventType.IAC_CLOUD_CREDENTIAL_ISSUE;
  metadata: {
    stackId: string;
    stackName: string | null;
    // The run and job have no name; the run ID is also the end of the AWS session name CloudTrail shows.
    runId: string;
    jobId: string;
    jobType: "plan" | "apply";
    provider: "aws";
    appConnectionId: string;
    appConnectionName: string;
    region: string;
    sessionDurationSeconds: number;
  };
}

export type TIacAuditLogEvent =
  | IacStateImportEvent
  | IacStackDeleteEvent
  | IacCloudCredentialSaveEvent
  | IacCloudCredentialDeleteEvent
  | IacCloudCredentialIssueEvent;
