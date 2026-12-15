import { randomUUID } from "node:crypto";

import { RuleViolationError } from "@app/domains/lib/errors";

import { AppConnectionProvider } from "./app-connection-enums";
import { ConnectionMethod } from "./connection-method";
import { ConnectionScope } from "./connection-scope";
import { CredentialRotation, TScheduleChange } from "./credential-rotation/credential-rotation";
import { TRotationTiming } from "./credential-rotation/rotation-schedule";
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

type TRequestedRoute = { gatewayId?: string | null; gatewayPoolId?: string | null };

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
  // Version 1 connections always used the organization ID as their AWS external ID. Version 2 uses an ID from the scope.
  static readonly CURRENT_VERSION = 2;

  private readonly changedFields = new Set<TMutableField>();

  private constructor(
    readonly id: string,
    private connectionName: string,
    private description: string | null,
    readonly provider: AppConnectionProvider,
    readonly method: string,
    private storedCredentials: Buffer,
    private encryptedConfiguration: Buffer | null,
    readonly version: number,
    readonly orgId: string,
    readonly projectId: string | null,
    private gatewayId: string | null,
    private gatewayPoolId: string | null,
    private isPlatformManagedCredentials: boolean | null,
    private autoRotationEnabled: boolean,
    private readonly createdAt: Date,
    private readonly updatedAt: Date
  ) {}

  static create(input: TCreateAppConnection) {
    GatewayRoute.assertSingleTarget(input.route);
    const now = new Date();
    return new AppConnection(
      randomUUID(),
      input.name,
      input.description ?? null,
      input.provider,
      input.method,
      input.encryptedCredentials,
      input.encryptedConfiguration,
      AppConnection.CURRENT_VERSION,
      input.scope.orgId,
      input.scope.projectId,
      input.route.gatewayId,
      input.route.gatewayPoolId,
      input.isPlatformManagedCredentials ?? false,
      input.isAutoRotationEnabled ?? false,
      now,
      now
    );
  }

  static restore(record: TAppConnectionRecord) {
    return new AppConnection(
      record.id,
      record.name,
      record.description,
      record.app,
      record.method,
      record.encryptedCredentials,
      record.encryptedConfiguration,
      record.version,
      record.orgId,
      record.projectId,
      record.gatewayId,
      record.gatewayPoolId,
      record.isPlatformManagedCredentials,
      record.isAutoRotationEnabled,
      record.createdAt,
      record.updatedAt
    );
  }

  get name() {
    return this.connectionName;
  }

  get isAutoRotationEnabled() {
    return this.autoRotationEnabled;
  }

  get encryptedCredentials() {
    return this.storedCredentials;
  }

  get scope() {
    return ConnectionScope.of(this);
  }

  get route() {
    return GatewayRoute.restore({ gatewayId: this.gatewayId, gatewayPoolId: this.gatewayPoolId });
  }

  get connectionMethod() {
    return ConnectionMethod.of(this.provider, this.method);
  }

  /** Outside the caller's org or the route's project reads as missing. */
  isVisibleIn(orgId: string, projectScope?: { projectId: string }) {
    if (this.orgId !== orgId) return false;
    return !projectScope || this.projectId === projectScope.projectId;
  }

  assertProvider(provider: AppConnectionProvider) {
    if (this.provider !== provider) {
      throw new RuleViolationError({
        message: `App Connection with ID ${this.id} is not for App "${provider}"`
      });
    }
  }

  /** Only Infisical knows platform managed creds, so nobody can replace or take them over. */
  assertCredentialsEditable(request: { hasCredentials: boolean; isPlatformManagedCredentials?: boolean }) {
    if (
      this.isPlatformManagedCredentials &&
      (request.isPlatformManagedCredentials === false || request.hasCredentials)
    ) {
      throw new RuleViolationError({
        message: "Cannot update credentials or management status for platform managed connections"
      });
    }
  }

  /** Infisical replaces the credentials it takes over, so it needs them in the same request. */
  static assertCredentialsForPlatform(request: { hasCredentials: boolean; isPlatformManagedCredentials?: boolean }) {
    if (request.isPlatformManagedCredentials && !request.hasCredentials) {
      throw new RuleViolationError({ message: "Credentials required to transition to platform managed credentials" });
    }
  }

  /**
   * Checks a move to `route` against what the method needs. `validatesGatewayAsCredentials` means the new gateway has
   * to be validated like new credentials, because it is this connection's credential.
   */
  planReroute(route: GatewayRoute, request: { hasCredentials: boolean }) {
    const { connectionMethod } = this;
    const { providerName, methodName } = connectionMethod;
    const isGatewayChanging = this.route.differsFrom(route);

    if (connectionMethod.requiresGateway && route.isDirect) {
      throw new RuleViolationError({
        message: connectionMethod.authenticatesAsGateway
          ? `${providerName} Connection '${this.connectionName}' uses the ${methodName} method, which authenticates as its gateway. Select another gateway or gateway pool instead of removing it.`
          : `${providerName} Connection '${this.connectionName}' needs a gateway to reach the service it connects to. Select another gateway or gateway pool instead of removing it.`
      });
    }

    if (connectionMethod.handsCredentialsToGateway && isGatewayChanging && !route.isDirect && !request.hasCredentials) {
      throw new RuleViolationError({
        message: `${providerName} Connection '${this.connectionName}' hands its credentials to its gateway, so moving it to another gateway or gateway pool needs them again. Send the credentials in the same request.`
      });
    }

    return { validatesGatewayAsCredentials: connectionMethod.authenticatesAsGateway && isGatewayChanging };
  }

  /** Refuses to save when `current`, read again under the row lock, is on another route than this one was read on. */
  assertRouteUnchangedIn(current: AppConnection) {
    if (this.route.differsFrom(current.route)) {
      throw new RuleViolationError({
        message: `${this.connectionMethod.providerName} Connection '${this.connectionName}' moved to another gateway or gateway pool while this update was being saved. Send the update again.`
      });
    }
  }

  describe(details: { name?: string; description?: string | null }) {
    if (details.name !== undefined) {
      this.connectionName = details.name;
      this.mark("name");
    }
    if (details.description !== undefined) {
      this.description = details.description;
      this.mark("description");
    }
  }

  replaceCredentials(encryptedCredentials: Buffer) {
    this.storedCredentials = encryptedCredentials;
    this.mark("encryptedCredentials");
  }

  replaceConfiguration(encryptedConfiguration: Buffer | null) {
    this.encryptedConfiguration = encryptedConfiguration;
    this.mark("encryptedConfiguration");
  }

  /** From here on only Infisical knows the credentials, so they can't be read, replaced or taken back. */
  handCredentialsToPlatform(encryptedCredentials: Buffer) {
    this.replaceCredentials(encryptedCredentials);
    this.isPlatformManagedCredentials = true;
    this.mark("isPlatformManagedCredentials");
  }

  keepCredentialsUserManaged() {
    this.assertCredentialsEditable({ hasCredentials: false, isPlatformManagedCredentials: false });
    this.isPlatformManagedCredentials = false;
    this.mark("isPlatformManagedCredentials");
  }

  // The rotation schedule lives on its own row; this is whether it runs.
  enableAutoRotation() {
    this.autoRotationEnabled = true;
    this.mark("isAutoRotationEnabled");
  }

  disableAutoRotation() {
    this.autoRotationEnabled = false;
    this.mark("isAutoRotationEnabled");
  }

  // The flag is what the due list and the worker check, and the next run is what the schedule shows; both change here.
  pauseRotation(rotation: CredentialRotation) {
    rotation.pause();
    this.disableAutoRotation();
  }

  resumeRotation(rotation: CredentialRotation, schedule: TScheduleChange, now: Date, timing: TRotationTiming) {
    rotation.resume(schedule, now, timing);
    this.enableAutoRotation();
  }

  /**
   * Writes the requested target and clears the other one even when it already reads null, since the row may be stale.
   * A target the request leaves out keeps whatever another writer stored.
   */
  reroute(requested: TRequestedRoute) {
    const next = this.route.withRequested(requested);
    const { gatewayId, gatewayPoolId } = requested;
    const namesGateway = gatewayId !== undefined && gatewayId !== null;
    const namesPool = gatewayPoolId !== undefined && gatewayPoolId !== null;
    if (gatewayId !== undefined || namesPool) {
      this.gatewayId = next.gatewayId;
      this.mark("gatewayId");
    }
    if (gatewayPoolId !== undefined || namesGateway) {
      this.gatewayPoolId = next.gatewayPoolId;
      this.mark("gatewayPoolId");
    }
  }

  /** The store writes only these. */
  pendingChanges(): TAppConnectionChanges {
    const record = this.toJSON();
    const changes: TAppConnectionChanges = {};
    this.changedFields.forEach((field) => {
      Object.assign(changes, { [field]: record[field] });
    });
    return changes;
  }

  toJSON(): TAppConnectionRecord {
    return {
      id: this.id,
      name: this.connectionName,
      description: this.description,
      app: this.provider,
      method: this.method,
      encryptedCredentials: this.storedCredentials,
      encryptedConfiguration: this.encryptedConfiguration,
      version: this.version,
      orgId: this.orgId,
      projectId: this.projectId,
      gatewayId: this.gatewayId,
      gatewayPoolId: this.gatewayPoolId,
      isPlatformManagedCredentials: this.isPlatformManagedCredentials,
      isAutoRotationEnabled: this.autoRotationEnabled,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt
    };
  }

  private mark(field: TMutableField) {
    this.changedFields.add(field);
  }
}
