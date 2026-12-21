import { randomUUID } from "node:crypto";

import { RuleViolationError } from "@app/domains/lib/errors";
import { ActorType, AuthMethod } from "@app/lib/auth/actor-types";
import { TPrincipal } from "@app/lib/auth/principal";

import { ConnectionScope } from "./connection-scope";
import { TGitHubAppInstanceType } from "./github-app";

// Signed but readable, and it travels through GitHub's redirect, so it names the user only by id.
export type TGitHubManifestStateRecord = {
  jti: string;
  orgId: string;
  projectId: string | null;
  actorId: string;
  actorType: string;
  authMethod: AuthMethod | null;
  name: string;
  instanceType: TGitHubAppInstanceType;
  githubOrg: string;
  githubHost: string;
  gatewayId: string | null;
  gatewayPoolId: string | null;
  installState: string;
};

type TIssueGitHubManifestState = {
  scope: ConnectionScope;
  principal: TPrincipal;
  name: string;
  instanceType: TGitHubAppInstanceType;
  githubOrg?: string;
  githubHost?: string;
  gatewayId?: string;
  gatewayPoolId?: string;
  installState: string;
};

const INVALID_STATE_MESSAGE = "Invalid or expired GitHub manifest state. Please try again.";

/** What a GitHub App manifest registration carries from initiate to GitHub's callback. */
export class GitHubManifestState {
  static readonly TTL_SECONDS = 600;

  private constructor(
    private readonly record: TGitHubManifestStateRecord,
    // Unix seconds; null until the state has been signed and read back.
    private readonly expiresAt: number | null
  ) {}

  static issue(input: TIssueGitHubManifestState) {
    const { principal } = input;
    return new GitHubManifestState(
      {
        jti: randomUUID(),
        orgId: input.scope.orgId,
        projectId: input.scope.projectId,
        actorId: principal.id,
        actorType: principal.type,
        authMethod: principal.type === ActorType.USER ? principal.authMethod : null,
        name: input.name,
        instanceType: input.instanceType,
        githubOrg: input.githubOrg ?? "",
        githubHost: input.githubHost ?? "",
        gatewayId: input.gatewayId ?? null,
        gatewayPoolId: input.gatewayPoolId ?? null,
        installState: input.installState
      },
      null
    );
  }

  /** Reads verified claims. Missing optional fields read as null, as states from earlier releases may lack them. */
  static fromClaims(claims: Partial<TGitHubManifestStateRecord> & { exp?: number }) {
    if (!claims.jti || !claims.exp) throw GitHubManifestState.invalidError();
    // The other fields were written by issue() and are trusted as the signature is.
    const signed = claims as TGitHubManifestStateRecord;
    return new GitHubManifestState(
      {
        jti: signed.jti,
        orgId: signed.orgId,
        projectId: signed.projectId ?? null,
        actorId: signed.actorId,
        actorType: signed.actorType,
        authMethod: signed.authMethod ?? null,
        name: signed.name,
        instanceType: signed.instanceType,
        githubOrg: signed.githubOrg,
        githubHost: signed.githubHost,
        gatewayId: signed.gatewayId ?? null,
        gatewayPoolId: signed.gatewayPoolId ?? null,
        installState: signed.installState
      },
      claims.exp
    );
  }

  static invalidError() {
    return new RuleViolationError({ message: INVALID_STATE_MESSAGE });
  }

  get jti() {
    return this.record.jti;
  }

  get scope() {
    return ConnectionScope.of(this.record);
  }

  /** The user who started the registration, or null when it wasn't a user. */
  get userId() {
    return this.record.actorType === ActorType.USER ? this.record.actorId : null;
  }

  get authMethod() {
    return this.record.authMethod;
  }

  get name() {
    return this.record.name;
  }

  get instanceType() {
    return this.record.instanceType;
  }

  get githubOrg() {
    return this.record.githubOrg;
  }

  get githubHost() {
    return this.record.githubHost;
  }

  get gatewayId() {
    return this.record.gatewayId;
  }

  get gatewayPoolId() {
    return this.record.gatewayPoolId;
  }

  get installState() {
    return this.record.installState;
  }

  /** How long a claim on this state must last, so a replay is refused until the state expires. At least 1 second. */
  secondsUntilExpiry(now = new Date()) {
    if (this.expiresAt === null) return GitHubManifestState.TTL_SECONDS;
    return Math.max(1, this.expiresAt - Math.floor(now.getTime() / 1000));
  }

  toJSON(): TGitHubManifestStateRecord {
    return { ...this.record };
  }
}
