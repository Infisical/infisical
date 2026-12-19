import type { TActorContext } from "@app/domains/lib/actor-context";
import type { TAuditLogRecorderService } from "@app/domains/platform/audit-log/ce/module";

import { IacCloudCredential } from "../models/iac-cloud-credential";
import { IacProjectSettings } from "../models/iac-project-settings";
import { IacRun, IacRunKind } from "../models/iac-run";
import { IacVcsConnection, TIacVcsEvent } from "../models/iac-vcs-connection";
import { TIacCloudCredentialService } from "../services/cloud-credential/service";
import { TIacExecutorScope } from "../services/dependencies";
import { TIacExecutorService, TIacJobSpec, TIacJobVariable } from "../services/executor/service";
import { TIacProjectSettingsService } from "../services/project-settings/service";
import { TIacRunService } from "../services/run/service";
import { TIacStackService } from "../services/stack/service";
import { TIacStateService } from "../services/state/service";
import { TIacVariableService } from "../services/variable/service";
import { TIacVcsConnectionService } from "../services/vcs-connection/service";

// What the routes need from gateways and the repository host, which no domain owns yet. Implemented outside the
// domain; each method does its own outside call and then calls the domain's services.
export type TIacIntegrations = {
  setExecutor(input: {
    actor: TActorContext;
    projectId: string;
    executor: { gatewayId: string | null; gatewayPoolId: string | null };
  }): Promise<IacProjectSettings>;
  startRun(input: {
    actor: TActorContext;
    projectId: string;
    stackId: string;
    kind: IacRunKind;
    message?: string;
    branch?: string;
  }): Promise<IacRun>;
  connectRepository(input: {
    actor: TActorContext;
    projectId: string;
    appConnectionId: string;
    repository: string;
    branch: string;
    speculativePlansEnabled: boolean;
    postPlanComments: boolean;
  }): Promise<IacVcsConnection>;
  disconnectRepository(input: { actor: TActorContext; projectId: string }): Promise<IacVcsConnection>;
  // Checks the actor may use the connections and that each one's role can be assumed, then saves.
  // The names an audit log shows beside a credential's IDs. A name is null when what it names is gone.
  cloudCredentialNames(credential: {
    projectId: string;
    stackId: string | null;
    appConnectionId: string;
    planAppConnectionId: string | null;
  }): Promise<{ stackName: string | null; appConnectionName: string | null; planAppConnectionName: string | null }>;
  saveCloudCredential(input: {
    actor: TActorContext;
    projectId: string;
    stackId: string | null;
    appConnectionId: string;
    planAppConnectionId: string | null;
    region: string;
    sessionDurationSeconds: number;
  }): Promise<IacCloudCredential>;
  // The job's variables, and with them the short-lived cloud credentials its stack runs with.
  getJobVariables(token: string): Promise<TIacJobVariable[]>;
  receiveGitHubWebhook(input: {
    signature: string | undefined;
    rawBody: Buffer;
    toEvent: () => TIacVcsEvent | null;
  }): Promise<IacRun[]>;
  resolveExecutorScope(actor: TActorContext): Promise<TIacExecutorScope>;
  claimJob(scope: TIacExecutorScope): Promise<{ token: string; spec: TIacJobSpec } | null>;
  getSourceUrl(token: string): Promise<string>;
  // Tells the repository how a run stands (commit status, pull request comment). Never throws.
  reportRun(run: IacRun): Promise<void>;
};

export type TIacRouterServices = {
  iacProjectSettingsService: TIacProjectSettingsService;
  iacStackService: TIacStackService;
  iacVariableService: TIacVariableService;
  iacRunService: TIacRunService;
  iacStateService: TIacStateService;
  iacVcsConnectionService: TIacVcsConnectionService;
  iacCloudCredentialService: TIacCloudCredentialService;
  iacExecutorService: TIacExecutorService;
  iacIntegrations: TIacIntegrations;
  auditLogRecorderService: TAuditLogRecorderService;
};
