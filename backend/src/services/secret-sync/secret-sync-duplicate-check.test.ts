import { areSecretSyncDestinationConfigsEqual } from "./secret-sync-duplicate-check";
import { SecretSync } from "./secret-sync-enums";
import { SECRET_SYNC_SKIP_FIELDS_MAP } from "./secret-sync-maps";

describe("secret sync destination comparison", () => {
  test.each([
    [SecretSync.Bitbucket, "environmentId", { workspaceSlug: "workspace", repositorySlug: "repository" }],
    [SecretSync.TeamCity, "buildConfig", { project: "project" }],
    [
      SecretSync.Qovery,
      "environmentId",
      { organizationId: "organization", projectId: "project", variableType: "secret" }
    ]
  ] as const)("matches cleared and omitted %s scopes in both directions", (destination, field, config) => {
    for (const value of ["", null, undefined]) {
      const cleared = { ...config, [field]: value };
      expect(areSecretSyncDestinationConfigsEqual(destination, cleared, config, [])).toBe(true);
      expect(areSecretSyncDestinationConfigsEqual(destination, config, cleared, [])).toBe(true);
      expect(areSecretSyncDestinationConfigsEqual(destination, { ...config, [field]: "selected" }, config, [])).toBe(
        false
      );
      expect(cleared).toHaveProperty(field, value);
    }
  });

  test("preserves distinct selected scopes and unrelated destination fields", () => {
    expect(
      areSecretSyncDestinationConfigsEqual(
        SecretSync.TeamCity,
        { project: "project", buildConfig: "build-a" },
        { project: "project", buildConfig: "build-b" },
        []
      )
    ).toBe(false);
    expect(
      areSecretSyncDestinationConfigsEqual(
        SecretSync.Bitbucket,
        { workspaceSlug: "a", repositorySlug: "repo", environmentId: "" },
        { workspaceSlug: "b", repositorySlug: "repo" },
        []
      )
    ).toBe(false);
  });

  test("still ignores display-only fields", () => {
    expect(
      areSecretSyncDestinationConfigsEqual(
        SecretSync.Qovery,
        { projectId: "project", environmentId: "", environmentName: "Old label" },
        { projectId: "project" },
        ["environmentName"]
      )
    ).toBe(true);
  });

  test.each([
    [SecretSync.CloudflarePages, { projectName: "site", environment: "production" }],
    [SecretSync.CloudflareWorkers, { scriptId: "worker" }]
  ] as const)(
    "treats %s syncs to the same target as duplicates whatever their variable type",
    (destination, config) => {
      expect(
        areSecretSyncDestinationConfigsEqual(
          destination,
          { ...config, variableType: "secret_text" },
          { ...config, variableType: "plain_text" },
          SECRET_SYNC_SKIP_FIELDS_MAP[destination]
        )
      ).toBe(true);
      expect(
        areSecretSyncDestinationConfigsEqual(
          destination,
          config,
          { ...config, variableType: "plain_text" },
          SECRET_SYNC_SKIP_FIELDS_MAP[destination]
        )
      ).toBe(true);
    }
  );

  test("treats a Cloudflare Workers Preview as a different destination from production", () => {
    const production = { scriptId: "worker", variableType: "secret_text" };
    const preview = { ...production, previewName: "staging" };
    const skipFields = SECRET_SYNC_SKIP_FIELDS_MAP[SecretSync.CloudflareWorkers];

    expect(areSecretSyncDestinationConfigsEqual(SecretSync.CloudflareWorkers, production, preview, skipFields)).toBe(
      false
    );
    expect(
      areSecretSyncDestinationConfigsEqual(
        SecretSync.CloudflareWorkers,
        preview,
        { ...preview, variableType: "plain_text" },
        skipFields
      )
    ).toBe(true);
  });

  test("treats Cloudflare Workers runtime and build syncs as different destinations", () => {
    const skipFields = SECRET_SYNC_SKIP_FIELDS_MAP[SecretSync.CloudflareWorkers];
    const legacy = { scriptId: "worker" };
    const build = { scriptId: "worker", scope: "build", triggerId: "trigger-1" };

    expect(
      areSecretSyncDestinationConfigsEqual(
        SecretSync.CloudflareWorkers,
        legacy,
        { scriptId: "worker", scope: "runtime" },
        skipFields
      )
    ).toBe(true);
    expect(areSecretSyncDestinationConfigsEqual(SecretSync.CloudflareWorkers, legacy, build, skipFields)).toBe(false);
    expect(
      areSecretSyncDestinationConfigsEqual(
        SecretSync.CloudflareWorkers,
        build,
        { ...build, triggerId: "trigger-2" },
        skipFields
      )
    ).toBe(false);
  });

  test("does not strip empty values in other providers", () => {
    expect(
      areSecretSyncDestinationConfigsEqual(
        SecretSync.Vercel,
        { scope: "project", teamId: "", sensitive: false, targetProjects: [] },
        { scope: "project", sensitive: false, targetProjects: [] },
        []
      )
    ).toBe(false);
  });

  test("treats a GitHub config saved before secretType existed as an Actions destination", () => {
    const legacy = { scope: "repository", owner: "acme", repo: "app" };

    expect(
      areSecretSyncDestinationConfigsEqual(SecretSync.GitHub, legacy, { ...legacy, secretType: "actions" }, [])
    ).toBe(true);
    expect(
      areSecretSyncDestinationConfigsEqual(SecretSync.GitHub, { ...legacy, secretType: "actions" }, legacy, [])
    ).toBe(true);
    expect(
      areSecretSyncDestinationConfigsEqual(SecretSync.GitHub, legacy, { ...legacy, secretType: "dependabot" }, [])
    ).toBe(false);
    expect(legacy).not.toHaveProperty("secretType");
  });

  test("treats Jenkins folders that differ only in case as the same destination", () => {
    const folder = { scope: "folder", folderPath: "Team/App" };

    expect(
      areSecretSyncDestinationConfigsEqual(SecretSync.Jenkins, folder, { scope: "folder", folderPath: "team/app" }, [])
    ).toBe(true);
    expect(
      areSecretSyncDestinationConfigsEqual(SecretSync.Jenkins, folder, { scope: "folder", folderPath: "team/api" }, [])
    ).toBe(false);
    expect(folder.folderPath).toBe("Team/App");
  });
});
