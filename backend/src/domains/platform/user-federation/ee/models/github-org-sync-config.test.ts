import { GithubOrgSyncConfig } from "./github-org-sync-config";

const config = () =>
  GithubOrgSyncConfig.create({
    orgId: "org-1",
    githubOrgName: "Acme",
    isActive: true,
    encryptedGithubOrgAccessToken: Buffer.from("token")
  });

describe("GithubOrgSyncConfig", () => {
  test("should name its GitHub organization regardless of case", () => {
    // Setup
    const syncConfig = config();

    // Action
    const results = [syncConfig.namesOrganization("acme"), syncConfig.namesOrganization("acme-corp")];

    // Assert
    expect(results).toEqual([true, false]);
  });

  test("should keep the name and token an empty change leaves out, and need no access check", () => {
    // Setup
    const syncConfig = config();

    // Action
    const result = syncConfig.reconfigure({ githubOrgName: "", isActive: false });

    // Assert
    expect(result).toEqual({ mustVerifyAccess: false });
    expect(syncConfig.toJSON()).toMatchObject({
      githubOrgName: "Acme",
      isActive: false,
      encryptedGithubOrgAccessToken: Buffer.from("token")
    });
    expect(syncConfig.isSyncEnabled).toBe(false);
  });

  test("should need an access check when the organization or token changes", () => {
    // Setup
    const renamed = config();
    const newToken = config();

    // Action
    const renameResult = renamed.reconfigure({ githubOrgName: "acme-corp" });
    const tokenResult = newToken.reconfigure({ encryptedGithubOrgAccessToken: Buffer.from("new-token") });

    // Assert
    expect(renameResult).toEqual({ mustVerifyAccess: true });
    expect(tokenResult).toEqual({ mustVerifyAccess: true });
    expect(renamed.githubOrgName).toBe("acme-corp");
    expect(newToken.encryptedAccessToken).toEqual(Buffer.from("new-token"));
  });
});
