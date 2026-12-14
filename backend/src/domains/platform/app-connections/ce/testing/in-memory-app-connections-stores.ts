/* eslint-disable max-classes-per-file */
import { randomUUID } from "node:crypto";

import { TSnapshotState } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";

import { AppConnection, TAppConnectionRecord } from "../models/app-connection";
import { TConnectionUsageRows } from "../models/connection-usage";
import {
  TAppConnectionListing,
  TAppConnectionStore,
  TConnectionListingFilter,
  TConnectionUsageStore,
  TCredentialRotationRecord,
  TCredentialRotationStore,
  TCredentialRotationWithConnection
} from "../services/dependencies";

type TGatewayTarget = { gatewayId: string } | { gatewayPoolId: string };

/**
 * App connections and their rotation schedules in one place, so a rolled-back run restores both. `calls` records
 * the writes and locks in order, for tests that assert a guard runs under the row lock.
 */
export class InMemoryAppConnectionsState implements TSnapshotState {
  connections = new Map<string, TAppConnectionRecord>();

  rotations = new Map<string, TCredentialRotationRecord>();

  gitHubAppLinks = new Map<string, string | null>();

  calls: string[] = [];

  // Runs when a connection row is locked, to stand in for a write that committed just before the lock was granted.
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
          ("projectId" in filter ? record.projectId === filter.projectId : record.orgId === filter.orgId)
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
      .map((record) => ({
        ...record,
        project: record.projectId
          ? { id: record.projectId, name: "project", type: "secret-manager", slug: "project" }
          : null
      }));
  }

  async insert(connection: AppConnection) {
    const record = connection.toJSON();
    this.state.calls.push("insert");
    this.state.connections.set(record.id, record);
    return AppConnection.restore({ ...record });
  }

  async save(connection: AppConnection) {
    const stored = this.state.connections.get(connection.id);
    if (!stored) return null;
    const saved = { ...stored, ...connection.pendingChanges(), updatedAt: new Date() };
    this.state.calls.push("save");
    this.state.connections.set(saved.id, saved);
    return AppConnection.restore({ ...saved });
  }

  async replaceCredentials(id: string, encryptedCredentials: Buffer, condition: { ifCurrent?: Buffer } = {}) {
    const stored = this.state.connections.get(id);
    if (!stored) return;
    if (condition.ifCurrent && !stored.encryptedCredentials.equals(condition.ifCurrent)) return;
    this.state.connections.set(id, { ...stored, encryptedCredentials });
  }

  async setAutoRotation(id: string, isAutoRotationEnabled: boolean) {
    const stored = this.state.connections.get(id);
    if (stored) this.state.connections.set(id, { ...stored, isAutoRotationEnabled });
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

/** What uses a connection lives in other products' tables, so tests state it directly. */
export class InMemoryConnectionUsageStore implements TConnectionUsageStore {
  usage: TConnectionUsageRows | null = null;

  devicePostureTemplateNames: string[] = [];

  externalCaConnectionIds = new Set<string>();

  pendingCertificateRequestIds: string[] = [];

  constructor(private readonly state: InMemoryAppConnectionsState) {}

  async findUsage() {
    if (!this.usage) throw new Error("InMemoryConnectionUsageStore: set `usage` before reading it");
    return this.usage;
  }

  async findDevicePostureTemplateNames() {
    return this.devicePostureTemplateNames;
  }

  async hasExternalCaValidatingThrough(connectionId: string) {
    this.state.calls.push("external-ca-guard");
    return this.externalCaConnectionIds.has(connectionId);
  }

  async findPendingCertificateRequestIdsValidatingThrough(_connectionId: string, limit: number) {
    return this.pendingCertificateRequestIds.slice(0, limit);
  }
}

export class InMemoryCredentialRotationStore implements TCredentialRotationStore {
  constructor(private readonly state: InMemoryAppConnectionsState) {}

  async findByConnectionId(connectionId: string) {
    return [...this.state.rotations.values()].find((rotation) => rotation.connectionId === connectionId) ?? null;
  }

  async findByIdWithConnection(id: string): Promise<TCredentialRotationWithConnection | null> {
    const rotation = this.state.rotations.get(id);
    const connection = rotation && this.state.connections.get(rotation.connectionId);
    if (!rotation || !connection) return null;
    return {
      ...rotation,
      orgId: connection.orgId,
      connectionName: connection.name,
      connectionApp: connection.app,
      connectionMethod: connection.method,
      connectionEncryptedCredentials: connection.encryptedCredentials,
      isAutoRotationEnabled: connection.isAutoRotationEnabled
    };
  }

  async listDue(rotateBy: Date) {
    return [...this.state.rotations.values()].flatMap((rotation) => {
      const connection = this.state.connections.get(rotation.connectionId);
      const isDue = rotation.nextRotationAt && rotation.nextRotationAt <= rotateBy;
      return connection?.isAutoRotationEnabled && isDue ? [{ ...rotation, orgId: connection.orgId }] : [];
    });
  }

  async insert(rotation: Parameters<TCredentialRotationStore["insert"]>[0]) {
    const now = new Date();
    const record = { id: randomUUID(), createdAt: now, updatedAt: now, ...rotation } as TCredentialRotationRecord;
    this.state.rotations.set(record.id, record);
    return record;
  }

  async update(id: string, changes: Parameters<TCredentialRotationStore["update"]>[1]) {
    const stored = this.state.rotations.get(id);
    if (stored)
      this.state.rotations.set(id, { ...stored, ...changes, updatedAt: new Date() } as TCredentialRotationRecord);
  }
}
