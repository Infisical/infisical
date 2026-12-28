import { describe, expect, test } from "vitest";

import { RuleViolationError } from "@app/domains/lib/errors";
import { ActorType, AuthMethod } from "@app/lib/auth/actor-types";

import { ConnectionScope } from "./connection-scope";
import { GitHubManifestState } from "./github-manifest-state";

const issued = (principal: Parameters<typeof GitHubManifestState.issue>[0]["principal"]) =>
  GitHubManifestState.issue({
    scope: ConnectionScope.of({ orgId: "org-1", projectId: "proj-1" }),
    principal,
    name: "sync",
    instanceType: "cloud",
    installState: "install"
  });

describe("GitHubManifestState", () => {
  test("names a user by id and sign-in method only", () => {
    const state = issued({
      type: ActorType.USER,
      id: "user-1",
      username: "ada",
      email: "ada@example.com",
      authMethod: AuthMethod.EMAIL,
      isSuperAdmin: false
    });

    expect(state.userId).toBe("user-1");
    expect(state.toJSON()).toEqual({
      jti: state.jti,
      orgId: "org-1",
      projectId: "proj-1",
      actorId: "user-1",
      actorType: ActorType.USER,
      authMethod: AuthMethod.EMAIL,
      name: "sync",
      instanceType: "cloud",
      githubOrg: "",
      githubHost: "",
      gatewayId: null,
      gatewayPoolId: null,
      installState: "install"
    });
  });

  test("an identity has no user and no sign-in method", () => {
    const state = issued({ type: ActorType.IDENTITY, id: "identity-1", name: "deployer", isInstanceAdmin: false });

    expect(state.userId).toBeNull();
    expect(state.authMethod).toBeNull();
  });

  test("claims without a jti or expiry are refused", () => {
    expect(() => GitHubManifestState.fromClaims({ exp: 100 })).toThrow(RuleViolationError);
    expect(() => GitHubManifestState.fromClaims({ jti: "jti-1" })).toThrow(
      "Invalid or expired GitHub manifest state. Please try again."
    );
  });

  test("claims from an earlier release read missing fields as null", () => {
    const state = GitHubManifestState.fromClaims({ jti: "jti-1", exp: 100, orgId: "org-1", name: "sync" });

    expect(state.scope).toEqual(ConnectionScope.of({ orgId: "org-1" }));
    expect(state.authMethod).toBeNull();
    expect(state.gatewayId).toBeNull();
    expect(state.gatewayPoolId).toBeNull();
  });

  test("a claim lasts until the state expires, and at least a second", () => {
    const state = GitHubManifestState.fromClaims({ jti: "jti-1", exp: 1_000 });

    expect(state.secondsUntilExpiry(new Date(940_000))).toBe(60);
    expect(state.secondsUntilExpiry(new Date(2_000_000))).toBe(1);
  });
});
