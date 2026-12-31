import { randomUUID } from "node:crypto";

import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";

import { GitLabDataSourceScope } from "./providers/gitlab/gitlab-secret-scanning-enums";
import {
  DataSourceWebhookChange,
  PullRequestDecision,
  PushDecision,
  SecretScanningDataSource
} from "./secret-scanning-enums";
import { AUTO_SYNC_DESCRIPTION_HELPER, SECRET_SCANNING_DATA_SOURCE_NAME_MAP } from "./secret-scanning-maps";
import { getSecretScanningSharedConfig } from "./secret-scanning-schemas";
import { TSecretScanningConnectedDataSource, TSecretScanningDataSourceConfig } from "./secret-scanning-types";

export type TDataSourceRecord = {
  id: string;
  externalId: string | null;
  name: string;
  description: string | null;
  type: SecretScanningDataSource;
  // As stored: a config saved before a key existed lacks it, so shared keys are read through `isScanMergeCommitsEnabled`.
  config: TSecretScanningDataSourceConfig;
  encryptedCredentials: Buffer | null;
  connectionId: string | null;
  isAutoScanEnabled: boolean | null;
  projectId: string;
  createdAt: Date;
  updatedAt: Date;
  isDisconnected: boolean;
  isHistoricalScanEnabled: boolean;
  isScanNewCommitsEnabled: boolean;
  isDiscoveryEnabled: boolean;
};

type TScanOptionsInput = {
  // Deprecated: stands in for both scan options when they are left out.
  isAutoScanEnabled?: boolean;
  isHistoricalScanEnabled?: boolean;
  isScanNewCommitsEnabled?: boolean;
  isDiscoveryEnabled?: boolean;
};

export type TNewDataSourceInput = TScanOptionsInput & {
  name: string;
  description?: string | null;
  type: SecretScanningDataSource;
  config: TSecretScanningDataSourceConfig;
  connectionId?: string | null;
  projectId: string;
};

export type TDataSourceSettingsInput = TScanOptionsInput & {
  name?: string;
  description?: string | null;
  config?: TSecretScanningDataSourceConfig;
};

// Undefined means unchanged.
export type TDataSourceSettingsChanges = Partial<
  Pick<
    TDataSourceRecord,
    | "name"
    | "description"
    | "config"
    | "isAutoScanEnabled"
    | "isHistoricalScanEnabled"
    | "isScanNewCommitsEnabled"
    | "isDiscoveryEnabled"
  >
>;

const gitLabScopeOf = (type: SecretScanningDataSource, config: unknown) =>
  type === SecretScanningDataSource.GitLab ? (config as { scope?: GitLabDataSourceScope } | null)?.scope : undefined;

// GitLab only reports new projects through group webhooks, so discovery needs a group. Self-hosted system
// hooks would also work, but are not supported.
const canDiscover = ({ type, config }: Pick<TDataSourceRecord, "type" | "config">) =>
  type !== SecretScanningDataSource.GitLab || gitLabScopeOf(type, config) === GitLabDataSourceScope.Group;

// Repositories or projects of one provider, reached through one app connection, and how they are scanned.
export class DataSource {
  private constructor(
    readonly id: string,
    readonly externalId: string | null,
    readonly name: string,
    readonly description: string | null,
    readonly type: SecretScanningDataSource,
    readonly config: TSecretScanningDataSourceConfig,
    readonly encryptedCredentials: Buffer | null,
    readonly connectionId: string | null,
    private readonly legacyAutoScanFlag: boolean | null,
    readonly projectId: string,
    readonly createdAt: Date,
    readonly updatedAt: Date,
    readonly isDisconnected: boolean,
    readonly isHistoricalScanEnabled: boolean,
    private readonly scansNewCommits: boolean,
    readonly isDiscoveryEnabled: boolean
  ) {}

  static create(input: TNewDataSourceInput, now: Date = new Date()): DataSource {
    DataSource.assertCanDiscover(input, input.isDiscoveryEnabled);

    const isScanNewCommitsEnabled = input.isScanNewCommitsEnabled ?? input.isAutoScanEnabled ?? true;

    return DataSource.restore({
      id: randomUUID(),
      externalId: null,
      name: input.name,
      description: input.description ?? null,
      type: input.type,
      config: input.config,
      encryptedCredentials: null,
      connectionId: input.connectionId ?? null,
      // Kept in sync for instances still reading the legacy flag during a rolling deploy.
      isAutoScanEnabled: isScanNewCommitsEnabled,
      projectId: input.projectId,
      createdAt: now,
      updatedAt: now,
      isDisconnected: false,
      isHistoricalScanEnabled: input.isHistoricalScanEnabled ?? input.isAutoScanEnabled ?? true,
      isScanNewCommitsEnabled,
      isDiscoveryEnabled: input.isDiscoveryEnabled ?? canDiscover(input)
    });
  }

