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
  | "isPlatformManagedCredentials"
  | "isAutoRotationEnabled";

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

/**
 * Stored credentials for one external service, owned by an organization or one of its projects. The credentials
 * and configuration are held encrypted; `ConnectionAccessService` hands out the decrypted form.
 */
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
      // A pool takes the place of a single gateway.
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

  get isPlatformManagedCredentials() {
    return Boolean(this.record.isPlatformManagedCredentials);
  }

  get scope() {
    return ConnectionScope.of(this.record);
  }

  get route() {
    return GatewayRoute.of(this.record);
  }

  /** A connection outside the caller's organization, or outside the project a route is scoped to, reads as missing. */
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

  /** Platform managed credentials are known only to Infisical, so a caller can neither replace nor take them over. */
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

  /** Writes only the targets the request named, so an untouched one keeps whatever another writer stored. */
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

  enableAutoRotation() {
    this.set("isAutoRotationEnabled", true);
  }

  /** The fields changed since the connection was loaded. The store writes only these. */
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
