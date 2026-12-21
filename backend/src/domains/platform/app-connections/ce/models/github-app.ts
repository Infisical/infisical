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

/** The app GitHub created from a manifest, as GitHub names it. */
export type TRegisteredGitHubApp = {
  id: number;
  slug: string;
  clientId: string;
  ownerLogin: string | null;
};

/** The instance's shared app, configured by env vars rather than stored. */
export type TInstanceGitHubApp = {
  appId: string;
  slug: string;
  clientId: string | null;
  host: string | null;
};

/** What the API shows for an app. The instance's shared app has no row, so its id, dates and type are null. */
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

/** A summary of an app that has a row, so none of the fields the instance's app lacks are null. */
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

/** A bring-your-own GitHub App that GitHub App connections authenticate through. Its secrets stay encrypted here. */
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

  // The column is free text, so anything but "server" reads as the default.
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
   * A 400, as using a connection's app always answered. Missing and out-of-scope apps answer alike, so a caller can't
   * learn what other projects hold.
   */
  static notUsableError(id: string, projectId: string | null | undefined) {
    return new RuleViolationError({
      message: `GitHub App with id ${id} not found in this ${scopeNoun(projectId)}.`
    });
  }

  /** The instance's app has no row, so it has no id, type or dates, and it is named by its slug. */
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
   * Org apps are usable from any project. `projectId` is where the use comes from: `undefined` is an internal call
   * that isn't tied to a scope (deleting the app), `null` an org connection, which can't use a project's app.
   */
  assertUsableFrom(projectId: string | null | undefined) {
    if (projectId !== undefined && this.projectId && this.projectId !== projectId) {
      throw GitHubApp.notUsableError(this.id, projectId);
    }
  }

  /** Without a count, for a link the caller didn't see (a foreign key refusing the delete). */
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

  /** `linkedConnections` counts across the whole org, since org apps are usable from every project. */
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
