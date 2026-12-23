import { describe, expect, it, vi } from "vitest";

import { ExternalSystemError, RuleViolationError } from "@app/domains/lib/errors";
import { KmsDataKey } from "@app/domains/platform/kms-core/ce/module";

import { TGitHubAppRecord } from "../../models/github-app";
import { InMemoryAppConnectionsState, InMemoryGitHubAppStore } from "../../testing/in-memory-app-connections-stores";
import { GitHubAppCredentialsService } from "./service";

const ENV_KEYS = [
  "INF_APP_CONNECTION_GITHUB_APP_ID",
  "INF_APP_CONNECTION_GITHUB_APP_SLUG",
  "INF_APP_CONNECTION_GITHUB_APP_CLIENT_ID",
  "INF_APP_CONNECTION_GITHUB_APP_CLIENT_SECRET",
  "INF_APP_CONNECTION_GITHUB_APP_PRIVATE_KEY"
] as const;

const fullEnv = {
  INF_APP_CONNECTION_GITHUB_APP_ID: "777",
  INF_APP_CONNECTION_GITHUB_APP_SLUG: "shared-app",
  INF_APP_CONNECTION_GITHUB_APP_CLIENT_ID: "shared-client",
  INF_APP_CONNECTION_GITHUB_APP_CLIENT_SECRET: "shared-secret",
  INF_APP_CONNECTION_GITHUB_APP_PRIVATE_KEY: "shared-key",
  INF_APP_CONNECTION_GITHUB_APP_HOST: undefined as string | undefined
};

const record = (overrides: Partial<TGitHubAppRecord> = {}): TGitHubAppRecord => ({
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
  host: "ghe.example.com",
  instanceType: "server",
  createdAt: new Date(),
  updatedAt: new Date(),
  ...overrides
});

const build = (apps: TGitHubAppRecord[] = [], env: Partial<typeof fullEnv> = fullEnv) => {
  const state = new InMemoryAppConnectionsState();
  apps.forEach((app) => state.gitHubApps.set(app.id, app));
  const createCipherPairWithDataKey = vi.fn(async () => ({
    decryptor: ({ cipherTextBlob }: { cipherTextBlob: Buffer }) => cipherTextBlob
  }));
  const getOverridableEnv = vi.fn(async () => env);
  const service = new GitHubAppCredentialsService(
    new InMemoryGitHubAppStore(state),
    { createCipherPairWithDataKey } as never,
    { getOverridableEnv } as never
  );
  return { service, createCipherPairWithDataKey, getOverridableEnv };
};

