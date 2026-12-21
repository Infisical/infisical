import { describe, expect, test } from "vitest";

import { RuleViolationError } from "@app/domains/lib/errors";

import { ConnectionScope } from "./connection-scope";
import {
  GitHubApp,
  gitHubAppNameBeingRegisteredError,
  gitHubAppNameTakenError,
  TConvertedGitHubAppManifest,
  TGitHubAppRecord
} from "./github-app";

const manifest: TConvertedGitHubAppManifest = {
  id: 4242,
  slug: "infisical-sync",
  clientId: "Iv1.abc",
  clientSecret: "secret",
  privateKey: "pem",
  htmlUrl: "https://github.com/apps/infisical-sync",
  ownerLogin: "acme"
};

const created = (overrides: Partial<Parameters<typeof GitHubApp.create>[0]> = {}) =>
  GitHubApp.create({
    scope: ConnectionScope.of({ orgId: "org-1", projectId: null }),
    name: "sync",
    instanceType: "cloud",
    manifest,
    encryptedClientSecret: Buffer.from("enc-secret"),
    encryptedPrivateKey: Buffer.from("enc-pem"),
    ...overrides
  });

const restored = (overrides: Partial<TGitHubAppRecord> = {}) =>
  GitHubApp.restore({
    id: "app-1",
    orgId: "org-1",
    projectId: null,
    name: "sync",
    appId: "4242",
    clientId: "Iv1.abc",
    encryptedClientSecret: Buffer.from("enc-secret"),
    encryptedPrivateKey: Buffer.from("enc-pem"),
    slug: "infisical-sync",
    owner: "acme",
    host: null,
    instanceType: "cloud",
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-02T00:00:00Z"),
    ...overrides
  });

const messageOf = (fn: () => void) => {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(RuleViolationError);
    return (error as Error).message;
  }
  throw new Error("expected a throw");
};

describe("create", () => {
  test("stores GitHub's numeric app id as a string and takes the scope's project", () => {
    const app = created({ scope: ConnectionScope.of({ orgId: "org-1", projectId: "proj-1" }) });

    expect(app.appId).toBe("4242");
    expect(app.projectId).toBe("proj-1");
    expect(app.scope).toEqual(ConnectionScope.of({ orgId: "org-1", projectId: "proj-1" }));
  });

  test("owner falls back to the GitHub org the user named, then to null", () => {
    expect(created({ manifest: { ...manifest, ownerLogin: null }, githubOrg: "named-org" }).owner).toBe("named-org");
    expect(created({ manifest: { ...manifest, ownerLogin: null }, githubOrg: "" }).owner).toBeNull();
    expect(created({ githubOrg: "named-org" }).owner).toBe("acme");
  });

  test("an empty host is stored as null", () => {
    expect(created({ host: "" }).host).toBeNull();
    expect(created({ host: "ghe.acme.com" }).host).toBe("ghe.acme.com");
  });
});

describe("restore", () => {
  test("anything but server reads as cloud", () => {
    expect(restored({ instanceType: "server" }).instanceType).toBe("server");
    expect(restored({ instanceType: "unknown" as never }).instanceType).toBe("cloud");
  });
});

describe("assertUsableFrom", () => {
  test("an org app is usable from the org and from any project", () => {
    const app = restored();
    expect(() => app.assertUsableFrom(null)).not.toThrow();
    expect(() => app.assertUsableFrom("proj-1")).not.toThrow();
    expect(() => app.assertUsableFrom(undefined)).not.toThrow();
  });

  test("a project app is usable from its project and from scope-less internal calls", () => {
    const app = restored({ projectId: "proj-1" });
    expect(() => app.assertUsableFrom("proj-1")).not.toThrow();
    expect(() => app.assertUsableFrom(undefined)).not.toThrow();
  });

  test("a project app reads as missing from another project and from an org connection", () => {
    const app = restored({ projectId: "proj-1" });
    expect(messageOf(() => app.assertUsableFrom("proj-2"))).toBe("GitHub App with id app-1 not found in this project.");
    expect(messageOf(() => app.assertUsableFrom(null))).toBe(
      "GitHub App with id app-1 not found in this organization."
    );
  });
});

describe("assertDeletable", () => {
  test("refuses while connections use the app, with the count pluralized", () => {
    const app = restored();
    expect(() => app.assertDeletable(0)).not.toThrow();
    expect(messageOf(() => app.assertDeletable(1))).toBe(
      'Cannot delete GitHub App "sync" while it is in use by 1 connection. Remove those connections first.'
    );
    expect(messageOf(() => app.assertDeletable(3))).toBe(
      'Cannot delete GitHub App "sync" while it is in use by 3 connections. Remove those connections first.'
    );
  });
});

describe("summary", () => {
  test("shows everything but the secrets, with the count given", () => {
    expect(restored({ projectId: "proj-1", host: "ghe.acme.com", instanceType: "server" }).summary(2)).toEqual({
      id: "app-1",
      orgId: "org-1",
      projectId: "proj-1",
      name: "sync",
      appId: "4242",
      slug: "infisical-sync",
      clientId: "Iv1.abc",
      owner: "acme",
      host: "ghe.acme.com",
      instanceType: "server",
      connectionCount: 2,
      createdAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-02T00:00:00Z")
    });
  });
});

describe("name messages", () => {
  test("name the scope the app would be created in", () => {
    const org = ConnectionScope.of({ orgId: "org-1" });
    const project = ConnectionScope.of({ orgId: "org-1", projectId: "proj-1" });

    expect(gitHubAppNameTakenError("sync", org).message).toBe(
      'A GitHub App with name "sync" already exists in this organization.'
    );
    expect(gitHubAppNameTakenError("sync", project, "https://github.com/apps/sync").message).toBe(
      'A GitHub App with name "sync" already exists in this project. Note: a duplicate app was still created on GitHub (https://github.com/apps/sync). Please delete it from your GitHub app settings.'
    );
    expect(gitHubAppNameBeingRegisteredError("sync", project).message).toBe(
      'A GitHub App with name "sync" is already being registered in this project.'
    );
  });
});
