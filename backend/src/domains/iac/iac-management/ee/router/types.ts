import type { TActorContext } from "@app/domains/lib/actor-context";

import { IacRun, IacRunKind } from "../models/iac-run";
import { IacVcsConnection, TIacVcsEvent } from "../models/iac-vcs-connection";
import { IacWorkspace } from "../models/iac-workspace";
import { TIacExecutorScope } from "../services/dependencies";
import { TIacExecutorService, TIacJobSpec } from "../services/executor/service";
import { TIacRunService } from "../services/run/service";
import { TIacStateService } from "../services/state/service";
import { TIacVariableService } from "../services/variable/service";
import { TIacVcsConnectionService } from "../services/vcs-connection/service";
import { TIacWorkspaceService } from "../services/workspace/service";

// What the routes need from gateways and the repository host, which no domain owns yet. Implemented outside the
// domain; each method does its own outside call and then calls the domain's services.
export type TIacIntegrations = {
  // Checks the caller may attach the gateway or pool and that it belongs to their organization, then saves.
  updateWorkspace(input: {
    actor: TActorContext;
    projectId: string;
    settings?: Parameters<TIacWorkspaceService["updateWorkspace"]>[0]["settings"];
    executor?: { gatewayId: string | null; gatewayPoolId: string | null };
  }): Promise<IacWorkspace>;
  // Reads the branch's head commit from the connected repository, then queues the run.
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
    connectionId: string;
    event: string | undefined;
    signature: string | undefined;
    rawBody: Buffer;
    toEvent: () => TIacVcsEvent | null;
  }): Promise<IacRun | null>;
  // The gateway behind the request and the pools it belongs to.
  resolveExecutorScope(actor: TActorContext): Promise<TIacExecutorScope>;
  claimJob(scope: TIacExecutorScope): Promise<{ token: string; spec: TIacJobSpec } | null>;
  // The repository at the job's commit, as a gzipped tarball.
  downloadSource(token: string): Promise<Buffer>;
  // Tells the repository how a run stands (commit status, pull request comment). Never throws.
  reportRun(run: IacRun): Promise<void>;
};

export type TIacRouterServices = {
  iacWorkspaceService: TIacWorkspaceService;
  iacVariableService: TIacVariableService;
  iacRunService: TIacRunService;
  iacStateService: TIacStateService;
  iacVcsConnectionService: TIacVcsConnectionService;
  iacExecutorService: TIacExecutorService;
  iacIntegrations: TIacIntegrations;
};
