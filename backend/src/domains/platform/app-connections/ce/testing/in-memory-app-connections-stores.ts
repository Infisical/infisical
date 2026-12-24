/* eslint-disable max-classes-per-file */
import { randomUUID } from "node:crypto";

import { RuleViolationError } from "@app/domains/lib/errors";
import { TSnapshotState } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";

import { AppConnection, TAppConnectionRecord } from "../models/app-connection";
import { AppConnectionProvider } from "../models/app-connection-enums";
import { CredentialRotation, TCredentialRotationRecord } from "../models/credential-rotation/credential-rotation";
import { GitHubApp, TGitHubAppRecord } from "../models/github-app";
import { GitHubConnectionMethod } from "../models/providers/github/github-connection-enums";
import {
  TAppConnectionListing,
  TAppConnectionStore,
  TConnectionListingFilter,
  TConnectionUsageStore,
  TCredentialRotationStore,
  TGitHubAppStore,
  TSaveCondition
} from "../services/dependencies";

type TGatewayTarget = { gatewayId: string } | { gatewayPoolId: string };

/** Connections and rotations live together so a rollback restores both. `calls` logs writes and locks in order. */
export class InMemoryAppConnectionsState implements TSnapshotState {
  connections = new Map<string, TAppConnectionRecord>();

  rotations = new Map<string, TCredentialRotationRecord>();

  gitHubApps = new Map<string, TGitHubAppRecord>();

  // Connection id to GitHub App id. A connection on the instance's app has no entry, as in github_app_connections.
  gitHubAppLinks = new Map<string, string>();

  // Sub-org id to root org id. An org missing here is its own root.
  rootOrgIds = new Map<string, string>();

  calls: string[] = [];

  // Fakes a write that committed right before the row lock was granted.
  beforeLock?: () => void;

  seed(record: Partial<TAppConnectionRecord> & Pick<TAppConnectionRecord, "app" | "orgId">) {
    const now = new Date();
    const full: TAppConnectionRecord = {
      id: randomUUID(),
      name: "connection",
      description: null,
      method: "access-key",
      encryptedCredentials: Buffer.from("{}"),
      encryptedConfiguration: null,
      version: 2,
      projectId: null,
      gatewayId: null,
      gatewayPoolId: null,
      isPlatformManagedCredentials: false,
      isAutoRotationEnabled: false,
      createdAt: now,
      updatedAt: now,
      ...record
    };
    this.connections.set(full.id, full);
    return full;
  }

  snapshot() {
    return {
      connections: new Map(this.connections),
      rotations: new Map(this.rotations),
      gitHubApps: new Map(this.gitHubApps),
      gitHubAppLinks: new Map(this.gitHubAppLinks)
    };
  }

  restore(snapshot: unknown) {
    const saved = snapshot as ReturnType<InMemoryAppConnectionsState["snapshot"]>;
    this.connections = new Map(saved.connections);
    this.rotations = new Map(saved.rotations);
    this.gitHubApps = new Map(saved.gitHubApps);
    this.gitHubAppLinks = new Map(saved.gitHubAppLinks);
  }
}

const matchesGateway = (record: TAppConnectionRecord, target: TGatewayTarget) =>
  "gatewayId" in target ? record.gatewayId === target.gatewayId : record.gatewayPoolId === target.gatewayPoolId;

export class InMemoryAppConnectionStore implements TAppConnectionStore {
  constructor(private readonly state: InMemoryAppConnectionsState) {}

  private all() {
    return [...this.state.connections.values()];
  }

  async findById(id: string) {
    const record = this.state.connections.get(id.toLowerCase());
    return record ? AppConnection.restore({ ...record }) : null;
  }

  async findByIds(ids: string[], filter: { orgId?: string; provider?: string } = {}) {
    return this.all()
      .filter(
        (record) =>
          ids.includes(record.id) &&
          (!filter.orgId || record.orgId === filter.orgId) &&
          (!filter.provider || record.app === filter.provider)
      )
      .map((record) => AppConnection.restore({ ...record }));
  }

  async findByName({ name, orgId, projectId }: { name: string; orgId: string; projectId?: string }) {
    const record = this.all().find(
      (candidate) =>
        candidate.name === name &&
        (projectId ? candidate.projectId === projectId : candidate.orgId === orgId && !candidate.projectId)
    );
    return record ? AppConnection.restore({ ...record }) : null;
  }

  async listByProvider(filter: { provider: string } & ({ projectId: string } | { orgId: string })) {
    return this.all()
      .filter(
        (record) =>
          record.app === filter.provider &&
          ("projectId" in filter
            ? record.projectId === filter.projectId
            : record.orgId === filter.orgId && !record.projectId)
      )
      .map((record) => AppConnection.restore({ ...record }));
  }