  static restore(record: TDataSourceRecord): DataSource {
    return new DataSource(
      record.id,
      record.externalId,
      record.name,
      record.description,
      record.type,
      record.config,
      record.encryptedCredentials,
      record.connectionId,
      record.isAutoScanEnabled,
      record.projectId,
      record.createdAt,
      record.updatedAt,
      record.isDisconnected,
      record.isHistoricalScanEnabled,
      record.isScanNewCommitsEnabled,
      record.isDiscoveryEnabled
    );
  }

  static assertConnectionIsUnused(dataSourceOnConnection: DataSource | null) {
    if (dataSourceOnConnection) {
      throw new RuleViolationError({
        message: "This App Connection is already in use by another Secret Scanning Data Source"
      });
    }
  }

  // A GitHub installation sends its pushes once, so one data source on the instance can receive them.
  static assertInstallationIsUnused(dataSourceOnInstallation: DataSource | null) {
    if (dataSourceOnInstallation) {
      throw new RuleViolationError({
        message: `A Data Source already exists for this GitHub Radar Connection in the Project with ID "${dataSourceOnInstallation.projectId}"`
      });
    }
  }

  static notFound({ type, ...ref }: { type: SecretScanningDataSource } & ({ id: string } | { name: string })) {
    const label = "id" in ref ? `ID "${ref.id}"` : `name "${ref.name}"`;
    return new EntityNotFoundError({
      message: `Could not find ${SECRET_SCANNING_DATA_SOURCE_NAME_MAP[type]} Data Source with ${label}`
    });
  }

  static nameTaken({ name, projectId }: { name: string; projectId: string }): RuleViolationError {
    return new RuleViolationError({
      message: `A Secret Scanning Data Source with the name "${name}" already exists for the project with ID "${projectId}"`
    });
  }

  get typeName(): string {
    return SECRET_SCANNING_DATA_SOURCE_NAME_MAP[this.type];
  }

  // Push events drive both discovery and new commit scans, so with both off there is nothing to listen for.
  get isWebhookRequired(): boolean {
    return this.isDiscoveryEnabled || this.scansNewCommits;
  }

  // Stored credentials are what tells us a webhook exists.
  get webhookChange(): DataSourceWebhookChange {
    if (this.isWebhookRequired && !this.encryptedCredentials) return DataSourceWebhookChange.Create;
    if (!this.isWebhookRequired && this.encryptedCredentials) return DataSourceWebhookChange.Remove;
    return DataSourceWebhookChange.None;
  }

  get isScanMergeCommitsEnabled(): boolean {
    return getSecretScanningSharedConfig(this).isScanMergeCommitsEnabled;
  }

  // What the provider set up before the data source is saved: GitHub's installation, or a webhook's credentials.
  completeSetup({
    externalId,
    encryptedCredentials
  }: {
    externalId?: string;
    encryptedCredentials?: Buffer;
  }): DataSource {
    return this.with({ externalId: externalId ?? null, encryptedCredentials: encryptedCredentials ?? null });
  }

  // `changes` holds only the columns to write, so saving them can't undo a change made since this was read.
  changeSettings(input: TDataSourceSettingsInput): { next: DataSource; changes: TDataSourceSettingsChanges } {
    DataSource.assertCanDiscover(this, input.isDiscoveryEnabled);

    if (input.config && gitLabScopeOf(this.type, this.config) !== gitLabScopeOf(this.type, input.config)) {
      throw new RuleViolationError({ message: "Cannot change Data Source scope after creation." });
    }

    const isScanNewCommitsEnabled = input.isScanNewCommitsEnabled ?? input.isAutoScanEnabled;
    const changes: TDataSourceSettingsChanges = {
      name: input.name,
      description: input.description,
      config: input.config,
      isHistoricalScanEnabled: input.isHistoricalScanEnabled ?? input.isAutoScanEnabled,
      isScanNewCommitsEnabled,
      isDiscoveryEnabled: input.isDiscoveryEnabled,
      // Kept in sync for instances still reading the legacy flag during a rolling deploy.
      isAutoScanEnabled: isScanNewCommitsEnabled
    };

    return { next: this.with(changes), changes };
  }

  gainedDiscoveryIn(updated: DataSource): boolean {
    return !this.isDiscoveryEnabled && updated.isDiscoveryEnabled;
  }

  assertType(type: SecretScanningDataSource) {
    if (type !== this.type) {
      throw new RuleViolationError({
        message: `Secret Scanning Data Source with ID "${this.id}" is not configured for ${SECRET_SCANNING_DATA_SOURCE_NAME_MAP[type]}`
      });
    }
  }

  // The scans would be queued and then each fail in the worker, which can't reach the provider either.
  assertCanBeScanned() {
    this.assertConnected("it can't be scanned");
  }

  assertResourcesCanBeListed() {
    this.assertConnected("its resources can't be listed");
  }