describe("GitHubAppCredentialsService with a selected app", () => {
  it("decrypts both secrets with one org data key for an org app and returns its host and type", async () => {
    const { service, createCipherPairWithDataKey } = build([record()]);

    await expect(service.resolveCredentials({ gitHubAppId: "app-1", orgId: "org-1" })).resolves.toEqual({
      appId: "4242",
      slug: "infisical-sync",
      clientId: "Iv1.abc",
      clientSecret: "enc-secret",
      privateKey: "enc-pem",
      host: "ghe.example.com",
      instanceType: "server"
    });
    expect(createCipherPairWithDataKey).toHaveBeenCalledTimes(1);
    expect(createCipherPairWithDataKey).toHaveBeenCalledWith({ type: KmsDataKey.Organization, orgId: "org-1" });
  });

  it("uses the SecretManager key of the app's project for a project app", async () => {
    const { service, createCipherPairWithDataKey } = build([record({ projectId: "proj-1" })]);

    await service.resolveCredentials({ gitHubAppId: "app-1", orgId: "org-1", projectId: "proj-1" });

    expect(createCipherPairWithDataKey).toHaveBeenCalledTimes(1);
    expect(createCipherPairWithDataKey).toHaveBeenCalledWith({ type: KmsDataKey.SecretManager, projectId: "proj-1" });
  });

  it("uses an org app from any project, and from no scope at all", async () => {
    const { service } = build([record()]);

    await expect(
      service.resolveCredentials({ gitHubAppId: "app-1", orgId: "org-1", projectId: "proj-9" })
    ).resolves.toMatchObject({ appId: "4242" });
    await expect(
      service.resolveCredentials({ gitHubAppId: "app-1", orgId: "org-1", projectId: null })
    ).resolves.toMatchObject({ appId: "4242" });
  });

  it("treats projectId as unscoped when undefined, as null for the org, and refuses another project's app", async () => {
    const { service } = build([record({ projectId: "proj-1" })]);

    await expect(service.resolveCredentials({ gitHubAppId: "app-1", orgId: "org-1" })).resolves.toMatchObject({
      appId: "4242"
    });
    await expect(
      service.resolveCredentials({ gitHubAppId: "app-1", orgId: "org-1", projectId: "proj-1" })
    ).resolves.toMatchObject({ appId: "4242" });
    await expect(
      service.resolveCredentials({ gitHubAppId: "app-1", orgId: "org-1", projectId: "proj-2" })
    ).rejects.toThrow("GitHub App with id app-1 not found in this project.");
    await expect(service.resolveCredentials({ gitHubAppId: "app-1", orgId: "org-1", projectId: null })).rejects.toThrow(
      "GitHub App with id app-1 not found in this organization."
    );
  });

  it("answers a missing app and an app in another org with the same 400 and decrypts nothing", async () => {
    const { service, createCipherPairWithDataKey } = build([record({ orgId: "org-2" })]);

    const missing = await service
      .resolveCredentials({ gitHubAppId: "app-1", orgId: "org-1", projectId: null })
      .catch((err: unknown) => err);
    const otherOrg = await service
      .resolveCredentials({ gitHubAppId: "app-404", orgId: "org-1", projectId: null })
      .catch((err: unknown) => err);

    expect(missing).toBeInstanceOf(RuleViolationError);
    expect(otherOrg).toBeInstanceOf(RuleViolationError);
    expect((missing as Error).message).toBe("GitHub App with id app-1 not found in this organization.");
    expect((otherOrg as Error).message).toBe("GitHub App with id app-404 not found in this organization.");
    expect(createCipherPairWithDataKey).not.toHaveBeenCalled();
  });

  it("never substitutes the instance's app for a selected one", async () => {
    const { service, getOverridableEnv } = build([]);

    await expect(service.resolveCredentials({ gitHubAppId: "app-1", orgId: "org-1" })).rejects.toBeInstanceOf(
      RuleViolationError
    );
    expect(getOverridableEnv).not.toHaveBeenCalled();
  });
});

describe("GitHubAppCredentialsService without a selected app", () => {
  it("returns the instance's app bound to its configured host with no instance type", async () => {
    const { service, createCipherPairWithDataKey } = build([], {
      ...fullEnv,
      INF_APP_CONNECTION_GITHUB_APP_HOST: "ghe.corp"
    });

    await expect(service.resolveCredentials({ orgId: "org-1" })).resolves.toEqual({
      appId: "777",
      slug: "shared-app",
      clientId: "shared-client",
      clientSecret: "shared-secret",
      privateKey: "shared-key",
      host: "ghe.corp",
      instanceType: null
    });
    expect(createCipherPairWithDataKey).not.toHaveBeenCalled();
  });

  it("has no host when none is configured, and treats an empty id as no selection", async () => {
    const { service } = build();

    await expect(service.resolveCredentials({ gitHubAppId: null, orgId: "org-1" })).resolves.toMatchObject({
      host: null
    });
  });

  const missingSets = Array.from({ length: 2 ** ENV_KEYS.length - 1 }, (_, index) =>
    (index + 1)
      .toString(2)
      .padStart(ENV_KEYS.length, "0")
      .split("")
      .flatMap((bit, position) => (bit === "1" ? [ENV_KEYS[position]] : []))
  );

  it.each(missingSets)("names exactly the missing variables for %s", async (...missing) => {
    const env = { ...fullEnv };
    missing.forEach((key) => {
      env[key] = undefined as never;
    });
    const { service } = build([], env);

    const error = await service.resolveCredentials({ orgId: "org-1" }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ExternalSystemError);
    expect((error as Error).message).toBe(
      `GitHub App environment variables have not been configured. Missing: ${missing.join(", ")}`
    );
  });
});
