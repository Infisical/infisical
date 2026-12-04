import type { TGatewayConnectionService } from "@app/domains/platform/gateway/ce/module";
import { AuditLogInfo } from "@app/ee/services/audit-log/audit-log-types";
import { TActorInput } from "@app/lib/types";

import { PamAccountType } from "../pam/pam-enums";
import { PamDiscoveryImportStatus, PamDiscoverySchedule, PamDiscoveryType } from "./pam-discovery-enums";

export type TDiscoveredAccount = {
  accountType: PamAccountType;
  name: string;
  fingerprint: string;
  details: Record<string, unknown>;
};

export type TDiscoveryMachineError = { machine: string; error: string };

export type TDiscoveredDependency = {
  fingerprint: string; // run-as stable identity (domain:objectGUID / SID); anchors the dependency to an account
  type: string; // windows-service / scheduled-task / iis-app-pool
  name: string;
  machine: string;
  data: Record<string, unknown>; // type-specific detail (run-as, path, triggers, etc.)
};

export type TDiscoveryScanResult = {
  accounts: TDiscoveredAccount[];
  machineErrors: TDiscoveryMachineError[];
  dependencies: TDiscoveredDependency[];
  // Machines whose dependency sweep completed, so reconciliation only prunes what it actually re-checked.
  scannedDependencyMachines: string[];
  scannedAccountMachines: string[];
};

export type TPamDiscoveryProvider = {
  validateConnection: () => Promise<void>;
  scan: (signal: AbortSignal) => Promise<TDiscoveryScanResult>;
};

export type TDiscoveryCredentialAccount = {
  accountType: PamAccountType;
  connectionDetails: Record<string, unknown>;
  credentials: Record<string, unknown>;
};

export type TPamDiscoveryFactoryInput = {
  projectId: string;
  gatewayId: string;
  configuration: Record<string, unknown>;
  credentialAccounts: TDiscoveryCredentialAccount[];
  gatewayConnectionService: Pick<
    TGatewayConnectionService,
    "getPlatformConnectionDetailsByGatewayId" | "withProxy" | "agent"
  >;
};

export type TPamDiscoveryFactory = (input: TPamDiscoveryFactoryInput) => TPamDiscoveryProvider;

export type TCreateDiscoverySourceDTO = {
  projectId: string;
  discoveryType: PamDiscoveryType;
  name: string;
  credentialAccountId: string;
  gatewayId?: string;
  gatewayPoolId?: string;
  schedule: PamDiscoverySchedule;
  configuration: Record<string, unknown>;
} & TActorInput;

export type TUpdateDiscoverySourceDTO = {
  projectId: string;
  sourceId: string;
  discoveryType: PamDiscoveryType;
  name?: string;
  credentialAccountId?: string;
  gatewayId?: string | null;
  gatewayPoolId?: string | null;
  schedule?: PamDiscoverySchedule;
  configuration?: Record<string, unknown>;
} & TActorInput;

export type TDeleteDiscoverySourceDTO = {
  projectId: string;
  sourceId: string;
  discoveryType: PamDiscoveryType;
} & TActorInput;
export type TGetDiscoverySourceDTO = {
  projectId: string;
  sourceId: string;
  discoveryType: PamDiscoveryType;
} & TActorInput;
export type TListDiscoverySourcesDTO = { projectId: string; search?: string } & TActorInput;
export type TTriggerScanDTO = {
  projectId: string;
  sourceId: string;
  discoveryType: PamDiscoveryType;
} & TActorInput;
export type TListRunsDTO = { projectId: string; sourceId: string; offset?: number; limit?: number } & TActorInput;
export type TListDiscoveredDTO = {
  projectId: string;
  sourceId: string;
  search?: string;
  offset?: number;
  limit?: number;
} & TActorInput;

export type TImportDiscoveredDTO = {
  projectId: string;
  sourceId: string;
  folderId: string;
  accounts: { discoveredAccountId: string; templateId: string; name?: string; rotationAccountId?: string }[];
  auditLogInfo: AuditLogInfo;
} & TActorInput;

export type TImportDiscoveredResult = {
  discoveredAccountId: string;
  status: PamDiscoveryImportStatus;
  accountId?: string;
  name?: string;
  message?: string;
  rotationAccountId?: string;
  rotationStatus?: string;
  rotationMessage?: string;
  accountType?: string;
  scheduledRotationEnabled?: boolean;
};

export type TListAccountDependenciesDTO = {
  projectId: string;
  accountId: string;
} & TActorInput;