  async listWithDetails(filter: TConnectionListingFilter): Promise<TAppConnectionListing[]> {
    return this.all()
      .filter(
        (record) =>
          (!filter.provider || record.app === filter.provider) &&
          ("projectId" in filter ? record.projectId === filter.projectId : record.orgId === filter.orgId)
      )
      .map((record) => {
        const rotation = [...this.state.rotations.values()].find((row) => row.connectionId === record.id);
        return {
          connection: AppConnection.restore({ ...record }),
          rotation: rotation ? CredentialRotation.restore(rotation) : null,
          project: record.projectId
            ? { id: record.projectId, name: "project", type: "secret-manager", slug: "project" }
            : null
        };
      });
  }

  // Names are unique per project, and among an organization's own connections, as the table's indexes make them.
  private assertNameFree(record: TAppConnectionRecord) {
    const taken = this.all().some(
      (other) =>
        other.id !== record.id &&
        other.name === record.name &&
        other.orgId === record.orgId &&
        other.projectId === record.projectId
    );
    if (taken) {
      throw new RuleViolationError({ message: `An App Connection with the name "${record.name}" already exists` });
    }
  }

  async insert(connection: AppConnection) {
    const record = connection.toJSON();
    this.assertNameFree(record);
    this.state.calls.push("insert");
    this.state.connections.set(record.id, record);
    return AppConnection.restore({ ...record });
  }

  async save(connection: AppConnection, condition: TSaveCondition = {}) {
    const stored = this.state.connections.get(connection.id);
    if (!stored) return null;
    if (condition.ifCredentials && !stored.encryptedCredentials.equals(condition.ifCredentials)) return null;
    const saved = { ...stored, ...connection.pendingChanges(), updatedAt: new Date() };
    this.assertNameFree(saved);
    this.state.calls.push("save");
    this.state.connections.set(saved.id, saved);
    return AppConnection.restore({ ...saved });
  }

  async delete(connection: AppConnection) {
    const stored = this.state.connections.get(connection.id);
    this.state.calls.push("delete");
    if (!stored) return null;
    this.state.connections.delete(connection.id);
    this.state.gitHubAppLinks.delete(connection.id);
    return AppConnection.restore(stored);
  }

  async lockForUpdate() {
    this.state.beforeLock?.();
    this.state.calls.push("lock");
  }

  async lockExistingForKeyShare(ids: string[]) {
    return ids.filter((id) => this.state.connections.has(id));
  }

  async linkGitHubApp(connectionId: string, gitHubAppId: string | null) {
    if (!gitHubAppId) {
      this.state.gitHubAppLinks.delete(connectionId);
      return;
    }
    if (!this.state.gitHubApps.has(gitHubAppId)) {
      throw new RuleViolationError({ message: "The selected GitHub App no longer exists. Please try again." });
    }
    this.state.gitHubAppLinks.set(connectionId, gitHubAppId);
  }

  async countConnectionsPerGitHubApp(orgId: string) {
    const counts = new Map<string | null, number>([[null, 0]]);
    this.all()
      .filter((record) => record.orgId === orgId)
      .forEach((record) => {
        const gitHubAppId = this.state.gitHubAppLinks.get(record.id);
        if (gitHubAppId) {
          counts.set(gitHubAppId, (counts.get(gitHubAppId) ?? 0) + 1);
        } else if (record.app === AppConnectionProvider.GitHub && record.method === GitHubConnectionMethod.App) {
          counts.set(null, (counts.get(null) ?? 0) + 1);
        }
      });
    return counts;
  }

  async listByGateway(target: TGatewayTarget) {
    return this.all()
      .filter((record) => matchesGateway(record, target))
      .map(({ id, name, app, projectId }) => ({ id, name, app, projectId, projectName: projectId ? "project" : null }));
  }

  async countByGateway(target: TGatewayTarget) {
    return this.all().filter((record) => matchesGateway(record, target)).length;
  }

  async countInOrgTree(rootOrgId: string) {
    return this.all().filter((record) => (this.state.rootOrgIds.get(record.orgId) ?? record.orgId) === rootOrgId)
      .length;
  }

  async countByProject(projectId: string) {
    return this.all().filter((record) => record.projectId === projectId).length;
  }
}

/** Holds what other products would have pointing at a connection. Seed it with the `seed*` methods. */
export class InMemoryConnectionUsageStore implements TConnectionUsageStore {
  readonly devicePostureTemplates: { name: string; connectionId: string }[] = [];

  readonly dnsZoneCas: { type: string; connectionId: string }[] = [];

  readonly certificateRequests: { id: string; status: string; dcvConnectionId: string }[] = [];

