import { TQueueGitHubResourceDiffScan } from "../models/providers/github/github-secret-scanning-types";
import {
  isGitHubPullRequestScanPayload,
  pullRequestScanMetadataOf
} from "../models/providers/github/pull-request-check";
import { planGitLabProjectHooks } from "../models/providers/gitlab/gitlab-project-hooks";
import { GitLabDataSourceScope } from "../models/providers/gitlab/gitlab-secret-scanning-enums";
import { TGitLabDataSourceConfig } from "../models/providers/gitlab/gitlab-secret-scanning-types";
import { TScanMatch } from "../models/scan-match";
import { TProviderResource } from "../models/scanned-resource";
import { SecretScanningDataSource } from "../models/secret-scanning-enums";
import {
  TRealtimeScanDetails,
  TRealtimeScanPayload,
  TSecretScanningConnectedDataSource,
  TSecretScanningDataSourceCredentials
} from "../models/secret-scanning-types";
import {
  TProviderWebhookChange,
  TScannerConfigFile,
  TScanProviderClient,
  TScanReport,
  TScanReportCompletion
} from "../services/dependencies";

export type TFakeProviderMethod =
  | "listResources"
  | "findResourceName"
  | "cloneResource"
  | "scanChanges"
  | "registerWebhook"
  | "bindWebhook"
  | "createWebhook"
  | "updateWebhook"
  | "removeWebhook";

export type TFakeProviderCall = {
  method:
    | TFakeProviderMethod
    | "finalizeWebhook"
    | "revertWebhook"
    | "getRealtimeScanReport"
    | "getScanReport"
    | "report.start"
    | "report.complete"
    | "report.fail"
    | "report.cancel";
  input?: unknown;
};

// A hook as the provider holds it. `dataSourceId` is null until it is bound, and `resourceName` is set for a hook on
// one project of a GitLab account.
export type TFakeWebhook = { hookId: string; dataSourceId: string | null; resourceName?: string };

const hookIdsOf = (credentials: TSecretScanningDataSourceCredentials) => {
  if ("projectHooks" in credentials) return credentials.projectHooks.map(({ hookId }) => String(hookId));

  return ["webhookId" in credentials ? credentials.webhookId : String(credentials.hookId)];
};

export class FakeScanProviderClient implements TScanProviderClient {
  readonly calls: TFakeProviderCall[] = [];

  readonly webhooks = new Map<string, TFakeWebhook>();

  // Every call of a method listed here throws its error, before changing anything, until the entry is deleted.
  readonly failures = new Map<TFakeProviderMethod, Error>();

  resources: TProviderResource[] = [];

  // External IDs the provider still has, but that listResources leaves out.
  readonly unlistedExternalIds = new Set<string>();

  changeFindings: TScanMatch[] = [];

  changeDetails?: TRealtimeScanDetails;

  completedScanMetadata: unknown = {};

  readonly getInstallationId?: TScanProviderClient["getInstallationId"];

  readonly updateWebhook?: TScanProviderClient["updateWebhook"];

  readonly getRealtimeScanReport?: TScanProviderClient["getRealtimeScanReport"];

  readonly getScanReport?: TScanProviderClient["getScanReport"];

  private lastHookId = 0;

  constructor(private readonly type: SecretScanningDataSource) {
    if (type === SecretScanningDataSource.GitHub) {
      this.getInstallationId = (connection) =>
        (connection.credentials as unknown as { installationId: string }).installationId;
      this.getRealtimeScanReport = (payload: TRealtimeScanPayload) => {
        this.calls.push({ method: "getRealtimeScanReport", input: payload });

        if (!isGitHubPullRequestScanPayload(payload as TQueueGitHubResourceDiffScan["payload"])) return undefined;

        return this.buildReport();
      };
      this.getScanReport = (input) => {
        this.calls.push({ method: "getScanReport", input });

        if (!pullRequestScanMetadataOf(input.scan) || !input.dataSource.externalId) return undefined;

        return this.buildReport();
      };
    }

    if (type === SecretScanningDataSource.GitLab) {
      this.updateWebhook = (input) => this.updateProjectWebhooks(input);
    }
  }

  callsTo(method: TFakeProviderCall["method"]) {
    return this.calls.filter((call) => call.method === method).map((call) => call.input);
  }

  async listResources(dataSource: TSecretScanningConnectedDataSource) {
    this.record("listResources", dataSource);

    return this.resources.filter(({ externalId }) => !this.unlistedExternalIds.has(externalId));
  }

  async findResourceName(input: {
    dataSource: TSecretScanningConnectedDataSource;
    externalId: string;
    applyListFilters: boolean;
  }) {
    this.record("findResourceName", input);

    if (input.applyListFilters && this.unlistedExternalIds.has(input.externalId)) return undefined;

    return this.resources.find(({ externalId }) => externalId === input.externalId)?.name;
  }

  async cloneResource(input: { dataSource: TSecretScanningConnectedDataSource; resourceName: string; folder: string }) {
    this.record("cloneResource", input);

    return `${input.folder}/repo.git`;
  }

