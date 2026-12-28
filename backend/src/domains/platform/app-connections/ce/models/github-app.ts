import { randomUUID } from "node:crypto";

import { RuleViolationError } from "@app/domains/lib/errors";

import { ConnectionScope } from "./connection-scope";

export type TGitHubAppInstanceType = "cloud" | "server";

export type TGitHubAppRecord = {
  id: string;
  orgId: string;
  projectId: string | null;
  name: string;
  appId: string;
  clientId: string;
  encryptedClientSecret: Buffer;
  encryptedPrivateKey: Buffer;
  slug: string;
  owner: string | null;
  host: string | null;
  instanceType: TGitHubAppInstanceType;
  createdAt: Date;
  updatedAt: Date;
};

/** The app GitHub created from the manifest. */
export type TRegisteredGitHubApp = {
  id: number;
  slug: string;
  clientId: string;
  ownerLogin: string | null;
};

/** The instance's shared app, set by env vars instead of a row. */
export type TInstanceGitHubApp = {
  appId: string;
  slug: string;
  clientId: string | null;
  host: string | null;
};

/** What the API returns for an app. The instance app has no row, so its id, dates and type are null. */
export type TGitHubAppSummary = {
  id: string | null;
  orgId: string;
  projectId: string | null;
  name: string;
  appId: string;
  slug: string;
  clientId: string | null;
  owner: string | null;
  host: string | null;
  instanceType: TGitHubAppInstanceType | null;
  connectionCount: number;
  createdAt: Date | null;
  updatedAt: Date | null;
};

export type TStoredGitHubAppSummary = TGitHubAppSummary & {
  id: string;
  instanceType: TGitHubAppInstanceType;
  createdAt: Date;
  updatedAt: Date;
};

type TCreateGitHubApp = {
  scope: ConnectionScope;
  name: string;
  instanceType: TGitHubAppInstanceType;
  githubOrg?: string | null;
  host?: string | null;
  registered: TRegisteredGitHubApp;
  encryptedClientSecret: Buffer;
  encryptedPrivateKey: Buffer;
};

const scopeNoun = (projectId: string | null | undefined) => (projectId ? "project" : "organization");

/** A bring-your-own GitHub App that connections auth through. Secrets stay encrypted. */
export class GitHubApp {
  private constructor(
    readonly id: string,
    readonly orgId: string,
    readonly projectId: string | null,
    readonly name: string,
    readonly appId: string,
    readonly clientId: string,
    readonly encryptedClientSecret: Buffer,
    readonly encryptedPrivateKey: Buffer,
    readonly slug: string,
    readonly owner: string | null,
    readonly host: string | null,
    readonly instanceType: TGitHubAppInstanceType,
    private readonly createdAt: Date,
    private readonly updatedAt: Date
  ) {}

  static create(input: TCreateGitHubApp) {
    const now = new Date();
    return new GitHubApp(
      randomUUID(),
      input.scope.orgId,
      input.scope.projectId,
      input.name,
      String(input.registered.id),
      input.registered.clientId,
      input.encryptedClientSecret,
      input.encryptedPrivateKey,
      input.registered.slug,
      input.registered.ownerLogin ?? (input.githubOrg || null),
      input.host || null,
      input.instanceType,
      now,
      now
    );
  }

  static restore(record: TGitHubAppRecord) {
    return new GitHubApp(
      record.id,
      record.orgId,
      record.projectId,
      record.name,
      record.appId,
      record.clientId,
      record.encryptedClientSecret,
      record.encryptedPrivateKey,
      record.slug,
      record.owner,
      record.host,
      record.instanceType,
      record.createdAt,
      record.updatedAt
    );
  }

  // Free-text column, so anything but "server" means cloud.
  static parseInstanceType(value: string | null | undefined): TGitHubAppInstanceType {
    return value === "server" ? "server" : "cloud";
  }

  static nameTakenError(name: string, scope: ConnectionScope, duplicateCreatedOnGitHubAt?: string) {
    return new RuleViolationError({
      message: `A GitHub App with name "${name}" already exists in this ${scopeNoun(scope.projectId)}.${
        duplicateCreatedOnGitHubAt
          ? ` Note: a duplicate app was still created on GitHub (${duplicateCreatedOnGitHubAt}). Please delete it from your GitHub app settings.`
          : ""
      }`
    });
  }

  static nameBeingRegisteredError(name: string, scope: ConnectionScope) {
    return new RuleViolationError({
      message: `A GitHub App with name "${name}" is already being registered in this ${scopeNoun(scope.projectId)}.`
    });
  }

  /**
   * A 400 to match the old behavior. Missing and out-of-scope apps get the same answer so callers can't probe other
   * projects.
   */
  static notUsableError(id: string, projectId: string | null | undefined) {
    return new RuleViolationError({
      message: `GitHub App with id ${id} not found in this ${scopeNoun(projectId)}.`
    });
  }

  static instanceAppSummary(app: TInstanceGitHubApp, orgId: string, connectionCount: number): TGitHubAppSummary {
    return {
      id: null,
      orgId,
      projectId: null,
      name: app.slug,
      appId: app.appId,
      slug: app.slug,
      clientId: app.clientId,
      owner: null,
      host: app.host,
      instanceType: null,
      connectionCount,
      createdAt: null,
      updatedAt: null
    };
  }

  get scope() {
    return ConnectionScope.of(this);
  }

  get isOrgApp() {
    return this.projectId === null;
  }

  /**
   * Org apps work from any project. `projectId` is where the use comes from: `undefined` means an unscoped internal
   * call, `null` means an org connection, which can't use a project's app.
   */
  assertUsableFrom(projectId: string | null | undefined) {
    if (projectId !== undefined && this.projectId && this.projectId !== projectId) {
      throw GitHubApp.notUsableError(this.id, projectId);
    }
  }

  /** No count when we only found out from the foreign key. */
  static inUseError(name: string, linkedConnections?: number, cause?: unknown) {
    const usage =
      linkedConnections === undefined
        ? "a connection"
        : `${linkedConnections} connection${linkedConnections === 1 ? "" : "s"}`;
    return new RuleViolationError({
      message: `Cannot delete GitHub App "${name}" while it is in use by ${usage}. Remove those connections first.`,
      cause
    });
  }

  /** `linkedConnections` is org-wide, since org apps work from every project. */
  assertDeletable(linkedConnections: number) {
    if (linkedConnections > 0) throw GitHubApp.inUseError(this.name, linkedConnections);
  }

  summary(connectionCount: number): TStoredGitHubAppSummary {
    return {
      id: this.id,
      orgId: this.orgId,
      projectId: this.projectId,
      name: this.name,
      appId: this.appId,
      slug: this.slug,
      clientId: this.clientId,
      owner: this.owner,
      host: this.host,
      instanceType: this.instanceType,
      connectionCount,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt
    };
  }

  toJSON(): TGitHubAppRecord {
    return {
      id: this.id,
      orgId: this.orgId,
      projectId: this.projectId,
      name: this.name,
      appId: this.appId,
      clientId: this.clientId,
      encryptedClientSecret: this.encryptedClientSecret,
      encryptedPrivateKey: this.encryptedPrivateKey,
      slug: this.slug,
      owner: this.owner,
      host: this.host,
      instanceType: this.instanceType,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt
    };
  }
}
