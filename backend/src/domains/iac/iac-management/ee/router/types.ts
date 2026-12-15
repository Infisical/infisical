import type { TActorContext } from "@app/domains/lib/actor-context";
import type { TAuditLogRecorderService } from "@app/domains/platform/audit-log/ce/module";

import { IacProjectSettings } from "../models/iac-project-settings";
import { IacRun, IacRunKind } from "../models/iac-run";
import { IacVcsConnection, TIacVcsEvent } from "../models/iac-vcs-connection";
import { TIacExecutorScope } from "../services/dependencies";
import { TIacExecutorService, TIacJobSpec } from "../services/executor/service";
import { TIacProjectSettingsService } from "../services/project-settings/service";
import { TIacRunService } from "../services/run/service";
import { TIacStateService } from "../services/state/service";
import { TIacVariableService } from "../services/variable/service";
import { TIacVcsConnectionService } from "../services/vcs-connection/service";

// What the routes need from gateways and the repository host, which no domain owns yet. Implemented outside the
// domain; each method does its own outside call and then calls the domain's services.
export type TIacIntegrations = {
  updateProjectSettings(input: {
    actor: TActorContext;
    projectId: string;
    settings?: Parameters<TIacProjectSettingsService["updateProjectSettings"]>[0]["settings"];
    executor?: { gatewayId: string | null; gatewayPoolId: string | null };
  }): Promise<IacProjectSettings>;
  startRun(input: {
    actor: TActorContext;
    projectId: string;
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
    triggerPaths: string[];
    speculativePlansEnabled: boolean;
    postPlanComments: boolean;
  }): Promise<IacVcsConnection>;
  disconnectRepository(input: { actor: TActorContext; projectId: string }): Promise<IacVcsConnection>;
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
  iacVariableService: TIacVariableService;
  iacRunService: TIacRunService;
  iacStateService: TIacStateService;
  iacVcsConnectionService: TIacVcsConnectionService;
  iacExecutorService: TIacExecutorService;
  iacIntegrations: TIacIntegrations;
  auditLogRecorderService: TAuditLogRecorderService;
};