  async scanChanges(input: {
    dataSource: TSecretScanningConnectedDataSource;
    resourceName: string;
    payload: TRealtimeScanPayload;
    config?: TScannerConfigFile;
  }) {
    this.record("scanChanges", input);

    return { findings: this.changeFindings, details: this.changeDetails };
  }

  async registerWebhook(dataSource: TSecretScanningConnectedDataSource) {
    this.record("registerWebhook", dataSource);

    if (this.type === SecretScanningDataSource.GitHub || this.isGitLabAccount(dataSource)) return undefined;

    return this.addSingleHook(null);
  }

  async bindWebhook(input: {
    dataSource: TSecretScanningConnectedDataSource;
    credentials: TSecretScanningDataSourceCredentials;
  }) {
    this.record("bindWebhook", input);

    if (this.type === SecretScanningDataSource.GitHub || this.isGitLabAccount(input.dataSource)) return;

    const [hookId] = hookIdsOf(input.credentials);
    const hook = this.webhooks.get(hookId);
    if (!hook) throw new Error(`No webhook with ID ${hookId}`);

    hook.dataSourceId = input.dataSource.id;
  }

  async createWebhook(input: { dataSource: TSecretScanningConnectedDataSource; resourceNames: string[] }) {
    this.record("createWebhook", input);

    const { dataSource, resourceNames } = input;

    if (this.type === SecretScanningDataSource.GitHub) return undefined;

    if (this.isGitLabAccount(dataSource)) {
      if (!resourceNames.length) return undefined;

      return {
        token: "fake-token",
        projectHooks: resourceNames.map((projectName) => this.addProjectHook(dataSource.id, projectName))
      };
    }

    return this.addSingleHook(dataSource.id);
  }

  async removeWebhook(input: {
    dataSource: TSecretScanningConnectedDataSource;
    credentials: TSecretScanningDataSourceCredentials;
  }) {
    this.record("removeWebhook", input);

    this.deleteHooks(hookIdsOf(input.credentials));
  }

  private async updateProjectWebhooks(input: {
    dataSource: TSecretScanningConnectedDataSource;
    resourceNames: string[];
    credentials: TSecretScanningDataSourceCredentials;
  }): Promise<TProviderWebhookChange | undefined> {
    this.record("updateWebhook", input);

    const { dataSource, resourceNames, credentials } = input;

    if (!this.isGitLabAccount(dataSource) || !("projectHooks" in credentials)) return undefined;

    const plan = planGitLabProjectHooks(credentials.projectHooks, resourceNames);
    if (!plan) return undefined;

    const added = plan.missing.map((projectName) => this.addProjectHook(dataSource.id, projectName));
    const changed = { token: credentials.token, projectHooks: [...plan.kept, ...added] };

    return {
      credentials: changed,
      finalize: async () => {
        this.calls.push({ method: "finalizeWebhook", input: plan.stale });
        this.deleteHooks(plan.stale.map(({ hookId }) => String(hookId)));
      },
      revert: async () => {
        this.calls.push({ method: "revertWebhook", input: added });
        this.deleteHooks(added.map(({ hookId }) => String(hookId)));
      }
    };
  }

  private record(method: TFakeProviderMethod, input: unknown) {
    this.calls.push({ method, input });

    const failure = this.failures.get(method);
    if (failure) throw failure;
  }

  private isGitLabAccount({ config }: TSecretScanningConnectedDataSource) {
    return (
      this.type === SecretScanningDataSource.GitLab &&
      (config as TGitLabDataSourceConfig).scope === GitLabDataSourceScope.Account
    );
  }

  private addSingleHook(dataSourceId: string | null) {
    this.lastHookId += 1;
    const hookId = this.lastHookId;
    this.webhooks.set(String(hookId), { hookId: String(hookId), dataSourceId });

    return this.type === SecretScanningDataSource.Bitbucket
      ? { webhookId: String(hookId), webhookSecret: "fake-secret" }
      : { token: "fake-token", hookId };
  }

  private addProjectHook(dataSourceId: string, projectName: string) {
    this.lastHookId += 1;
    const hookId = this.lastHookId;
    this.webhooks.set(String(hookId), { hookId: String(hookId), dataSourceId, resourceName: projectName });

    return { projectId: hookId, projectName, hookId };
  }

  private deleteHooks(hookIds: string[]) {
    hookIds.forEach((hookId) => this.webhooks.delete(hookId));
  }

  private buildReport(): TScanReport {
    return {
      start: async () => {
        this.calls.push({ method: "report.start" });
      },
      getCompletedScanMetadata: () => this.completedScanMetadata,
      complete: async (completion: TScanReportCompletion) => {
        this.calls.push({ method: "report.complete", input: completion });
      },
      fail: async (input) => {
        this.calls.push({ method: "report.fail", input });
      },
      cancel: async () => {
        this.calls.push({ method: "report.cancel" });
      }
    };
  }
}
