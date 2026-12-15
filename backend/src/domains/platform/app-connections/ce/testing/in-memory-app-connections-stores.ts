/* eslint-disable max-classes-per-file */
import { randomUUID } from "node:crypto";

import { RuleViolationError } from "@app/domains/lib/errors";
import { TSnapshotState } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";

import { AppConnection, TAppConnectionRecord } from "../models/app-connection";
import { CredentialRotation, TCredentialRotationRecord } from "../models/credential-rotation/credential-rotation";
import {
  TAppConnectionListing,
  TAppConnectionStore,
  TConnectionListingFilter,
  TConnectionUsageRows,
  TConnectionUsageStore,
  TCredentialRotationStore,
  TSaveCondition
} from "../services/dependencies";

type TGatewayTarget = { gatewayId: string } | { gatewayPoolId: string };

/** Connections and rotations live together so a rollback restores both. `calls` logs writes and locks in order. */
export class InMemoryAppConnectionsState implements TSnapshotState {
  connections = new Map<string, TAppConnectionRecord>();

  rotations = new Map<string, TCredentialRotationRecord>();

  gitHubAppLinks = new Map<string, string | null>();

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
      gitHubAppLinks: new Map(this.gitHubAppLinks)
    };
  }

  restore(snapshot: unknown) {
    const saved = snapshot as ReturnType<InMemoryAppConnectionsState["snapshot"]>;
    this.connections = new Map(saved.connections);
    this.rotations = new Map(saved.rotations);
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
    this.state.gitHubAppLinks.set(connectionId, gitHubAppId);
  }

  async listByGateway(target: TGatewayTarget) {
    return this.all()
      .filter((record) => matchesGateway(record, target))
      .map(({ id, name, app, projectId }) => ({ id, name, app, projectId, projectName: projectId ? "project" : null }));
  }

  async countByGateway(target: TGatewayTarget) {
    return this.all().filter((record) => matchesGateway(record, target)).length;
  }
}

/** Usage lives in other products' tables, so tests just set it. */
type TUsageKind = keyof TConnectionUsageRows;
type TUsageRow = TConnectionUsageRows[TUsageKind][number];

/** Holds what other products would have pointing at a connection. Seed it with the `seed*` methods. */
export class InMemoryConnectionUsageStore implements TConnectionUsageStore {
  readonly usageRows: { kind: TUsageKind; connectionIds: string[]; row: TUsageRow }[] = [];

  readonly devicePostureTemplates: { name: string; connectionId: string }[] = [];

  readonly dnsZoneCas: { type: string; connectionId: string }[] = [];

  readonly certificateRequests: { id: string; status: string; dcvConnectionId: string }[] = [];

  constructor(private readonly state: InMemoryAppConnectionsState) {}

  async findUsage(connectionId: string) {
    const rows = (kind: TUsageKind) =>
      this.usageRows
        .filter((usage) => usage.kind === kind && usage.connectionIds.includes(connectionId))
        .map((usage) => usage.row);
    return {
      secretSyncs: rows("secretSyncs"),
      secretRotations: rows("secretRotations"),
      dataSources: rows("dataSources"),
      externalCas: rows("externalCas")
    } as TConnectionUsageRows;
  }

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