  readonly honeyTokens: { status: string; connectionId: string }[] = [];

  constructor(private readonly state: InMemoryAppConnectionsState) {}

  async findDevicePostureTemplateNames(connectionId: string) {
    return this.devicePostureTemplates
      .filter((template) => template.connectionId === connectionId)
      .map((template) => template.name);
  }

  async hasExternalCaValidatingThrough(connectionId: string) {
    this.state.calls.push("external-ca-guard");
    return this.dnsZoneCas.some((ca) => ["digicert", "zerossl"].includes(ca.type) && ca.connectionId === connectionId);
  }

  async findPendingCertificateRequestIdsValidatingThrough(connectionId: string, limit: number) {
    return this.certificateRequests
      .filter((request) => request.status === "pending_validation" && request.dcvConnectionId === connectionId)
      .slice(0, limit)
      .map((request) => request.id);
  }

  async countUnrevokedHoneyTokens(connectionId: string) {
    return this.honeyTokens.filter((token) => token.connectionId === connectionId && token.status !== "revoked").length;
  }
}

export class InMemoryCredentialRotationStore implements TCredentialRotationStore {
  constructor(private readonly state: InMemoryAppConnectionsState) {}

  async findByConnectionId(connectionId: string) {
    const row = [...this.state.rotations.values()].find((rotation) => rotation.connectionId === connectionId);
    return row ? CredentialRotation.restore(row) : null;
  }

  async findByIdWithConnection(id: string) {
    const row = this.state.rotations.get(id);
    const connection = row && this.state.connections.get(row.connectionId);
    if (!row || !connection) return null;
    return {
      rotation: CredentialRotation.restore(row),
      connection: AppConnection.restore({ ...connection })
    };
  }

  async listDue(rotateBy: Date) {
    return [...this.state.rotations.values()].flatMap((row) => {
      const connection = this.state.connections.get(row.connectionId);
      const isDue = row.nextRotationAt && row.nextRotationAt <= rotateBy;
      return connection?.isAutoRotationEnabled && isDue ? [CredentialRotation.restore(row)] : [];
    });
  }

  async insert(rotation: CredentialRotation) {
    const now = new Date();
    const row = { ...rotation.toJSON(), createdAt: now, updatedAt: now };
    this.state.rotations.set(row.id, row);
    return CredentialRotation.restore(row);
  }

  async save(rotation: CredentialRotation) {
    const stored = this.state.rotations.get(rotation.id);
    if (stored)
      this.state.rotations.set(rotation.id, { ...stored, ...rotation.pendingChanges(), updatedAt: new Date() });
  }
}

const sameScope = (record: TGitHubAppRecord, scope: { orgId: string; projectId: string | null }) =>
  record.orgId === scope.orgId && record.projectId === scope.projectId;

export class InMemoryGitHubAppStore implements TGitHubAppStore {
  constructor(private readonly state: InMemoryAppConnectionsState) {}

  async findById(id: string, orgId: string) {
    const record = this.state.gitHubApps.get(id);
    return record && record.orgId === orgId ? GitHubApp.restore({ ...record }) : null;
  }

  private recordNamed(query: { orgId: string; projectId: string | null; name: string }) {
    return [...this.state.gitHubApps.values()].find((app) => sameScope(app, query) && app.name === query.name);
  }

  async findByName(query: { orgId: string; projectId: string | null; name: string }) {
    const record = this.recordNamed(query);
    return record ? GitHubApp.restore({ ...record }) : null;
  }

  async listByScope(scope: { orgId: string; projectId: string | null }) {
    return [...this.state.gitHubApps.values()]
      .filter((app) => sameScope(app, scope))
      .map((record) => GitHubApp.restore({ ...record }));
  }

  async lockForUpdate(id: string, orgId: string) {
    this.state.beforeLock?.();
    this.state.calls.push("lock-github-app");
    return this.findById(id, orgId);
  }

  async insertIfNameFree(app: GitHubApp) {
    const record = app.toJSON();
    // No await between the check and the write, so concurrent inserts can't both claim the name.
    if (this.recordNamed(record)) return null;
    this.state.calls.push("insert-github-app");
    this.state.gitHubApps.set(record.id, record);
    return GitHubApp.restore({ ...record });
  }

  async delete(app: GitHubApp) {
    const stored = this.state.gitHubApps.get(app.id);
    if (!stored || stored.orgId !== app.orgId) return;
    if ([...this.state.gitHubAppLinks.values()].includes(app.id)) {
      throw GitHubApp.inUseError(app.name);
    }
    this.state.calls.push("delete-github-app");
    this.state.gitHubApps.delete(app.id);
  }
}