  assertAcceptsResources() {
    this.assertConnected("resources can't be added to it");

    if (gitLabScopeOf(this.type, this.config) === GitLabDataSourceScope.Project) {
      throw new RuleViolationError({
        message: `Data Source "${this.name}" scans a single GitLab project, so projects can't be added to it.`
      });
    }
  }

  // GitLab has no account-level webhook, so adding everything would mean a webhook on every project the
  // connection can access.
  assertAcceptsAllResources() {
    this.assertAcceptsResources();

    if (gitLabScopeOf(this.type, this.config) === GitLabDataSourceScope.Account) {
      throw new RuleViolationError({
        message: `Data Source "${this.name}" isn't scoped to a GitLab group, so projects have to be added one at a time.`
      });
    }
  }

  // A push from a repository with no resource means it was added after setup, so discovery decides whether it joins the
  // data source. Pushes to known repositories are scanned only when new commits are.
  decidePush({ isKnownResource }: { isKnownResource: boolean }): PushDecision {
    if (isKnownResource) return this.scansNewCommits ? PushDecision.ScanDiff : PushDecision.IgnoreNewCommitsDisabled;
    if (!this.isDiscoveryEnabled) return PushDecision.IgnoreDiscoveryDisabled;
    // An added resource gets a historical scan when those are on. It covers the pushed commits too, so it replaces the
    // diff scan.
    return this.scansNewCommits && !this.isHistoricalScanEnabled ? PushDecision.AddAndScanDiff : PushDecision.Add;
  }

  // Unlike a push, a pull request is checked only while new commits are scanned, whether or not its repository is known.
  decidePullRequest({ isKnownResource }: { isKnownResource: boolean }): PullRequestDecision {
    if (!this.scansNewCommits) return PullRequestDecision.IgnoreNewCommitsDisabled;
    if (isKnownResource) return PullRequestDecision.Check;
    return this.isDiscoveryEnabled ? PullRequestDecision.AddAndCheck : PullRequestDecision.IgnoreDiscoveryDisabled;
  }

  isGitHubInstallation(installationId: number): boolean {
    return this.type === SecretScanningDataSource.GitHub && this.externalId === String(installationId);
  }

  resourceListingFailed(): RuleViolationError {
    return new RuleViolationError({
      message: `Could not list resources from ${this.typeName} for Data Source "${this.name}". Check that its App Connection still has access, then try again.`
    });
  }

  addableResourceListingFailed(): RuleViolationError {
    return new RuleViolationError({
      message: `Could not list ${AUTO_SYNC_DESCRIPTION_HELPER[this.type].noun} from ${this.typeName} for Data Source "${this.name}". Check that its App Connection still has access, then try again.`
    });
  }

  resourceInaccessible(resourceName: string): RuleViolationError {
    return new RuleViolationError({
      message: `The App Connection for Data Source "${this.name}" can't access "${resourceName}". Check the name, or give the connection access in ${this.typeName}.`
    });
  }

  connectedWith(connection: TSecretScanningConnectedDataSource["connection"]): TSecretScanningConnectedDataSource {
    // The type and its connection's provider are checked when the connection is picked, which the compiler can't follow.
    return { id: this.id, name: this.name, config: this.config, connection } as TSecretScanningConnectedDataSource;
  }

  toJSON(): TDataSourceRecord {
    return {
      id: this.id,
      externalId: this.externalId,
      name: this.name,
      description: this.description,
      type: this.type,
      config: this.config,
      encryptedCredentials: this.encryptedCredentials,
      connectionId: this.connectionId,
      isAutoScanEnabled: this.legacyAutoScanFlag,
      projectId: this.projectId,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      isDisconnected: this.isDisconnected,
      isHistoricalScanEnabled: this.isHistoricalScanEnabled,
      isScanNewCommitsEnabled: this.scansNewCommits,
      isDiscoveryEnabled: this.isDiscoveryEnabled
    };
  }

  private static assertCanDiscover(
    source: Pick<TDataSourceRecord, "type" | "config">,
    isDiscoveryEnabled: boolean | undefined
  ) {
    if (isDiscoveryEnabled && !canDiscover(source)) {
      throw new RuleViolationError({
        message: "Discovering new projects requires a GitLab group scope. Select a group or turn off discovery."
      });
    }
  }

  private assertConnected(consequence: string) {
    if (this.isDisconnected) {
      throw new RuleViolationError({
        message: `Data Source "${this.name}" is disconnected from ${this.typeName}, so ${consequence}. Delete it and connect ${this.typeName} again.`
      });
    }
  }

  private with(changes: Partial<TDataSourceRecord>): DataSource {
    const defined = Object.fromEntries(Object.entries(changes).filter(([, value]) => value !== undefined));
    return DataSource.restore({ ...this.toJSON(), ...defined });
  }
}
