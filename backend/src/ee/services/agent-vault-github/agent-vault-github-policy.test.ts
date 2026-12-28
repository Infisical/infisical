import { describe, expect, it } from "vitest";

import { GitHubDelegationCredentialSchema } from "@app/domains/platform/app-connections/ce/module";

import {
  assertGitHubServiceDestination,
  boundedGitHubSessionDeadline,
  keepsGitHubHttpPolicy,
  keepsGitHubScope,
  sameGitHubCredential
} from "./agent-vault-github-policy";

const NOW = Date.parse("2026-12-15T12:00:00.000Z");
const profile = GitHubDelegationCredentialSchema.parse({
  type: "github-app",
  maxSessionSeconds: 900,
  connectionId: "cb356091-8036-4e47-97e3-9212c474683d",
  repositories: { type: "selected", ids: [1, 2] },
  permissions: { contents: "write" }
});

describe("Agent Vault GitHub policy", () => {
  it("recognizes HTTP policy expansions without mistaking adjacent paths for ancestors", () => {
    const original = { allowedMethods: ["GET", "POST"], allowedPathPrefixes: ["/repos/owner/repo/releases"] };
    expect(
      keepsGitHubHttpPolicy(
        { allowedMethods: ["GET", "POST", "DELETE"], allowedPathPrefixes: ["/repos/owner/repo"] },
        original
      )
    ).toBe(true);
    expect(keepsGitHubHttpPolicy({ ...original, allowedMethods: ["GET"] }, original)).toBe(false);
    expect(keepsGitHubHttpPolicy({ ...original, allowedPathPrefixes: ["/repos/owner/re"] }, original)).toBe(false);
    expect(keepsGitHubHttpPolicy({ allowedMethods: null, allowedPathPrefixes: null }, original)).toBe(true);
    expect(keepsGitHubHttpPolicy({ allowedMethods: null, allowedPathPrefixes: ["/"] }, original)).toBe(false);
    expect(keepsGitHubHttpPolicy(original, { allowedMethods: null, allowedPathPrefixes: null })).toBe(false);
  });
  it("accepts a one-hour session limit and rejects longer limits", () => {
    expect(GitHubDelegationCredentialSchema.safeParse({ ...profile, maxSessionSeconds: 3600 }).success).toBe(true);
    expect(GitHubDelegationCredentialSchema.safeParse({ ...profile, maxSessionSeconds: 3601 }).success).toBe(false);
  });

  it("bounds each session without putting a deadline on the grant", () => {
    expect(boundedGitHubSessionDeadline(60_000, 900, NOW).getTime()).toBe(NOW + 60_000);
    expect(boundedGitHubSessionDeadline(3_600_000, 900, NOW).getTime()).toBe(NOW + 900_000);
    expect(() => boundedGitHubSessionDeadline(null, 900, NOW)).toThrow(/finite TTL/);
  });

  it("keeps a frozen profile after expansion and flags repository or capability reductions", () => {
    const subset = { ...profile, repositories: { type: "selected" as const, ids: [1] } };
    const read = { ...profile, permissions: { contents: "read" as const } };
    expect(keepsGitHubScope(profile, subset)).toBe(true);
    expect(keepsGitHubScope(subset, profile)).toBe(false);
    expect(keepsGitHubScope(read, profile)).toBe(false);
    expect(keepsGitHubScope(profile, read)).toBe(true);
    expect(sameGitHubCredential(profile, { ...profile, repositories: { type: "selected", ids: [2, 1] } })).toBe(true);
    expect(sameGitHubCredential(profile, subset)).toBe(false);
    expect(sameGitHubCredential(profile, { ...profile, maxSessionSeconds: 600 })).toBe(true);
  });

  it("allows only exact credential destinations and refuses request transformations", () => {
    expect(() => assertGitHubServiceDestination("uploads.github.com", {})).not.toThrow();
    expect(() => assertGitHubServiceDestination("*.github.com", {})).toThrow();
    expect(() => assertGitHubServiceDestination("api.github.com,example.com", {})).toThrow();
    expect(() => assertGitHubServiceDestination("api.github.com", { customHeaders: true })).toThrow();
    expect(() => assertGitHubServiceDestination("api.github.com", { hook: true })).toThrow();
  });
});
