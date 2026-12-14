import { randomUUID } from "node:crypto";

import { RuleViolationError } from "@app/domains/lib/errors";

import { AppConnectionProvider } from "./app-connection-enums";
import { ConnectionScope } from "./connection-scope";
import { GatewayRoute } from "./gateway-route";

export type TAppConnectionRecord = {
  id: string;
  name: string;
  description: string | null;
  app: AppConnectionProvider;
  method: string;
  encryptedCredentials: Buffer;
  encryptedConfiguration: Buffer | null;
  version: number;
  orgId: string;
  projectId: string | null;
  gatewayId: string | null;
  gatewayPoolId: string | null;
  isPlatformManagedCredentials: boolean | null;
  isAutoRotationEnabled: boolean;
  createdAt: Date;
  updatedAt: Date;
};

type TMutableField =
  | "name"
  | "description"
  | "encryptedCredentials"
  | "encryptedConfiguration"
  | "gatewayId"
  | "gatewayPoolId"
  | "isPlatformManagedCredentials";

export type TAppConnectionChanges = Partial<Pick<TAppConnectionRecord, TMutableField>>;

// Version 1 connections always used the organization ID as their AWS external ID. Version 2 uses an ID from the scope.
const CURRENT_VERSION = 2;

type TCreateAppConnection = {
  name: string;
  description?: string | null;
  provider: AppConnectionProvider;
  method: string;
  scope: ConnectionScope;
  route: GatewayRoute;
  encryptedCredentials: Buffer;
  encryptedConfiguration: Buffer | null;
  isPlatformManagedCredentials?: boolean;
  isAutoRotationEnabled?: boolean;
};

/** Always encrypted here. `ConnectionAccessService` is what hands out the decrypted form. */
export class AppConnection {
  private readonly changedFields = new Set<TMutableField>();

  private constructor(private record: TAppConnectionRecord) {}

  static create(input: TCreateAppConnection) {
    const now = new Date();
    return new AppConnection({
      id: randomUUID(),
      name: input.name,
      description: input.description ?? null,
      app: input.provider,
      method: input.method,
      encryptedCredentials: input.encryptedCredentials,
      encryptedConfiguration: input.encryptedConfiguration,
      version: CURRENT_VERSION,
      orgId: input.scope.orgId,
      projectId: input.scope.projectId,
      gatewayId: input.route.gatewayPoolId ? null : input.route.gatewayId,
      gatewayPoolId: input.route.gatewayPoolId,
      isPlatformManagedCredentials: input.isPlatformManagedCredentials ?? false,
      isAutoRotationEnabled: input.isAutoRotationEnabled ?? false,
      createdAt: now,
      updatedAt: now
    });
  }

  static restore(record: TAppConnectionRecord) {
    return new AppConnection(record);
  }

  get id() {
    return this.record.id;
  }

  get name() {
    return this.record.name;
  }

  get provider() {
    return this.record.app;
  }

  get method() {
    return this.record.method;
  }

  get version() {
    return this.record.version;
  }

  get orgId() {
    return this.record.orgId;
  }

  get projectId() {
    return this.record.projectId;
  }

  get encryptedCredentials() {
    return this.record.encryptedCredentials;
  }

  get route() {
    return GatewayRoute.of(this.record);
  }

  /** Outside the caller's org or the route's project reads as missing. */
  isVisibleIn(orgId: string, projectScope?: { projectId: string }) {
    if (this.record.orgId !== orgId) return false;
    return !projectScope || this.record.projectId === projectScope.projectId;
  }

  assertProvider(provider: AppConnectionProvider) {
    if (this.record.app !== provider) {
      throw new RuleViolationError({
        message: `App Connection with ID ${this.record.id} is not for App "${provider}"`
      });
    }
  }

  /** Only Infisical knows platform managed creds, so nobody can replace or take them over. */
  assertCredentialsEditable(request: { hasCredentials: boolean; isPlatformManagedCredentials?: boolean }) {
    if (
      this.record.isPlatformManagedCredentials &&
      (request.isPlatformManagedCredentials === false || request.hasCredentials)
    ) {
      throw new RuleViolationError({
        message: "Cannot update credentials or management status for platform managed connections"
      });
    }
  }

  describe(details: { name?: string; description?: string | null; isPlatformManagedCredentials?: boolean }) {
    if (details.name !== undefined) this.set("name", details.name);
    if (details.description !== undefined) this.set("description", details.description);
    if (details.isPlatformManagedCredentials !== undefined) {
      this.set("isPlatformManagedCredentials", details.isPlatformManagedCredentials);
    }
  }

  replaceCredentials(encryptedCredentials: Buffer) {
    this.set("encryptedCredentials", encryptedCredentials);
  }

  replaceConfiguration(encryptedConfiguration: Buffer | null) {
    this.set("encryptedConfiguration", encryptedConfiguration);
  }

  /**
   * Writes the requested target and clears the other one even when it already reads null, since the row may be stale.
   * A target the request leaves out keeps whatever another writer stored.
   */
  reroute(requested: { gatewayId?: string | null; gatewayPoolId?: string | null }) {
    const { gatewayId, gatewayPoolId } = requested;
    if (gatewayId !== undefined && gatewayPoolId !== undefined) {
      this.set("gatewayId", gatewayId);
      this.set("gatewayPoolId", gatewayPoolId);
    } else if (gatewayId !== undefined) {
      this.set("gatewayId", gatewayId);
      if (gatewayId !== null) this.set("gatewayPoolId", null);
    } else if (gatewayPoolId !== undefined) {
      this.set("gatewayPoolId", gatewayPoolId);
      if (gatewayPoolId !== null) this.set("gatewayId", null);
    }
  }

  /** The store writes only these. */
  pendingChanges(): TAppConnectionChanges {
    const changes: TAppConnectionChanges = {};
    this.changedFields.forEach((field) => {
      Object.assign(changes, { [field]: this.record[field] });
    });
    return changes;
  }

  toJSON(): TAppConnectionRecord {
    return { ...this.record };
  }

  private set<TField extends TMutableField>(field: TField, value: TAppConnectionRecord[TField]) {
    this.record = { ...this.record, [field]: value };
    this.changedFields.add(field);
  }
}
